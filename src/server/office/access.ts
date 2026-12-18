// Using someone else's worker (see ../worker-access.ts and shared/access.ts): the check every message
// that drives a worker goes through, and telling a floor whose its workers are.

import { refusal, useOf } from '../../shared/access.js';
import { isOperationsFloor } from '../../shared/floors.js';
import type { WorkerAccess, WorkerAccessState, WorkerInfo } from '../../shared/protocol.js';
import type { Floor } from '../floor.js';
import type { Client } from './client.js';
import type { Ctx } from './context.js';

const nameOf = (ctx: Ctx) => (account: string) => ctx.accounts.get(account)?.name;

/** Whose a worker is and who may use it; undefined for the office's own (see cantUse for who uses those). */
export function accessOf(ctx: Ctx, floor: Floor, workerId: string): WorkerAccess | undefined {
  return ctx.access.of(workerId, floor.workers.ownerOf(workerId), nameOf(ctx));
}

export function accessView(ctx: Ctx, floor: Floor | undefined): WorkerAccessState {
  return floor ? ctx.access.state(floor.workers.list().map((w) => ({ id: w.id, owner: floor.workers.ownerOf(w.id) })), nameOf(ctx)) : {};
}

/** Tells a worker's floor whose its workers are now, and who may use them. */
export function sendAccess(ctx: Ctx, workerId: string) {
  const floor = ctx.workerFloor(workerId);
  if (floor) ctx.toFloor(floor, { t: 'workerAccess', workers: accessView(ctx, floor) });
}

/**
 * Why `c` may not use this worker (prompt it, type in its terminal, wake it, commit or open a pull
 * request for it), or undefined when they may. Using it makes them the one driving it, so what it
 * spends from here on counts against the leave they have; `drive: false` only asks. On Operations only
 * admins do, whatever was shared and whoever hired it: someone who can type into the key manager can
 * have it approve their keys.
 */
export function cantUse(ctx: Ctx, c: Client, w: { floor: Floor; info: WorkerInfo }, drive = true): string | undefined {
  if (isOperationsFloor(w.floor) && !ctx.meOf(c.accountId).admin) return `${w.info.name} works for the office on Operations: only admins use it`;
  const access = accessOf(ctx, w.floor, w.info.id);
  if (!access) return cantUseOffice(ctx, c, w.info.name);
  const use = useOf(access, c.accountId);
  if (!use.ok) return refusal(w.info.name, access, use);
  if (drive) ctx.access.drive(w.info.id, use.grant?.who);
  return undefined;
}

/**
 * The office's own workers (no owner) run on the office's sign-ins and can run any command as the
 * office, so once the office has accounts only admins use them: a member driving one would be spending
 * the office's tokens, and could have it do what only admins may (hire, say). With no accounts,
 * everyone who comes in is the admin guest, so they're everyone's as before.
 */
function cantUseOffice(ctx: Ctx, c: Client, worker: string): string | undefined {
  if (!ctx.accounts.any || ctx.meOf(c.accountId).admin) return undefined;
  return `${worker} is the office's own, on the office's sign-ins: only admins use it`;
}

/** Whether `c` may send this worker home: its owner, an admin, or anyone when it's the office's own. On Operations, where only admins hire, only they do. */
export function cantSendHome(ctx: Ctx, c: Client, w: { floor: Floor; info: WorkerInfo }): string | undefined {
  if (isOperationsFloor(w.floor) && !ctx.meOf(c.accountId).admin) return `${w.info.name} works for the office on Operations: only admins send it home`;
  const access = accessOf(ctx, w.floor, w.info.id);
  if (!access || access.owner === c.accountId || ctx.meOf(c.accountId).admin) return undefined;
  return `${w.info.name} is ${access.ownerName}'s: only they or an admin send it home`;
}
