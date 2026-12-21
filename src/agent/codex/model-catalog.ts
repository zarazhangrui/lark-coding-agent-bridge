import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveWorkingDirectory } from '../../policy/workspace';
import { mergeProcessEnv, spawnProcess } from '../../platform/spawn';
import {
  DEFAULT_MODEL,
  normalizeModelSelection,
  type CatalogModel,
  type ModelCatalog,
  type ModelCatalogSnapshot,
} from '../models';

interface CatalogOptions {
  binary: string;
  cwd: string;
  codexHome?: string;
  ignoreUserConfig?: boolean;
  cacheDir: string;
  timeoutMs?: number;
}

const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function modelOption(row: Fields): CatalogModel | undefined {
  // The CLI accepts the request slug, which may differ from the catalog ID.
  const value = normalizeModelSelection('codex', text(row.model) ?? text(row.id));
  if (value === DEFAULT_MODEL || value === 'inherit' || row.hidden) return;
  const levels = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : [];
  const efforts = new Set<string>();
  for (const level of levels) {
    const effort = text(fields(level).reasoningEffort) ?? text(level);
    if (effort && effort !== 'default' && /^[\w-]+$/.test(effort)) efforts.add(effort);
  }
  const recommended = text(row.defaultReasoningEffort);
  return {
    value,
    label: text(row.displayName) ?? value,
    efforts: [...efforts],
    defaultEffort: recommended && efforts.has(recommended) ? recommended : undefined,
    isDefault: row.isDefault === true,
  };
}

// Short-lived, strictly sequential RPC session. Do not log the raw messages:
// config/read and account/read can include sensitive information.
function openServer(options: CatalogOptions, signal: AbortSignal) {
  const child = spawnProcess(options.binary, ['app-server', '--listen', 'stdio://'], {
    cwd: options.cwd,
    env: mergeProcessEnv(process.env, options.codexHome ? { CODEX_HOME: options.codexHome } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const close = () => rl.close();
  child.on('error', close);
  child.stdin!.on('error', close);
  child.stdout!.on('error', close);
  signal.addEventListener('abort', close, { once: true });

  let seq = 0;
  return {
    async request(method: string, params: Fields, optional = false): Promise<Fields> {
      const id = ++seq;
      child.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
      while (!signal.aborted) {
        const line = await lines.next();
        if (line.done) break;
        if (!line.value.trim()) continue;
        const message = fields(JSON.parse(line.value));
        if (message.id !== id || message.method) continue;
        if (optional && fields(message.error).code === -32601) return {};
        if (message.error) throw new Error(`Codex rejected ${method}`);
        if (method === 'initialize') child.stdin!.write('{"method":"initialized"}\n');
        return fields(message.result);
      }
      throw new Error('Codex discovery interrupted');
    },
    dispose() {
      signal.removeEventListener('abort', close);
      rl.close();
      child.stdin!.end();
      if (child.exitCode !== null || child.signalCode !== null) return;
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

async function listModels(server: ReturnType<typeof openServer>, modelProvider?: string) {
  const models = new Map<string, CatalogModel>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await server.request('model/list', { includeHidden: false, limit: 100, cursor, modelProvider });
    if (!Array.isArray(page.data) || (page.nextCursor != null && typeof page.nextCursor !== 'string')) {
      throw new Error('Malformed model list');
    }
    for (const raw of page.data) {
      const model = modelOption(fields(raw));
      if (model && !models.has(model.value)) models.set(model.value, model);
    }
    cursor = text(page.nextCursor);
    if (cursor && seen.has(cursor)) throw new Error('Repeated model cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  if (!models.size) throw new Error('Empty model list');
  return [...models.values()];
}

/** A catalog belongs to one profile. Only a verified matching identity may reuse a disk entry. */
export class CodexModelCatalog implements ModelCatalog {
  private readonly projects = new Map<string, CodexModelCatalog>();
  private snapshot?: ModelCatalogSnapshot;
  private key?: string;
  private nextCheck = 0;
  private pending?: Promise<ModelCatalogSnapshot>;
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;

  constructor(private readonly options: CatalogOptions) {}

  start(): void {
    if (this.timer) return;
    void this.get(true);
    this.timer = setInterval(() => void this.get(true), REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    for (const entry of this.projects.values()) entry.stop();
    this.projects.clear();
  }

  peek(cwd = this.options.cwd): ModelCatalogSnapshot | undefined {
    return cwd === this.options.cwd ? this.snapshot : this.projects.get(cwd)?.snapshot;
  }

  get(force = false, cwd = this.options.cwd): Promise<ModelCatalogSnapshot> {
    // Project configuration may override both the provider and defaults.
    // Refresh additional workspaces on demand, without a timer per directory.
    if (cwd !== this.options.cwd) {
      let project = this.projects.get(cwd);
      if (!project) {
        const oldest = this.projects.keys().next().value;
        if (this.projects.size >= 8 && oldest) {
          this.projects.get(oldest)?.stop();
          this.projects.delete(oldest);
        }
        const dir = createHash('sha256').update(cwd).digest('hex');
        const cacheDir = join(this.options.cacheDir, 'model-cache', dir);
        project = new CodexModelCatalog({ ...this.options, cwd, cacheDir });
        this.projects.set(cwd, project);
      }
      return project.get(force);
    }
    if (this.pending) return this.pending;
    if (!force && this.snapshot && Date.now() < this.nextCheck) return Promise.resolve(this.snapshot);
    this.controller = new AbortController();
    this.pending = this.refresh(this.controller).then((snapshot) => {
      this.snapshot = snapshot;
      this.nextCheck = Date.now() + (snapshot.stale ? RETRY_MS : REFRESH_MS);
      return snapshot;
    }).finally(() => {
      this.pending = undefined;
      this.controller = undefined;
    });
    return this.pending;
  }

  private async refresh(controller: AbortController): Promise<ModelCatalogSnapshot> {
    const opts = this.options;
    // --ignore-user-config is an exec-only flag. Never start an app server
    // loading the user's configuration for a profile that opted out of it.
    if (opts.ignoreUserConfig) return { models: [], stale: true };
    const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12_000);
    let server: ReturnType<typeof openServer> | undefined;
    try {
      const workspace = await resolveWorkingDirectory(opts.cwd);
      if (!workspace.ok || controller.signal.aborted) return { models: [], stale: true };
      server = openServer(opts, controller.signal);
      const init = await server.request('initialize', {
        clientInfo: { name: 'lark-channel-bridge', version: '1' },
      });
      const settings = await server.request('config/read', {
        cwd: opts.cwd, includeLayers: false, excludeOrigins: true,
      }, true);
      const auth = await server.request('account/read', { refreshToken: false }, true);
      const config = fields(settings.config);
      const account = fields(auth.account);
      const provider = text(config.model_provider);
      // A signed-out server, an anonymous API key or an older server can
      // still list models, but none provides a reusable account identity.
      const user = text(auth.userId) ?? text(account.email);
      let key: string | undefined;
      if (settings.config && text(account.type) && user) {
        key = createHash('sha256').update(JSON.stringify([
          opts.binary, opts.cwd, init.codexHome ?? opts.codexHome, provider,
          account.type, user, account.planType,
          fields(auth.workspaceRouting).chatgptAccountId ?? account.workspaceName,
        ])).digest('hex');
      }
      // Invalidate before model/list so a failed page cannot revive the
      // previous account, even for callers using peek() during the refresh.
      if (!key || key !== this.key) this.snapshot = undefined;
      this.key = key;

      const models = await listModels(server, provider);
      const defaultModel = text(config.model) ?? models.find((m) => m.isDefault)?.value;
      const selected = models.find((m) => m.value === defaultModel);
      const defaultEffort = text(config.model_reasoning_effort) ?? selected?.defaultEffort;
      const snapshot = { models, defaultModel, defaultEffort, updatedAt: Date.now() };
      if (key) await this.save(key, snapshot).catch(() => undefined); // read-only cache directory
      return snapshot;
    } catch {
      const fallback = this.key ? this.snapshot ?? await this.load(this.key) : undefined;
      return { models: [], ...fallback, stale: true };
    } finally {
      clearTimeout(timeout);
      server?.dispose();
    }
  }

  private get cachePath() {
    return join(this.options.cacheDir, 'codex-models.json');
  }

  private async save(key: string, snapshot: ModelCatalogSnapshot) {
    await mkdir(this.options.cacheDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.cachePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ key, snapshot }), { mode: 0o600 });
      await rename(tmp, this.cachePath);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  private async load(key: string): Promise<ModelCatalogSnapshot | undefined> {
    try {
      const entry = JSON.parse(await readFile(this.cachePath, 'utf8'));
      const snapshot: ModelCatalogSnapshot = entry.snapshot;
      if (key !== entry.key || !Array.isArray(snapshot.models) || !snapshot.models.length) return;
      if (!snapshot.models.every((m) =>
        text(m.value) && text(m.label) && Array.isArray(m.efforts) && m.efforts.every(text)
        && (m.defaultEffort === undefined || m.efforts.includes(m.defaultEffort)))) return;
      return {
        models: snapshot.models,
        defaultModel: text(snapshot.defaultModel),
        defaultEffort: text(snapshot.defaultEffort),
        updatedAt: snapshot.updatedAt,
      };
    } catch {
      return undefined;
    }
  }
}
