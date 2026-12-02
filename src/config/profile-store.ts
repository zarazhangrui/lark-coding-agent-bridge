import { isAgentKind } from '../agent/backend-spec';
import { documentToRoot, parseDocument, rootToDocument, formatDocument, resolveChannels, type ConfigDocument } from './document';
import { diffValues, editToml } from './toml-edit';
import { chmod, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { withFileLock } from '../platform/file-lock';
import { resolveAppPaths } from './app-paths';
import {
  normalizeProfileConfig,
  type AgentKind,
  type ProfileConfig,
  type RootConfig,
} from './profile-schema';
import type { AppConfig } from './schema';
import { normalizeModelServices } from '../model-service/config';
import { configRevision } from './revision';

export { configRevision } from './revision';

interface DocumentSnapshot { text: string; document: ConfigDocument; root: RootConfig; revision: string }
const documents = new WeakMap<RootConfig, DocumentSnapshot>();
export const configDocument = (root: RootConfig) => documents.get(root);
/** Strict parse of one config text; the result carries its document snapshot for {@link saveRootConfig}. */
export function parseRootConfig(text: string, path: string): RootConfig {
  const document = parseDocument(text);
  const root = withBridgeRoot(normalizeRootConfig(documentToRoot(document)), dirname(path));
  documents.set(root, { text, document, root: structuredClone(root), revision: configRevision(text) });
  return root;
}

/** Independent copy that keeps the document snapshot association. */
export function cloneRootConfig(root: RootConfig): RootConfig {
  const copy = structuredClone(root);
  const snapshot = documents.get(root);
  if (snapshot) documents.set(copy, snapshot);
  return copy;
}

/**
 * Strict read: any syntax or validation error throws. Writers and startup use
 * this; running readers use {@link ../config-source} which keeps the last good
 * config when an edit is invalid.
 */
export async function loadRootConfig(path: string): Promise<RootConfig | undefined> {
  try {
    return parseRootConfig(await readFile(path, 'utf8'), path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function loadLarkNetworkConfig(path: string, profile?: string) {
  const root = await loadRootConfig(path);
  return root ? resolveChannels(configDocument(root)!.document, profile).lark.network : undefined;
}

/** Anchor bridge-wide state defaults to the loaded config's directory. */
function withBridgeRoot(root: RootConfig, bridgeRoot: string): RootConfig {
  for (const profile of Object.values(root.profiles)) profile.state = { ...root.agentState, bridgeRoot };
  return root;
}

export function normalizeRootConfig(root: RootConfig): RootConfig {
  const profiles: RootConfig['profiles'] = {};
  for (const [name, profile] of Object.entries(root.profiles)) {
    profiles[name] = normalizeProfileConfig(profile);
  }
  return {
    schemaVersion: 2,
    activeProfile: root.activeProfile,
    ...(root.autostartProfiles !== undefined
      ? { autostartProfiles: uniqueSortedStrings(root.autostartProfiles).filter(name => Boolean(profiles[name])) }
      : {}),
    preferences: {},
    ...(root.monitorConfigFile !== undefined ? { monitorConfigFile: root.monitorConfigFile } : {}),
    ...(root.modelServices ? { modelServices: normalizeModelServices(root.modelServices) } : {}),
    // Already normalized by documentToRoot; dropping it here would silently
    // disable the gate and lose the table on the next save.
    ...(root.modelGate ? { modelGate: structuredClone(root.modelGate) } : {}),
    ...(root.agentState ? { agentState: root.agentState } : {}),
    ...(root.workflow ? { workflow: root.workflow } : {}),
    // Raw global launch layers; dropping them would lose [agents.*] on a fallback save.
    ...(root.agentLaunches ? { agentLaunches: root.agentLaunches } : {}),
    ...(root.secrets ? { secrets: root.secrets } : {}),
    profiles,
  };
}

export async function saveRootConfig(root: RootConfig, path: string, resetPaths: string[][] = []): Promise<void> {
  let snapshot = documents.get(root);
  if (!snapshot) {
    const current = await loadRootConfig(path);
    snapshot = current ? documents.get(current) : undefined;
  }
  let text = snapshot?.text ?? formatDocument(rootToDocument(normalizeRootConfig(root)));
  if (snapshot) {
    if (await readFile(path, 'utf8') !== snapshot.text) throw new Error('配置文件已改变，请重新读取后保存');
    for (const change of diffValues(rootToDocument(snapshot.root), rootToDocument(root))) {
      text = editToml(text, change.path, change.value);
    }
  }
  for (const path of resetPaths) text = editToml(text, path, undefined);
  const document = parseDocument(text);
  const resolved = withBridgeRoot(normalizeRootConfig(documentToRoot(document)), dirname(path));
  if (text !== snapshot?.text) {
    if (snapshot && await readFile(path, 'utf8') !== snapshot.text) throw new Error('配置文件已改变，请重新读取后保存');
    await writeFileAtomic(path, text, { mode: 0o600 });
  }
  for (const key of Object.keys(root)) delete (root as unknown as Record<string, unknown>)[key];
  Object.assign(root, resolved);
  documents.set(root, { text, document, root: structuredClone(root), revision: configRevision(text) });
}

/** Export a standalone TOML document with this profile's effective settings. */
export function formatRootConfig(root: RootConfig): string {
  return formatDocument(rootToDocument(root));
}

export async function withConfigFileLock<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const lockTarget = `${configPath}.lock`;
  await mkdir(dirname(lockTarget), { recursive: true });
  await writeFile(lockTarget, '', { flag: 'a', mode: 0o600 });
  await chmod(lockTarget, 0o600).catch(() => {});
  return withFileLock(lockTarget, fn, { retries: 10, minTimeout: 10, maxTimeout: 100 });
}

export async function readActiveProfile(rootDir?: string): Promise<string | undefined> {
  // The sidecar is the runtime source of truth; config.toml.activeProfile is
  // the serialized mirror used when importing or rebuilding a config.
  const activeProfileFile = join(
    rootDir ?? process.env.LARK_CHANNEL_HOME ?? resolveAppPaths().rootDir,
    'active-profile',
  );
  try {
    const text = await readFile(activeProfileFile, 'utf8');
    const profile = text.trim();
    return profile || undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeActiveProfile(rootDir: string, profile: string): Promise<void> {
  const activeProfileFile = join(rootDir, 'active-profile');
  await writeFileAtomic(activeProfileFile, `${profile}\n`, { mode: 0o600 });
}

/** Supervisor boot set. Without `autostart_profiles`, only the active profile starts. */
export function getAutostartProfiles(root: Pick<RootConfig, 'activeProfile' | 'autostartProfiles' | 'profiles'>): string[] {
  const configured = root.autostartProfiles ?? (root.activeProfile ? [root.activeProfile] : []);
  return uniqueSortedStrings(configured).filter(name => Boolean(root.profiles[name]));
}

export function runtimeProfileConfig(root: RootConfig, profile: string): AppConfig & ProfileConfig {
  const cfg = root.profiles[profile];
  if (!cfg) {
    throw new Error(`profile not found: ${profile}`);
  }
  return {
    ...cfg,
    ...(cfg.secrets ?? root.secrets ? { secrets: cfg.secrets ?? root.secrets } : {}),
  };
}

export function createRootConfig(profile: string, cfg: ProfileConfig, secrets = cfg.secrets): RootConfig {
  return {
    schemaVersion: 2,
    activeProfile: profile,
    preferences: {},
    ...(secrets ? { secrets } : {}),
    profiles: {
      [profile]: {
        ...cfg,
        secrets: undefined,
      },
    },
  };
}

function uniqueSortedStrings(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0))]
    .sort();
}

export interface RemoveProfileOptions {
  purge?: boolean;
  now?: () => Date;
}

export interface RemoveProfileResult {
  root: RootConfig;
  archivedTo?: string;
  purged?: boolean;
  restore?: () => Promise<void>;
  cleanup?: () => Promise<void>;
}

export async function removeProfile(
  root: RootConfig,
  profile: string,
  rootDir: string,
  opts: RemoveProfileOptions = {},
): Promise<RemoveProfileResult> {
  if (!root.profiles[profile]) throw new Error(`profile not found: ${profile}`);
  const next: RootConfig = {
    ...root,
    profiles: { ...root.profiles },
  };
  delete next.profiles[profile];
  if (root.activeProfile === profile) {
    next.activeProfile = Object.keys(next.profiles).sort((a, b) => a.localeCompare(b))[0] ?? '';
  }
  if (root.autostartProfiles !== undefined) {
    next.autostartProfiles = root.autostartProfiles.filter(name => name !== profile);
  }
  const profileDir = resolveAppPaths({ rootDir, profile }).profileDir;
  if (opts.purge) {
    if (!(await pathExists(profileDir))) return { root: next, purged: true };
    const trashDir = join(rootDir, '.trash');
    await mkdir(trashDir, { recursive: true });
    const stagedTo = await nextArchivePath(trashDir, profile, opts.now?.() ?? new Date());
    await rename(profileDir, stagedTo);
    return {
      root: next,
      archivedTo: stagedTo,
      purged: true,
      restore: async () => {
        await rename(stagedTo, profileDir);
      },
      cleanup: async () => {
        await rm(stagedTo, { recursive: true, force: true });
        await rmdir(trashDir).catch(() => {});
      },
    };
  }

  const trashDir = join(rootDir, '.trash');
  await mkdir(trashDir, { recursive: true });
  const archivedTo = await nextArchivePath(trashDir, profile, opts.now?.() ?? new Date());
  await rename(profileDir, archivedTo);
  return {
    root: next,
    archivedTo,
    restore: async () => {
      await rename(archivedTo, profileDir);
    },
  };
}

async function nextArchivePath(trashDir: string, profile: string, now: Date): Promise<string> {
  const base = join(trashDir, `${profile}-${archiveTimestamp(now)}`);
  for (let suffix = 0; ; suffix++) {
    const candidate = suffix === 0 ? base : `${base}-${suffix}`;
    if (!(await pathExists(candidate))) return candidate;
  }
}

function archiveTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function agentKindFromString(value: string | undefined): AgentKind | undefined {
  if (isAgentKind(value)) return value;
  if (value === undefined) return undefined;
  throw new Error(`unsupported agent: ${value}`);
}
