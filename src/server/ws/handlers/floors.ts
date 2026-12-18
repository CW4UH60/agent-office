// The building's floors: riding the elevator between them and up to the roof, and adding and taking
// off floors.
import type { FloorClientMsg } from '../../../shared/protocol.js';
import { floorRepo } from '../../../shared/remotes.js';
import { ROOF } from '../../../shared/rooftop.js';
import { OPERATIONS } from '../../../shared/floors.js';
import type { FloorDef } from '../../building.js';
import { hireKeyManager } from '../../operations.js';
import { arrivalSpot, str } from '../../office/input.js';
import type { HandlerMap, ViewPieces } from './types.js';

export const projectView: ViewPieces['project'] = (_ctx, floor) => floor?.project ?? null;

export const floorHandlers = {
  'floor.go'(ctx, c, msg) {
    if (msg.floor === ROOF) {
      if (ctx.floors.size) ctx.goToRoof(c);
      else ctx.warn(c, 'There is no building to go up on yet');
      return;
    }
    const floor = ctx.floors.get(str(msg.floor, 64));
    if (!floor) ctx.warn(c, [...ctx.building.pending(), ...ctx.remotes.pending()].some((d) => d.id === msg.floor) ? "That floor is still being cloned — it'll be ready in a moment" : 'No such floor');
    else ctx.goToFloor(c, floor, arrivalSpot(msg.at));
  },
  'floor.repos'(ctx, c, msg) {
    // GitHub's, as the office's gh sees them, and the projects its GitLab identities are members of. Either list can come without the other.
    void Promise.allSettled([ctx.building.repos(msg.refresh === true), ctx.remotes.repos(msg.refresh === true)]).then(([gh, others]) => {
      const repos = [...(others.status === 'fulfilled' ? others.value : []), ...(gh.status === 'fulfilled' ? gh.value : [])];
      const errors = [gh.status === 'rejected' ? `Couldn't list your repositories with gh: ${(gh.reason as Error).message}` : '', others.status === 'rejected' ? `Couldn't list your GitLab projects: ${(others.reason as Error).message}` : ''].filter(Boolean);
      ctx.sendTo(c, { t: 'floor.repos', repos, ...(errors.length ? { error: errors.join(' · ') } : {}) });
    });
  },
  'floor.add'(ctx, c, msg) {
    const who = c.peer.name;
    const repo = str(msg.repo, 400);
    const started = (def: FloorDef) => {
      ctx.floorsChanged();
      ctx.toastAll(`🛗 ${who} is adding a floor for ${floorRepo(def) ?? def.name}…`);
    };
    // A project that isn't on GitHub is cloned as one of the office's GitLab identities (remote-floors.ts).
    void (ctx.remotes.handles(repo) ? ctx.remotes.add(repo, who, started, c.accountId) : ctx.building.add(repo, who, started, c.accountId))
      .then((r) => {
        ctx.floorsChanged();
        if (typeof r === 'string') return ctx.sendTo(c, { t: 'floor.added', repo, error: r });
        const floor = ctx.openFloor(r);
        if (!floor) return ctx.sendTo(c, { t: 'floor.added', repo, error: `Cloned ${floorRepo(r) ?? r.name}, but couldn't open its floor — see the office's log` });
        console.log(`  ${who} added a floor for ${floorRepo(r) ?? r.name} (${r.dir})`);
        ctx.toastAll(`🛗 New floor: ${r.name}, added by ${who}`);
        ctx.sendTo(c, { t: 'floor.added', repo, floor: floor.id });
      });
  },
  'floor.cancel'(ctx, c, msg) {
    const who = c.peer.name;
    const admin = ctx.meOf(c.accountId).admin;
    const id = str(msg.floor, 64);
    const other = ctx.remotes.pending().find((d) => d.id === id);
    const def = other ?? ctx.building.pending().find((d) => d.id === id);
    const may = (owner: string | undefined) => admin || (!!owner && owner === c.accountId);
    const err = other ? ctx.remotes.cancel(id, `${who} stopped the clone`, may) : ctx.building.cancel(id, `${who} stopped the clone`, may);
    if (err) ctx.warn(c, err);
    else ctx.toastAll(`🛗 ${who} stopped cloning ${(def && floorRepo(def)) ?? def?.name ?? 'a floor'}`);
  },
  'floor.remove'(ctx, c, msg) {
    const who = c.peer.name;
    // Everyone's workers on it stop: admins do it.
    if (!ctx.meOf(c.accountId).admin) return ctx.warn(c, 'Only admins can take a floor off the building');
    const id = str(msg.floor, 64);
    if (id === OPERATIONS) return ctx.warn(c, "Operations is the office's own floor: it can't be taken off the building");
    const r = ctx.building.remove(id, who);
    if (typeof r === 'string') return ctx.warn(c, r);
    console.log(`  ${who} took the ${r.name} floor off the building (${r.dir} stays where it is)`);
    const floor = ctx.floors.get(id);
    if (floor) ctx.closeFloor(floor, who);
    else ctx.floorsChanged();
  },
  'floor.projectsDir'(ctx, c, msg) {
    const who = c.peer.name;
    // It's a folder on the office's machine that `gh` writes into: admins pick it.
    const err = ctx.meOf(c.accountId).admin ? ctx.building.setProjectsDir(str(msg.dir, 1024), who) : 'Only admins can move the workspace folder';
    ctx.warn(c, err);
    if (err) return;
    const state = ctx.building.projectsDirState();
    ctx.broadcast({ t: 'projectsDir', state });
    ctx.toastAll(state.custom ? `📁 ${who} moved the workspace folder to ${state.dir}` : `📁 ${who} put the workspace folder back to ${state.dir}`);
  },
  'operations.staff': hireKeyManager,
} satisfies HandlerMap<FloorClientMsg>;
