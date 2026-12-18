// Who may use whose worker (see shared/access.ts). A worker that runs as an account is its owner's
// alone until they share it: with one person or with everyone, for that worker only, and with a
// limit on the tokens spent there if they like. What a guest spends is counted from the worker's own
// usage while the guest is the one driving it (the last to prompt it or type in its terminal).
//
// Kept in worker-access.json in the office's data folder; a worker that goes home takes its list along.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spentTokens } from '../shared/access.js';
import { EVERYONE, type Usage, type WorkerAccess, type WorkerAccessState } from '../shared/protocol.js';
import { saveJson } from './atomic.js';

const MAX_GRANTS = 50;
export const LIMIT_MIN = 1000;
export const LIMIT_MAX = 1_000_000_000;
/** How often what guests spent is written down, at most. */
const SAVE_EVERY_MS = 5000;

interface Grant {
  limit?: number;
  used: number;
}

interface Saved {
  grants: Record<string, Record<string, Grant>>;
  /** Who is driving each worker, when it isn't its owner: the key of the leave they use it on. */
  drivers: Record<string, string>;
}

export class WorkerAccessBook {
  private data: Saved = { grants: {}, drivers: {} };
  /** What each worker had spent when last looked at. */
  private seen = new Map<string, number>();
  private file: string;
  private savedAt = 0;
  private unsaved = false;

  constructor(
    dataDir: string,
    /** A worker's list, or what a guest spent on it, changed. */
    private onChange: (workerId: string) => void = () => {},
    private now: () => number = Date.now,
  ) {
    this.file = path.join(dataDir, 'worker-access.json');
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>;
      for (const [id, list] of Object.entries(s.grants ?? {})) {
        const kept: Record<string, Grant> = {};
        for (const [who, g] of Object.entries(list ?? {})) {
          if (!g || typeof g !== 'object') continue;
          kept[who] = { used: Number.isFinite(g.used) && g.used > 0 ? g.used : 0, ...(readLimit(g.limit) !== undefined ? { limit: readLimit(g.limit) } : {}) };
        }
        if (Object.keys(kept).length) this.data.grants[id] = kept;
      }
      for (const [id, who] of Object.entries(s.drivers ?? {})) if (typeof who === 'string' && this.data.grants[id]?.[who]) this.data.drivers[id] = who;
    } catch {
      // none yet
    }
  }

  /** A worker as the rule sees it: whose it is and who may use it; undefined for the office's own. */
  of(workerId: string, owner: string | undefined, nameOf: (account: string) => string | undefined): WorkerAccess | undefined {
    if (owner === undefined) return undefined;
    const grants = Object.entries(this.data.grants[workerId] ?? {})
      // Someone whose account has gone has nothing to use it with.
      .filter(([who]) => who === EVERYONE || nameOf(who) !== undefined)
      .map(([who, g]) => ({ who, name: who === EVERYONE ? 'Everyone' : (nameOf(who) as string), used: g.used, ...(g.limit !== undefined ? { limit: g.limit } : {}) }));
    return { owner, ownerName: nameOf(owner) ?? 'someone who has left', grants };
  }

  /** A floor's workers that belong to someone. */
  state(workers: { id: string; owner?: string }[], nameOf: (account: string) => string | undefined): WorkerAccessState {
    const out: WorkerAccessState = {};
    for (const w of workers) {
      const a = this.of(w.id, w.owner, nameOf);
      if (a) out[w.id] = a;
    }
    return out;
  }

  /** `who` may use the worker from now on (up to `limit` tokens), or no longer. What they already spent stays counted. */
  set(workerId: string, who: string, on: boolean, limit?: number): string | undefined {
    const list = (this.data.grants[workerId] ??= {});
    if (!on) {
      delete list[who];
      if (this.data.drivers[workerId] === who) delete this.data.drivers[workerId];
      if (!Object.keys(list).length) delete this.data.grants[workerId];
    } else {
      if (limit !== undefined && readLimit(limit) === undefined) return `A limit is between ${LIMIT_MIN.toLocaleString('en-US')} and ${LIMIT_MAX.toLocaleString('en-US')} tokens`;
      if (!list[who] && Object.keys(list).length >= MAX_GRANTS) return `A worker is shared with at most ${MAX_GRANTS} people: share it with everyone instead`;
      list[who] = { used: list[who]?.used ?? 0, ...(limit !== undefined ? { limit } : {}) };
    }
    this.save(true);
    this.onChange(workerId);
    return undefined;
  }

  /** Who is driving the worker from here on: a guest, by the leave they use it on, or (undefined) its own side. */
  drive(workerId: string, grant: string | undefined) {
    const was = this.data.drivers[workerId];
    if (was === grant) return;
    if (grant === undefined) delete this.data.drivers[workerId];
    else this.data.drivers[workerId] = grant;
    this.unsaved = true;
  }

  /** The worker's usage as it stands: what it spent since the last look goes on whoever is driving it. */
  meter(workerId: string, usage: Usage | undefined) {
    const total = spentTokens(usage);
    const before = this.seen.get(workerId);
    this.seen.set(workerId, total);
    // The first look only says where it stands; a smaller number is a new conversation starting from nothing.
    const spent = before === undefined ? 0 : total >= before ? total - before : total;
    const who = this.data.drivers[workerId];
    const g = who !== undefined ? this.data.grants[workerId]?.[who] : undefined;
    if (!spent || !g) return;
    g.used += spent;
    this.unsaved = true;
    this.save();
    this.onChange(workerId);
  }

  /** The worker went home. */
  gone(workerId: string) {
    this.seen.delete(workerId);
    if (!this.data.grants[workerId] && !this.data.drivers[workerId]) return;
    delete this.data.grants[workerId];
    delete this.data.drivers[workerId];
    this.save(true);
  }

  /** Writes down what's new: at once when `now`, else not more often than every few seconds. */
  save(now = false) {
    if (!now && (!this.unsaved || this.now() - this.savedAt < SAVE_EVERY_MS)) return;
    this.unsaved = false;
    this.savedAt = this.now();
    const err = saveJson(this.file, this.data);
    if (err) console.error(`agent-office: couldn't save who may use which worker: ${err.message}`);
  }
}

/** A token limit as given, or undefined when it isn't one. */
export function readLimit(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= LIMIT_MIN && v <= LIMIT_MAX ? v : undefined;
}
