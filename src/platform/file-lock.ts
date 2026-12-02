import { setTimeout as sleep } from 'node:timers/promises';
import * as lockfile from 'proper-lockfile';
import { log } from '../core/logger';

/**
 * Every file lock of the bridge is taken here, so that one rule says what becomes of a lock its holder failed to
 * renew. proper-lockfile reports that from a timer, and by default by throwing there: an uncaught exception, on which
 * the process shuts down.
 *
 * A holder renews its lock every LOCK_UPDATE_MS, and a lock not renewed for LOCK_STALE_MS counts as abandoned: the
 * next caller takes it. A holder whose event loop is blocked therefore keeps its lock for LOCK_STALE_MS -
 * LOCK_UPDATE_MS, which is 50 s where a block of 32 s has been seen in production, and the lock of a holder that was
 * killed outright frees itself within LOCK_STALE_MS.
 */
const LOCK_STALE_MS = 60_000;
const LOCK_UPDATE_MS = 10_000;
const HELD = { realpath: false, stale: LOCK_STALE_MS, update: LOCK_UPDATE_MS } as const;

type Retries = NonNullable<Parameters<typeof lockfile.lock>[1]>['retries'];

/** The lock was lost while its holder was still working under it. */
export class FileLockLostError extends Error {
  constructor(readonly target: string, cause: Error) {
    super(`Lock on ${target} was lost while it was held (${cause.message}); what was done under it may have raced another holder`);
    this.name = 'FileLockLostError';
    this.cause = cause;
  }
}

/**
 * Runs a short critical section under the lock on `target`. When the lock is lost while `fn` runs, `fn` is left to
 * finish and the call then fails with FileLockLostError, like any other failure of the operation.
 */
export async function withFileLock<T>(target: string, fn: () => Promise<T>, retries?: Retries): Promise<T> {
  const section: { lost?: Error; over?: true } = {};
  const release = await lockfile.lock(target, { ...HELD, retries, onCompromised: (err) => {
    // A renewal that was under way when the lock was released reports the removed lock as lost.
    if (section.over) return;
    section.lost = err;
    log.warn('lock', 'lost-in-use', { target, err: err.message });
  } });
  try {
    const result = await fn();
    if (section.lost) throw new FileLockLostError(target, section.lost);
    return result;
  } finally {
    section.over = true;
    // A lost lock is not this section's to remove: it is gone, or it is the next holder's.
    if (!section.lost) await release();
  }
}

/** As withFileLock, for a section that never yields: no renewal can come due before it releases the lock. */
export function withFileLockSync<T>(target: string, fn: () => T): T {
  const release = lockfile.lockSync(target, { ...HELD, onCompromised: () => {} });
  try {
    return fn();
  } finally {
    release();
  }
}

/** Whether a live holder has the lock on `target`, judged by the window its holder renews it in. */
export function fileLockHeld(target: string): Promise<boolean> {
  return lockfile.check(target, { realpath: false, stale: LOCK_STALE_MS });
}

export interface FileLockOwner {
  /**
   * Another holder has the lock now, so this one must stop using what the lock guards. Called at most once; the
   * lock is no longer held and releasing it does nothing.
   */
  lost(): void;
  /** The lock was taken again after a missed renewal: whatever marks it as this holder's is written again. */
  retaken?(): Promise<void>;
}

/**
 * Holds the lock on `target` until the returned function releases it: for ownership that lasts as long as the
 * process serves what the lock guards. A renewal that was missed (a blocked event loop, a failed write, a removed
 * lock) is made good by taking the lock again. Only when someone else holds it by then is it lost.
 */
export async function holdFileLock(target: string, owner: FileLockOwner): Promise<() => Promise<void>> {
  let held: (() => Promise<void>) | undefined;
  let released = false;
  const take = () => lockfile.lock(target, { ...HELD, onCompromised: (err) => {
    held = undefined;
    if (released) return;
    log.warn('lock', 'renewal-missed', { target, err: err.message });
    void retake();
  } });
  const retake = async (): Promise<void> => {
    while (!released) {
      let next: () => Promise<void>;
      try {
        next = await take();
      } catch (err) {
        if (released) return;
        if ((err as NodeJS.ErrnoException).code === 'ELOCKED') {
          released = true;
          log.warn('lock', 'lost', { target });
          owner.lost();
          return;
        }
        // The lock could be neither taken nor found held, as when its directory cannot be reached.
        log.warn('lock', 'retake-failed', { target, err: String(err) });
        await sleep(LOCK_UPDATE_MS, undefined, { ref: false });
        continue;
      }
      if (released) {
        await next().catch(() => {});
        return;
      }
      held = next;
      try {
        await owner.retaken?.();
      } catch (err) {
        log.warn('lock', 'mark-failed', { target, err: String(err) });
      }
      log.info('lock', 'retaken', { target });
      return;
    }
  };
  held = await take();
  return async () => {
    released = true;
    const release = held;
    held = undefined;
    await release?.();
  };
}
