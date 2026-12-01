import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { waitForDaemon } from '../src/engine/workspace-wsfs';

const closes: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'wsfs-start-'));
  closes.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
/** A process that stays up and does nothing, as a daemon that never opens its socket does. */
function idler() {
  const child = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
  closes.push(async () => { try { process.kill(child.pid!, 'SIGKILL'); } catch { /* already gone */ } });
  return child;
}

describe.skipIf(process.platform === 'win32')('a daemon that does not come up', () => {
  it('is ended instead of left opening the workspaces beside the next attempt', async () => {
    const dir = await scratch();
    const child = idler();
    const started = Date.now();
    await expect(waitForDaemon(child, join(dir, 'control'), join(dir, 'daemon.log'), join(dir, 'mount'), 300))
      .rejects.toThrow(/did not start listening/);
    expect(Date.now() - started).toBeLessThan(10_000);
    // Ended, not merely given up on: a restart would start the work again beside one still doing it.
    expect(() => process.kill(child.pid!, 0)).toThrow();
  }, 15_000);

  it('leaves a daemon that listens running', async () => {
    const dir = await scratch();
    const control = join(dir, 'control');
    const server = createServer();
    await new Promise<void>(done => server.listen(control, done));
    closes.push(() => new Promise<void>(done => server.close(() => done())));
    const child = idler();
    await waitForDaemon(child, control, join(dir, 'daemon.log'), join(dir, 'mount'), 5_000);
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
  }, 15_000);
});
