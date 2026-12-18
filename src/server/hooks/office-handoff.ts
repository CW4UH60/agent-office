// `office-workers handoff` (POST /office/workers/handoff): a worker hands its work to another
// account. Everything it sends is checked here, and only links and a short note go on: the
// receiver's own `asked` rule says what's done with them, at once when the receiver trusts the
// sender's account, else once they say OK in ⚙️ Settings → Hand-offs.
import { execFile } from 'node:child_process';
import type { WorkerInfo } from '../../shared/protocol.js';
import type { Floor } from '../floor.js';
import { principal, prOnFloor, readHandoffAsk } from '../handoff-payload.js';
import { agentName } from '../handoffs.js';
import { crossSeating, notifyPending, seat, whoIs } from '../office/handoffs.js';
import type { Ctx } from '../office/context.js';

/** How many hand-offs one account's workers may have waiting on another's OK at once. */
const MAX_FROM_ONE = 10;

/**
 * Whether `branch` is on the floor's origin: true or false when git could tell, undefined when it
 * couldn't (no network, no sign-in), which doesn't stop a hand-off.
 */
export function branchOnOrigin(dir: string, branch: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { cwd: dir, timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) =>
      resolve(err ? undefined : stdout.trim().length > 0),
    );
  });
}

export type HandoffAnswer = { status: number; body: Record<string, unknown> };

/** Hands `me`'s work over as `body` asks; `onOrigin` checks a branch (branchOnOrigin, but tests pass their own). */
export async function handOff(ctx: Ctx, floor: Floor, me: WorkerInfo, body: unknown, onOrigin = branchOnOrigin): Promise<HandoffAnswer> {
  const no = (status: number, error: string): HandoffAnswer => ({ status, body: { error } });
  const ask = readHandoffAsk(body);
  if (typeof ask === 'string') return no(400, ask);
  if (!ctx.accounts.any) return no(400, 'This office has no accounts, so there is nobody to hand work to: tell a worker with office-workers tell instead');
  // Two rules can't pass work back and forth for ever.
  if (ctx.handoffs.isSeated(me.id)) return no(400, 'A worker a hand-off seated hands nothing on: leave what you found on the pull request');
  const to = ctx.accounts.get(ask.to) ?? ctx.accounts.byName(ask.to);
  if (!to) return no(404, `No account here is called ${ask.to}`);
  const pr = ask.pr ? prOnFloor(ask.pr, floor.def) : undefined;
  if (typeof pr === 'string') return no(400, pr);
  const sender = floor.workers.ownerOf(me.id);
  const from = principal(sender);
  // Before git is asked anything: a worker that keeps handing over is stopped here.
  const waiting = () => ctx.handoffs.view(to.id, false, []).pending?.filter((p) => p.from === from).length ?? 0;
  if (waiting() >= MAX_FROM_ONE) return no(429, `${MAX_FROM_ONE} hand-offs from ${whoIs(ctx, sender)} already wait for ${to.name}'s OK`);
  if (ask.branch && (await onOrigin(floor.dir, ask.branch)) === false) return no(400, `There's no branch ${ask.branch} on origin: push it first`);
  if (!ctx.floors.has(floor.id) || floor.workers.get(me.id) !== me) return no(410, 'You or your floor went');

  const data = { ...(pr ? { pr: pr.url } : {}), ...(ask.branch ? { branch: ask.branch } : {}), ...(ask.title ? { title: ask.title } : {}), ...(ask.note ? { note: ask.note } : {}) };
  const rule = ctx.handoffs.askedRule(to.id, floor.id, sender);
  if (rule && ctx.handoffs.trusts(to.id, from)) {
    const r = await seat(ctx, floor, crossSeating(ctx, rule, to.id, { owner: sender, workerId: me.id, workerName: me.name }, data));
    if (typeof r === 'string') return no(409, `Couldn't seat ${to.name}'s worker: ${r}`);
    ctx.toastFloor(floor, `🤝 ${me.name} handed its work to ${to.name}: ${r.name} (${agentName(rule.to)}) is on it`);
    return { status: 200, body: { ok: true, seated: { id: r.id, name: r.name }, to: to.name } };
  }
  if (waiting() >= MAX_FROM_ONE) return no(429, `${MAX_FROM_ONE} hand-offs from ${whoIs(ctx, sender)} already wait for ${to.name}'s OK`);
  const p = ctx.handoffs.addPending(to.id, { from, fromName: whoIs(ctx, sender), floor: floor.id, worker: { id: me.id, name: me.name }, ...(rule ? { rule: rule.id } : {}), ...data });
  notifyPending(ctx, to.id, p);
  ctx.toastFloor(floor, `🤝 ${me.name} handed its work to ${to.name}, who has to say OK`);
  return { status: 202, body: { ok: true, pending: true, to: to.name, expires: new Date(p.expires).toISOString() } };
}
