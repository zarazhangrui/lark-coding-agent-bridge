import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { holdFileLock } from './file-lock';

/** Exclusive lease on a state folder; a lease that another process has taken asks the owner to stop writing. */
export async function acquireStateLease(folder: string, onLost: () => void): Promise<() => Promise<void>> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const lease = join(folder, 'service');
  await writeFile(lease, '', { flag: 'a', mode: 0o600 });
  return holdFileLock(lease, { lost: onLost });
}
