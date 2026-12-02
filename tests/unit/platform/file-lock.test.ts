import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../../src/core/logger';
import { FileLockLostError, fileLockHeld, holdFileLock, withFileLock, withFileLockSync } from '../../../src/platform/file-lock';

/** Longer than the interval a holder renews its lock in, so one renewal comes due. */
const RENEWAL_MS = 10_000;
/** Room for a slow runner's file system; a wait ends as soon as what it waits for has happened. */
const SOON = { timeout: 10_000 };

let dir: string;
let target: string;
let lockDir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-file-lock-'));
  target = join(dir, 'guarded');
  lockDir = `${target}.lock`;
  await writeFile(target, '');
  warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  vi.spyOn(log, 'info').mockImplementation(() => {});
  // Only the renewal timers are faked: the file system and the clock that stale locks are judged by stay real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** What a second process does when it takes a lock it found abandoned: the lock is there, and it is not ours. */
async function takenByAnother(): Promise<void> {
  await rmdir(lockDir);
  await mkdir(lockDir);
  const fresh = new Date(Date.now() + 5_000);
  await utimes(lockDir, fresh, fresh);
}

describe('a short critical section', () => {
  it('excludes others while it runs and frees the lock afterwards', async () => {
    const result = await withFileLock(target, async () => {
      expect(await fileLockHeld(target)).toBe(true);
      await expect(withFileLock(target, async () => 'second')).rejects.toMatchObject({ code: 'ELOCKED' });
      return 'first';
    });
    expect(result).toBe('first');
    expect(await fileLockHeld(target)).toBe(false);
    expect(withFileLockSync(target, () => 'sync')).toBe('sync');
    expect(await fileLockHeld(target)).toBe(false);
  });

  it('fails as an ordinary error when its lock is lost while it runs, and leaves the next holder its lock', async () => {
    let finished = false;
    const section = withFileLock(target, async () => {
      await takenByAnother();
      await vi.advanceTimersByTimeAsync(RENEWAL_MS);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('lock', 'lost-in-use', expect.objectContaining({ target })), SOON);
      finished = true;
      return 'done';
    });
    await expect(section).rejects.toBeInstanceOf(FileLockLostError);
    expect(finished).toBe(true);
    expect((await stat(lockDir)).isDirectory()).toBe(true);
  });

  it('reports the failure of the section itself, not the lock, when both happen', async () => {
    await expect(withFileLock(target, async () => {
      await rmdir(lockDir);
      await vi.advanceTimersByTimeAsync(RENEWAL_MS);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('lock', 'lost-in-use', expect.anything()), SOON);
      throw new Error('section failed');
    })).rejects.toThrow('section failed');
  });
});

describe('a lock held for as long as its owner runs', () => {
  it('takes the lock again after a renewal it missed, without telling its owner it was lost', async () => {
    const lost = vi.fn();
    const retaken = vi.fn(async () => {});
    const release = await holdFileLock(target, { lost, retaken });
    // What a lock looks like to its holder after someone took it for abandoned and has let go of it since.
    await rmdir(lockDir);
    await vi.advanceTimersByTimeAsync(RENEWAL_MS);
    await vi.waitFor(() => expect(retaken).toHaveBeenCalledTimes(1), SOON);
    expect(warn).toHaveBeenCalledWith('lock', 'renewal-missed', expect.objectContaining({ target }));
    expect(lost).not.toHaveBeenCalled();
    expect(await fileLockHeld(target)).toBe(true);
    await expect(withFileLock(target, async () => 'intruder')).rejects.toMatchObject({ code: 'ELOCKED' });

    await release();
    expect(await fileLockHeld(target)).toBe(false);
  });

  it('tells its owner once that the lock is lost when another holder has it, and leaves that holder its lock', async () => {
    const lost = vi.fn();
    const retaken = vi.fn(async () => {});
    const release = await holdFileLock(target, { lost, retaken });
    await takenByAnother();
    await vi.advanceTimersByTimeAsync(RENEWAL_MS);
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), SOON);
    expect(retaken).not.toHaveBeenCalled();

    await release();
    expect((await stat(lockDir)).isDirectory()).toBe(true);
    await vi.advanceTimersByTimeAsync(RENEWAL_MS * 3);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('keeps a renewal that was on time, and stops renewing once released', async () => {
    const lost = vi.fn();
    const release = await holdFileLock(target, { lost });
    await vi.advanceTimersByTimeAsync(RENEWAL_MS);
    expect(await fileLockHeld(target)).toBe(true);
    await release();
    await vi.advanceTimersByTimeAsync(RENEWAL_MS * 3);
    expect(lost).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(await fileLockHeld(target)).toBe(false);
  });
});

describe('the lock policy', () => {
  it('is the only way the bridge takes a file lock', () => {
    const sources = (path: string): string[] => readdirSync(path).flatMap((entry) => {
      const full = join(path, entry);
      return statSync(full).isDirectory() ? sources(full) : full.endsWith('.ts') ? [full] : [];
    });
    const src = join(process.cwd(), 'src');
    const users = sources(src).filter((file) => readFileSync(file, 'utf8').includes("'proper-lockfile'"));
    expect(users).toEqual([join(src, 'platform', 'file-lock.ts')]);
    // Without a handler of its own, the library reports a lost lock by throwing from a timer.
    const policy = readFileSync(join(src, 'platform', 'file-lock.ts'), 'utf8');
    expect(policy.match(/lockfile\.lock(Sync)?\(/g)).toHaveLength(policy.match(/onCompromised:/g)?.length ?? 0);
  });
});
