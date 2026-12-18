// Which workers are out of tokens: their plan's 5-hour session or week is used up, so they can't
// work until it starts over. The office shows them daydreaming (back within the day) or on vacation
// (the week is spent) in place of whatever they were on. It's read off the same numbers as the
// plan-limits meter (limits.ts, codex-limits.ts), each worker against the plan it actually runs on:
// its hirer's own Claude sign-in, or the office's. A worker on an API key has no plan to run out.

import { outOfTokens } from '../shared/out-of-tokens.js';
import type { AgentProvider, OutOfTokensState, PlanLimits, WorkerInfo } from '../shared/protocol.js';
import { isAsleep } from '../shared/status.js';

export interface TokenScene {
  /** Every open floor's workers. */
  floors(): Iterable<{ id: string; workers: WorkerInfo[] }>;
  /** The provider a worker hired without one runs. */
  configured: AgentProvider;
  /** The account a worker runs as, when it isn't the office. */
  ownerOf(workerId: string): string | undefined;
  /** The limits of the plan a worker on `provider` hired by `owner` runs on; undefined when they aren't known. */
  planOf(provider: AgentProvider, owner: string | undefined): PlanLimits | undefined;
  /** The sign-in a worker was hired on that its hirer has since signed out of, by name; undefined when it still has one. */
  signedOut?(worker: WorkerInfo, owner: string | undefined): string | undefined;
  /** A floor's out-of-tokens workers changed: tell everyone on it. */
  send(floorId: string, workers: OutOfTokensState): void;
}

export class TokenWatch {
  /** What each floor was last told, to say nothing when nothing changed. */
  private told = new Map<string, string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private scene: TokenScene,
    private now: () => number = Date.now,
  ) {}

  /** The workers on a floor that are out of tokens right now. */
  of(workers: WorkerInfo[]): OutOfTokensState {
    const out: OutOfTokensState = {};
    const now = this.now();
    for (const w of workers) {
      if (w.kind !== 'agent' || isAsleep(w.status)) continue;
      const owner = this.scene.ownerOf(w.id);
      // Its sign-in is gone: no plan's numbers are about it any more, the office's least of all.
      const gone = this.scene.signedOut?.(w, owner);
      if (gone) {
        out[w.id] = { away: 'signedOut', window: gone };
        continue;
      }
      const plan = this.scene.planOf(w.provider ?? this.scene.configured, owner);
      const spent = plan && outOfTokens(plan, w.usage?.model ?? w.model, now);
      if (spent) out[w.id] = spent;
    }
    return out;
  }

  /** A plan's numbers were read, or a worker changed: look again, once, after whatever else is going on. */
  changed() {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.sync();
    }, 50);
    this.timer.unref?.();
  }

  /** Tells each floor whose out-of-tokens workers aren't what it was last told. */
  sync() {
    const seen = new Set<string>();
    for (const f of this.scene.floors()) {
      seen.add(f.id);
      const state = this.of(f.workers);
      const key = JSON.stringify(state);
      if ((this.told.get(f.id) ?? '{}') === key) continue;
      this.told.set(f.id, key);
      this.scene.send(f.id, state);
    }
    for (const id of this.told.keys()) if (!seen.has(id)) this.told.delete(id);
  }
}
