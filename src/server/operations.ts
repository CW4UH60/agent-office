// The Operations floor: the office's own, for workers who work for the office itself rather than on
// a project (the first is the key manager). It's made here at startup and opened after the projects'
// floors. The Building never hears of it: it isn't in floors.json, so it can't be taken off, doesn't
// count against MAX_FLOORS, and an office with no projects is still one that asks for its first.
//
// Its checkout is a repository of the office's own (operations-folder.ts), and gh is never run in it. Only admins hire there (see HireRule.operations in workers/hiring.ts).
import { statSync } from 'node:fs';
import path from 'node:path';
import { OPERATIONS, OPERATIONS_NAME, OPERATIONS_PALETTE, isOperationsFloor } from '../shared/floors.js';
import { nextFreeSeat } from '../shared/layout.js';
import { KEY_MANAGER, ROLE_META } from '../shared/roles.js';
import type { FloorDef } from './building.js';
import type { FloorContext } from './floor.js';
import { routeGh } from './github.js';
import { keyManager } from './key-manager.js';
import { operationsFolder } from './operations-folder.js';
import type { Client } from './office/client.js';
import type { Ctx } from './office/context.js';
import { cantHire, guestHire } from './workers/hiring.js';

/** What the boards say there, and anything else that would ask GitHub or a GitLab about it. */
export const NO_REPOSITORY = "Operations is the office's own floor: it has no repository, so it has no issues or pull requests";

/** The Operations floor. Undefined, with a note in the log, when its folder can't be had: the office opens without it rather than not at all. */
export async function ensureOperations(dataDir: string, wanted?: string): Promise<FloorDef | undefined> {
  try {
    const dir = await operationsFolder(dataDir, wanted);
    return { id: OPERATIONS, name: OPERATIONS_NAME, dir, palette: OPERATIONS_PALETTE, addedBy: 'the office', addedAt: Math.round(statSync(path.join(dir, '.git')).birthtimeMs) };
  } catch (err) {
    console.error(`agent-office: the office opens without the Operations floor: ${(err as Error).message}`);
    return undefined;
  }
}

/** What the Operations floor gets of the office: gh answers for its checkout without being run, and only admins hire. */
export function operationsContext(ctx: Ctx, def: FloorDef, floor: FloorContext): FloorContext {
  routeGh(def.dir, () => Promise.reject(new Error(NO_REPOSITORY)));
  return {
    ...floor,
    hiring: {
      ...floor.hiring,
      operations: {
        admin: (accountId) => ctx.accounts.get(accountId)?.role === 'admin',
        staffed: () => !!keyManager(ctx),
      },
    },
  };
}

/** Whether the building has a project's floor open: with only Operations, people still arrive in the lobby. */
export const hasProjects = (ctx: Pick<Ctx, 'floors'>): boolean => [...ctx.floors.keys()].some((id) => id !== OPERATIONS);

/** An admin on the Operations floor asked for its key manager: hired at the first free desk, in the floor's own folder, as them. */
export function hireKeyManager(ctx: Ctx, c: Client) {
  const floor = ctx.floorOf(c);
  if (!floor || !isOperationsFloor(floor)) return ctx.warn(c, 'The key manager works on the Operations floor: go there to hire it');
  const office = guestHire(c.accountId);
  const cant = cantHire(floor.workers.hiring, undefined, c.accountId, office, KEY_MANAGER, true);
  if (cant) return ctx.warn(c, cant);
  ctx.withSignIn(c, ctx.claudeFor(floor.workers.officeDefault.provider), () => {
    const desk = nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.plan.wing)?.id;
    if (!desk) return ctx.warn(c, 'Every desk and bean bag on Operations is taken: send someone home first');
    const r = floor.workers.spawn(desk, c.peer.name, undefined, false, 'agent', undefined, undefined, undefined, undefined, c.accountId, [], { role: KEY_MANAGER, office, person: true });
    if (typeof r === 'string') return ctx.warn(c, r);
    ctx.toastFloor(floor, `${ROLE_META[KEY_MANAGER].icon} ${c.peer.name} hired ${r.name} as the key manager`);
  });
}
