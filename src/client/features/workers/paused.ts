// The card over a worker that ended its turn but is watching or waiting on something, so it carries on
// by itself (see client/shared/paused.ts): what it was on, under a pill that says so, and what it's waiting on.
import type { WorkerInfo, WorkerTask } from '../../../shared/protocol';
import { PAUSED, pausedOf } from '../../shared/paused';
import type { TaskCard } from '../../world/character/worker-badges';

export function pausedCard(w: WorkerInfo, task: WorkerTask | undefined): TaskCard | undefined {
  const p = pausedOf(w);
  if (!p) return task;
  const chip = { text: `${p.icon} ${p.words.toUpperCase()}`, bg: PAUSED };
  return task ? { ...task, summary: p.line, chip } : { name: p.line, summary: '', chip };
}
