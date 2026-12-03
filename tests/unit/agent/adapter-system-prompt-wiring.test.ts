import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { CodexAdapter } from '../../../src/agent/codex/adapter';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    const run = adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    const lines = await collectLines(child.stdin, 1);

    // The prompt goes via stdin as a stream-json user message, never argv
    // (cmd.exe would mangle it on Windows).
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    });
    // stdin stays open so later messages can steer the in-flight turn.
    expect(child.stdin.writable).toBe(true);
    expect(systemPromptFileContent()).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
    await run.stop();
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    await collectLines(child.stdin, 1);

    expect(systemPromptFileContent()).toBe(buildBridgeSystemPrompt(undefined));
    await run.stop();
  });

  function systemPromptFileContent(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return readFileSync(args[flagIndex + 1] as string, 'utf8');
  }
});

describe('CodexAdapter system prompt wiring', () => {
  function codexAdapter(): CodexAdapter {
    return new CodexAdapter({
      binary: '/usr/local/bin/codex',
      profileStateDir: '/tmp/codex-profile',
    });
  }

  it('prefixes the turn/start input with the identity-aware bridge system prompt after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const prompts = serveCodexProtocol(child);
    const adapter = codexAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    expect(spawnMock.spawnProcess.mock.calls[0]?.[1]).toEqual([
      'app-server',
      '-c',
      'shell_environment_policy.inherit=all',
    ]);
    expect(prompts[0]).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const prompts = serveCodexProtocol(child);
    const adapter = codexAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    expect(prompts[0]).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

/** Minimal app-server: answers the handshake and records the turn/start prompt. */
function serveCodexProtocol(child: FakeChild): string[] {
  const prompts: string[] = [];
  let buffer = '';
  child.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) {
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: { input?: Array<{ text?: string }> };
        };
        const reply = (result: unknown): void => {
          if (msg.id !== undefined) {
            child.stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
          }
        };
        if (msg.method === 'initialize') reply({});
        else if (msg.method === 'thread/start') reply({ thread: { id: 'thread-1' } });
        else if (msg.method === 'turn/start') {
          prompts.push(msg.params?.input?.[0]?.text ?? '');
          reply({ turn: { id: 'turn-1' } });
          setImmediate(() =>
            child.stdout.write(
              `${JSON.stringify({
                method: 'turn/completed',
                params: { turn: { status: 'completed' } },
              })}\n`,
            ),
          );
        }
      }
      nl = buffer.indexOf('\n');
    }
  });
  return prompts;
}

function collectLines(stream: PassThrough, count: number): Promise<string[]> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    let buffer = '';
    let settled = false;
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        lines.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (lines.length >= count && !settled) {
          settled = true;
          stream.removeListener('data', onData);
          resolve(lines);
          return;
        }
        nl = buffer.indexOf('\n');
      }
    };
    stream.on('data', onData);
  });
}
