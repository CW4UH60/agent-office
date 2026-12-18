// Whether a plan's limits leave a worker with nothing to work on: a pure reading of the numbers the
// plan-limits meter shows (see PlanLimits), for the office to show the worker daydreaming or on vacation.

import type { OutOfTokens, PlanLimits, PlanWindow } from './protocol.js';

const DAY_MS = 24 * 60 * 60_000;
/** What a window's label ends in, after the name of the model it's for, if it's for one. */
const GENERIC = /(5h session|week|limit|\d+h window|\d+-day window)$/i;
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Whether a window counts against a worker on `model`: the session and the week count against
 * everyone, and a model's own window ("Fable week") only against workers known to run on it.
 */
export function windowCovers(w: PlanWindow, model: string | undefined): boolean {
  const name = plain(w.label.replace(GENERIC, ''));
  if (!name) return true;
  return !!model && plain(model).includes(name);
}

/**
 * What keeps a worker on `model` from working on this plan right now, or undefined when it can: a
 * window that covers it is used up and hasn't started over, or the provider says the plan is spent.
 * Of several, the one that starts over last, since it can't work until then.
 */
export function outOfTokens(limits: PlanLimits, model: string | undefined, now: number): OutOfTokens | undefined {
  const mine = limits.windows.filter((w) => windowCovers(w, model));
  // Numbers read before a window started over say nothing about now.
  let spent = mine.filter((w) => w.pct >= 100 && (w.resetsAt === undefined || w.resetsAt > now));
  // The provider's own word (Codex): whichever of the plan's windows is nearest full is the one.
  if (!spent.length && limits.blocked) spent = [...mine].sort((a, b) => b.pct - a.pct).slice(0, 1);
  if (!spent.length) return undefined;
  const last = spent.reduce((a, b) => ((b.resetsAt ?? 0) > (a.resetsAt ?? 0) ? b : a));
  const long = last.resetsAt !== undefined ? last.resetsAt - now > DAY_MS : /week|day/i.test(last.label);
  return { away: long ? 'vacation' : 'daydream', window: last.label, ...(last.resetsAt !== undefined ? { until: last.resetsAt } : {}) };
}
