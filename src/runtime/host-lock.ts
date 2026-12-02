import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { holdFileLock } from '../platform/file-lock';

/**
 * A single machine-wide lock for the supervisor process, so a second
 * `run`/`start` detects the running control plane instead of launching a
 * duplicate. Separate from the per-profile/app runtime locks (those still gate
 * individual channels inside the supervisor).
 */
export interface HostLock {
  release(): Promise<void>;
}

/**
 * Acquire the host lock. Returns a handle to hold for the process lifetime, or
 * `null` if another supervisor already holds it (→ caller should print the
 * running console URL and exit). `onLost` is called when another process has
 * taken the lock since: the caller stops what the lock let it run.
 */
export async function acquireHostLock(target: string, onLost: () => void): Promise<HostLock | null> {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, '', { flag: 'a', mode: 0o600 }).catch(() => {});
  try {
    const release = await holdFileLock(target, { lost: onLost });
    return { release };
  } catch {
    return null; // already held by a running supervisor
  }
}
