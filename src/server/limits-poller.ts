// When a plan-limits meter reads its numbers again: every couple of minutes while someone is in the
// office to see them, sooner when someone asks, and much less often when there is nothing to show
// or the reads keep failing. The Claude reader (limits.ts) and the Codex one (codex-limits.ts) differ
// only in how they ask and what the answer looks like.

import type { PlanLimits } from '../shared/protocol.js';

const POLL_MS = 2 * 60_000;
/** Someone walking in, or clicking the meter, reads again, at most this often. */
const MIN_GAP_MS = 20_000;
/** No plan limits to show (an API key, signed out): look again much later. */
const NO_PLAN_MS = 30 * 60_000;
/** After this many failed reads in a row (no network, a CLI too old to answer), wait longer. */
const FAILS_BEFORE_BACKOFF = 3;
const BACKOFF_MS = 10 * 60_000;

export abstract class LimitsPoller {
  private limits: PlanLimits = { windows: [], at: 0 };
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastRead = 0;
  private fails = 0;
  private closed = false;

  /**
   * @param enabled false when the CLI isn't installed (nothing is ever read or shown)
   * @param wanted whether anyone is in the office to see the numbers; polls are skipped when not
   */
  constructor(
    private enabled: boolean,
    private wanted: () => boolean,
    private onChange: (limits: PlanLimits) => void,
  ) {
    this.schedule(0);
  }

  /** The CLI's answer, or null when it couldn't give one. */
  protected abstract ask(): Promise<unknown>;
  /** What to show for an answer; no windows means there is no plan to show. */
  protected abstract parse(answer: unknown): PlanLimits;

  get state(): PlanLimits {
    return this.limits;
  }

  /** Reads now, unless a read is running or one just finished. */
  refresh() {
    if (this.running || Date.now() - this.lastRead < MIN_GAP_MS) return;
    this.schedule(0);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private schedule(ms: number) {
    if (this.closed || !this.enabled) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.read(), ms);
    this.timer.unref();
  }

  private async read() {
    if (!this.wanted()) return this.schedule(POLL_MS);
    this.running = true;
    const answer = await this.ask();
    this.running = false;
    this.lastRead = Date.now();
    if (this.closed) return;
    let next = POLL_MS;
    if (answer === null) {
      if (++this.fails >= FAILS_BEFORE_BACKOFF) {
        this.fails = 0;
        next = BACKOFF_MS;
      }
    } else {
      this.fails = 0;
      this.limits = this.parse(answer);
      if (!this.limits.windows.length) next = NO_PLAN_MS;
      this.onChange(this.limits);
    }
    this.schedule(next);
  }
}
