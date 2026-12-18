/**
 * A worker that's out of tokens, as the office says it: daydreaming through a spent 5-hour session, or
 * on vacation for a spent week. Or signed out: whoever hired it signed out of what it runs on. The same words in the 3D office and the 2D view (/lite), so no three.js here.
 */
import type { OutOfTokens, OutOfTokensState, WorkerInfo } from '../../shared/protocol';
import { isAsleep } from '../../shared/status';

export interface Away {
  kind: OutOfTokens['away'];
  icon: string;
  /** "daydreaming", "on vacation", "signed out". */
  words: string;
  /** How it sits in the office meanwhile. */
  pose: 'daydream' | 'vacation' | 'rest';
  /** When it's back, as a clock time today or a day and a time ("3:00 PM", "Tue 5:00 AM"); '' when unknown. */
  back: string;
  /** Why, in a few words, for a list: "out of tokens, back 3:00 PM". */
  short: string;
  /** What goes after its words on its bubble: "tokens back 3:00 PM". */
  card: string;
  /** The whole of it in a sentence, for a card or a tooltip. */
  line: string;
}

const WORDS: Record<OutOfTokens['away'], [string, string]> = { daydream: ['💭', 'daydreaming'], vacation: ['🏖️', 'on vacation'], signedOut: ['🔌', 'signed out'] };

/** When a window starts over, short: the time if it's within the day, the day too if not. */
export function backAt(until: number | undefined, now = Date.now()): string {
  if (until === undefined) return '';
  const soon = until - now < 24 * 60 * 60_000;
  return new Date(until).toLocaleString(undefined, { ...(soon ? {} : { weekday: 'short' }), hour: 'numeric', minute: '2-digit' });
}

export function awayView(o: OutOfTokens, now = Date.now()): Away {
  const [icon, words] = WORDS[o.away];
  // Whoever hired it signed out of what it runs on (`window` names the sign-in): it sits there, unplugged.
  if (o.away === 'signedOut') {
    const line = `Whoever hired it signed out of ${o.window}: it can't go on until they sign in again (☰ → 🔐 Your sign-ins)`;
    return { kind: o.away, icon, words, pose: 'rest', back: '', short: `its hirer signed out of ${o.window}`, card: `no ${o.window} sign-in`, line };
  }
  const back = backAt(o.until, now);
  const line = `Out of tokens: its plan's ${o.window === 'Week' ? 'week' : o.window} is used up${back ? ` until ${back}` : ''}`;
  return { kind: o.away, icon, words, pose: o.away, back, short: `out of tokens${back ? `, back ${back}` : ''}`, card: back ? `tokens back ${back}` : 'out of tokens', line };
}

/**
 * How a worker is away, if it is: out of tokens, and with nothing more pressing to show. One that
 * needs you still says so (it was asking before the plan ran out), as does one whose worktree is gone.
 */
export function awayOf(w: WorkerInfo, out: OutOfTokensState, now = Date.now()): Away | undefined {
  const o = out[w.id];
  if (!o || w.kind !== 'agent' || w.lost || w.status === 'needs_input' || isAsleep(w.status)) return undefined;
  return awayView(o, now);
}
