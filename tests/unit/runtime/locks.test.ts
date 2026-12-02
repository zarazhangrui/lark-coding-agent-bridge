import { mkdir, readFile, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { log } from '../../../src/core/logger';
import {
  acquireProfileRuntimeLock,
  checkRuntimeLock,
  runtimeLockMetaFile,
  withProfileAndAppLocks,
} from '../../../src/runtime/locks';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await import('node:fs/promises').then((fs) =>
    fs.mkdtemp(join(tmpdir(), 'bridge-locks-')),
  );
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('runtime locks', () => {
  it('acquires profile lock before app lock and writes 0600 targets with metadata sidecars', async () => {
    const root = await makeRoot();
    const paths = resolveAppPaths({ rootDir: root, profile: 'claude' });
    await mkdir(paths.userLockDir, { recursive: true });

    const metaFiles: string[] = [];
    const order = await withProfileAndAppLocks(paths, 'cli_test', 'codex', async (acquired) => {
      expect(acquired.map((lock) => lock.kind)).toEqual(['profile', 'app']);
      for (const lock of acquired) {
        const mode = (await stat(lock.target)).mode & 0o777;
        if (process.platform !== 'win32') {
          expect(mode).toBe(0o600);
        }
        const metaFile = `${lock.target}.meta.json`;
        metaFiles.push(metaFile);
        const meta = JSON.parse(await readFile(metaFile, 'utf8')) as {
          kind: string;
          pid: number;
          profile: string;
          agentKind: string;
          appId?: string;
          startedAt: string;
        };
        expect(meta.kind).toBe(lock.kind);
        expect(meta.pid).toBe(process.pid);
        expect(meta.profile).toBe('claude');
        expect(meta.agentKind).toBe('codex');
        expect(meta.startedAt).toEqual(expect.any(String));
        if (lock.kind === 'app') expect(meta.appId).toBe('cli_test');
      }
      return acquired.map((lock) => lock.kind);
    });

    expect(order).toEqual(['profile', 'app']);
    for (const metaFile of metaFiles) {
      await expect(stat(metaFile)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('keeps lock implementation realpath-safe and out of slow business code', async () => {
    const source = await readFile(join(process.cwd(), 'src/runtime/locks.ts'), 'utf8');
    const policy = await readFile(join(process.cwd(), 'src/platform/file-lock.ts'), 'utf8');

    expect(source).toMatch(/holdFileLock\(/);
    expect(policy).toMatch(/realpath:\s*false/);
    expect(source).not.toMatch(/RunPolicy|AgentAdapter|startChannel|createLarkChannel/);
  });

  describe('when a renewal was missed', () => {
    const RENEWAL_MS = 10_000;

    async function held(): Promise<{ target: string; lockDir: string; onLost: ReturnType<typeof vi.fn>; release(): Promise<void> }> {
      vi.spyOn(log, 'warn').mockImplementation(() => {});
      vi.spyOn(log, 'info').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const paths = resolveAppPaths({ rootDir: await makeRoot(), profile: 'claude' });
      const onLost = vi.fn();
      const lock = await acquireProfileRuntimeLock(paths, 'claude', onLost);
      return { target: lock.target, lockDir: `${lock.target}.lock`, onLost, release: () => lock.release() };
    }

    it('takes the lock back and names itself as its holder again', async () => {
      const { target, lockDir, onLost, release } = await held();
      // Someone took the lock for abandoned, and has released it and removed its sidecar since.
      await rmdir(lockDir);
      await rm(runtimeLockMetaFile(target));
      await vi.advanceTimersByTimeAsync(RENEWAL_MS);

      await vi.waitFor(async () => expect(await checkRuntimeLock(target)).toMatchObject({ locked: true, meta: { pid: process.pid, profile: 'claude' } }), { timeout: 10_000 });
      expect(onLost).not.toHaveBeenCalled();
      await release();
      expect(await checkRuntimeLock(target)).toEqual({ locked: false });
    });

    it('reports a lock that another process holds as lost, and leaves that holder its lock and sidecar', async () => {
      const { target, lockDir, onLost, release } = await held();
      const other = { kind: 'profile', target, profile: 'claude', agentKind: 'claude', pid: 999_999_993, startedAt: new Date().toISOString() };
      await rmdir(lockDir);
      await mkdir(lockDir);
      const fresh = new Date(Date.now() + 5_000);
      await utimes(lockDir, fresh, fresh);
      await writeFile(runtimeLockMetaFile(target), JSON.stringify(other));
      await vi.advanceTimersByTimeAsync(RENEWAL_MS);

      await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      await release();
      expect(await checkRuntimeLock(target)).toMatchObject({ locked: true, meta: { pid: other.pid } });
    });
  });

  it('surfaces holder metadata when profile or app locks conflict', async () => {
    const root = await makeRoot();
    const first = resolveAppPaths({ rootDir: root, profile: 'claude' });
    const second = resolveAppPaths({ rootDir: root, profile: 'codex-dev' });

    await withProfileAndAppLocks(first, 'cli_test', 'claude', async () => {
      await expect(
        withProfileAndAppLocks(first, 'cli_other', 'claude', async () => {}),
      ).rejects.toMatchObject({
        kind: 'profile',
        meta: {
          profile: 'claude',
          agentKind: 'claude',
          pid: process.pid,
        },
      });

      await expect(
        withProfileAndAppLocks(second, 'cli_test', 'codex', async () => {}),
      ).rejects.toMatchObject({
        kind: 'app',
        meta: {
          profile: 'claude',
          agentKind: 'claude',
          appId: 'cli_test',
          pid: process.pid,
        },
      });
    });

    await withProfileAndAppLocks(second, 'cli_new', 'codex', async () => {
      expect(true).toBe(true);
    });
  });
});
