import dns from 'node:dns';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import pkg from '../../../package.json';
import { resolveAppPaths, type AppPaths } from '../../config/app-paths';
import { getAutostartProfiles, loadRootConfig } from '../../config/profile-store';
import type { RootConfig } from '../../config/profile-schema';
import { configureLogger, gcOldLogs, log } from '../../core/logger';
import { loadTelemetryAdapter, telemetry } from '../../core/telemetry';
import { startUiServer } from '../../ui/server';
import { liveConsole, readUiSidecar, removeUiSidecar, writeUiSidecar } from '../../ui/sidecar';
import type { UiServerHandle } from '../../ui/types';
import { Supervisor } from '../../runtime/supervisor';
import { installProcessErrorGuards } from '../process-error-guards';
import { watchEventLoopStalls } from '../event-loop-stall';
import { acquireHostLock } from '../../runtime/host-lock';
import { stopProcessEntry, type StopProcessEntryResult } from './ps';
import { cleanupTmpFiles } from '../../runtime/registry';
import {
  RuntimeLockConflictError,
  type RuntimeLockMeta,
} from '../../runtime/locks';
import { resolveProfileRuntime } from '../../runtime/profile-runtime';
import { terminalBootstrapPrompts } from '../wizard';
import { createBuiltinPlugins } from '../../plugins/defaults';

// Prefer IPv4 — Node 20+ defaults to "verbatim" which respects whatever
// the resolver returns first; in IPv6-broken networks (WSL2, certain VPNs,
// some hotel WiFi) this lands on a dead v6 route and stalls. Explicitly
// prefer v4 avoids that whole class of issue.
dns.setDefaultResultOrder('ipv4first');

installProcessErrorGuards();

// SIGHUP = reload config (`config reload`) for detached/service processes.
// Installed before any profile registers, so a signal during startup is never
// the default "terminate". A process on a terminal keeps the default, so
// closing that terminal still stops it.
const reloadTargets = new Set<Supervisor>();
if (process.platform !== 'win32' && !process.stdout.isTTY) {
  process.on('SIGHUP', () => {
    for (const supervisor of reloadTargets) {
      void supervisor.reloadConfig('sighup').then(
        (result) => log.info('config', 'sighup', { status: result.status, error: result.error?.message }),
        (err) => log.warn('config', 'sighup-failed', { err: String(err) }),
      );
    }
  });
}

export interface StartOptions {
  config?: string;
  profile?: string;
  profiles?: string[];
  agent?: string;
  workspace?: string;
  appId?: string;
  appSecret?: string;
  tenant?: string;
  skipCheckLarkCli?: boolean;
  /** Start the machine-wide supervisor + web console instead of a single
   * profile in the foreground. Default false → classic headless run. */
  webUi?: boolean;
  /** With --web-ui: spawn a detached supervisor, wait until its console is
   * reachable, and return instead of staying in the foreground. */
  detach?: boolean;
  confirmStopRuntimeLockProcess?: (err: RuntimeLockConflictError) => boolean | Promise<boolean>;
  stopRuntimeLockProcess?: (meta: RuntimeLockMeta) => StopProcessEntryResult | Promise<StopProcessEntryResult>;
}

/**
 * Foreground bridge entry.
 *
 *  - `run` / `run --profile X` → **classic**: one profile in the foreground,
 *    no web console, headless-safe (works on servers without a browser).
 *  - `run --web-ui` → **supervisor console**: one machine-wide process hosting
 *    all profiles + a local web console to start/stop/configure them.
 *  - `run --profiles A B` → selected existing profiles in one headless process.
 */
export async function runStart(opts: StartOptions): Promise<void> {
  if (opts.detach) {
    if (!opts.webUi) throw new Error('--detach 需要配合 --web-ui（后台 supervisor + 控制台）');
    await runDetachedSupervisor(opts);
    return;
  }
  // From here on this process is the bridge, for as long as it runs.
  watchEventLoopStalls();
  if (opts.profiles !== undefined) {
    await runSelectedProfiles(opts);
    return;
  }
  if (opts.webUi) {
    await runSupervisorConsole(opts);
    return;
  }
  await runClassic(opts);
}

/**
 * Background (detached) supervisor for desktop launchers: the caller gets its
 * prompt back once the local console answers, and the supervisor keeps running
 * after the caller exits. Unlike `start --web-ui`, this registers no OS
 * service and does not survive a reboot; the tray starts it again at login.
 */
async function runDetachedSupervisor(opts: StartOptions): Promise<void> {
  const appPaths = resolveAppPaths();
  const existing = await liveConsole(appPaths.hostUiFile);
  if (existing) {
    console.log(`✓ 控制台已在运行：${existing.url}`);
    return;
  }

  const entry = process.argv[1];
  if (!entry) throw new Error('无法定位 CLI 入口，不能后台启动 supervisor');
  await mkdir(appPaths.hostLogsDir, { recursive: true, mode: 0o700 });
  const logPath = join(appPaths.hostLogsDir, 'launcher.log');
  const log = await open(logPath, 'a', 0o600);
  let exited = false;
  try {
    const child = spawn(process.execPath, [resolve(entry), 'run', '--web-ui', ...detachArgs(opts)], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once('spawn', resolveSpawn);
      child.once('error', rejectSpawn);
    });
    child.once('exit', () => { exited = true; });
    child.unref();
  } finally {
    await log.close();
  }

  for (let attempt = 0; attempt < 60; attempt++) {
    const live = await liveConsole(appPaths.hostUiFile);
    if (live) {
      console.log(`✓ 控制台：${live.url}`);
      return;
    }
    if (exited) break;
    await delay(500);
  }
  throw new Error(`后台 supervisor 未能在 30 秒内启动；查看 ${logPath}，或在终端运行 lark-channel-bridge run --web-ui 排查。`);
}

function detachArgs(opts: StartOptions): string[] {
  const args: string[] = [];
  if (opts.config) args.push('--config', opts.config);
  if (opts.profile) args.push('--profile', opts.profile);
  if (opts.agent) args.push('--agent', opts.agent);
  if (opts.workspace) args.push('--workspace', opts.workspace);
  if (opts.appId) args.push('--app-id', opts.appId);
  if (opts.appSecret) args.push('--app-secret', opts.appSecret);
  if (opts.tenant) args.push('--tenant', opts.tenant);
  if (opts.skipCheckLarkCli) args.push('--skip-check-lark-cli');
  return args;
}

/** Each frontend retains its own execution controller, auth and session stores. */
async function runSelectedProfiles(opts: StartOptions): Promise<void> {
  const profiles = opts.profiles!;
  if (!profiles.length || profiles.some(profile => !profile.trim())) {
    throw new Error('--profiles requires at least one profile name');
  }
  if (new Set(profiles).size !== profiles.length) throw new Error('--profiles contains duplicate names');
  if (opts.profile || opts.webUi || opts.agent || opts.workspace || opts.appId || opts.appSecret || opts.tenant) {
    throw new Error('--profiles selects existing profiles; do not combine it with --profile, --web-ui or bootstrap options');
  }
  // Validate the entire selection before connecting any app. Resolve once per
  // profile so unknown names never fall back to the active profile's identity.
  const runtimes = [];
  const appIds = new Set<string>();
  for (const profile of profiles) {
    const runtime = await resolveProfileRuntime({ config: opts.config, profile, allowBootstrap: false });
    if (appIds.has(runtime.cfg.accounts.app.id)) throw new Error('--profiles must use distinct Lark app IDs');
    appIds.add(runtime.cfg.accounts.app.id);
    runtimes.push(runtime);
  }
  const { appPaths, configPath } = runtimes[0]!;
  configureLogger({ logsDir: appPaths.hostLogsDir });
  await gcOldLogs();
  const supervisor = new Supervisor({
    configPath,
    rootDir: appPaths.rootDir,
    skipCheckLarkCli: opts.skipCheckLarkCli,
    plugins: createBuiltinPlugins(),
  });
  try {
    for (const runtime of runtimes) {
      await supervisor.startProfile(runtime.profile);
      console.log(`✓ profile「${runtime.profile}」已上线`);
    }
  } catch (err) {
    await supervisor.shutdown();
    throw err;
  }
  console.log('飞书前端已上线（前台运行，Ctrl-C 一起退出）');
  await parkWithShutdown(supervisor, appPaths, undefined, undefined);
}


/**
 * Classic single-profile foreground run (the pre-supervisor default). Uses the
 * Supervisor internally to host exactly one profile — no host lock (so multiple
 * classic runs coexist in separate terminals) and no web console. Fails loudly
 * if the profile can't come online.
 */
async function runClassic(opts: StartOptions): Promise<void> {
  const runtime = await resolveProfileRuntime({
    ...opts,
    allowBootstrap: true,
    prompts: terminalBootstrapPrompts,
  });
  const { cfg, configPath, appPaths } = runtime;
  configureLogger({ logsDir: appPaths.logsDir });
  await loadTelemetryAdapter({
    version: pkg.version,
    appId: cfg.accounts.app.id,
    tenant: cfg.accounts.app.tenant,
    hostname: os.hostname(),
  });
  await gcOldLogs();

  const supervisor = new Supervisor({
    configPath,
    rootDir: appPaths.rootDir,
    skipCheckLarkCli: opts.skipCheckLarkCli,
    plugins: createBuiltinPlugins(),
  });

  // Retry loop: on a profile/app runtime-lock conflict, offer to stop the
  // holder and try again (same UX as older single-profile `run`).
  for (;;) {
    try {
      await supervisor.startProfile(appPaths.profile);
      break;
    } catch (err) {
      const action = await handleRuntimeLockConflict(err, opts);
      if (action === 'retry') continue;
      if (action === 'cancel') {
        process.exit(0);
      }
      throw err; // unhandled → surfaced to the CLI top-level handler (exit 1)
    }
  }
  console.log(`✓ profile「${appPaths.profile}」已上线（前台运行，Ctrl-C 退出）`);

  await parkWithShutdown(supervisor, appPaths, undefined, undefined);
}

/**
 * Supervisor console mode: one process per machine hosting every profile, with
 * a local web console. A second `run --web-ui` / `start --web-ui` detects the
 * running control plane and prints its URL instead of launching a duplicate.
 */
async function runSupervisorConsole(opts: StartOptions): Promise<void> {
  const initialPaths = resolveAppPaths();
  const root = await loadRootConfig(opts.config ?? initialPaths.configFile);
  // An empty install must reach the web wizard without terminal prompts.
  const runtime = root || opts.appId ? await resolveProfileRuntime({
    ...opts,
    allowBootstrap: true,
    prompts: terminalBootstrapPrompts,
  }) : undefined;
  const configPath = runtime?.configPath ?? opts.config ?? initialPaths.configFile;
  const appPaths = runtime?.appPaths ?? initialPaths;
  configureLogger({ logsDir: appPaths.hostLogsDir });

  // One supervisor per machine. If one is already running, print its console
  // URL and exit instead of launching a duplicate.
  const hostLock = await acquireHostLock(appPaths.hostLockFile, () => {
    // Another supervisor holds the host lock now, and this machine has one control plane.
    log.warn('supervisor', 'host-lock-lost', { lock: appPaths.hostLockFile });
    process.emit('SIGTERM', 'SIGTERM');
  });
  if (!hostLock) {
    const sidecar = await readUiSidecar(appPaths.hostUiFile);
    console.log(
      sidecar
        ? `控制面已在运行：${sidecar.url}`
        : '控制面已在运行（另一个 supervisor 进程持有锁）。',
    );
    return;
  }

  await loadTelemetryAdapter({
    version: pkg.version,
    appId: runtime?.cfg.accounts.app.id ?? '',
    tenant: runtime?.cfg.accounts.app.tenant ?? 'feishu',
    hostname: os.hostname(),
  });
  await gcOldLogs();

  const supervisor = new Supervisor({
    configPath,
    rootDir: appPaths.rootDir,
    plugins: createBuiltinPlugins(),
    skipCheckLarkCli: opts.skipCheckLarkCli,
  });

  // Single web console (host sidecar), backed by the supervisor.
  let uiServer: UiServerHandle | undefined;
  try {
    uiServer = await startUiServer({ supervisor, version: pkg.version, rootDir: appPaths.rootDir,
      requestShutdown: () => process.emit('SIGTERM', 'SIGTERM') });
    await writeUiSidecar(appPaths.hostUiFile, uiServer, new Date().toISOString());
    console.log(`✓ 控制台：${uiServer.url}`);
  } catch (err) {
    log.warn('ui', 'server-start-failed', { err: String(err) });
  }

  // Register shutdown before starting a channel (which may wait on the network).
  const parked = parkWithShutdown(supervisor, appPaths, uiServer, hostLock);
  // An explicit --profile is a one-run override. Otherwise start the persisted
  // supervisor boot set; missing config still falls back to the active profile.
  const bootProfiles = resolveSupervisorBootProfiles({
    root,
    resolvedProfile: runtime?.profile,
    explicitProfile: opts.profile,
  });
  for (const profile of bootProfiles) {
    try {
      await supervisor.startProfile(profile);
      console.log(`✓ profile「${profile}」已上线`);
    } catch (err) {
      console.warn(
        `⚠️ profile「${profile}」启动失败：${err instanceof Error ? err.message : String(err)}`,
      );
      log.warn('supervisor', 'profile-start-failed', { profile, err: String(err) });
    }
  }

  await parked;
}

export function resolveSupervisorBootProfiles(input: {
  root?: RootConfig;
  resolvedProfile?: string;
  explicitProfile?: string;
}): string[] {
  if (input.explicitProfile) return input.resolvedProfile ? [input.resolvedProfile] : [];
  if (input.root?.autostartProfiles !== undefined) return getAutostartProfiles(input.root);
  if (input.resolvedProfile && input.root?.profiles[input.resolvedProfile]) return [input.resolvedProfile];
  if (input.root) return getAutostartProfiles(input.root);
  return input.resolvedProfile ? [input.resolvedProfile] : [];
}

/**
 * Install the one-time signal / exit handlers and park the process forever
 * (until a signal triggers shutdown). Shared by both modes; console mode passes
 * a `uiServer` + `hostLock` to also tear those down, classic mode passes
 * neither. Returns a promise that never resolves so the caller stays parked.
 */
function parkWithShutdown(
  supervisor: Supervisor,
  appPaths: AppPaths,
  uiServer: UiServerHandle | undefined,
  hostLock: { release(): Promise<void> } | undefined,
): Promise<void> {
  let shuttingDown = false;
  // Config edits apply without a restart: file watch plus SIGHUP (`config reload`).
  const stopConfigWatch = supervisor.watchConfig();
  reloadTargets.add(supervisor);
  const shutdown = async (sig: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopConfigWatch();
    reloadTargets.delete(supervisor);
    console.log(`\n收到 ${sig}，正在关闭...`);
    if (uiServer) {
      await uiServer.close().catch(() => {});
      await removeUiSidecar(appPaths.hostUiFile);
    }
    await supervisor.shutdown();
    if (hostLock) await hostLock.release().catch(() => {});
    await flushTelemetry();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('beforeExit', () => {
    void flushTelemetry();
  });
  process.on('exit', () => {
    supervisor.unregisterAllSync();
    cleanupTmpFiles(appPaths.userRegistryFile);
  });

  return new Promise<void>(() => {});
}


type RuntimeLockConflictAction = 'retry' | 'cancel' | 'unhandled';

async function handleRuntimeLockConflict(
  err: unknown,
  opts: StartOptions,
): Promise<RuntimeLockConflictAction> {
  if (!(err instanceof RuntimeLockConflictError)) return 'unhandled';
  console.error(`✗ 当前 ${err.kind === 'profile' ? 'profile' : 'app'} 已有 bridge 进程占用。`);
  if (err.meta) {
    const app = err.meta.appId ? ` app=${err.meta.appId}` : '';
    console.error(
      `  holder: profile=${err.meta.profile}${app} agent=${err.meta.agentKind} pid=${err.meta.pid} startedAt=${err.meta.startedAt}`,
    );
  } else {
    console.error(`  lock: ${err.target}`);
    return 'unhandled';
  }

  const confirmed = opts.confirmStopRuntimeLockProcess
    ? await opts.confirmStopRuntimeLockProcess(err)
    : await confirmStopRuntimeLockProcess(err);
  if (!confirmed) {
    console.log('已取消启动。');
    return 'cancel';
  }

  const result = opts.stopRuntimeLockProcess
    ? await opts.stopRuntimeLockProcess(err.meta)
    : await stopProcessEntry({ pid: err.meta.pid });
  if (result === 'killed') {
    console.log(`✓ 已强制停止 pid ${err.meta.pid}`);
  } else {
    console.log(`✓ 已停止 pid ${err.meta.pid}`);
  }
  return 'retry';
}

async function confirmStopRuntimeLockProcess(err: RuntimeLockConflictError): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      `当前 ${err.kind === 'profile' ? 'profile' : 'app'} 已有 bridge 进程占用；` +
        '非交互模式无法确认停止，请先用 `lark-channel-bridge ps` 查看并用 `lark-channel-bridge kill <bot id>` 停止后重试',
    );
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await new Promise<string>((resolve) =>
      rl.question('是否停止旧进程并重新启动? [y/N]: ', resolve),
    ))
      .trim()
      .toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  try {
    await telemetry().flush?.(timeoutMs);
  } catch {
    /* best effort during shutdown */
  }
}
