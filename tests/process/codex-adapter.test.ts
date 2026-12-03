import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/agent/codex/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';

interface FakeBinary {
  path: string;
  dir: string;
  recordPath: string;
  metaPath: string;
}

interface FakeCodexOptions {
  threadId?: string;
  turnId?: string;
  /** Notifications emitted after turn/start, in order. */
  scenario?: Array<{ delayMs?: number; method: string; params: unknown }>;
  /** Notifications emitted after a successful turn/steer. */
  onSteer?: Array<{ method: string; params: unknown }>;
  steerError?: boolean;
  /** Reject thread/resume so the adapter must fall back to thread/start. */
  resumeError?: boolean;
  exitOnInterrupt?: boolean;
  exitAfterScenario?: boolean;
  exitCode?: number;
  exitDelayMs?: number;
  stderr?: string;
}

interface RecordedRequest {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

describe('CodexAdapter app-server contract', () => {
  const cleanup: string[] = [];
  const oldCodexHome = process.env.CODEX_HOME;
  const oldAppSecret = process.env.APP_SECRET;

  afterEach(async () => {
    if (oldCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = oldCodexHome;
    }
    if (oldAppSecret === undefined) {
      delete process.env.APP_SECRET;
    } else {
      process.env.APP_SECRET = oldAppSecret;
    }
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('runs a fresh turn over app-server and inherits the user Codex home by default', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    process.env.APP_SECRET = 'inherited-secret';
    const fake = await createFakeCodex({
      scenario: [
        agentMessage('hello user', 'm1'),
        turnCompleted('completed'),
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'read-only',
    }).run({
      runId: 'run-fresh',
      prompt: 'hello from lark',
      cwd,
    });

    expect(run.runId).toBe('run-fresh');
    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-fake' },
      { type: 'final_text', content: 'hello user' },
      { type: 'done', threadId: 'thread-fake', terminationReason: 'normal' },
    ]);

    const meta = await readMeta(fake.metaPath);
    expect(meta.argv).toEqual([
      'app-server',
      '-c',
      'shell_environment_policy.inherit=all',
    ]);
    expect(await realpath(meta.cwd)).toBe(cwd);
    expect(meta.env).toMatchObject({
      LARK_CHANNEL: '1',
      CODEX_HOME: '/outer/codex-home',
    });
    expect(meta.env.APP_SECRET).toBe('inherited-secret');

    const requests = await readRequests(fake.recordPath);
    expect(methods(requests)).toEqual([
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
    ]);
    const threadStart = request(requests, 'thread/start');
    expect(threadStart.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(threadStart.params?.cwd).toBe(cwd);
    const turnStart = request(requests, 'turn/start');
    const input = turnStart.params?.input as Array<Record<string, unknown>>;
    expect(input[0]?.text).toContain('lark-channel-bridge 运行约定');
    expect(input[0]?.text).toContain('hello from lark');
  });

  it('resumes the thread and forwards images as localImage inputs', async () => {
    const fake = await createFakeCodex({
      scenario: [turnCompleted('completed')],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);
    const image = join(fake.dir, 'image.png');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'workspace-write',
    }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd,
      threadId: 'thread-old',
      images: [image],
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-old' },
      { type: 'done', threadId: 'thread-old', terminationReason: 'normal' },
    ]);

    const requests = await readRequests(fake.recordPath);
    expect(methods(requests)).toEqual([
      'initialize',
      'initialized',
      'thread/resume',
      'turn/start',
    ]);
    const resume = request(requests, 'thread/resume');
    expect(resume.params).toMatchObject({
      threadId: 'thread-old',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      excludeTurns: true,
    });
    const input = request(requests, 'turn/start').params?.input as Array<Record<string, unknown>>;
    expect(input).toContainEqual({ type: 'localImage', path: image });
  });

  it('lets per-run policy sandbox override the adapter default', async () => {
    const fake = await createFakeCodex({ scenario: [turnCompleted('completed')] });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'danger-full-access',
    }).run({
      runId: 'run-policy-sandbox',
      prompt: 'policy sandbox',
      cwd,
      sandbox: 'read-only',
    });

    await collect(run.events);
    expect(request(await readRequests(fake.recordPath), 'thread/start').params).toMatchObject({
      sandbox: 'read-only',
    });
  });

  it('steers an active turn through turn/steer, forwarding images', async () => {
    const fake = await createFakeCodex({
      scenario: [],
      onSteer: [agentMessage('steered answer', 'm2'), turnCompleted('completed')],
    });
    cleanup.push(fake.dir);
    const image = join(fake.dir, 'steer.png');

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-steer',
      prompt: 'long task',
      cwd: await realpath(fake.dir),
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'thread-fake' },
    });
    expect(await run.steer?.('change direction', { images: [image] })).toBe(true);

    const rest: AgentEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      rest.push(next.value);
    }
    expect(rest).toEqual([
      { type: 'final_text', content: 'steered answer' },
      { type: 'done', threadId: 'thread-fake', terminationReason: 'normal' },
    ]);

    const steer = request(await readRequests(fake.recordPath), 'turn/steer');
    expect(steer.params).toMatchObject({
      threadId: 'thread-fake',
      expectedTurnId: 'turn-fake',
      input: [
        { type: 'text', text: 'change direction', text_elements: [] },
        { type: 'localImage', path: image },
      ],
    });
  });

  it('reports false when the server rejects the steer', async () => {
    const fake = await createFakeCodex({
      scenario: [turnCompleted('completed')],
      steerError: true,
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-steer-rejected',
      prompt: 'task',
      cwd: await realpath(fake.dir),
    });
    await collect(run.events);

    expect(await run.steer?.('too late')).toBe(false);
  });

  it('interrupts the active turn on stop', async () => {
    const fake = await createFakeCodex({ scenario: [], exitOnInterrupt: true });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 500,
    }).run({
      runId: 'run-stop',
      prompt: 'stop me',
      cwd: await realpath(fake.dir),
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'thread-fake' },
    });
    await run.stop();
    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: 'thread-fake', terminationReason: 'interrupted' },
    });
    expect(methods(await readRequests(fake.recordPath))).toContain('turn/interrupt');
  });

  it('surfaces exit before a terminal event as an error with stderr', async () => {
    const fake = await createFakeCodex({
      scenario: [agentMessage('before failure', 'm3')],
      exitAfterScenario: true,
      exitCode: 42,
      exitDelayMs: 30,
      stderr: 'boom\n',
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: await realpath(fake.dir),
    });

    const events = await collect(run.events);
    expect(events[0]).toEqual({ type: 'system', threadId: 'thread-fake' });
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
    });
    expect((events.at(-1) as { message: string }).message).toContain('code 42');
    expect((events.at(-1) as { message: string }).message).toContain('boom');
  });

  it('honors a profile-configured Codex home', async () => {
    const fake = await createFakeCodex({ scenario: [turnCompleted('completed')] });
    cleanup.push(fake.dir);
    const codexHome = join(fake.dir, 'custom-codex-home');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      codexHome,
    }).run({
      runId: 'run-home',
      prompt: 'home',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    expect((await readMeta(fake.metaPath)).env.CODEX_HOME).toBe(codexHome);
  });

  it('uses a profile-local Codex home only when inheritance is explicitly disabled', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    const fake = await createFakeCodex({ scenario: [turnCompleted('completed')] });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      inheritCodexHome: false,
    }).run({
      runId: 'run-profile-local-home',
      prompt: 'home',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    expect((await readMeta(fake.metaPath)).env.CODEX_HOME).toBe(
      join(fake.dir, 'codex-home'),
    );
  });

  it('injects the active bridge profile env while preserving Codex env overrides', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    const fake = await createFakeCodex({ scenario: [turnCompleted('completed')] });
    cleanup.push(fake.dir);
    const rootDir = join(fake.dir, 'channel-home');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      larkChannel: {
        profile: 'codex-dev',
        rootDir,
        configPath: join(rootDir, 'config.custom.json'),
        larkCliConfigDir: join(rootDir, 'profiles', 'codex-dev', 'lark-cli'),
        larkCliSourceConfigFile: join(rootDir, 'profiles', 'codex-dev', 'lark-cli-source', 'config.json'),
      },
    }).run({
      runId: 'run-profile-env',
      prompt: 'profile',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    expect((await readMeta(fake.metaPath)).env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'codex-dev',
      LARK_CHANNEL_HOME: rootDir,
      LARK_CHANNEL_CONFIG: join(rootDir, 'profiles', 'codex-dev', 'lark-cli-source', 'config.json'),
      LARKSUITE_CLI_CONFIG_DIR: join(rootDir, 'profiles', 'codex-dev', 'lark-cli'),
      CODEX_HOME: '/outer/codex-home',
    });
  });

  it('falls back to thread/start when resume is rejected', async () => {
    const fake = await createFakeCodex({
      scenario: [turnCompleted('completed')],
      resumeError: true,
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-resume-fallback',
      prompt: 'stale thread',
      cwd: await realpath(fake.dir),
      threadId: 'thread-old',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-fake' },
      { type: 'done', threadId: 'thread-fake', terminationReason: 'normal' },
    ]);
    const methodsSeen = methods(await readRequests(fake.recordPath));
    expect(methodsSeen).toContain('thread/resume');
    expect(methodsSeen).toContain('thread/start');
    expect(methodsSeen.indexOf('thread/start')).toBeGreaterThan(
      methodsSeen.indexOf('thread/resume'),
    );
  });

  it('maps token usage notifications onto usage events', async () => {
    const fake = await createFakeCodex({
      scenario: [
        {
          delayMs: 1,
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thread-fake',
            turnId: 'turn-fake',
            tokenUsage: {
              total: {
                inputTokens: 120,
                cachedInputTokens: 30,
                outputTokens: 40,
                reasoningOutputTokens: 7,
              },
            },
          },
        },
        turnCompleted('completed'),
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-usage',
      prompt: 'usage',
      cwd: await realpath(fake.dir),
    });

    const events = await collect(run.events);
    expect(events).toContainEqual({
      type: 'usage',
      inputTokens: 120,
      cachedInputTokens: 30,
      outputTokens: 40,
      reasoningOutputTokens: 7,
    });
  });

  it('surfaces the nested message from an error notification on failure', async () => {
    const fake = await createFakeCodex({
      scenario: [
        { delayMs: 1, method: 'error', params: { error: { message: 'model exploded' } } },
        {
          delayMs: 1,
          method: 'turn/completed',
          params: { turn: { status: 'failed' } },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-error-notification',
      prompt: 'fail',
      cwd: await realpath(fake.dir),
    });

    const events = await collect(run.events);
    const last = events.at(-1) as { type: string; message?: string };
    expect(last.type).toBe('error');
    expect(last.message).toContain('model exploded');
  });

  it('surfaces spawn errors as stream error events', async () => {
    const missing = join(tmpdir(), `missing-codex-${Date.now()}`);
    const run = new CodexAdapter({ binary: missing, profileStateDir: tmpdir() }).run({
      runId: 'run-missing',
      prompt: 'hi',
      cwd: tmpdir(),
    });

    const events = await collect(run.events);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /codex app-server failed|spawn returned no pid/,
    );
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new CodexAdapter({ binary: 'unused', profileStateDir: tmpdir() }).run({
        runId: 'run-no-cwd',
        prompt: 'hi',
      }),
    ).toThrow(/cwd is required/);
  });
});

function agentMessage(text: string, id: string): {
  delayMs: number;
  method: string;
  params: unknown;
} {
  return {
    delayMs: 1,
    method: 'item/completed',
    params: { item: { type: 'agentMessage', id, text } },
  };
}

function turnCompleted(status: 'completed' | 'interrupted' | 'failed'): {
  delayMs: number;
  method: string;
  params: unknown;
} {
  return { delayMs: 1, method: 'turn/completed', params: { turn: { status } } };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function methods(requests: RecordedRequest[]): Array<string | undefined> {
  return requests.map((r) => r.method);
}

function request(requests: RecordedRequest[], method: string): RecordedRequest {
  const found = requests.find((r) => r.method === method);
  if (!found) throw new Error(`missing request: ${method}`);
  return found;
}

async function createFakeCodex(options: FakeCodexOptions = {}): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-adapter-test-'));
  const path = join(dir, 'fake-codex.mjs');
  const recordPath = join(dir, 'requests.jsonl');
  const metaPath = join(dir, 'meta.json');
  const threadId = options.threadId ?? 'thread-fake';
  const turnId = options.turnId ?? 'turn-fake';
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { appendFileSync, writeFileSync } from "node:fs";',
      `const recordPath = ${JSON.stringify(recordPath)};`,
      `const opts = ${JSON.stringify({
        threadId,
        turnId,
        scenario: options.scenario ?? [],
        onSteer: options.onSteer ?? [],
        steerError: options.steerError === true,
        resumeError: options.resumeError === true,
        exitOnInterrupt: options.exitOnInterrupt === true,
        exitAfterScenario: options.exitAfterScenario === true,
        exitCode: options.exitCode ?? 0,
        exitDelayMs: options.exitDelayMs ?? 5,
        stderr: options.stderr ?? '',
      })};`,
      'writeFileSync(',
      `  ${JSON.stringify(metaPath)},`,
      '  JSON.stringify({',
      '    argv: process.argv.slice(2),',
      '    cwd: process.cwd(),',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      LARK_CHANNEL_HOME: process.env.LARK_CHANNEL_HOME,',
      '      LARK_CHANNEL_CONFIG: process.env.LARK_CHANNEL_CONFIG,',
      '      LARKSUITE_CLI_CONFIG_DIR: process.env.LARKSUITE_CLI_CONFIG_DIR,',
      '      CODEX_HOME: process.env.CODEX_HOME,',
      '      APP_SECRET: process.env.APP_SECRET,',
      '    },',
      '  }),',
      ');',
      'const append = (msg) => appendFileSync(recordPath, JSON.stringify(msg) + "\\n");',
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'const notif = (method, params) => send({ method, params });',
      'const scheduleScenario = () => {',
      '  let t = 5;',
      '  for (const ev of opts.scenario) {',
      '    t += ev.delayMs ?? 2;',
      '    setTimeout(() => {',
      '      if (ev.message) send(ev.message); else notif(ev.method, ev.params);',
      '    }, t);',
      '  }',
      '  if (opts.exitAfterScenario) {',
      '    setTimeout(() => {',
      '      if (opts.stderr) process.stderr.write(opts.stderr);',
      '      process.exit(opts.exitCode);',
      '    }, t + opts.exitDelayMs);',
      '  }',
      '};',
      'const handle = (msg) => {',
      '  append(msg);',
      '  const { id, method, params } = msg;',
      '  switch (method) {',
      '    case "initialize": send({ id, result: { userAgent: "fake" } }); return;',
      '    case "initialized": return;',
      '    case "thread/resume":',
      '      if (opts.resumeError) {',
      '        send({ id, error: { code: -32000, message: "thread not found" } });',
      '        return;',
      '      }',
      '      send({ id, result: { thread: { id: (params && params.threadId) || opts.threadId } } });',
      '      setTimeout(() => notif("thread/started", { thread: { id: (params && params.threadId) || opts.threadId } }), 1);',
      '      return;',
      '    case "thread/start":',
      '      send({ id, result: { thread: { id: opts.threadId } } });',
      '      setTimeout(() => notif("thread/started", { thread: { id: opts.threadId } }), 1);',
      '      return;',
      '    case "turn/start":',
      '      send({ id, result: { turn: { id: opts.turnId, status: "inProgress" } } });',
      '      setTimeout(() => notif("turn/started", { turn: { id: opts.turnId } }), 1);',
      '      scheduleScenario();',
      '      return;',
      '    case "turn/steer":',
      '      if (opts.steerError) {',
      '        send({ id, error: { code: -32600, message: "turn has completed" } });',
      '        return;',
      '      }',
      '      send({ id, result: {} });',
      '      opts.onSteer.forEach((ev, i) => setTimeout(() => notif(ev.method, ev.params), 5 + i * 2));',
      '      return;',
      '    case "turn/interrupt":',
      '      send({ id, result: {} });',
      '      if (opts.exitOnInterrupt) setTimeout(() => process.exit(0), 5);',
      '      return;',
      '    default:',
      '      if (id !== undefined) send({ id, error: { code: -32601, message: "unknown" } });',
      '  }',
      '};',
      'let buffer = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buffer += chunk;',
      '  let i;',
      '  while ((i = buffer.indexOf("\\n")) !== -1) {',
      '    const line = buffer.slice(0, i);',
      '    buffer = buffer.slice(i + 1);',
      '    if (line.trim()) handle(JSON.parse(line));',
      '  }',
      '});',
      'process.stdin.on("end", () => setTimeout(() => process.exit(0), 5));',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath, metaPath };
}

async function readRequests(path: string): Promise<RecordedRequest[]> {
  const text = await readFile(path, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RecordedRequest);
}

async function readMeta(path: string): Promise<{
  argv: string[];
  cwd: string;
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    LARK_CHANNEL_HOME?: string;
    LARK_CHANNEL_CONFIG?: string;
    LARKSUITE_CLI_CONFIG_DIR?: string;
    CODEX_HOME?: string;
    APP_SECRET?: string;
  };
}> {
  return JSON.parse(await readFile(path, 'utf8')) as {
    argv: string[];
    cwd: string;
    env: {
      LARK_CHANNEL?: string;
      LARK_CHANNEL_PROFILE?: string;
      LARK_CHANNEL_HOME?: string;
      LARK_CHANNEL_CONFIG?: string;
      LARKSUITE_CLI_CONFIG_DIR?: string;
      CODEX_HOME?: string;
      APP_SECRET?: string;
    };
  };
}
