/**
 * A worker that ended its turn but isn't finished: it's watching something, or waiting for a job or a
 * wake-up it set, and carries on by itself (WorkerInfo.pausedOn). The same words over its head in the 3D
 * office and in the lists (the Workers panel, the 2D view), so no three.js here.
 */
import type { WorkerInfo } from '../../shared/protocol';
import { backAt } from './away';

/** Its pill, in a list and on its card: neither done's green nor the red of one that needs you. */
export const PAUSED = '#0f766e';

export interface Paused {
  icon: string;
  /** "watching", "waiting", "back 2:35 PM". */
  words: string;
  /** What on, in a line: "Watching: the pipeline (+1 more)". */
  line: string;
}

/** What a worker is paused on, while that's what it's at: not mid-turn, asleep, or with its worktree gone. */
export function pausedOf(w: WorkerInfo, now = Date.now()): Paused | undefined {
  const p = w.pausedOn;
  if (!p || w.status !== 'done' || w.lost) return undefined;
  const what = `${p.what}${p.more ? ` (+${p.more} more)` : ''}`;
  if (p.kind === 'watching') return { icon: '👀', words: 'watching', line: `Watching: ${what}` };
  // Once its time has come it's due any moment, so the time says nothing more.
  const back = p.kind === 'scheduled' && p.until !== undefined && p.until > now ? backAt(p.until, now) : '';
  if (back) return { icon: '⏰', words: `back ${back}`, line: `Back ${back}: ${what}` };
  return { icon: '⏳', words: 'waiting', line: `Waiting on: ${what}` };
}
