// Which worker already in the office a queued task can go to, instead of hiring a new one: one with
// the task's job that's idle, with nothing of its last task left to wait for.

import type { AgentProvider, GhPull, QueueTask, WorkerInfo } from '../shared/protocol.js';
import { DESK_BY_ID } from '../shared/layout.js';
import { isBusy, workerPr } from '../shared/status.js';

/** How long a worker handed a task has to get going on it before the task counts as not started. */
export const REUSE_START_MS = 60_000;

export interface ReuseView {
  workers: WorkerInfo[];
  pulls: GhPull[];
  tasks: QueueTask[];
  /** The queue's workers work in a git worktree of their own. */
  worktrees: boolean;
  defaultProvider: AgentProvider;
  /** The account a worker runs as; a task only goes to a worker on the sign-ins it was queued with. */
  ownerOf(id: string): string | undefined;
  /** How long a finished worker with no pull request is left alone: it may be about to open one. */
  settleMs: number;
  now: number;
}

/** Whether `w` could take a task at all: an agent at a desk of its own, at rest, that nobody is watching or waiting on. */
function atRest(w: WorkerInfo, v: ReuseView): boolean {
  const seat = DESK_BY_ID.get(w.deskId);
  if (w.kind !== 'agent' || w.provider === 'visitor' || w.meeting || seat?.station || seat?.room) return false;
  if (w.lost || w.repos?.length || w.prOpening || isBusy(w.status) || w.viewers.length) return false;
  if (!!w.worktree !== v.worktrees) return false;
  // On a task of the queue's already, or a boss with people still at it.
  if (v.tasks.some((t) => t.status === 'running' && t.workerId === w.id)) return false;
  return !v.workers.some((o) => o.chain?.includes(w.id) && isBusy(o.status));
}

/**
 * The idle worker `t` goes to, if there is one: the same job (a generalist for a task with none),
 * provider, model when the task names one, and account; and done with what it had. That means its
 * pull request merged, or it was hired with no task and is still waiting for one, or it stopped
 * without a pull request, someone has looked at it since, and it has had time to open one. A worker
 * with a pull request still open is never taken: it may be asked for changes. Workers whose work
 * merged go first, then whoever has waited longest.
 */
export function idleWorkerFor(t: QueueTask, v: ReuseView): WorkerInfo | undefined {
  const fits = (w: WorkerInfo) => w.role === t.role && w.provider === (t.provider ?? v.defaultProvider) && (!t.model || w.model === t.model) && v.ownerOf(w.id) === t.owner;
  return v.workers
    .filter((w) => fits(w) && atRest(w, v))
    .map((w) => ({ w, pr: workerPr(w, v.pulls, v.tasks), since: w.waitingSince ?? w.createdAt }))
    .filter(({ w, pr, since }) => {
      if (pr) return pr.state === 'merged';
      if (!w.prompt && !w.lastInput) return true;
      return w.acked && v.now - since >= v.settleMs;
    })
    .sort((a, b) => Number(!!b.pr) - Number(!!a.pr) || a.since - b.since)[0]?.w;
}

/** What a task is called in a line about it: its issue, or its title. */
export function taskLabel(t: QueueTask): string {
  return t.issue !== undefined ? `#${t.issue}` : `“${t.title.length > 40 ? `${t.title.slice(0, 39)}…` : t.title}”`;
}

export function firstLine(s: string): string {
  return s.split('\n')[0].trim();
}
