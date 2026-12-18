// Keeping visitors' screens on the office's current bin/visitor-screen.js (see ./visitors.ts).
//
// A worker's terminal outlives the office (workers/ptys.ts), so a visitor's screen keeps running the
// script it was started with through restarts and deploys. Desks that checked in before the quiet
// timeout came in never got it, and one left on ✋ stayed red for good. So the office notes which
// version of the script each screen was started on, beside its feed, and when it starts up it
// restarts every screen that runs an older one (or one nobody noted). The new screen reads the feed
// quietly and reports only where the visitor is at, keeping when it last said so, so nothing is said
// twice and its quiet timeout carries on from its last real report (see visitor-screen.js).
//
// Why the office, and not each screen watching its own script and re-running itself: a screen can
// only reload itself if it already has the code to, and the screens that need it most are the old
// ones that don't. The office restarts old and new alike, with the restart every worker already
// has (WorkerManager.restart), rather than a second node process sharing one terminal's keys and
// signals. Every deploy restarts the office, so this runs after each one.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Ctx } from './office/context.js';
import { binScript } from './workers/process.js';
import { visitorDir } from './visitors.js';

/** Which version of a script this is: a hash of what's in it, or undefined when it can't be read. */
export function scriptVersion(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
}

/** Where the version a visitor's screen started on is noted: beside its feed, and gone with it. */
export const screenFile = (dataDir: string, id: string) => path.join(visitorDir(dataDir), `${id}.screen`);

/** Notes the version of the script a visitor's screen is being started on. */
export function noteScreen(dataDir: string, id: string, version: string | undefined) {
  if (!version) return;
  try {
    writeFileSync(screenFile(dataDir, id), version, { mode: 0o600 });
  } catch {
    // its folder is gone: it's on its way out
  }
}

/** The version a visitor's screen was started on; undefined for one an older office started. */
export function screenVersion(dataDir: string, id: string): string | undefined {
  try {
    return readFileSync(screenFile(dataDir, id), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a screen started on `was` should start again on `now`: when the script changed since, or
 * nobody noted what it started on. Never when the script can't be read now (a deploy half done).
 */
export const isStale = (was: string | undefined, now: string | undefined) => now !== undefined && was !== now;

/** Restarts every visitor's running screen that's on an older script than the office's. Returns their ids. */
export function refreshVisitorScreens(ctx: Ctx, script = binScript('visitor-screen.js')): string[] {
  const now = scriptVersion(script);
  const restarted: string[] = [];
  for (const floor of ctx.floors.values()) {
    const dataDir = path.join(floor.def.dir, '.agent-office');
    for (const w of floor.workers.list()) {
      // One whose screen isn't running starts on the new script when it's next woken anyway.
      if (w.provider !== 'visitor' || w.status === 'exited' || w.status === 'offline') continue;
      if (!isStale(screenVersion(dataDir, w.id), now)) continue;
      if (floor.workers.restart(w.id) === undefined) restarted.push(w.id);
    }
  }
  return restarted;
}
