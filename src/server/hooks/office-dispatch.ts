// Tasks handed to the office from outside it: an agent that isn't one of the office's workers (Claude
// in a chat, Codex on another machine) puts a worker to work at a desk here, where everyone in the
// office can watch it. On purser.cloud the way in is the GitLab runner on this machine: a `dispatch`
// pipeline runs deploy/purser/agent-office-dispatch via sudo, which becomes the office's user before
// it reads the token below and POSTs the task to /office/dispatch on the loopback hook port (see
// .gitlab-ci.yml). Root never reads this folder: it's the office user's to change.
//
// The token is written fresh each time the office starts, readable by the office's own user only, so
// nobody without root on this machine (or the office's own account) can use it.
//
// The token says nothing about which person sent the task, and only admins hire the office's own
// workers (see ../workers/hiring.ts), so in an office with accounts a dispatch carries someone's
// visitor code as `owner` (made under ☰ → 🤝 Sharing, see ../visitor-codes.ts): the new worker runs as
// that account, on its sign-ins, like one they hired. Without a code it's turned away. In an office
// with no accounts, everyone who comes in is the shared password's admin guest and whoever holds the
// token has root or the office's own account, so a dispatch with no code is taken as the admin
// guest's, and its worker runs on the office's own sign-ins as before.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { Ctx } from '../office/context.js';
import type { FloorDef } from '../building.js';
import { hiredRole, readHireRequest, workerRow, type PullsView } from '../office-workers.js';
import { isOperationsFloor } from '../../shared/floors.js';
import { nextFreeSeat } from '../../shared/layout.js';
import { normalizeRepo } from '../../shared/floors.js';
import { normalizeRemote } from '../../shared/remotes.js';
import { readBody, send } from '../http/util.js';
import { mrWords } from '../../shared/forge-words.js';
import { cantHire } from '../workers/hiring.js';

/** The token's file, in the office's data folder. */
export const DISPATCH_TOKEN_FILE = 'dispatch-token';

/** Writes a new dispatch token into `dataDir`, readable by the office's user only, and returns it. */
export function writeDispatchToken(dataDir: string): string {
  const token = randomBytes(32).toString('hex');
  const file = path.join(dataDir, DISPATCH_TOKEN_FILE);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  // A file left by an older office keeps its old mode otherwise.
  chmodSync(file, 0o600);
  return token;
}

/** Whether `got` is the token, in constant time. */
export function tokenMatches(want: string, got: string): boolean {
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

type FloorLike = { def: Pick<FloorDef, 'id' | 'name' | 'repo' | 'remote'> };

/** What a floor goes by, for saying which ones there are. */
const floorLabel = (f: FloorLike): string => normalizeRemote(f.def.remote)?.key ?? f.def.repo ?? f.def.name;

/**
 * The floor `key` names: its id, its name, owner/name on GitHub, or a GitLab project's address or
 * group/project path. With one floor in the building, no key means that one. A string says why not.
 */
export function findFloor<F extends FloorLike>(floors: Iterable<F>, key: string): F | string {
  // Operations is the office's own: nobody's sent there, so one project is still the only floor to mean.
  const list = [...floors].filter((f) => !isOperationsFloor(f.def));
  const k = key.trim();
  const which = list.length ? ` (there's ${list.map(floorLabel).join(', ')})` : ' (the building has no floors yet)';
  if (!k) return list.length === 1 ? list[0] : `Say which floor: floor${which}`;
  const lower = k.toLowerCase();
  const repo = normalizeRepo(k)?.toLowerCase();
  const remote = normalizeRemote(k)?.key.toLowerCase();
  const hits = list.filter((f) => {
    const r = normalizeRemote(f.def.remote);
    return (
      f.def.id === k ||
      f.def.name.toLowerCase() === lower ||
      (!!repo && f.def.repo?.toLowerCase() === repo) ||
      (!!r && (r.key.toLowerCase() === remote || r.path.toLowerCase() === lower.replace(/^\/+|\/+$/g, '')))
    );
  });
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return `More than one floor is ${k}: use its id (${hits.map((f) => f.def.id).join(', ')})`;
  return `No floor is ${k}${which}`;
}

/** Who's handing the task over, as the office names them: Claude (chat) when they don't say. */
export function dispatcherName(value: unknown): string {
  const s = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48) : '';
  return s || 'Claude (chat)';
}

/** What a dispatch without a visitor code is told, in an office with accounts. */
export const DISPATCH_NEEDS_CODE = "Send your visitor code as owner (☰ → 🤝 Sharing): the worker runs as your account. Only admins hire the office's own workers";

/**
 * POST /office/dispatch, with the dispatch token as the bearer token and JSON as the body: the
 * floor (see findFloor), who's asking (`from`), someone's visitor code (`owner`; see above), and what
 * /office/workers takes to hire one (prompt, provider, model, effort, worktree, desk). Answers with
 * the new worker's row.
 */
export async function officeDispatch(ctx: Ctx, token: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const given = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!tokenMatches(token, given)) return send(res, 401, { error: `Send the token in the office's ${DISPATCH_TOKEN_FILE} file as the bearer token` });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST a task to /office/dispatch' });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  } catch {
    return send(res, 400, { error: 'Send JSON' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Send a JSON object' });
  const floor = findFloor(ctx.floors.values(), typeof body.floor === 'string' ? body.floor : '');
  if (typeof floor === 'string') return send(res, 404, { error: floor });
  const ask = readHireRequest(body, floor.project.agentProviders);
  if (typeof ask === 'string') return send(res, 400, { error: ask });
  // Whose code came with it: an account that's still here. Without one, only an office with no accounts.
  const claimed = body.owner === undefined ? undefined : ctx.visitorCodes.ownerOf(body.owner);
  const owner = claimed && ctx.accounts.get(claimed) ? claimed : undefined;
  if (body.owner !== undefined && !owner) return send(res, 403, { error: "That visitor code isn't anyone's (any more): make a new one under ☰ → 🤝 Sharing" });
  if (!owner && ctx.accounts.any) return send(res, 403, { error: DISPATCH_NEEDS_CODE });
  const office = owner ? undefined : 'guest';
  const cant = cantHire(floor.workers.hiring, ask.provider, owner, office);
  if (cant) return send(res, 403, { error: cant });
  const who = dispatcherName(body.from);
  const desk = ask.desk ?? nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing)?.id;
  if (!desk) return send(res, 409, { error: `Every desk and bean bag on ${floor.def.name} is taken: send someone home first` });
  const provider = ask.provider ?? (ask.model || ask.effort ? floor.workers.officeDefault.provider : undefined);
  const worktree = ask.worktree ?? !!floor.project.branch;
  if (worktree) await floor.workers.fetchBase();
  const role = await hiredRole(ask, floor.workers.matchRole);
  if (!ctx.floors.has(floor.id)) return send(res, 410, { error: 'That floor closed' });
  const r = floor.workers.spawn(desk, who, ask.prompt, worktree, 'agent', provider, ask.model, ask.effort, undefined, owner, [], { office, ...(role ? { role } : {}) });
  if (typeof r === 'string') return send(res, 400, { error: r });
  ctx.toastFloor(floor, `📨 ${who} sent in ${r.name} with a task`);
  const view: PullsView = { pulls: floor.github.pulls.items, tasks: floor.queue.state().tasks, pullsOf: (id) => ctx.floors.get(id)?.github.pulls.items, words: floor.def.remote ? mrWords : undefined };
  send(res, 200, { ok: true, floor: { id: floor.id, name: floor.def.name }, worker: workerRow(r, view) });
}
