/**
 * The workers' teams in the 3D office (see shared/ranks.ts). A worker that hired others, or was hired
 * by one, wears its team on its name tag: the team's color round the edge, its pattern in a badge, a
 * › for each level it is down from the lead and a ★ for each level it has under it. The card over a
 * boss whose people are still at it says it's supervising them (see `supervisorCard`, which the
 * workers' views put on it).
 */
import { isSupervising, rankedName, type Spot } from '../../../shared/ranks';
import type { WorkerInfo, WorkerTask } from '../../../shared/protocol';
import type { Ctx } from '../../core/context';
import type { Parts } from '../../core/parts';
import { ownedName } from '../../shared/ownership';
import { store } from '../../state';
import { paintTeam, spotsNow, SUPERVISING } from '../../ui/ranks';
import type { Worker } from '../../world/character';
import type { TaskCard } from '../../world/character/worker-badges';

/**
 * The card over a boss while it supervises: what it was on, under a pill that says how many it's
 * watching, or just who they are when it has no task of its own to show.
 */
export function supervisorCard(w: WorkerInfo, task: WorkerTask | undefined, spot: Spot | undefined): TaskCard | undefined {
  if (!isSupervising(spot, w.status) || w.lost) return task;
  const chip = { text: `🧑‍💼 SUPERVISING ${spot.supervising.length}`, bg: SUPERVISING };
  return task ? { ...task, chip } : { name: `${spot.rank ?? 'Supervisor'} of Team ${spot.lead.name}`, summary: `Supervising ${spot.supervising.join(', ')}`, chip };
}

/** Follows the workers, and keeps each one's name tag saying where it is in its team. */
export function installRanks(_ctx: Ctx, parts: Pick<Parts, 'views'>) {
  /** What each worker's name tag says now, to repaint only one that changed (a new floor's workers are new models). */
  const tagged = new WeakMap<Worker, string>();
  function sync() {
    const spots = spotsNow();
    for (const [id, v] of parts.views.workerViews) {
      const w = store.workers.get(id);
      if (!w) continue;
      const spot = spots.get(id);
      // The office's own workers wear 🏢 (see shared/ownership.ts).
      const text = ownedName(id, rankedName(w.name, spot));
      const key = spot ? `${text}|${spot.color}|${spot.pattern}` : text === w.name ? '' : text;
      if ((tagged.get(v.model) ?? '') === key) continue;
      tagged.set(v.model, key);
      if (spot) v.model.setName(text, { bg: '#2b2d42', color: '#fffaf3', size: 36, border: spot.color, badge: (c, x, y, d) => paintTeam(c, spot.color, spot.pattern, x, y, d) });
      else v.model.setName(text);
    }
  }
  // After the workers' own views (installed first), so a worker just hired has its model.
  store.on('workers', sync);
  // Whose each one is changes apart from the workers: one hired, or you signing in to an account.
  store.on('workerAccess', sync);
  store.on('me', sync);
  return { sync };
}
