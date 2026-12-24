// Replaces a file by renaming another one over it. Windows refuses that (EPERM, EBUSY, EACCES)
// while anything has the destination open: an agent or the server reading it, antivirus, an
// indexer. That passes quickly, and giving up loses the write. A rename on posix does not fail for
// that reason, so retrying there too costs nothing.

import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';

const ATTEMPTS = 8; // 560ms in all
const busy = (e: unknown, tried: number) =>
  tried < ATTEMPTS && ['EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');

export async function replaceFile(from: string, to: string): Promise<void> {
  for (let tried = 1; ; tried++) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (!busy(e, tried)) throw e;
      await new Promise((r) => setTimeout(r, 20 * tried));
    }
  }
}

export function replaceFileSync(from: string, to: string): void {
  for (let tried = 1; ; tried++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (!busy(e, tried)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * tried);
    }
  }
}
