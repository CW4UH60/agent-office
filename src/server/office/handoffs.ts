// Seats the workers the hand-off rules call for (see ../handoffs.ts): one pass over the building,
// run every few seconds from services.ts. Also what waits for someone's OK, and each person's own
// view of it all.
import { nextFreeSeat } from '../../shared/layout.js';
import { glabText } from '../../shared/forge-words.js';
import type { AgentEffort, AgentProvider, HandoffPayload, HandoffRule, PendingHandoff, WorkerInfo } from '../../shared/protocol.js';
import { isAgentProvider } from '../../shared/providers.js';
import { agentName, crossAccount, doing, handoffPrompt } from '../handoffs.js';
import { crossPrompt, mayAct, principal, prOnFloor, unmark, validBranch, TITLE_MAX, type HandoffTask } from '../handoff-payload.js';
import type { Floor } from '../floor.js';
import type { OfficeHire } from '../workers/hiring.js';
import type { Client } from './client.js';
import type { Ctx } from './context.js';

/** How often the office looks for work to hand over. */
export const HANDOFF_EVERY_MS = 10_000;

let running = false;

/** The building's floors as the rules see them: each worker with whose it is. */
const floorsOf = (ctx: Ctx) => [...ctx.floors.values()].map((f) => ({ id: f.id, workers: f.workers.list(), ownerOf: (id: string) => f.workers.ownerOf?.(id) }));

/** An account's name (or the office's), for toasts and prompts. */
export const whoIs = (ctx: Ctx, owner: string | undefined) => (owner ? (ctx.accounts.get(owner)?.name ?? 'an account that’s gone') : 'the office');

const trusts = (ctx: Ctx) => (owner: string, who: string) => ctx.handoffs.trusts(owner, who);

/** What a worker's own work is, as links: only what the office checked goes into another account's prompt. */
export function payloadOf(floor: Pick<Floor, 'def'>, w: WorkerInfo): HandoffPayload {
  const pr = w.pr?.url ? prOnFloor(w.pr.url, floor.def) : undefined;
  const branch = w.worktree?.branch;
  const title = unmark(w.task?.name ?? '', TITLE_MAX);
  return { ...(pr && typeof pr !== 'string' ? { pr: pr.url } : {}), ...(branch && validBranch(branch) ? { branch } : {}), ...(title ? { title } : {}) };
}

/** Who sets a worker down and what it's told. */
interface Seating {
  to: AgentProvider;
  model?: string;
  effort?: AgentEffort;
  /** The account it runs as; none for the office's own, which only an admin's rule hires (see workers/hiring.ts). */
  owner?: string;
  /** For one with no owner: a building-wide rule answers for it, which only admins make ('rule'). */
  office?: OfficeHire;
  prompt: string;
  by: string;
  /**
   * The worker it may report back to whatever the trust lists say: one a building-wide rule (which
   * admins set up) or the owner's own rule seated it for.
   */
  reportsTo?: string;
}

/** Seats a hand-off's worker at a free desk on `floor`; a string says why it couldn't. */
export async function seat(ctx: Ctx, floor: Floor, s: Seating): Promise<WorkerInfo | string> {
  const to = agentName(s.to);
  if (!floor.project.agentProviders.includes(s.to)) return `the office can't hire ${to} workers here`;
  const desk = nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing)?.id;
  if (!desk) return 'every desk is taken';
  const prompt = floor.def.remote ? glabText(s.prompt) : s.prompt;
  const worktree = !!floor.project.branch;
  if (worktree) await floor.workers.fetchBase();
  if (!ctx.floors.has(floor.id)) return 'the floor closed';
  const r = floor.workers.spawn(desk, s.by, prompt, worktree, 'agent', s.to, s.model, s.effort, undefined, s.owner, [], { office: s.office });
  if (typeof r === 'string') return r;
  ctx.handoffs.markSeated(r.id, s.reportsTo);
  return r;
}

/**
 * Seats a worker for work from another account's worker, on the receiver's own instructions: only
 * the payload goes in, as data. Its prompt says to tell the sender's worker what it found when the
 * sender's owner trusts the receiver, and to comment on the pull request otherwise.
 */
export function crossSeating(ctx: Ctx, task: HandoffTask & { to: AgentProvider; model?: string; effort?: AgentEffort }, receiver: string | undefined, from: { owner: string | undefined; workerId: string; workerName: string }, data: HandoffPayload): Seating {
  const tell = mayAct(receiver, from.owner, trusts(ctx));
  const sender = { account: whoIs(ctx, from.owner), worker: from.workerName, workerId: from.workerId };
  return {
    to: task.to,
    model: task.model,
    effort: task.effort,
    owner: receiver,
    // No receiver: a building-wide rule's, which runs as the office.
    ...(receiver === undefined ? { office: 'rule' as const } : {}),
    prompt: crossPrompt(task, sender, data, tell),
    // No lasting leave to report back: office-workers tell checks the sender's trust each time.
    by: `${unmark(sender.account, 24)} (hand-off)`,
  };
}

/** Tells the receiver, wherever they are in the office, that a hand-off waits for their OK. */
export function notifyPending(ctx: Ctx, owner: string, p: PendingHandoff) {
  const what = p.pr ? `PR #${/\/(\d+)$/.exec(p.pr)?.[1] ?? ''}` : p.branch ? `branch ${p.branch}` : 'some work';
  const text = `🤝 ${p.fromName}'s worker ${unmark(p.worker.name, 40)} handed you ${what}: it waits for your OK in ⚙️ Settings → Hand-offs`;
  for (const c of ctx.clients.values()) if (c.accountId === owner) ctx.sendTo(c, { t: 'toast', text, level: 'info' });
}

/** Seats a worker for each rule set off since the last look, or puts it before its owner when they don't trust the sender. */
export async function runHandoffs(ctx: Ctx): Promise<void> {
  if (running) return;
  running = true;
  try {
    ctx.handoffs.expire();
    ctx.handoffs.tidy();
    for (const due of ctx.handoffs.due(floorsOf(ctx))) {
      // Once, whatever happens next: a hand-off that can't happen now isn't tried again and again.
      ctx.handoffs.markFired(due.key);
      const floor = ctx.floors.get(due.floor);
      if (!floor) continue;
      const { rule, worker: w } = due;
      const to = agentName(rule.to);
      let s: Seating;
      // A building-wide rule runs on the office's own sign-ins, for everyone: what an account's worker
      // was asked and says it did never reaches that worker as words to follow, only as data.
      if (rule.owner === undefined && due.from !== undefined) {
        s = crossSeating(ctx, rule, undefined, { owner: due.from, workerId: w.id, workerName: w.name }, payloadOf(floor, w));
      } else if (!crossAccount(rule, due.from)) {
        // The receiver's own worker, or an office with no accounts: what it was asked and did comes along.
        s = { to: rule.to, model: rule.model, effort: rule.effort, owner: rule.owner, ...(rule.owner === undefined ? { office: 'rule' as const } : {}), prompt: handoffPrompt(rule, w, floor.project.branch ?? undefined), by: `${w.name} (hand-off)`, reportsTo: w.id };
      } else {
        const owner = rule.owner as string;
        const data = payloadOf(floor, w);
        const from = { owner: due.from, workerId: w.id, workerName: w.name };
        if (!ctx.handoffs.trusts(owner, principal(due.from))) {
          const p = ctx.handoffs.addPending(owner, { from: principal(due.from), fromName: whoIs(ctx, due.from), floor: floor.id, worker: { id: w.id, name: w.name }, rule: rule.id, ...data });
          notifyPending(ctx, owner, p);
          continue;
        }
        s = crossSeating(ctx, rule, owner, from, data);
      }
      const r = await seat(ctx, floor, s);
      if (typeof r === 'string') {
        ctx.toastFloor(floor, `🤝 Couldn't hand ${w.name}'s work to ${to}: ${r}`, 'warn');
        continue;
      }
      const what = w.pr ? `PR #${w.pr.number}` : 'its work';
      ctx.toastFloor(floor, `🤝 ${w.name} handed ${what} to ${r.name} (${to}) to ${doing(rule)}`);
    }
  } finally {
    running = false;
  }
}

/**
 * Takes a hand-off that waited for `c`'s OK: by the rule it set off when there still is one, else
 * with the agent and task they picked. Undefined when it went; a string says why not.
 */
export async function acceptPending(ctx: Ctx, c: Client, id: string, pick: { to?: AgentProvider; do?: 'review' | 'test' }): Promise<string | undefined> {
  if (!c.accountId) return 'Only an account takes hand-offs';
  const me = c.accountId;
  if (pick.to !== undefined && (!isAgentProvider(pick.to) || pick.to === 'visitor')) return 'Pick an agent the office runs';
  // Off the list before anything waits, so a second click can't seat a second worker.
  const p = ctx.handoffs.takePending(me, id);
  if (!p) return 'That hand-off is gone: it was taken, turned down, or ran out';
  const fail = (why: string) => {
    ctx.handoffs.putBack(me, p);
    return why;
  };
  const floor = ctx.floors.get(p.floor);
  if (!floor) return fail('That floor is closed for now');
  const rule: HandoffRule | undefined = p.rule ? ctx.handoffs.state().rules.find((r) => r.id === p.rule && r.owner === c.accountId) : undefined;
  const to = pick.to ?? rule?.to;
  const task: HandoffTask | undefined = pick.do ? { do: pick.do } : rule;
  if (!to || !task) return fail('Pick an agent, and whether it reviews or tests the work');
  const { id: _i, from, fromName: _n, floor: _f, worker, rule: _r, at: _a, expires: _e, ...data } = p;
  const owner = from === 'office' ? undefined : from;
  const s = crossSeating(ctx, { ...task, to, model: pick.to ? undefined : rule?.model, effort: pick.to ? undefined : rule?.effort }, me, { owner, workerId: worker.id, workerName: worker.name }, data);
  const r = await seat(ctx, floor, s).catch((err: Error) => err.message);
  if (typeof r === 'string') return fail(`Couldn't seat a worker for it: ${r}`);
  ctx.toastFloor(floor, `🤝 ${c.peer.name} took ${p.fromName}'s hand-off: ${r.name} (${agentName(to)}) is on it`);
  return undefined;
}

/** What `c` sees of hand-offs: their own rules, trust list and what waits for them. */
export function handoffsView(ctx: Ctx, c: Pick<Client, 'accountId'>) {
  const people = ctx.accounts.any ? ctx.accounts.state(new Set()).accounts.map((a) => ({ id: a.id, name: a.name })) : [];
  return ctx.handoffs.view(c.accountId, ctx.meOf(c.accountId).admin, people);
}

/** Sends everyone their own view of hand-offs, after anything changed. */
export function sendHandoffs(ctx: Ctx) {
  for (const c of ctx.clients.values()) if (!c.out) ctx.sendTo(c, { t: 'handoffs', state: handoffsView(ctx, c) });
}
