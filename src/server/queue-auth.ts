// Who may change a task on a floor's queue. A task runs as its owner, the account that queued it, on
// that account's sign-ins and personal secrets, whoever puts it back on the queue or moves it. So only
// its owner or an admin may retry, move, reorder, take off or clear it, and a task with no owner (the
// office's own, queued on the shared password) is the admins'. On Operations, whose workers work for
// the office itself, only admins touch the queue at all, whoever owns the task: an account that queued
// one there and has stopped being an admin since doesn't get it back.
//
// Every way in asks here before the queue changes: the browser's queue window (ws/handlers/queue.ts),
// the board agents' office-queue (hooks/office-queue.ts), and an issue handed to a worker by hand
// (office/gates.ts) or by a worker that hires for it (hooks/office-workers.ts), which takes the
// issue's waiting task off only when it's theirs to change. TaskQueue and transferTask take the
// answer as a guard they ask after finding the task and before changing anything.
import type { QueueTask } from '../shared/protocol.js';
import { isOperationsFloor } from '../shared/floors.js';

/** Who is asking, as the office knows them now: their account (none for the office or the shared password) and whether they're an admin. */
export interface QueueActor {
  readonly account: string | undefined;
  readonly admin: boolean;
}

/** Why `actor` may not change a task, or undefined when they may: what TaskQueue and transferTask ask. */
export type TaskGuard = (t: Pick<QueueTask, 'owner' | 'title'>) => string | undefined;

export const ADMINS_QUEUE_OPERATIONS = "Only admins change the Operations floor's queue: its tasks work for the office itself";

/** Why `actor` may not change tasks on `floor`'s queue at all (only Operations says no outright). */
export const cantUseQueue = (actor: QueueActor, floor: { id: string }): string | undefined =>
  isOperationsFloor(floor) && !actor.admin ? ADMINS_QUEUE_OPERATIONS : undefined;

/** The guard for `actor` on `floor`'s queue: its owner or an admin, and on Operations an admin whoever owns it. */
export const taskGuard =
  (actor: QueueActor, floor: { id: string }): TaskGuard =>
  (t) => {
    const ops = cantUseQueue(actor, floor);
    if (ops) return ops;
    if (actor.admin || (!!t.owner && t.owner === actor.account)) return undefined;
    return t.owner
      ? `“${t.title}” runs as whoever queued it: only they or an admin can change it`
      : `“${t.title}” is the office's own (it runs on the office's sign-ins): only admins can change it`;
  };

/** Who is on a browser connection now: an admin's role is asked afresh at each change, never taken from the task. */
export const clientActor = (meOf: (account: string | undefined) => { admin: boolean }, account: string | undefined): QueueActor => ({ account, admin: meOf(account).admin });

/**
 * The one change to a task nobody has to own: an issue that was just closed on its forge, by whoever
 * was allowed to close it there, comes off the queue so nobody is seated for it (see gh.close).
 */
export const ISSUE_CLOSED: TaskGuard = () => undefined;

/** What whoever handed an issue to a worker is told when somebody else's waiting task for it stays on the queue. */
export const stillQueued = (n: number, why: string) => `Issue #${n} stays on the queue: ${why}`;

/** Whether `actor` may change `t` (for picking out theirs, as clearing finished tasks does). */
export const mayChange = (guard: TaskGuard) => (t: QueueTask) => guard(t) === undefined;

/**
 * The actor behind a board agent: the account it runs as, and whether that's an admin's now. One
 * that runs as the office (no owner) is no admin once the office has accounts; with none, everyone is.
 */
export const agentActor = (owner: string | undefined, admin: (account: string) => boolean, noAccounts: boolean): QueueActor => ({
  account: owner,
  admin: owner ? admin(owner) : noAccounts,
});
