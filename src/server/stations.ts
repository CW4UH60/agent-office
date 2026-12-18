// What the board agents are told when they're hired: the agents standing by the Issues board, the PR
// board and the task queue (STATIONS in shared/layout.ts). Whoever walks up types them a request; the
// first one follows this brief in the same prompt. The briefs themselves are prompts the office can
// rewrite in ⚙️ Settings (shared/prompts.ts).

import { DESK_BY_ID, STATION_AGENT, type StationKind } from '../shared/layout.js';
import type { WorkerInfo } from '../shared/protocol.js';
import { officePrompt, type PromptSource } from './prompts.js';

export function stationBrief(kind: StationKind, prompts?: PromptSource): string {
  return officePrompt(prompts, `station.${kind}`);
}

/** A board agent's name in the floor's words: the PR agent is the "MR agent" on a GitLab floor. */
export function stationName(kind: StationKind, prompts?: PromptSource): string {
  const name = STATION_AGENT[kind].name;
  return prompts?.words?.(name) ?? name;
}

/** Names the board agents already at their kiosks in the floor's words: one hired before the office said "MR agent" there. */
export function nameStationAgents(workers: WorkerInfo[], prompts?: PromptSource) {
  for (const w of workers) {
    const kind = DESK_BY_ID.get(w.deskId)?.station;
    if (kind && w.kind === 'agent') w.name = stationName(kind, prompts);
  }
}

/** Claude Code tools the queue agent is launched without, so it can't edit the checkout even by mistake. */
export const QUEUE_AGENT_DISALLOWED_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
