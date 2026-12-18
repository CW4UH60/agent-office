import type http from 'node:http';
import { notLeaving } from '../leave-on-merge.js';
import { findWorker, hiredRole, readHireRequest, readHomeRequest, readPrRequest, workerRow, type PullsView } from '../office-workers.js';
import { gh } from '../github.js';
import type { Floor } from '../floor.js';
import { deskBuilt, nextFreeSeat, type DeskDef } from '../../shared/layout.js';
import { teamDesk, teamNear } from '../../shared/team-tables.js';
import { chainUnder, ranksOf } from '../../shared/ranks.js';
import { KEY_MANAGER, ROLE_META, TASK_ROLES } from '../../shared/roles.js';
import type { WorkerInfo } from '../../shared/protocol.js';
import type { Ctx } from '../office/context.js';
import { str } from '../office/input.js';
import { readBody, send } from '../http/util.js';
import { mayAct } from '../handoff-payload.js';
import { handOff } from './office-handoff.js';
import { mrWords } from '../../shared/forge-words.js';
import { ADMINS_RUN_OPERATIONS, cantHire } from '../workers/hiring.js';
import { TELL_MAX, tellWorker } from '../tell.js';
import { agentActor, stillQueued, taskGuard } from '../queue-auth.js';

/**
 * Pull request `n` on a floor, for a worker to have as its own: one that's open, or merged and still
 * on the floor's list. A string says why it can't be.
 */
async function pullOf(floor: Floor, n: number, repo?: string): Promise<{ number: number; url: string } | string> {
  const here = floor.def.repo;
  if (repo && here && repo.toLowerCase() !== here.toLowerCase()) return `That pull request is in ${repo}, and this floor is ${here}`;
  const listed = floor.github.pulls.items.find((p) => p.number === n);
  let pr: { url: string; state: string } | undefined = listed;
  if (!pr) {
    try {
      pr = JSON.parse(await gh(['pr', 'view', String(n), '--json', 'url,state'], floor.dir)) as { url: string; state: string };
    } catch (err) {
      return `No pull request #${n} here: ${(err as Error).message}`;
    }
  }
  if (pr.state === 'CLOSED') return `PR #${n} was closed without merging`;
  // The office follows the open ones and the last ones merged: an older one would look open for good.
  if (!listed && pr.state === 'MERGED') return `PR #${n} merged too long ago for the office to follow: send the worker home by name instead`;
  return { number: n, url: pr.url };
}

/** What a key manager that tries anything but the list is told. */
export const KEY_MANAGER_LOOKS = "A key manager can see who works here, but not hire, tell or send home anyone, link pull requests or hand work off: answer key requests with office-keys, and ask a person for anything else";

/**
 * The floor's workers, for any worker on it (see office-workers.ts, and bin/office-workers.js, the
 * command and MCP server that call it): GET lists them, POST hires one, POST /home sends some home
 * (its worktree and branch go too, unless they hold work), POST /tell types a prompt to one, POST /pr
 * says which pull request is one's (for one the office couldn't tell by itself), POST /handoff hands
 * the asker's work to another account (office-handoff.ts). The worker's own hook token says who's
 * asking, and the floor hears who did what, as from anyone. A worker directs another account's
 * worker only when that account trusts the asker's (see mayAct): a prompt typed into someone's
 * worker runs on their sign-ins. A key manager only gets the list.
 */
export async function officeWorkers(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const workerId = url.searchParams.get('worker') ?? '';
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const floor = ctx.workerFloor(workerId);
  const me = floor?.workers.authenticate(workerId, token);
  if (!floor || !me) return send(res, 401, { error: 'Send your own AGENT_OFFICE_WORKER_ID as ?worker= and AGENT_OFFICE_HOOK_TOKEN as the bearer token' });
  // It reads what other agents write as their reasons, and one of them could talk it into this.
  if (me.role === KEY_MANAGER && (req.method !== 'GET' || url.pathname !== '/office/workers')) return send(res, 403, { error: KEY_MANAGER_LOOKS });
  // Workers on Operations are for admins to run, and a worker acts for whoever it runs as: not once they've stopped being one.
  const admins = floor.workers.hiring?.operations;
  const runsAs = floor.workers.ownerOf(me.id);
  if (req.method !== 'GET' && admins && runsAs !== undefined && !admins.admin(runsAs)) return send(res, 403, { error: ADMINS_RUN_OPERATIONS });
  const who = me.name;
  const view: PullsView = { pulls: floor.github.pulls.items, tasks: floor.queue.state().tasks, pullsOf: (id) => ctx.floors.get(id)?.github.pulls.items, words: floor.def.remote ? mrWords : undefined };
  const row = (id: string) => {
    const w = floor.workers.get(id);
    return w && workerRow(w, view, me.id, ranksOf(floor.workers.list()).get(id));
  };
  const action = url.pathname.slice('/office/workers'.length);
  const mine = floor.workers.ownerOf(me.id);
  const may = (w: WorkerInfo) => mayAct(mine, floor.workers.ownerOf(w.id), (owner, who) => ctx.handoffs.trusts(owner, who));
  const notYours = (w: WorkerInfo) => `${w.name} runs as another account, which doesn't trust yours`;
  if (req.method === 'GET' && !action) {
    const list = floor.workers.list();
    const spots = ranksOf(list);
    const free = nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing);
    return send(res, 200, {
      floor: { id: floor.id, name: floor.def.name, repo: floor.def.repo, branch: floor.project.branch },
      you: me.id,
      leaveOnMerge: ctx.leaveOnMerge.on,
      providers: floor.project.agentProviders,
      defaultProvider: floor.workers.officeDefault.provider,
      roles: Object.fromEntries(TASK_ROLES.map((r) => [r, ROLE_META[r].skills])),
      freeDesk: free?.id ?? null,
      ...(ctx.ledger.hiringPaused ? { hiringPaused: ctx.ledger.hiringPaused } : {}),
      workers: list.map((w) => workerRow(w, view, me.id, spots.get(w.id))),
    });
  }
  if (req.method !== 'POST' || !['', '/home', '/tell', '/pr', '/handoff'].includes(action)) return send(res, 405, { error: 'GET /office/workers, or POST to /office/workers, /office/workers/home, /office/workers/tell, /office/workers/pr or /office/workers/handoff' });
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return send(res, 400, { error: 'Send JSON' });
  }

  if (action === '/handoff') {
    const r = await handOff(ctx, floor, me, body);
    return send(res, r.status, r.body);
  }

  if (action === '/home') {
    const ask = readHomeRequest(body);
    if (typeof ask === 'string') return send(res, 400, { error: ask });
    type Outcome = { worker: string; id?: string; went?: boolean; note?: string; error?: string; skipped?: string };
    const results: Outcome[] = [];
    const going: { w: WorkerInfo; why?: string }[] = [];
    if (ask.merged) {
      for (const w of floor.workers.list()) {
        const landed = floor.landed(w);
        if (!landed) continue;
        const why = landed.prs?.length ? `its pull requests merged (${landed.prs.join(', ')})` : `PR #${landed.pr} merged`;
        const staying = w.id === me.id ? "that's you" : !may(w) ? 'another account’s, which doesn’t trust yours' : notLeaving(w);
        if (staying) results.push({ worker: w.name, id: w.id, skipped: `${why}, but it's ${staying}` });
        else going.push({ w, why });
      }
    } else {
      for (const key of ask.workers) {
        const w = findWorker(floor.workers.list(), key);
        if (typeof w === 'string') results.push({ worker: key, error: w });
        else if (w.id === me.id) results.push({ worker: w.name, id: w.id, error: "That's you: someone else has to send you home" });
        else if (!may(w)) results.push({ worker: w.name, id: w.id, error: notYours(w) });
        else if (!going.some((g) => g.w === w)) going.push({ w });
      }
    }
    // One at a time: git takes a lock on the repository's refs to delete a branch.
    for (const { w, why } of going) {
      if (floor.workers.get(w.id) !== w) {
        results.push({ worker: w.name, id: w.id, skipped: 'it had already gone' });
        continue;
      }
      ctx.toastFloor(floor, why ? `🏠 ${who} sent ${w.name} home: ${why}` : `${who} sent ${w.name} home`);
      const { note, error } = await floor.sendHome(w.id, ask.cleanup);
      if (note) ctx.toastFloor(floor, note);
      if (error) ctx.toastFloor(floor, error, 'warn');
      results.push({ worker: w.name, id: w.id, went: true, ...(note ? { note } : {}), ...(error ? { error } : {}) });
    }
    return send(res, 200, { results });
  }

  if (action === '/tell') {
    const b = (body ?? {}) as { worker?: unknown; prompt?: unknown };
    // The worker a hand-off seated this one for may hear back from it (only a hand-off within one side sets that: see runHandoffs).
    const told = tellWorker(ctx, floor, me, str(b.worker, 64), str(b.prompt, TELL_MAX + 1), { alsoMay: (w) => ctx.handoffs.reportsTo(me.id) === w.id });
    if (!told.ok) return send(res, told.status, { error: told.error === 'Say what to tell it' ? 'Say what to tell it: prompt' : told.error });
    return send(res, 200, { ok: true, worker: row(told.worker.id) });
  }

  if (action === '/pr') {
    const ask = readPrRequest(body);
    if (typeof ask === 'string') return send(res, 400, { error: ask });
    const w = ask.worker ? findWorker(floor.workers.list(), ask.worker) : me;
    if (typeof w === 'string') return send(res, 404, { error: w });
    if (w.kind !== 'agent') return send(res, 400, { error: `${w.name} is a shell, not an agent` });
    if (!may(w)) return send(res, 403, { error: notYours(w) });
    const pr = ask.pr === undefined ? undefined : await pullOf(floor, ask.pr, ask.repo);
    if (typeof pr === 'string') return send(res, 400, { error: pr });
    const err = floor.workers.linkPr(w.id, pr);
    if (err) return send(res, 404, { error: err });
    const whose = w.id === me.id ? 'its own' : `${w.name}'s`;
    ctx.toastFloor(floor, pr ? `${who} said PR #${pr.number} is ${whose}` : `${who} said ${w.id === me.id ? 'it has' : `${w.name} has`} no pull request`);
    return send(res, 200, { ok: true, worker: row(w.id) });
  }

  const ask = readHireRequest(body, floor.project.agentProviders);
  if (typeof ask === 'string') return send(res, 400, { error: ask });
  // It runs as whoever the asking worker runs as. One that runs as the office hires another of the
  // office's, which needs an admin to answer for it, so it can't once the office has accounts (see workers/hiring.ts).
  const owner = floor.workers.ownerOf(me.id);
  const cant = cantHire(floor.workers.hiring, ask.provider, owner);
  if (cant) return send(res, 403, { error: cant });
  // At its boss's table, with the rest of its team (see shared/team-tables.ts), when there's room there.
  const free = (d: DeskDef) => !floor.workers.deskOccupied(d.id) && deskBuilt(d, floor.plan.wing);
  const together = teamDesk(ctx.maps.plan().desks, teamNear(me, floor.workers.list(), ranksOf(floor.workers.list())), free);
  const desk = ask.desk ?? together ?? nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing)?.id;
  if (!desk) return send(res, 409, { error: 'Every desk and bean bag is taken: send someone home first' });
  // A model or effort is the office's default worker's unless it says whose.
  const provider = ask.provider ?? (ask.model || ask.effort ? floor.workers.officeDefault.provider : undefined);
  const worktree = ask.worktree ?? !!floor.project.branch;
  // Its worktree starts from what's on GitHub now, like one hired from a desk.
  if (worktree) await floor.workers.fetchBase();
  const role = await hiredRole(ask, floor.workers.matchRole);
  if (!ctx.floors.has(floor.id)) return send(res, 410, { error: 'This floor closed' });
  // It answers to the worker that hired it (see shared/ranks.ts).
  const r = floor.workers.spawn(desk, who, ask.prompt, worktree, 'agent', provider, ask.model, ask.effort, undefined, owner, [], { chain: chainUnder(me), ...(role ? { role } : {}) });
  if (typeof r === 'string') return send(res, 400, { error: r });
  ctx.toastFloor(floor, `${who} hired ${r.name}${ask.issue ? ` for issue #${ask.issue}` : ' with a task'}`);
  let note: string | undefined;
  if (ask.issue) {
    const n = ask.issue;
    // Its waiting task comes off only when it's the hiring worker's account's to change (see queue-auth.ts).
    const kept = floor.queue.dropIssue(n, taskGuard(agentActor(owner, (a) => ctx.meOf(a).admin, !ctx.accounts.any), floor));
    if (typeof kept === 'string') ctx.toastFloor(floor, (note = stillQueued(n, kept)), 'warn');
    const as = floor.actingAs(owner);
    if (typeof as === 'string') ctx.toastFloor(floor, `Couldn't assign issue #${n} on GitHub: ${as}`, 'warn');
    else void floor.github.claim(n, as).then((e) => e && ctx.toastFloor(floor, `Couldn't assign issue #${n} on GitHub: ${e}`, 'warn'));
  }
  send(res, 200, { ok: true, worker: row(r.id), ...(note ? { note } : {}) });
}
