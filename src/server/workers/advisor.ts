// A Claude worker that supervises others runs with Claude Code's advisor on: a stronger model it can
// consult before it plans and before it calls its team's work done. It's turned on only as a run
// starts, with `--advisor` on its command line (see providers/claude.ts), which lasts for that
// session alone. Nothing is typed into a running session (it could land in someone's draft at the
// prompt), and `/advisor` isn't used, since it saves `advisorModel` to the account's Claude settings,
// which that account's other workers share.
//
// Who's a supervisor at launch: a worker hired as a project manager, whose job is hiring others,
// and one that already has people under it (it's resumed, or the office restarted). One that hires
// its first worker mid-session gets the advisor from its next start.

import type { WorkerInfo } from '../../shared/protocol.js';

/** The advisor a supervisor consults. One Claude Code doesn't know stops it starting, so it's fixed here. */
export const ADVISOR_MODEL = 'fable';

/** Whether `id` has anyone under it on the floor: a worker it hired, or one hired by those. */
export function supervises(id: string, workers: Iterable<Pick<WorkerInfo, 'chain'>>): boolean {
  for (const w of workers) if (w.chain?.includes(id)) return true;
  return false;
}

/** Whether a run of `info` starts with the advisor: a Claude Code worker that supervises, or is hired to. */
export function startsWithAdvisor(info: Pick<WorkerInfo, 'id' | 'kind' | 'provider' | 'role'>, all: Iterable<Pick<WorkerInfo, 'chain'>>): boolean {
  if (info.kind !== 'agent' || info.provider !== 'claude') return false;
  return info.role === 'pm' || supervises(info.id, all);
}
