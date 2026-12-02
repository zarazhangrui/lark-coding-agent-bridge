import { randomUUID } from 'node:crypto';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { log } from '../core/logger';
import type { ExecSandboxSettings } from '../platform/exec-sandbox';
import type { SignalCell } from '../platform/signal-cell';
import { spawnProcess } from '../platform/spawn';
import { agentLaunchCommand, spawnWithDeadline, type RunConfinement } from './deadline';

/**
 * Runs an agent under bin/run-host.mjs instead of as a bridge child. The host
 * keeps the agent's stdio open while no bridge is attached and journals it,
 * so the next bridge process can attach and replay the run from the start.
 */
export interface RunHostBinding {
  /** Stable for one conversation turn; a retry reuses it for its new process. */
  key: string;
  /** Attach to the process already running under this key instead of starting one. */
  attach?: boolean;
}

export type RunHostState = 'running' | 'exited' | 'missing';

function hostScript(): string {
  if (import.meta.url.endsWith('.ts')) return fileURLToPath(new URL('../../bin/run-host.mjs', import.meta.url));
  const bundled = fileURLToPath(new URL('./bin/run-host.mjs', import.meta.url));
  return existsSync(bundled) ? bundled : fileURLToPath(new URL('../bin/run-host.mjs', import.meta.url));
}
const KEY_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const CONNECT_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_SOCKET_PATH = 100;
/** `sun_path` holds 104 bytes on macOS and 108 on Linux, terminator included. */
const SOCKET_PATH_LIMIT = process.platform === 'darwin' ? 103 : 107;

export function runHostsSupported(): boolean {
  return process.platform !== 'win32';
}

export function newRunHostKey(): string {
  return randomUUID();
}

/** Unix socket paths are short (104 bytes on macOS), so hosts live under the temp directory rather than the profile. */
function runHostRoot(): string {
  const configured = process.env.LARK_RUN_HOST_DIR?.trim();
  if (configured) return configured;
  const name = `lark-run-host-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  const root = join(tmpdir(), name);
  return join(root, randomUUID(), 'sock').length <= MAX_SOCKET_PATH ? root : join('/tmp', name);
}

function hostDir(key: string): string {
  if (!KEY_PATTERN.test(key)) throw new Error(`invalid run host key: ${key}`);
  const dir = join(runHostRoot(), key);
  const socketPath = join(dir, 'sock');
  // Past the limit the kernel binds a truncated path instead of failing, which
  // leaves a socket nobody can find and a bridge that cannot reattach.
  if (socketPath.length > SOCKET_PATH_LIMIT) {
    throw new Error(`run host socket path exceeds ${SOCKET_PATH_LIMIT} bytes: ${socketPath}`);
  }
  return dir;
}

/** Whether the process that recorded itself in this host directory still runs. */
function hostProcessAlive(dir: string): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8')) as { pid?: unknown }).pid;
  } catch {
    // No host ever recorded itself here, or its records are already gone.
    return false;
  }
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  // An orphan that nobody has reaped yet has exited all the same.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(') ') + 2] !== 'Z';
  } catch {
    return true;
  }
}

/** Running: a host answers on its socket. Exited: the agent finished and its output is complete. */
export async function probeRunHost(key: string): Promise<RunHostState> {
  const dir = hostDir(key);
  if (existsSync(join(dir, 'exit.json'))) return 'exited';
  if (!existsSync(join(dir, 'spec.json'))) return 'missing';
  // A bound unix socket outlives the process that bound it: connects still
  // complete against the leftover file, so answering starts with a live host.
  if (!hostProcessAlive(dir)) return 'missing';
  const reachable = await new Promise<boolean>((resolve) => {
    const socket = connect(join(dir, 'sock'));
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, PROBE_TIMEOUT_MS);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
  if (reachable) return 'running';
  // The host may have exited between the two checks.
  return existsSync(join(dir, 'exit.json')) ? 'exited' : 'missing';
}

/**
 * A directory for the files an agent under this host is started with and may read while it runs. It is removed
 * with the host, so a bridge process that ends a run it did not start leaves none of them behind.
 */
export function runHostFilesDir(key: string): string {
  const dir = filesDir(key);
  ensurePrivateRoot();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// Not a key, so listings of hosts pass it over.
function filesDir(key: string): string {
  return `${hostDir(key)}.files`;
}

export function removeRunHost(key: string): void {
  try {
    rmSync(hostDir(key), { recursive: true, force: true });
    rmSync(filesDir(key), { recursive: true, force: true });
  } catch (error) {
    log.warn('run-host', 'remove-failed', { key, err: String(error) });
  }
}

/** Removes hosts of other or earlier bridge processes that nobody can attach to any more. */
export async function sweepRunHosts(maxAgeMs: number, keep: ReadonlySet<string> = new Set()): Promise<void> {
  let entries: string[];
  try { entries = readdirSync(runHostRoot()); } catch { return; }
  for (const key of entries) {
    if (!KEY_PATTERN.test(key) || keep.has(key)) continue;
    try {
      if (Date.now() - statSync(hostDir(key)).mtimeMs < maxAgeMs) continue;
      if (await probeRunHost(key) !== 'running') removeRunHost(key);
    } catch { /* raced with another sweeper */ }
  }
}

/**
 * Ends the agent of a host nobody will reattach to, then removes its journals. Resolves false, keeping the journals,
 * when the agent may still be running: it did not exit when killed, or its host died without recording its exit.
 */
export async function terminateRunHost(key: string, graceMs = 5_000): Promise<boolean> {
  if (await probeRunHost(key) === 'running') {
    const proc = attachHostedProcess(key);
    proc.on('error', () => {});
    proc.stdout.resume();
    proc.stderr.resume();
    const exited = once(proc, 'exit').then(() => true);
    const within = (ms: number) => Promise.race([exited, new Promise<boolean>(resolve => setTimeout(resolve, ms, false).unref())]);
    proc.kill('SIGTERM');
    if (!await within(graceMs)) {
      proc.kill('SIGKILL');
      if (!await within(graceMs)) await proc.detach();
    }
    log.info('run-host', 'terminated', { key });
  }
  const dir = hostDir(key);
  if (!existsSync(join(dir, 'exit.json')) && agentAlive(dir)) {
    log.warn('run-host', 'termination-uncertain', { key });
    return false;
  }
  removeRunHost(key);
  return true;
}

/** Whether the agent a host started still runs. It is not the host's to end once the host was killed, and outlives it. */
function agentAlive(dir: string): boolean {
  let childPid: unknown;
  try {
    childPid = (JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8')) as { childPid?: unknown }).childPid;
  } catch {
    // No host ever started an agent here, or its records are already gone.
    return false;
  }
  if (typeof childPid !== 'number' || childPid <= 0) return false;
  try {
    process.kill(childPid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  // An orphan that nobody has reaped yet has exited all the same.
  try {
    const stat = readFileSync(`/proc/${childPid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(') ') + 2] !== 'Z';
  } catch {
    return true;
  }
}

/** Live hosted agents started with `tag`, including those no bridge has reattached yet. */
export async function liveRunHosts(tag: string): Promise<number> {
  let entries: string[];
  try { entries = readdirSync(runHostRoot()); } catch { return 0; }
  let live = 0;
  for (const key of entries) {
    if (!KEY_PATTERN.test(key)) continue;
    try {
      const spec = JSON.parse(readFileSync(join(hostDir(key), 'spec.json'), 'utf8')) as { tag?: unknown };
      if (spec.tag === tag && await probeRunHost(key) === 'running') live++;
    } catch { /* not a host, or removed meanwhile */ }
  }
  return live;
}

/** Lines the bridge has written to the hosted agent's stdin, oldest first. */
export function readRunHostInput(key: string): string[] {
  try {
    return readFileSync(join(hostDir(key), 'stdin'), 'utf8').split('\n').filter(line => line.trim());
  } catch {
    return [];
  }
}

/** The adapter that started the agent under this host, if recorded. */
export function runHostAgent(key: string): string | undefined {
  try {
    const agent = (JSON.parse(readFileSync(join(hostDir(key), 'spec.json'), 'utf8')) as { agent?: unknown }).agent;
    return typeof agent === 'string' ? agent : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Spawns the agent the usual way, or under a run host when the run is bound
 * to one. The result exposes the ChildProcess surface the adapters use.
 */
export function spawnAgentProcess(command: string, args: string[], options: SpawnOptions & { cwd?: string }, run: {
  agent: string;
  deadlineAt?: number;
  host?: RunHostBinding;
  /** Groups hosts that share a resource, see liveRunHosts. */
  tag?: string;
  /** Landlock allowlist for this run; hosted runs bake it into the spec. */
  execSandbox?: ExecSandboxSettings;
  /** The cell this run's signals stay in; hosted runs bake it into the spec. */
  signalCell?: SignalCell;
}): ChildProcess {
  const confinement: RunConfinement = { execSandbox: run.execSandbox, agent: run.agent, signalCell: run.signalCell };
  if (!run.host || !runHostsSupported()) {
    return spawnWithDeadline(command, args, options, run.deadlineAt, confinement);
  }
  if (run.host.attach) {
    const agent = runHostAgent(run.host.key);
    if (agent !== run.agent) throw new Error(`run host ${run.host.key} belongs to ${agent ?? 'an unknown agent'}, not ${run.agent}`);
    return attachHostedProcess(run.host.key) as unknown as ChildProcess;
  }
  // The host process itself stays outside the sandbox and the cell; the agent it starts is in both.
  const target = agentLaunchCommand(command, args, { cwd: options.cwd, env: options.env, deadlineAt: run.deadlineAt, confinement });
  return startHostedProcess({ key: run.host.key, command: target.command, args: target.args, cwd: options.cwd, env: options.env,
    agent: run.agent, tag: run.tag }) as unknown as ChildProcess;
}

/** The run host behind a process returned by spawnAgentProcess, if any. */
export function hostedProcessOf(child: unknown): HostedProcess | undefined {
  return child instanceof HostedProcess ? child : undefined;
}

function startHostedProcess(input: {
  key: string;
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  agent: string;
  tag?: string;
}): HostedProcess {
  const dir = hostDir(input.key);
  ensurePrivateRoot();
  // A retry reuses the key; its previous process has already exited.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ command: input.command, args: [...input.args], agent: input.agent,
    ...(input.tag ? { tag: input.tag } : {}), createdAt: Date.now() }), { mode: 0o600 });
  const hostLog = openSync(join(dir, 'host.log'), 'a', 0o600);
  let host: ChildProcess;
  try {
    host = spawnProcess(process.execPath, [hostScript(), dir], {
      cwd: input.cwd, env: input.env, detached: true, stdio: ['ignore', 'ignore', hostLog],
    });
  } finally {
    closeSync(hostLog);
  }
  host.unref();
  return new HostedProcess(input.key, dir, host);
}

/** Agents read and write through the root, so it must belong to this user alone. */
function ensurePrivateRoot(): void {
  const root = runHostRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = statSync(root);
  if ((typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
    throw new Error(`run host directory ${root} must be private to the current user`);
  }
}

function attachHostedProcess(key: string): HostedProcess {
  return new HostedProcess(key, hostDir(key));
}

interface HostExit { code: number | null; signal: NodeJS.Signals | null; error?: string }

/** The bridge side of one run host: ChildProcess-shaped, backed by the host's socket and journals. */
class HostedProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private socket: Socket | undefined;
  private queued: Buffer[] = [];
  /** Bytes of the agent's output passed on so far; the host's journals hold whatever lies beyond them. */
  private readonly passed = { stdout: 0, stderr: 0 };
  private ended = false;
  private detachedFromHost = false;
  private detachPromise?: Promise<void>;
  private readonly connectBy = Date.now() + CONNECT_TIMEOUT_MS;

  constructor(readonly key: string, private readonly dir: string, private readonly host?: ChildProcess) {
    super();
    this.pid = host?.pid ?? readHostPid(dir);
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => { this.send('i', chunk); callback(); },
      final: (callback) => { this.send('c'); callback(); },
    });
    host?.once('error', (error) => this.finish({ code: null, signal: null, error: `run host failed to start: ${error.message}` }));
    this.connect();
  }

  /** True after detach(): the agent keeps running under its host. */
  get detached(): boolean {
    return this.detachedFromHost;
  }

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.ended) return false;
    this.send('k', Buffer.from(String(signal)));
    return true;
  }

  /** Half-close after queued input. The host reads it into the journal before closing its end. */
  detach(): Promise<void> {
    if (this.detachPromise) return this.detachPromise;
    if (this.ended) return Promise.resolve();
    this.detachedFromHost = true;
    const timeout = setTimeout(() => {
      this.socket?.destroy();
      this.finish({ code: null, signal: 'SIGTERM', error: 'Run host detach timed out; input delivery is unknown' });
    }, CONNECT_TIMEOUT_MS).unref();
    this.detachPromise = once(this, 'exit').then(() => undefined).finally(() => clearTimeout(timeout));
    // A new host may still be starting. In that case connect() flushes the queue before sending FIN.
    this.socket?.end();
    return this.detachPromise;
  }

  private send(type: string, payload: Buffer = Buffer.alloc(0)): void {
    if (this.ended || this.detachedFromHost) return;
    const message = frame(type, payload);
    if (this.socket) this.socket.write(message);
    else this.queued.push(message);
  }

  private connect(): void {
    if (this.ended) return;
    const socket = connect(join(this.dir, 'sock'));
    let connected = false;
    let pending: Buffer = Buffer.alloc(0);
    socket.once('connect', () => {
      connected = true;
      if (this.ended) { socket.destroy(); return; }
      this.socket = socket;
      socket.write(frame('a', Buffer.from(JSON.stringify({ o: 0, e: 0 }))));
      for (const message of this.queued) socket.write(message);
      this.queued = [];
      if (this.detachedFromHost) socket.end();
    });
    socket.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1);
        if (pending.length < 5 + length) break;
        this.receive(pending.toString('latin1', 0, 1), pending.subarray(5, 5 + length));
        pending = pending.subarray(5 + length);
      }
    });
    socket.on('error', () => {});
    socket.on('close', (hadError) => {
      if (this.ended) return;
      if (connected && this.detachedFromHost && !hadError) {
        log.info('run-host', 'detached', { key: this.key, pid: this.pid ?? null });
        this.finish({ code: null, signal: 'SIGTERM' });
        return;
      }
      if (connected) {
        // A host that recorded its agent's exit leaves two seconds later, whether or not this side has read what it
        // sent: the connection then closes in the middle of the output, and the journals have the rest. A host that
        // closed without that record died.
        const exit = this.readExit();
        if (exit) {
          const read = this.readJournals();
          if (read) log.warn('run-host', 'output-read-from-journal', { key: this.key, bytes: read });
        }
        this.finish(exit ?? { code: null, signal: 'SIGKILL', error: 'run host connection lost' });
        return;
      }
      if (existsSync(join(this.dir, 'exit.json'))) { this.replayFinishedHost(); return; }
      const hostStarting = this.host && this.host.exitCode === null && this.host.signalCode === null;
      if (hostStarting && Date.now() < this.connectBy) { setTimeout(() => this.connect(), 25); return; }
      this.finish({ code: null, signal: 'SIGKILL', error: `run host is not running${hostLogTail(this.dir)}` });
    });
  }

  private receive(type: string, payload: Buffer): void {
    if (this.ended) return;
    if (type === 'o') { this.passed.stdout += payload.length; this.stdout.write(payload); }
    else if (type === 'e') { this.passed.stderr += payload.length; this.stderr.write(payload); }
    else if (type === 'x') this.finish(JSON.parse(payload.toString('utf8')) as HostExit);
    // The previous bridge process ended the agent's input; later input cannot be delivered.
    else if (type === 'r' && (JSON.parse(payload.toString('utf8')) as { stdinClosed?: boolean }).stdinClosed) this.stdin.destroy();
  }

  /** The agent finished while no bridge was attached; its journals hold the whole run. */
  private replayFinishedHost(): void {
    this.readJournals();
    this.finish(this.readExit() ?? { code: null, signal: 'SIGKILL', error: 'run host exit record unreadable' });
  }

  /** Passes on the output the journals hold beyond what the connection delivered, and returns how many bytes that was. */
  private readJournals(): number {
    let total = 0;
    for (const name of ['stdout', 'stderr'] as const) {
      let journal: number | undefined;
      try {
        journal = openSync(join(this.dir, name), 'r');
        for (;;) {
          const chunk = Buffer.allocUnsafe(1 << 20);
          const read = readSync(journal, chunk, 0, chunk.length, this.passed[name]);
          if (read <= 0) break;
          this.passed[name] += read;
          total += read;
          this[name].write(chunk.subarray(0, read));
        }
      } catch { /* no journal, or it went with the run */ }
      finally { if (journal !== undefined) closeSync(journal); }
    }
    return total;
  }

  private readExit(): HostExit | undefined {
    try { return JSON.parse(readFileSync(join(this.dir, 'exit.json'), 'utf8')) as HostExit; } catch { return undefined; }
  }

  private finish(exit: HostExit): void {
    if (this.ended) return;
    this.ended = true;
    this.queued = [];
    this.socket?.end();
    this.exitCode = exit.code;
    this.signalCode = exit.signal;
    if (exit.error) this.emit('error', new Error(exit.error));
    this.stdin.destroy();
    // Like a real child, `close` follows once the output has been read to the end.
    const drained = Promise.all([once(this.stdout, 'end'), once(this.stderr, 'end')]);
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', exit.code, exit.signal);
    void drained.then(() => this.emit('close', exit.code, exit.signal), () => {});
  }
}

function frame(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function hostLogTail(dir: string): string {
  try {
    const tail = readFileSync(join(dir, 'host.log'), 'utf8').trim().slice(-500);
    return tail ? `: ${tail}` : '';
  } catch {
    return '';
  }
}

function readHostPid(dir: string): number | undefined {
  try {
    const pid = (JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8')) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : undefined;
  } catch {
    return undefined;
  }
}
