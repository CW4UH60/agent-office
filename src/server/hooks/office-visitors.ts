// Visitors checking in, reporting and checking out (see ../visitors.ts): POST /office/visitors on the
// loopback hook port, with the dispatch token, like /office/dispatch. On purser.cloud the way in is
// the GitLab runner on this machine: a `visit` pipeline runs deploy/purser/agent-office-dispatch
// visit, which POSTs what it's given here (see .gitlab-ci.yml). The office's own POST /api/visit
// (see ../http/routes/cf-access.ts) takes the same body from an agent signed in through Cloudflare
// Access, and hands it to visitorAction below as that person.
//
// The body is JSON: `action` (join, update, leave, inbox, tell, list or help), who it is (`key`, the
// visitor's own name for its session, or the `id` it was given), and for join the `floor` (see
// findFloor) and `from`. join and update take a report too (name, status, activity, task, action,
// note, pr: see VisitorReport). tell sends a message to a worker on the visitor's floor: `to` (its
// name or id) and `message` (see tellVisitor). Every answer but list's and help's carries the
// messages typed to its desk since it last asked. join's and help's carry `actions`, the guide to
// what a visitor can do and how it should behave (../visit-actions.ts), and so does any other answer
// to a visitor that hasn't been given the guide as it is now: that's how a visitor already here hears
// of a new action.
//
// `owner` is an account's visitor code (see ../visitor-codes.ts). A visitor that joins with one is
// that account's, like a worker they hired: only they (and who they share it with) type to it, and
// nothing reports, reads its messages or checks out as it without the same code.
//
// In an office with accounts, every visitor is someone's: everything but list needs a code, and a
// join without one is turned away. A visitor already here from before that, and nobody's, becomes
// the account's whose code first comes with a call for it, just as though it had joined with it.
// On the shared password (no accounts) a visitor with no code is the office's own, as before.

import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { Ctx } from '../office/context.js';
import type { Floor } from '../floor.js';
import { DESK_BY_ID, nextFreeSeat } from '../../shared/layout.js';
import type { WorkerInfo } from '../../shared/protocol.js';
import { readBody, send } from '../http/util.js';
import { cleanText, feedFile, inboxFile, readVisitorReport, type VisitorReport } from '../visitors.js';
import { screenFile } from '../visitor-screens.js';
import { sendAccess } from '../office/access.js';
import { dispatcherName, findFloor, tokenMatches, DISPATCH_TOKEN_FILE } from './office-dispatch.js';
import { actionIs, forgetGuide, GUIDE, guideFor } from '../visit-actions.js';
import { TELL_MAX, cleanMessage, tellWorker } from '../tell.js';

/** A floor's data folder, where its visitors' feeds are (see Floor). */
const dataDirOf = (floor: Floor) => path.join(floor.def.dir, '.agent-office');

/** Which worker each visitor's own key is, kept in the office's data folder across restarts. */
class VisitorKeys {
  private file: string;
  private keys: Record<string, { floor: string; id: string }> = {};

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'visitors.json');
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (saved && typeof saved === 'object') this.keys = saved as typeof this.keys;
    } catch {
      // none yet
    }
  }

  get(key: string) {
    return Object.hasOwn(this.keys, key) ? this.keys[key] : undefined;
  }

  set(key: string, at: { floor: string; id: string } | undefined) {
    if (at) this.keys[key] = at;
    else delete this.keys[key];
    try {
      writeFileSync(this.file, JSON.stringify(this.keys, null, 2), { mode: 0o600 });
    } catch {
      // disk trouble shouldn't take the office down
    }
  }

  keyOf(id: string): string | undefined {
    return Object.keys(this.keys).find((k) => this.keys[k].id === id);
  }
}

const keysByOffice = new WeakMap<Ctx, VisitorKeys>();
const keysOf = (ctx: Ctx) => {
  let k = keysByOffice.get(ctx);
  if (!k) keysByOffice.set(ctx, (k = new VisitorKeys(ctx.cfg.dataDir)));
  return k;
};

/** A visitor's own name for its session: letters, digits and . _ : - only, up to 80. */
export function visitorKey(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.:-]{1,80}$/.test(value.trim()) ? value.trim() : undefined;
}

/**
 * Where a key is kept. A signed-in person's keys are theirs alone (`<account>/<key>`: a `/` is never
 * in a key, so these can't meet anyone else's), so two people's agents may both call themselves chat-1.
 */
const slotOf = (key: string | undefined, caller: string | undefined) => (key && caller ? `${caller}/${key}` : key);

/** The visitor `body` names, by its id or its key, with its floor; undefined when there's none (any more). */
function findVisitor(ctx: Ctx, body: Record<string, unknown>, slot: string | undefined): { floor: Floor; info: WorkerInfo } | undefined {
  const id = typeof body.id === 'string' ? body.id : slot ? keysOf(ctx).get(slot)?.id : undefined;
  if (!id) return undefined;
  const floor = ctx.workerFloor(id);
  const info = floor?.workers.get(id);
  return floor && info?.provider === 'visitor' ? { floor, info } : undefined;
}

/** What was typed to a visitor's desk since it last asked, taken off its inbox. */
export function takeInbox(dataDir: string, id: string): { at: number; text: string }[] {
  const file = inboxFile(dataDir, id);
  if (!existsSync(file)) return [];
  const taking = `${file}.taking`;
  try {
    renameSync(file, taking);
    const out: { at: number; text: string }[] = [];
    for (const line of readFileSync(taking, 'utf8').split('\n')) {
      try {
        const m = JSON.parse(line) as { at?: unknown; text?: unknown };
        const text = cleanText(m.text, 20000, true);
        if (text) out.push({ at: typeof m.at === 'number' ? m.at : Date.now(), text });
      } catch {
        // a blank or torn line
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    rmSync(taking, { force: true });
  }
}

/** Puts a report in a visitor's feed, for its screen to show and pass on. */
function feed(floor: Floor, id: string, r: VisitorReport) {
  appendFileSync(feedFile(dataDirOf(floor), id), `${JSON.stringify(r)}\n`, { mode: 0o600 });
}

const row = (floor: Floor, info: WorkerInfo) => ({ id: info.id, name: info.name, floor: { id: floor.id, name: floor.def.name }, desk: info.deskId, status: info.status });

/** What a visitor with no account's code hears, in an office with accounts. */
export const NEEDS_OWNER = 'This office only seats visitors that belong to an account: make a visitor code in ☰ → 🤝 Sharing and send it as VISIT_OWNER.';

/** POST /office/visitors (see the top of this file). */
export async function officeVisitors(ctx: Ctx, token: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const given = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!tokenMatches(token, given)) return send(res, 401, { error: `Send the token in the office's ${DISPATCH_TOKEN_FILE} file as the bearer token` });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST to /office/visitors' });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  } catch {
    return send(res, 400, { error: 'Send JSON' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Send a JSON object' });
  return visitorAction(ctx, body, res);
}

/**
 * Does what `body` asks. `caller` is the account the request was signed in as (POST /api/visit):
 * then every visitor it joins is that account's, and it reaches only that account's visitors, so
 * no visitor code is needed or looked at. Without one (the hook port) the visitor code decides.
 */
export function visitorAction(ctx: Ctx, body: Record<string, unknown>, res: http.ServerResponse, caller?: string) {
  const action = typeof body.action === 'string' ? body.action : 'update';
  const keys = keysOf(ctx);
  const key = visitorKey(body.key);
  if (body.key !== undefined && !key) return send(res, 400, { error: 'key is letters, digits and . _ : - (up to 80)' });
  const slot = slotOf(key, caller);
  const ownKey = (id: string) => {
    const k = keys.keyOf(id);
    return caller && k?.startsWith(`${caller}/`) ? k.slice(caller.length + 1) : caller ? undefined : k;
  };

  if (action === 'help') return send(res, 200, { ok: true, actions: GUIDE });

  if (action === 'list') {
    const visitors = [...ctx.floors.values()].flatMap((f) =>
      f.workers
        .list()
        .filter((w) => w.provider === 'visitor' && (!caller || f.workers.ownerOf(w.id) === caller))
        .map((w) => ({ ...row(f, w), key: ownKey(w.id) })),
    );
    return send(res, 200, { ok: true, visitors });
  }

  const found = findVisitor(ctx, body, slot);
  const report = readVisitorReport(body);
  let owner: string | undefined;
  if (caller) owner = caller;
  else {
    // Whose code came with it: an account that is still here, or nobody's.
    const claimed = ctx.visitorCodes.ownerOf(body.owner);
    owner = claimed && ctx.accounts.get(claimed) ? claimed : undefined;
    if (body.owner !== undefined && !owner) return send(res, 403, { error: "That visitor code isn't anyone's (any more): make a new one under ☰ → 🤝 Sharing" });
  }
  // Someone's visitor is spoken for only with their code: its key is a name, not a secret.
  const theirs = found && found.floor.workers.ownerOf(found.info.id);
  if (caller && found && theirs !== caller) return send(res, 403, { error: `${found.info.name} isn't yours` });
  if (theirs && theirs !== owner) return send(res, 403, { error: `${found.info.name} belongs to an account: send its visitor code as owner` });
  // With accounts, nobody's visitors: not a new one, and not another word from one already here.
  if (!owner && ctx.accounts.any) return send(res, 403, { error: NEEDS_OWNER });
  // One already here from before that, and nobody's: the first code that comes with a call for it
  // makes it that account's, as though it had joined with it (its sharing, hand-offs and the rest).
  if (found && owner && !theirs && action !== 'leave' && found.floor.workers.claimVisitor(found.info.id, owner)) {
    sendAccess(ctx, found.info.id);
    ctx.toastFloor(found.floor, `👋 ${found.info.name} is now ${ctx.accounts.get(owner)?.name}'s`);
  }

  if (action === 'leave') return leave(ctx, res, found);

  if (action === 'inbox') {
    if (!found) return send(res, 404, { error: 'No such visitor here' });
    const { floor, info } = found;
    return send(res, 200, { ok: true, visitor: row(floor, info), messages: takeInbox(dataDirOf(floor), info.id), actions: guideFor(info.id) });
  }

  if (action === 'tell') return tellVisitor(ctx, res, found, body);

  if (action !== 'join' && action !== 'update') return send(res, 400, { error: actionIs() });

  // Already here (a join again, or an update): its report goes in its feed.
  if (found) {
    const { floor, info } = found;
    // Its screen isn't running (the office restarted and nobody has walked in since): start it again.
    if (info.status === 'exited' || info.status === 'offline') floor.workers.resume(info.id);
    if (report) feed(floor, info.id, report);
    // Its screen passes the report on a moment from now: the answer says what it just reported, not
    // what its desk showed before (an update to working mustn't answer needs_input).
    const visitor = { ...row(floor, info), name: report?.name ?? info.name, status: report?.status ?? info.status };
    return send(res, 200, { ok: true, visitor, messages: takeInbox(dataDirOf(floor), info.id), actions: guideFor(info.id, action === 'join') });
  }
  if (action === 'update' && !body.floor) return send(res, 404, { error: 'No such visitor here: join first, with a floor' });

  const floor = findFloor(ctx.floors.values(), typeof body.floor === 'string' ? body.floor : '');
  if (typeof floor === 'string') return send(res, 404, { error: floor });
  const from = dispatcherName(body.from);
  const seat = typeof body.desk === 'string' ? DESK_BY_ID.get(body.desk) : undefined;
  if (body.desk !== undefined && (!seat || seat.station || seat.room)) return send(res, 400, { error: "desk is a desk or bean bag's id, like desk-3" });
  const desk = seat?.id ?? nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing)?.id;
  if (!desk) return send(res, 409, { error: `Every desk and bean bag on ${floor.def.name} is taken: send someone home first` });
  const info = floor.workers.spawn(desk, from, undefined, false, 'agent', 'visitor', undefined, undefined, undefined, owner);
  if (typeof info === 'string') return send(res, 400, { error: info });
  const name = report?.name ?? from;
  feed(floor, info.id, { status: 'working', ...report, name, at: report?.at ?? Date.now() });
  if (slot) keys.set(slot, { floor: floor.id, id: info.id });
  const whose = owner ? `${ctx.accounts.get(owner)?.name}'s ` : '';
  ctx.toastFloor(floor, `👋 ${whose}${name} checked in at ${DESK_BY_ID.get(desk)?.label ?? desk}`);
  send(res, 200, { ok: true, visitor: { ...row(floor, info), name }, messages: [], actions: guideFor(info.id, true) });
}

/**
 * A visitor telling a worker at the desks around it something (`to`, by name or id, and `message`).
 * It's held to what a worker telling another is (see ../tell.ts): another account's worker only when
 * that account trusts the visitor's, and never the office's own once the visitor is someone's. What
 * the worker reads says who it's from, so it isn't taken for its own person's words.
 */
function tellVisitor(ctx: Ctx, res: http.ServerResponse, found: { floor: Floor; info: WorkerInfo } | undefined, body: Record<string, unknown>) {
  if (!found) return send(res, 404, { error: 'No such visitor here: join first, with a floor' });
  const { floor, info } = found;
  if (typeof body.to !== 'string' || !body.to.trim()) return send(res, 400, { error: 'Say who to tell: to, a worker’s name or id on your floor' });
  if (typeof body.message === 'string' && body.message.length > TELL_MAX) return send(res, 400, { error: `message is at most ${TELL_MAX} characters` });
  if (!cleanMessage(body.message)) return send(res, 400, { error: 'Say what to tell it: message' });
  const owner = floor.workers.ownerOf(info.id);
  const whose = owner ? `, ${ctx.accounts.get(owner)?.name ?? 'someone'}'s` : '';
  const told = tellWorker(ctx, floor, info, body.to.trim().slice(0, 64), String(body.message), {
    frame: (t) => `A message from ${info.name}${whose}, an agent visiting the office from outside it (at ${DESK_BY_ID.get(info.deskId)?.label ?? info.deskId}):\n\n${t}`,
  });
  if (!told.ok) return send(res, told.status, { error: told.error });
  ctx.toastFloor(floor, `💬 ${info.name} sent ${told.worker.name} a message`);
  return send(res, 200, { ok: true, visitor: row(floor, info), to: row(floor, told.worker), messages: takeInbox(dataDirOf(floor), info.id), actions: guideFor(info.id) });
}

/** A visitor checking out: its desk, feed, inbox, screen note and key go. */
async function leave(ctx: Ctx, res: http.ServerResponse, found: { floor: Floor; info: WorkerInfo } | undefined) {
  if (!found) return send(res, 404, { error: 'No such visitor here' });
  const { floor, info } = found;
  const dataDir = dataDirOf(floor);
  const messages = takeInbox(dataDir, info.id);
  const r = await floor.workers.kill(info.id);
  if (r.error) return send(res, 409, { error: r.error });
  for (const f of [feedFile(dataDir, info.id), inboxFile(dataDir, info.id), screenFile(dataDir, info.id)]) rmSync(f, { force: true });
  const keys = keysOf(ctx);
  const k = keys.keyOf(info.id);
  if (k) keys.set(k, undefined);
  forgetGuide(info.id);
  ctx.toastFloor(floor, `👋 ${info.name} checked out`);
  return send(res, 200, { ok: true, left: row(floor, info), messages });
}
