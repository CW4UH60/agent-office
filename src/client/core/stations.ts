/** The board agents: what each is for, and the ones waiting by their boards before anyone has asked them anything. */
import { STATION_AGENT, type StationKind } from '../../shared/layout';
import { forgeText } from '../ui/forge';
import { Worker } from '../world/character';
import type { DeskView } from '../world/types';
import type { World } from '../world/world';
import { noOutline } from './outline';

/** What each board agent is for: its board's icon, what it offers on the card over its head, and an example ask. */
export const STATION_INFO: Record<StationKind, { icon: string; offer: string; does: string; example: string }> = {
  issues: { icon: '📌', offer: 'Ask me about issues', does: 'I file, find, triage, label and close them', example: 'File an issue: the dog walks straight through the jukebox' },
  pulls: { icon: '🔀', offer: 'Ask me about PRs', does: 'I sum up, review, comment on and merge them', example: 'Review the newest PR and tell me if it’s ready to merge' },
  queue: { icon: '📋', offer: 'Ask me to queue work', does: 'I turn it into tasks for fresh workers', example: 'Queue every open bug issue, most important first' },
};

/** A board agent's name in the words of the floor you're on: the PR agent is the "MR agent" on a GitLab floor. */
export const stationName = (kind: StationKind): string => forgeText(STATION_AGENT[kind].name);

/** What it's for, in the words of the floor you're on. */
export function stationInfo(kind: StationKind): (typeof STATION_INFO)[StationKind] {
  const info = STATION_INFO[kind];
  return { icon: info.icon, offer: forgeText(info.offer), does: forgeText(info.does), example: forgeText(info.example) };
}

/** A board agent waiting by its board before anyone has asked it anything (see buildKiosk), and where. */
export interface IdleAgent {
  kind: StationKind;
  /** The name on its tag. */
  name: string;
  model: Worker;
  view: DeskView;
}

/** The board agents waiting by their boards in `w`. */
export function idleAgentsIn(w: World): IdleAgent[] {
  return w.plan.stations.map((def) => {
    const kind = def.station!;
    const name = stationName(kind);
    const model = new Worker(name, STATION_AGENT[kind].color);
    model.setStatus('idle', false);
    const info = stationInfo(kind);
    model.setTask({ name: info.offer, summary: info.does });
    model.setOutfit(w.plan.agents.outfit === 'peasant' ? 'peasant' : null);
    const view = w.desks.get(def.id)!;
    view.vacancy.children[0].add(model.root);
    noOutline(model.root);
    return { kind, name, model, view };
  });
}

/** Names `agents` and what they offer in the words of the floor you're on now: one world's agents wait on every floor on its map. */
export function nameIdleAgents(agents: readonly IdleAgent[]) {
  for (const a of agents) {
    const name = stationName(a.kind);
    if (a.name === name) continue;
    const info = stationInfo(a.kind);
    a.name = name;
    a.model.setName(name);
    a.model.setTask({ name: info.offer, summary: info.does });
  }
}
