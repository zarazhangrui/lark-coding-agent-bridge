import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexModelCatalog } from '../../src/agent/codex/model-catalog';

// Using node as the binary lets us exercise the actual stdio transport on
// Windows as well as Unix: "node app-server --listen stdio://" runs this file.
const server = `
const fs = require('node:fs');
const opts = JSON.parse(fs.readFileSync('options.json'));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const { method, id, params } = JSON.parse(line);
  fs.appendFileSync('requests', JSON.stringify({ method, params }) + '\\n');
  const reply = result => console.log(JSON.stringify({ id, result }));
  if (opts.offline) return process.exit(1);
  if (method === 'initialize') return reply({ codexHome: process.env.CODEX_HOME });
  if (method === 'initialized') return;
  if (opts.legacy && method !== 'model/list') return console.log(JSON.stringify({id,error:{code:-32601}}));
  if (method === 'account/read') return reply({
    account: 'account' in opts ? opts.account : { type: 'chatgpt', email: opts.email || 'a@example.org' },
    userId: opts.userId,
  });
  if (method === 'config/read') return reply({ config: {
    model_provider: opts.provider || 'example', model: 'beta', model_reasoning_effort: opts.effort || 'new-level',
    ignored_value: 'not-for-caching'
  }});
  if (method !== 'model/list' || opts.hang) return;
  console.log(JSON.stringify({ method: 'notification' }));
  if (!params.cursor) return reply({data: [
    {id:'hidden', hidden:true},
    {id:'default'}, {id:'inherit'}, {model:'--flag'}, {id:'bad name'},
    {id:'first', model:'alpha', isDefault:true, supportedReasoningEfforts:[]}
  ], nextCursor:'second'});
  if (opts.fail) return console.log(JSON.stringify({id,error:{code:-1,message:'error'}}));
  reply({data: [
    {id:'alpha'},
    {id:'second', model:'beta', displayName:'Beta', defaultReasoningEffort:'low',
     supportedReasoningEfforts:[{reasoningEffort:'low'}, {reasoningEffort:'new-level'}]}
  ], nextCursor:opts.repeat ? 'second' : null});
});
`;

describe('Codex model discovery', () => {
  let dir: string;
  let catalog: CodexModelCatalog;
  const settings = (opts: object) => writeFile(join(dir, 'options.json'), JSON.stringify(opts));
  const options = () => ({
    binary: process.execPath, cwd: dir, codexHome: join(dir, 'home'), cacheDir: join(dir, 'cache'),
  });
  const requests = async () => (await readFile(join(dir, 'requests'), 'utf8')).trim()
    .split('\n').map((line) => JSON.parse(line));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bridge-models-'));
    await writeFile(join(dir, 'app-server'), server);
    await settings({});
    catalog = new CodexModelCatalog(options());
  });

  afterEach(async () => {
    catalog.stop();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('coalesces discovery and uses provider, pagination, request slugs and per-model efforts', async () => {
    catalog.start();
    const [a, b] = await Promise.all([catalog.get(), catalog.get(true)]);
    expect(a).toBe(b);
    expect(catalog.peek()).toBe(a);
    expect(a).toMatchObject({
      defaultModel: 'beta', defaultEffort: 'new-level',
      models: [
        { value: 'alpha', label: 'alpha', efforts: [], isDefault: true },
        { value: 'beta', label: 'Beta', efforts: ['low', 'new-level'], defaultEffort: 'low' },
      ],
    });
    expect(await catalog.get()).toBe(a);
    expect(await requests()).toMatchObject([
      { method: 'initialize' }, { method: 'initialized' },
      { method: 'config/read', params: { cwd: dir } },
      { method: 'account/read', params: { refreshToken: false } },
      { method: 'model/list', params: { modelProvider: 'example', includeHidden: false } },
      { method: 'model/list', params: { cursor: 'second', modelProvider: 'example' } },
    ]);
    const data = await readFile(join(dir, 'cache', 'codex-models.json'), 'utf8');
    expect(data).not.toMatch(/a@example|not-for-caching|hidden/);
  });

  it('keeps the last complete snapshot on failure, even after a restart, and recovers', async () => {
    const first = await catalog.get();
    await settings({ offline: true });
    expect(await catalog.get(true)).toEqual({ ...first, stale: true });
    await settings({ fail: true });
    expect(await catalog.get(true)).toEqual({ ...first, stale: true });
    catalog = new CodexModelCatalog(options());
    await settings({ repeat: true });
    expect(await catalog.get()).toEqual({ ...first, stale: true });
    await settings({});
    expect((await catalog.get(true)).stale).toBeFalsy();
  });

  it('keeps model/list usable on older servers without persisting an unverified identity', async () => {
    await settings({ legacy: true });
    expect(await catalog.get()).toMatchObject({ defaultModel: 'alpha' });
    await expect(readFile(join(dir, 'cache', 'codex-models.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([null, { type: 'apiKey' }, { type: 'chatgpt', email: ' ' }])(
    'never persists or restores models without a stable identity (%j)', async (account) => {
      await settings({ account });
      expect((await catalog.get()).models).toHaveLength(2);
      await expect(readFile(join(dir, 'cache', 'codex-models.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await settings({ account, fail: true });
      expect(await catalog.get(true)).toEqual({ models: [], stale: true });
      expect(await new CodexModelCatalog(options()).get()).toEqual({ models: [], stale: true });
    },
  );

  it('discards memory on logout even with a leftover user ID, then recognizes a returning account', async () => {
    const first = await catalog.get();
    await settings({ account: null, userId: 'a@example.org', fail: true });
    expect(await catalog.get(true)).toEqual({ models: [], stale: true });
    await settings({ offline: true });
    expect(await catalog.get(true)).toEqual({ models: [], stale: true });
    await settings({ fail: true });
    expect(await catalog.get(true)).toEqual({ ...first, stale: true });
  });

  it('never reuses another account, provider or Codex home on a failed refresh', async () => {
    expect((await catalog.get()).models).toHaveLength(2);
    for (const changed of [{ email: 'other@example.org' }, { provider: 'other' }]) {
      await settings({ fail: true, ...changed });
      expect(await catalog.get(true)).toEqual({ models: [], stale: true });
    }
    await settings({ fail: true });
    catalog = new CodexModelCatalog({ ...options(), codexHome: join(dir, 'other') });
    expect(await catalog.get()).toEqual({ models: [], stale: true });
  });

  it('keeps project providers, defaults and failed refreshes separate', async () => {
    const cwd = join(dir, 'project');
    await mkdir(cwd);
    await writeFile(join(cwd, 'app-server'), server);
    const config = join(cwd, 'options.json');
    await writeFile(config, JSON.stringify({ provider: 'project', effort: 'low' }));
    const base = await catalog.get();
    expect(catalog.peek(cwd)).toBeUndefined();
    const custom = await catalog.get(false, cwd);
    expect(custom.defaultEffort).toBe('low');
    expect(catalog.peek(cwd)).toBe(custom);
    expect(await readFile(join(cwd, 'requests'), 'utf8')).toContain('"modelProvider":"project"');
    await writeFile(config, JSON.stringify({ provider: 'project', fail: true }));
    expect(await catalog.get(true, cwd)).toEqual({ ...custom, stale: true });
    expect(catalog.peek()).toBe(base);
    expect(base.defaultEffort).toBe('new-level');
  });

  it('rechecks after one hour without running a server for each picker', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await catalog.get();
    vi.setSystemTime(Date.now() + 3_600_000);
    expect((await catalog.get()).updatedAt).toBeGreaterThan(first.updatedAt!);
  });

  it('times out and cancels a stalled server without poisoning future reads', async () => {
    await settings({ hang: true });
    const timed = new CodexModelCatalog({ ...options(), timeoutMs: 250 });
    expect(await timed.get()).toEqual({ models: [], stale: true });
    const pending = catalog.get();
    catalog.stop();
    expect(await pending).toEqual({ models: [], stale: true });
    await settings({});
    expect((await catalog.get(true)).models).toHaveLength(2);
  });

  it('gracefully handles a missing binary and honors profiles ignoring user config', async () => {
    const missing = new CodexModelCatalog({ ...options(), binary: join(dir, 'missing') });
    expect(await missing.get()).toEqual({ models: [], stale: true });
    const isolated = new CodexModelCatalog({ ...options(), ignoreUserConfig: true });
    expect(await isolated.get()).toEqual({ models: [], stale: true });
    await expect(requests()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
