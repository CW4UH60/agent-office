import { randomBytes } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isAgentProvider, type AgentEffort, type AgentProvider, type GhPull, type QueueState, type QueueTask, type WorkerInfo, type WorkerStatus } from '../shared/protocol.js';
import { DESK_BY_ID, SEATS, nextFreeSeat } from '../shared/layout.js';
import { validateWorkerEffort, validateWorkerModel } from './agents.js';
import { takesEffort, takesModel } from '../shared/providers.js';
import { PROMPTS, fillPrompt } from '../shared/prompts.js';
import { ROLE_META, isTaskRole, roleFor, type RoleChoice, type WorkerRole } from '../shared/roles.js';
import { savedTask } from './queue-saved.js';
import { REUSE_START_MS, firstLine, idleWorkerFor, taskLabel as label } from './queue-reuse.js';
import { isBusy, workerPr, type WorkerPr } from '../shared/status.js';
import { cantHire, type OfficeHire } from './workers/hiring.js';
import type { QueueEvents, QueueWorkers } from './queue-types.js';
import type { TaskGuard } from './queue-auth.js';

export type { QueueEvents, QueueWorkers } from './queue-types.js';

export const DEFAULT_MAX_WORKERS = 3;
const MAX_TASKS = 100;
const PUMP_MS = 10_000;
/** A worker in one of these states is finished with its task (and can make room for the next one). */
const FINISHED = new Set<WorkerStatus>(['done', 'exited', 'offline']);
/** How long a finished task with no pull request waits before its worker counts as spare: the PR it just opened may not be listed yet. */
export const SETTLE_MS = 60_000;
/** How long a worker back from a restart may sit at its prompt before its task counts as stopped (see leftIdle). */
export const CARRIED_IDLE_MS = 60_000;
const RESTARTED = 'The office restarted while it was running';


/**
 * The 📋 task queue. Tasks (GitHub issues or free text) wait in order; whenever a desk is free and
 * fewer than `maxWorkers` of them are running, the next one is seated as a worktree worker. A running
 * task finishes when its worker ends its turn, stops, or is sent home. Finished workers stay at
 * their desks to be looked at. Once one has been looked at and has no pull request still open, it's
 * spare: the next task takes its desk instead of a new one (see `spare`). The others stay until no
 * desk is left for the next task. Before any of that, a task goes to a worker already here that's
 * idle and has the task's job (see queue-reuse.ts), whoever hired it. A task whose worker is still there after the office
 * restarts is still running (see `restore` and `hold`).
 */
export class TaskQueue {
  private tasks: QueueTask[] = [];
  private maxWorkers = DEFAULT_MAX_WORKERS;
  private statePath: string;
  private timer: NodeJS.Timeout;
  private pumping = false;
  private again = false;
  /** Set on shutdown: the workers' exit events must not seat anyone into a dying office. */
  private stopped = false;
  private lastStatus = new Map<string, WorkerStatus>();
  /** The pull requests GitHub last sent, for where each finished worker's work stands. */
  private pulls: GhPull[] = [];
  /** Waiting for the workers to be back after a restart (see hold): nothing is finished or seated meanwhile. */
  private held = false;
  /**
   * The tasks that were running as the last office stopped, until their workers say how they stand:
   * each with when its worker was first seen back at its prompt (see leftIdle).
   */
  private carried = new Map<string, number | undefined>();
  /** Tasks just given to a worker already here, with when: its status still says how its last task ended until it gets going (see REUSE_START_MS). */
  private handed = new Map<string, number>();

  constructor(
    dataDir: string,
    private workers: QueueWorkers,
    /** Seat workers in their own git worktree (only when the project is a git repo). */
    private useWorktree: boolean,
    private events: QueueEvents,
  ) {
    this.statePath = path.join(dataDir, 'queue.json');
    this.restore();
    // Tasks whose job was still being worked out as the last office stopped.
    for (const t of this.tasks) if (t.matching) this.match(t);
    this.timer = setInterval(() => this.pump(), PUMP_MS);
  }

  state(): QueueState {
    return { tasks: this.tasks.map((t) => ({ ...t })), maxWorkers: this.maxWorkers };
  }

  get limit(): number {
    return this.maxWorkers;
  }

  /**
   * Queues a task. With no `provider`, it runs on the office's default worker, model and effort
   * included. `owner` is the account adding it, whose sign-ins its worker will run on, and `role`
   * the job it goes to: one picked by name, 'general' for none, or (the default) 'auto', which has the
   * office's model read the task and pick, a project manager included. The task waits to be seated
   * until it has. `office` is who answers for a task with no owner (the shared password's admin
   * guest): only admins queue work for the office's own workers.
   */
  add(prompt: string, by: string, title?: string, issue?: number, provider?: AgentProvider, model?: string, effort?: AgentEffort, owner?: string, role: RoleChoice = 'auto', office?: OfficeHire): string | undefined {
    const cant = cantHire(this.workers.hiring, provider, owner, office);
    if (cant) return cant;
    if (provider === undefined) ({ provider, model, effort } = this.workers.officeDefault ?? { provider: this.workers.defaultProvider });
    if (!isAgentProvider(provider) || provider === 'visitor' || (provider === 'custom' && this.workers.defaultProvider !== 'custom')) return 'Unknown agent provider';
    const modelError = validateWorkerModel('agent', provider, model);
    if (modelError) return modelError;
    const effortError = validateWorkerEffort('agent', provider, effort);
    if (effortError) return effortError;
    const clean = prompt.replace(/\r\n?/g, '\n').trim();
    if (!clean) return 'Empty task';
    const full = this.refuses(issue);
    if (full) return full;
    const task: QueueTask = {
      id: randomBytes(6).toString('hex'),
      provider,
      model: takesModel(provider) ? model : undefined,
      effort: takesEffort(provider) ? effort : undefined,
      ...(isTaskRole(role) ? { role } : role === 'auto' ? { matching: true as const } : {}),
      issue,
      title: (title?.trim() || firstLine(clean)).slice(0, 120),
      prompt: clean,
      addedBy: by,
      ...(owner ? { owner } : {}),
      addedAt: Date.now(),
      status: 'queued',
    };
    this.tasks.push(task);
    this.changed();
    if (task.matching) this.match(task);
    else this.pump();
    return undefined;
  }

  /** Why a new waiting task (for `issue`, when it's one) can't go on the queue, if it can't. */
  private refuses(issue: number | undefined): string | undefined {
    if (issue !== undefined && this.tasks.some((t) => t.issue === issue && t.status !== 'done')) return `Issue #${issue} is already on the queue`;
    if (this.tasks.filter((t) => t.status !== 'done').length >= MAX_TASKS) return `The queue is full (${MAX_TASKS} tasks)`;
    return undefined;
  }

  /**
   * Takes in a task moved here from another floor's queue (see queue-transfer.ts), waiting or
   * finished, as it is: at the end of the queue, still being matched to a job if it was.
   */
  adopt(t: QueueTask): string | undefined {
    if (t.status === 'running') return 'A running task stays with its worker';
    if (this.tasks.some((x) => x.id === t.id)) return 'That task is already on this queue';
    const full = t.status === 'queued' ? this.refuses(t.issue) : undefined;
    if (full) return full;
    const task = { ...t };
    this.tasks.push(task);
    this.changed();
    if (task.matching) this.match(task);
    else this.pump();
    return undefined;
  }

  /** Has the task's job worked out, then lets it be seated. */
  private match(t: QueueTask) {
    const text = `${t.title}\n${t.prompt}`;
    const settle = (role: WorkerRole | undefined) => {
      if (!t.matching) return;
      delete t.matching;
      if (isTaskRole(role)) t.role = role; // never a key manager: it would be handed the task (queue-reuse.ts)
      this.changed();
      this.pump();
    };
    const asked = this.workers.matchRole?.(text);
    if (!asked) return settle(roleFor(text));
    void asked.then((m) => settle(m.role), () => settle(roleFor(text)));
  }

  /** Takes a task off. `may` says whether whoever asks can (see queue-auth.ts), as do move, retry and clear. */
  remove(taskId: string, may: TaskGuard): string | undefined {
    const t = this.tasks.find((x) => x.id === taskId);
    if (!t) return 'No such task';
    const no = may(t);
    if (no) return no;
    if (t.status === 'running') return `${t.workerName ?? 'Its worker'} is on it — send the worker home to stop it`;
    this.tasks.splice(this.tasks.indexOf(t), 1);
    this.changed();
    this.pump();
    return undefined;
  }

  /**
   * Takes an issue's waiting task off the queue (a running one carries on), if `may` says whoever asks
   * can: a worker took the issue on, or (ISSUE_CLOSED) it was closed. Returns whether there was one, or
   * why it stays.
   */
  dropIssue(issue: number, may: TaskGuard): boolean | string {
    const i = this.tasks.findIndex((t) => t.issue === issue && t.status === 'queued');
    if (i < 0) return false;
    const no = may(this.tasks[i]);
    if (no) return no;
    this.tasks.splice(i, 1);
    this.changed();
    return true;
  }

  /** Moves a queued task one place up (-1) or down (+1) among the queued tasks. */
  move(taskId: string, delta: -1 | 1, may: TaskGuard): string | undefined {
    const queued = this.tasks.filter((t) => t.status === 'queued');
    const i = queued.findIndex((t) => t.id === taskId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= queued.length) return;
    const no = may(queued[i]);
    if (no) return no;
    const a = this.tasks.indexOf(queued[i]);
    const b = this.tasks.indexOf(queued[j]);
    [this.tasks[a], this.tasks[b]] = [this.tasks[b], this.tasks[a]];
    this.changed();
    this.pump();    return undefined;
  }

  /** Puts a finished task back at the end of the queue. */
  retry(taskId: string, may: TaskGuard): string | undefined {
    const t = this.tasks.find((x) => x.id === taskId);
    if (!t) return 'No such task';
    const no = may(t);
    if (no) return no;
    if (t.status !== 'done') return 'That task is still on the queue';
    if (t.issue !== undefined && this.tasks.some((x) => x !== t && x.issue === t.issue && x.status !== 'done')) return `Issue #${t.issue} is already on the queue`;
    this.tasks.splice(this.tasks.indexOf(t), 1);
    const fresh: QueueTask = { id: t.id, provider: t.provider, model: t.model, effort: t.effort, role: t.role, issue: t.issue, title: t.title, prompt: t.prompt, addedBy: t.addedBy, owner: t.owner, addedAt: Date.now(), status: 'queued' };
    this.tasks.push(fresh);
    this.changed();
    this.pump();
    return undefined;
  }

  /** Forgets the finished tasks that `mine` picks out (whoever asks may only clear what they may change). */
  clear(mine: (t: QueueTask) => boolean) {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.status !== 'done' || !mine(t));
    if (this.tasks.length !== before) this.changed();
  }

  setLimit(n: number) {
    const v = Math.max(0, Math.min(SEATS.length, Math.floor(n)));
    if (!Number.isFinite(v) || v === this.maxWorkers) return;
    this.maxWorkers = v;
    this.changed();
    this.pump();
  }

  /** A worker changed. Cheap unless its status moved, which can free a slot or finish a task. */
  onWorker(info: WorkerInfo) {
    // It switched to a branch of its own (see Workers.syncBranch): its task's pull request comes from there.
    const branch = info.worktree?.branch;
    const moved = branch ? this.tasks.filter((t) => t.workerId === info.id && ((t.branch && t.branch !== branch) || (!t.branch && t.status !== 'queued' && t.reusedFrom && t.reusedFrom !== branch))) : [];
    for (const t of moved) t.branch = branch;
    if (moved.length) this.changed();
    if (this.lastStatus.get(info.id) === info.status) return;
    this.lastStatus.set(info.id, info.status);
    this.pump();
  }

  onWorkerGone(workerId: string) {
    this.lastStatus.delete(workerId);
    this.pump();
  }

  /** Fresh pull requests from GitHub: link each task to the PR that closes its issue (or came from its branch). */
  onPulls(pulls: GhPull[]) {
    this.pulls = pulls;
    let changed = false;
    for (const t of this.tasks) {
      if (t.status === 'queued') continue;
      const since = (t.startedAt ?? t.addedAt) - 60_000;
      const match = pulls
        .filter((p) => (t.branch && p.headRefName === t.branch) || (t.issue !== undefined && p.closes.includes(t.issue) && Date.parse(p.createdAt) >= since))
        .sort((a, b) => Number(b.headRefName === t.branch) - Number(a.headRefName === t.branch) || b.createdAt.localeCompare(a.createdAt))[0];
      if (!match) continue;
      const pr = { number: match.number, url: match.url, state: match.isDraft ? 'DRAFT' : match.state, title: match.title };
      if (t.pr && t.pr.number === pr.number && t.pr.state === pr.state && t.pr.title === pr.title) continue;
      t.pr = pr;
      changed = true;
    }
    if (changed) this.changed();
    // A pull request that merged leaves its worker spare, for a task that was waiting on a seat.
    this.pump();
  }

  /**
   * Holds the queue until the workers from before a restart are back (`ready`, see Workers.start):
   * until then they all read as asleep, which would finish every running task and hire for the next.
   */
  hold(ready: Promise<unknown>) {
    this.held = true;
    const release = () => {
      this.held = false;
      this.pump();
    };
    void ready.then(release, release);
  }

  /** Finishes tasks whose worker stopped, then seats queued tasks while there's room. */
  pump() {
    if (this.stopped || this.held) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        this.reconcile();
        this.seat();
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  shutdown() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  // ---------------------------------------------------------------------------

  /** The task was running as the office stopped, and its worker didn't carry on with it. */
  private cutOff(t: QueueTask) {
    this.carried.delete(t.id);
    t.status = 'done';
    t.outcome = 'exited';
    t.finishedAt = Date.now();
    t.error = RESTARTED;
  }

  /**
   * Whether a task carried over a restart turns out to have stopped with the old office: its worker
   * is back at its prompt and stays there, with nothing to carry on with. One that's at work again,
   * or asking something, is a running task like any other from then on.
   */
  private leftIdle(t: QueueTask, w: WorkerInfo): boolean {
    if (!this.carried.has(t.id) || w.status === 'starting') return false;
    if (w.status !== 'idle') {
      this.carried.delete(t.id);
      return false;
    }
    // A worker starting up passes through its prompt on the way to its turn.
    const since = this.carried.get(t.id);
    if (since === undefined) this.carried.set(t.id, Date.now());
    return since !== undefined && Date.now() - since >= CARRIED_IDLE_MS;
  }

  private reconcile() {
    const byId = new Map(this.workers.list().map((w) => [w.id, w]));
    let changed = false;
    let done = false;
    for (const t of this.tasks) {
      if (t.status !== 'running' || !t.workerId) continue;
      const w = byId.get(t.workerId);
      if (!w) this.finish(t, 'killed');
      else if (this.handed.has(t.id) && (isBusy(w.status) || Date.now() - this.handed.get(t.id)! < REUSE_START_MS)) {
        // Handed to a worker already here: until it gets going, its status is still its last task's.
        if (isBusy(w.status)) this.handed.delete(t.id);
        continue;
      } else if (FINISHED.has(w.status) || (this.handed.has(t.id) && w.status === 'idle')) {
        // One still in `handed` never got going on it.
        done = this.finish(t, w.status === 'done' && !this.handed.has(t.id) ? 'done' : 'exited') || done;
        if (t.outcome === 'exited' && this.carried.has(t.id)) t.error = RESTARTED;
      } else if (this.leftIdle(t, w)) {
        this.cutOff(t);
        this.events.toast(`📋 ${t.workerName ?? 'Its worker'} stopped before finishing ${label(t)} — requeue it from the queue board`, 'warn');
      } else continue;
      this.handed.delete(t.id);
      this.carried.delete(t.id);
      changed = true;
    }
    if (!changed) return;
    this.changed();
    // A task finishing is what empties the queue; removing or clearing tasks doesn't count.
    if (done && this.tasks.every((t) => t.status === 'done')) this.events.emptied();
  }

  /** Returns whether the task got done (rather than stopping short). */
  private finish(t: QueueTask, outcome: NonNullable<QueueTask['outcome']>): boolean {
    t.status = 'done';
    t.outcome = outcome;
    t.finishedAt = Date.now();
    const who = t.workerName ?? 'Its worker';
    if (outcome === 'done') {
      this.events.toast(`📋 ${who} finished ${label(t)}`, 'info');
      // The worker most likely just opened the PR; go and link it.
      this.events.refreshGitHub();
    } else if (outcome === 'exited') this.events.toast(`📋 ${who} stopped before finishing ${label(t)} — requeue it from the queue board`, 'warn');
    return outcome === 'done';
  }

  /**
   * The queue's own tasks at work: the slots under its limit. Workers hired by hand, board agents and
   * meetings don't hold one, and nor does a worker left at its prompt after a restart; the office's
   * worker limit (`room`) is what caps everyone together.
   */
  private busy(): number {
    return this.tasks.filter((t) => t.status === 'running').length;
  }

  /** A free desk (in the back office too, as far as it's built), else a free bean bag. */
  private freeDesk(): string | undefined {
    return nextFreeSeat((id) => this.workers.deskOccupied(id), this.workers.wing?.() ?? 0)?.id;
  }

  /**
   * Sends home a worker the queue hired whose task is finished, and returns its seat for the next
   * task: `pick`, or with no desk or bean bag free, whichever finished one nobody is looking at
   * (see `recyclable`).
   */
  private recycleDesk(pick: { t: QueueTask; w: WorkerInfo; pr?: WorkerPr } | undefined = this.recyclable()): string | undefined {
    if (!pick) return undefined;
    const merged = pick.pr?.state === 'merged' ? pick.pr.number : undefined;
    const done = this.workers.kill(pick.w.id, undefined, this.pulls.find((p) => p.number === merged)?.headRefOid);
    this.events.toast(`📋 ${pick.w.name} went home after ${label(pick.t)} to make room for the next task`, 'info');
    void done.then(({ note, error }) => {
      if (note) this.events.toast(note, 'info');
      if (error) this.events.toast(error, 'warn');
    });
    return pick.w.deskId;
  }

  /** The queue's workers whose task is finished, at rest with nobody at their terminal, each with its task. */
  private finished(): { t: QueueTask; w: WorkerInfo }[] {
    const byId = new Map(this.workers.list().map((w) => [w.id, w]));
    return this.tasks
      .filter((t) => t.status === 'done' && t.workerId && byId.has(t.workerId))
      .map((t) => ({ t, w: byId.get(t.workerId!)! }))
      .filter(({ w }) => !isBusy(w.status) && w.viewers.length === 0 && !this.tasks.some((x) => x.status === 'running' && x.workerId === w.id));
  }

  /**
   * The finished worker recycleDesk would send home when nothing else is free, if there is one.
   * Workers with a linked PR go first: their work is delivered.
   */
  private recyclable(): { t: QueueTask; w: WorkerInfo } | undefined {
    return this.finished().sort((a, b) => Number(!!b.t.pr) - Number(!!a.t.pr) || (a.t.finishedAt ?? 0) - (b.t.finishedAt ?? 0))[0];
  }

  /**
   * A finished worker with nothing left to wait for, whose desk the next task takes before a new
   * one: someone has looked at it since it stopped, and it has no pull request still open (its PR
   * merged, the same call as the purple bubble, or it never had one and has had time to open it).
   * Merged ones go first, then whoever finished longest ago.
   */
  private spare(): { t: QueueTask; w: WorkerInfo; pr?: WorkerPr } | undefined {
    const now = Date.now();
    return this.finished()
      .map((f) => ({ ...f, pr: workerPr(f.w, this.pulls, this.tasks) }))
      .filter(({ t, w, pr }) => w.acked && !w.prOpening && pr?.state !== 'open' && (pr || now - (t.finishedAt ?? 0) >= SETTLE_MS))
      .sort((a, b) => Number(!!b.pr) - Number(!!a.pr) || (a.t.finishedAt ?? 0) - (b.t.finishedAt ?? 0))[0];
  }

  private seat() {
    let changed = false;
    for (const t of this.tasks) {
      if (t.status !== 'queued') continue;
      if (this.busy() >= this.maxWorkers) break;
      // A spent budget holds the queue instead of failing every task; the pump seats them once hiring resumes.
      if (this.events.hiringPaused()) break;
      // Its job isn't known yet: the tasks behind it wait their turn.
      if (t.matching) break;
      // Whoever queued it can't hire any more (their account is gone, or the shared password is off for
      // one of the office's): it fails now, before a finished worker is sent home to make room for it.
      const cant = cantHire(this.workers.hiring, t.provider ?? this.workers.defaultProvider, t.owner, this.officeHire(t));
      if (cant) {
        this.fail(t, cant);
        changed = true;
        continue;
      }
      // A worker already here, idle, with the task's job takes it before anyone new is hired.
      if (this.reuse(t)) {
        changed = true;
        continue;
      }
      // So does an office at its worker limit (--max-workers), unless one of the queue's own finished
      // workers going home makes room. Over the limit (it was just lowered), it waits for people to send some home.
      const room = this.events.room?.() ?? Infinity;
      if (room < 0) break;
      // A finished worker that's been looked at and has nothing open goes home for it, before the
      // queue takes another desk: idle workers don't pile up while new ones are hired.
      const spare = this.spare();
      const free = !spare && room > 0 ? this.freeDesk() : undefined;
      if (!spare && !free && !this.recyclable()) break;
      // Its worktree starts from what's on GitHub now, PRs merged since included: fetch that first,
      // and come back to seat it once it's in.
      const fetching = this.useWorktree ? this.workers.fetchBase?.() : undefined;
      if (fetching) {
        void fetching.then(() => this.pump());
        break;
      }
      const desk = spare ? this.recycleDesk(spare) : free ?? this.recycleDesk();
      if (!desk) break;
      const note = this.useWorktree ? this.events.worktreeNote?.() ?? PROMPTS['queue.worktree'].text : '';
      const r = this.workers.spawn(desk, `${t.addedBy} (queue)`, note ? `${t.prompt}\n\n${note}` : t.prompt, this.useWorktree, 'agent', t.provider ?? this.workers.defaultProvider, t.model, t.effort, undefined, t.owner, [], { office: this.officeHire(t), ...(t.role ? { role: t.role } : {}) });
      changed = true;
      if (typeof r === 'string') {
        this.fail(t, r);
        continue;
      }
      t.branch = r.worktree?.branch;
      this.started(t, r);
      this.events.toast(`📋 ${r.name}${t.role ? `, ${ROLE_META[t.role].label.toLowerCase()},` : ''} sat down at ${DESK_BY_ID.get(desk)?.label ?? 'a desk'} to work on ${label(t)}`, 'info');
    }
    if (changed) this.changed();
  }

  /** Who answers for a task with no owner: the shared password's admin guest, who queued it (see workers/hiring.ts). */
  private officeHire = (t: QueueTask): OfficeHire | undefined => (t.owner ? undefined : 'guest');

  /** It couldn't be started: done, failed, and why. */
  private fail(t: QueueTask, why: string) {
    Object.assign(t, { status: 'done', outcome: 'failed', error: why, finishedAt: Date.now() });
    this.events.toast(`📋 Couldn't start ${label(t)}: ${why}`, 'error');
  }

  /** The task is `w`'s now. */
  private started(t: QueueTask, w: WorkerInfo) {
    t.status = 'running';
    t.workerId = w.id;
    t.workerName = w.name;
    t.startedAt = Date.now();
    t.error = undefined;
    this.lastStatus.set(w.id, w.status);
    if (t.issue === undefined) return;
    const issue = t.issue;
    void this.events.claimIssue(issue, t.owner).then((err) => {
      if (err) this.events.toast(`Couldn't assign issue #${issue} on GitHub: ${err}`, 'warn');
    });
  }

  /**
   * Gives the task to a worker already here that's idle and has its job (see idleWorkerFor), typed
   * to it as its next prompt, or woken with it when it's asleep. Returns whether one took it.
   */
  private reuse(t: QueueTask): boolean {
    const { prompt, resume, ownerOf } = this.workers;
    if (!prompt || !resume || !ownerOf) return false;
    const w = idleWorkerFor(t, { workers: this.workers.list(), pulls: this.pulls, tasks: this.tasks, worktrees: this.useWorktree, defaultProvider: this.workers.defaultProvider, ownerOf: (id) => ownerOf.call(this.workers, id), settleMs: SETTLE_MS, now: Date.now() });
    if (!w) return false;
    const base = w.worktree?.from;
    const note = !w.worktree ? '' : (this.events.reuseNote?.(base ?? 'main') ?? fillPrompt(PROMPTS['queue.reuse'].text, { base: base ?? 'main' }));
    const text = note ? `${t.prompt}\n\n${note}` : t.prompt;
    const asleep = w.status === 'exited' || w.status === 'offline';
    let err = asleep ? resume.call(this.workers, w.id, text) : prompt.call(this.workers, w.id, text, `${t.addedBy} (queue)`);
    if (err === 'Worker is not running') err = resume.call(this.workers, w.id, text);
    // It couldn't take it after all: a new worker is hired for it instead.
    if (err) return false;
    t.branch = undefined;
    t.reusedFrom = w.worktree?.branch;
    this.handed.set(t.id, Date.now());
    this.started(t, w);
    this.events.toast(`📋 ${w.name}${t.role ? `, ${ROLE_META[t.role].label.toLowerCase()},` : ''} was free and took ${label(t)}`, 'info');
    return true;
  }

  private changed() {
    this.persist();
    this.events.update(this.state());
  }

  private persist() {
    try {
      writeFileAtomic(this.statePath, JSON.stringify({ maxWorkers: this.maxWorkers, tasks: this.tasks }, null, 2));
    } catch {
      // disk issues shouldn't take the office down
    }
  }

  private restore() {
    if (!existsSync(this.statePath)) return;
    try {
      const saved = JSON.parse(readFileSync(this.statePath, 'utf8')) as { maxWorkers?: number; tasks?: Partial<QueueTask>[] };
      if (typeof saved.maxWorkers === 'number' && Number.isFinite(saved.maxWorkers)) this.maxWorkers = Math.max(0, Math.min(SEATS.length, Math.floor(saved.maxWorkers)));
      const here = new Set(this.workers.list().map((w) => w.id));
      for (const s of saved.tasks ?? []) {
        const t = savedTask(s, this.workers.defaultProvider);
        if (!t) continue;
        // Its worker outlives the office (its terminal keeps running, or it wakes and carries on), so
        // the task is still running, and holds its slot: calling it stopped got it requeued, and a
        // second worker hired for work the first was still doing. Only one whose worker is gone stopped.
        if (t.status === 'running') {
          if (t.workerId && here.has(t.workerId)) this.carried.set(t.id, undefined);
          else this.cutOff(t);
        }
        this.tasks.push(t);
      }
    } catch {
      // corrupt state file: start with an empty queue
    }
  }
}

