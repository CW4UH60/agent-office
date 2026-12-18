// The workers and the key vault (see keys/): which of them is the key manager and what happens to a
// worker's keys when it leaves.
import { OPERATIONS, isOperationsFloor } from '../shared/floors.js';
import type { WorkerInfo } from '../shared/protocol.js';
import type { Floor } from './floor.js';
import type { Ctx } from './office/context.js';
import { keyManagers } from './workers/hiring.js';

/** Which workers the log last said share the job, on each floor. */
const toldOf = new WeakMap<Floor, string>();

/**
 * The worker on `floor` that answers key requests. There's never two: of several that may, it's the
 * earliest hired (see keyManagers). The others keep their desks and the job's limits, but the office
 * turns their answers away.
 */
function managerOn(ctx: Ctx, floor: Floor): WorkerInfo | undefined {
  if (!isOperationsFloor(floor)) return undefined;
  const [manager, ...others] = keyManagers(floor.workers, (id) => ctx.accounts.get(id)?.role === 'admin');
  const now = others.length ? [manager, ...others].map((w) => w.id).join() : '';
  if ((toldOf.get(floor) ?? '') !== now) {
    toldOf.set(floor, now);
    if (now) console.warn(`agent-office: Operations has ${others.length + 1} key managers: ${manager.name} (${manager.id}), hired first, answers key requests, and ${others.map((w) => `${w.name} (${w.id})`).join(', ')} can't. Send home the one you don't want`);
  }
  return manager;
}

/** Whether this worker answers key requests. */
export function isKeyManager(ctx: Ctx, workerId: string): boolean {
  const floor = ctx.workerFloor(workerId);
  return !!floor && managerOn(ctx, floor)?.id === workerId;
}

/** The key manager, and its floor, if the office has one. */
export function keyManager(ctx: Ctx): { floor: Floor; worker: WorkerInfo } | undefined {
  const floor = ctx.floors.get(OPERATIONS);
  const worker = floor && managerOn(ctx, floor);
  return floor && worker ? { floor, worker } : undefined;
}

/** A worker was sent home or left: its keys are revoked. What a provider won't revoke yet, the vault keeps asking for. */
export function workerKeysGone(ctx: Ctx, workerId: string): void {
  void ctx.keys.revokeAllFor(workerId).catch((err: Error) => console.error(`agent-office: revoking the keys of a worker that left failed: ${err.message}`));
}
