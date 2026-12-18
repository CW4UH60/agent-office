// Saving a state file so that it's either the old one or the new one, never half of one: written
// beside it, then moved over it. A full disk or a kill halfway through a plain write leaves a file
// that won't parse, which the next start reads as "nothing saved" and then saves over.
import { renameSync, rmSync, writeFileSync } from 'node:fs';

/** Writes `data` to `file` (for the office's user only), all of it or none of it. Throws what the write throws. */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Saves `value` as `file`'s JSON, all of it or none of it, and returns what went wrong instead of
 * throwing: a disk that's full mustn't take the office down, and the caller decides whether to say so.
 */
export function saveJson(file: string, value: unknown): Error | undefined {
  try {
    writeFileAtomic(file, JSON.stringify(value, null, 2));
    return undefined;
  } catch (err) {
    return err as Error;
  }
}
