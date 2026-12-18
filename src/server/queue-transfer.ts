// Moving a task from one floor's queue to another's: for a task queued on the wrong floor, waiting or
// already finished, so each floor's queue only holds its own project's work.
import type { AgentProvider, QueueTask } from '../shared/protocol.js';
import { isOperationsFloor, normalizeRepo } from '../shared/floors.js';
import { normalizeRemote } from '../shared/remotes.js';
import type { TaskQueue } from './queue.js';
import type { TaskGuard } from './queue-auth.js';

/** What a transfer needs of a floor (a Floor has it all). */
export interface TransferFloor {
  readonly id: string;
  readonly queue: Pick<TaskQueue, 'state' | 'adopt' | 'remove'>;
  readonly project: { readonly name: string; readonly remote?: string; readonly agentProviders: readonly AgentProvider[] };
}

/** The project a floor's checkout is of (its origin, on GitHub or a GitLab), to tell whether two floors share one. */
const repoOf = (f: TransferFloor) => (normalizeRemote(f.project.remote)?.key ?? normalizeRepo(f.project.remote))?.toLowerCase();

/**
 * The task as the other floor's queue takes it. What tied it to this floor goes: its worker (who
 * stays here) and its branch, and its issue when the other floor is another project, whose own
 * issue of that number is a different one. A finished task keeps how it ended and its pull request,
 * so the record of what was done moves with it; a waiting one is as it was queued.
 */
export function transferred(t: QueueTask, sameProject: boolean): QueueTask {
  const { workerId: _w, branch: _b, reusedFrom: _r, issue, ...rest } = t;
  const kept = { ...rest, ...(sameProject && issue !== undefined ? { issue } : {}) };
  if (t.status === 'done') return kept;
  const { workerName: _n, startedAt: _s, finishedAt: _f, outcome: _o, error: _e, pr: _p, ...waiting } = kept;
  return waiting;
}

/**
 * Moves task `taskId` from `from`'s queue to `to`'s, if `may` (whoever asks, on `from`: see
 * queue-auth.ts) says they can. It keeps its owner, so it still runs as whoever queued it. Returns why
 * it couldn't, or the task as it is now.
 */
export function transferTask(from: TransferFloor, to: TransferFloor, taskId: string, may: TaskGuard): QueueTask | string {
  if (from === to || from.id === to.id) return 'The task is already on this floor';
  if (isOperationsFloor(to)) return "Operations is the office's own floor: a project's task can't go there";
  const t = from.queue.state().tasks.find((x) => x.id === taskId);
  if (!t) return 'No such task';
  const no = may(t);
  if (no) return no;
  if (t.status === 'running') return `${t.workerName ?? 'Its worker'} is on it here — stop it first, then move it`;
  if (t.provider && !to.project.agentProviders.includes(t.provider)) return `The ${to.project.name} floor doesn't run ${t.provider} workers`;
  const same = !!repoOf(from) && repoOf(from) === repoOf(to);
  const moved = transferred(t, same);
  const err = to.queue.adopt(moved);
  if (err) return `The ${to.project.name} floor's queue won't take it: ${err}`;
  // It's checked above that it isn't running, so this takes it off.
  from.queue.remove(t.id, may);
  return moved;
}

/** A project's floor the way someone names it (never Operations, which takes nobody's work or visitors): its id, its project's name, or its repository (owner/name, or host/group/project). */
export function findFloor<F extends TransferFloor>(floors: Iterable<F>, name: string): F | string {
  const q = name.trim();
  if (!q) return 'Say which floor';
  const all = [...floors].filter((f) => !isOperationsFloor(f));
  const byId = all.find((f) => f.id === q);
  if (byId) return byId;
  const want = q.toLowerCase();
  const repo = (normalizeRemote(q)?.key ?? normalizeRepo(q))?.toLowerCase();
  const hits = all.filter((f) => f.project.name.toLowerCase() === want || (!!repo && repoOf(f) === repo));
  if (hits.length === 1) return hits[0];
  const known = all.map((f) => `${f.id} (${f.project.name})`).join(', ') || 'none';
  return hits.length ? `More than one floor goes by ${q}: give its id, one of ${hits.map((f) => f.id).join(', ')}` : `No floor goes by ${q}. The floors: ${known}`;
}

/** The other floors a task here could go to, as a board agent is shown them. */
export function otherFloors(floors: Iterable<TransferFloor>, here: TransferFloor) {
  return [...floors].filter((f) => f.id !== here.id && !isOperationsFloor(f)).map((f) => ({ id: f.id, name: f.project.name, ...(repoOf(f) ? { repo: repoOf(f) } : {}) }));
}

/**
 * Moves the task and tells both floors who moved what where: the same for someone in the queue
 * window and for the queue's board agent.
 */
export function moveQueueTask<F extends TransferFloor>(office: { toastFloor(floor: NoInfer<F>, text: string): void }, from: F, to: F, taskId: string, who: string, may: TaskGuard): QueueTask | string {
  const r = transferTask(from, to, taskId, may);
  if (typeof r === 'string') return r;
  console.log(`  ${who} moved queue task ${r.id} from the ${from.project.name} floor to ${to.project.name}`);
  office.toastFloor(from, `📋 ${who} moved “${r.title}” to the ${to.project.name} floor`);
  office.toastFloor(to, `📋 ${who} moved “${r.title}” here from the ${from.project.name} floor`);
  return r;
}
