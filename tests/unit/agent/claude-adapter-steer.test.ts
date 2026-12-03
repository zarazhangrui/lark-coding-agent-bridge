import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import { ClaudeAdapter } from '../../../src/agent/claude/adapter';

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
  // The stream-json input pipe is open for the whole turn.
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter steering', () => {
  it('writes mid-turn messages to the same stream-json stdin', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r1', prompt: 'start', cwd: '/tmp', stopGraceMs: 10 });

    const [first] = await collectLines(child.stdin, 1);
    expect(JSON.parse(first!)).toMatchObject({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'start' }] },
    });

    // Image options are accepted and ignored: attachments already travel as
    // local paths inside the prompt text.
    expect(await run.steer?.('change direction', { images: ['/tmp/x.png'] })).toBe(true);
    const [second] = await collectLines(child.stdin, 1);
    expect(JSON.parse(second!)).toMatchObject({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'change direction' }] },
    });

    // Once the process has exited, steering reports false so the caller queues.
    child.exitCode = 0;
    expect(await run.steer?.('too late')).toBe(false);
    await run.stop();
  });

  it('rejects steering once the turn produced its terminal event', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r2', prompt: 'start', cwd: '/tmp', stopGraceMs: 10 });
    const iterator = run.events[Symbol.asyncIterator]();
    child.stdout.write(`${JSON.stringify({ type: 'result', session_id: 's1' })}\n`);

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'done', sessionId: 's1', terminationReason: 'normal' },
    });
    // The child is still alive here (its exit hasn't fired), but the turn is
    // over — steering must report false so intake queues instead of dropping.
    expect(child.exitCode).toBeNull();
    expect(await run.steer?.('too late')).toBe(false);
    await run.stop();
  });
});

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
