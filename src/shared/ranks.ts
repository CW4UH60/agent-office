// Who answers to whom among the workers. A worker that hires another (office-workers hire, or the
// agent-office MCP server's hire_worker) is its boss, and one of those that hires again is a boss
// with a boss of its own. Everyone under the worker a task started with is one team: a color and a
// pattern they all wear, a rank for each boss by how many levels it has under it, and a boss whose
// people are still at it is supervising them. All of it is worked out from WorkerInfo.chain, here,
// by the server (what an agent is told of the others) and the browser (what you see) alike.

import type { WorkerInfo, WorkerStatus } from './protocol.js';
import { isBusy } from './status.js';

/** How many levels of bosses a chain remembers. */
export const MAX_CHAIN = 16;

/** What a boss is called, by how many levels it has under it: one, two, three, and four or more. */
export const RANKS = ['Supervisor', 'Manager', 'Director', 'Chief'] as const;
export type Rank = (typeof RANKS)[number];

/** What a team's color is laid down in, so two teams of one color still tell apart. */
export const TEAM_PATTERNS = ['solid', 'stripes', 'dots', 'checks', 'bars'] as const;
export type TeamPattern = (typeof TEAM_PATTERNS)[number];

/** The teams' colors: strong ones that read against a name tag's ink and the panel's paper alike. */
export const TEAM_COLORS = ['#ef476f', '#118ab2', '#06d6a0', '#ffb703', '#9d4edd', '#fb8500', '#2ec4b6', '#e76f51'] as const;

/** What of a worker its place in a team is worked out from. */
export type Ranked = Pick<WorkerInfo, 'id' | 'name' | 'status' | 'createdAt' | 'chain'>;

/** A worker's place in its team. Only a worker in one has a place: a boss, or someone with a boss here. */
export interface Spot {
  /** The worker the team's task started with, which the team is named after ("Team Mochi"). */
  lead: { id: string; name: string };
  /** Who it answers to: the nearest of those above it that's still here. None: it leads the team. */
  boss?: { id: string; name: string };
  /** How far down from the lead it is: 0 for the lead. */
  depth: number;
  /** How many levels it has under it: 0 for someone with nobody. */
  height: number;
  /** What it's called for that, when it has anyone. */
  rank?: Rank;
  /** Who answers straight to it, first hired first. */
  reports: string[];
  /** The names of everyone under it, at any level, who's in the middle of something: it's supervising them. */
  supervising: string[];
  color: string;
  pattern: TeamPattern;
}

/** The chain of a worker hired by `boss`: the boss, then everyone above the boss. */
export function chainUnder(boss: Pick<WorkerInfo, 'id' | 'chain'>): string[] {
  return [boss.id, ...(boss.chain ?? [])].slice(0, MAX_CHAIN);
}

/**
 * Whether someone `w` answers to is still in the office. A boss that hired it is the one that takes
 * its work, so its finishing a turn is news for that boss and nobody else: no flag, ding or alert.
 */
export function bossHere(w: Pick<WorkerInfo, 'chain'>, here: (id: string) => boolean): boolean {
  return !!w.chain?.some(here);
}

/** A boss whose own turn is over, with people under it still at it: what it's doing is supervising them. */
export function isSupervising(spot: Spot | undefined, status: WorkerStatus): spot is Spot {
  return !!spot?.supervising.length && (status === 'done' || status === 'idle');
}

/** A team's name, after whoever leads it. */
export const teamName = (spot: Spot): string => `Team ${spot.lead.name}`;

/**
 * A worker's name with its place in the team on it: a › for each level down from the lead, and a ★
 * for each level it has under it ("★★ Mochi", "› ★ Pixel", "›› Biscuit").
 */
export function rankedName(name: string, spot: Spot | undefined): string {
  if (!spot) return name;
  const marks = [spot.depth ? '›'.repeat(spot.depth) : '', spot.height ? '★'.repeat(Math.min(spot.height, RANKS.length)) : ''].filter(Boolean);
  return [...marks, name].join(' ');
}

/** A worker's place in a line: "Manager of Team Mochi · supervising Pixel, Biscuit", "Team Mochi · under Pixel". */
export function spotLine(spot: Spot, status?: WorkerStatus): string {
  const under = spot.boss ? ` · under ${spot.boss.name}` : '';
  const who = spot.rank ? `${spot.rank}${spot.boss ? ' in' : ' of'} ${teamName(spot)}${under}` : `${teamName(spot)}${under}`;
  const watching = status === undefined || isSupervising(spot, status) ? spot.supervising : [];
  return watching.length ? `${who} · supervising ${watching.join(', ')}` : who;
}

function hash(s: string): number {
  let n = 2166136261;
  for (let i = 0; i < s.length; i++) n = Math.imul(n ^ s.charCodeAt(i), 16777619);
  return n >>> 0;
}

/**
 * Everyone's place in their team, by worker id. A worker's boss is the nearest in its chain that's
 * still on the floor, so a team holds together when someone in the middle of it goes home.
 */
export function ranksOf(workers: Iterable<Ranked>): Map<string, Spot> {
  const all = [...workers].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const byId = new Map(all.map((w) => [w.id, w]));
  const bossOf = new Map<string, Ranked>();
  const reports = new Map<string, Ranked[]>();
  for (const w of all) {
    const boss = (w.chain ?? []).map((id) => byId.get(id)).find((b) => b && b.id !== w.id);
    if (!boss) continue;
    bossOf.set(w.id, boss);
    reports.set(boss.id, [...(reports.get(boss.id) ?? []), w]);
  }
  /** Everyone above `w`, its boss first. A chain only ever names workers hired before, so it ends. */
  const above = (w: Ranked): Ranked[] => {
    const up: Ranked[] = [];
    for (let b = bossOf.get(w.id); b && !up.includes(b) && b !== w; b = bossOf.get(b.id)) up.push(b);
    return up;
  };
  const height = (w: Ranked, seen = new Set<string>()): number => {
    if (seen.has(w.id)) return 0;
    seen.add(w.id);
    return Math.max(0, ...(reports.get(w.id) ?? []).map((r) => 1 + height(r, seen)));
  };
  const under = (w: Ranked, seen = new Set<string>([w.id])): Ranked[] =>
    (reports.get(w.id) ?? []).filter((r) => !seen.has(r.id)).flatMap((r) => (seen.add(r.id), [r, ...under(r, seen)]));

  // Each team's look: its lead's own slot of color and pattern, or the next one free when an older team has it.
  const slots = TEAM_COLORS.length * TEAM_PATTERNS.length;
  const taken = new Set<number>();
  const look = new Map<string, { color: string; pattern: TeamPattern }>();
  for (const lead of all) {
    if (bossOf.has(lead.id) || !reports.has(lead.id)) continue;
    let slot = hash(lead.id) % slots;
    for (let i = 0; i < slots && taken.has(slot); i++) slot = (slot + 1) % slots;
    taken.add(slot);
    look.set(lead.id, { color: TEAM_COLORS[slot % TEAM_COLORS.length], pattern: TEAM_PATTERNS[Math.floor(slot / TEAM_COLORS.length)] });
  }

  const spots = new Map<string, Spot>();
  for (const w of all) {
    const up = above(w);
    const mine = reports.get(w.id) ?? [];
    if (!up.length && !mine.length) continue;
    const lead = up[up.length - 1] ?? w;
    const h = height(w);
    spots.set(w.id, {
      lead: { id: lead.id, name: lead.name },
      ...(up[0] ? { boss: { id: up[0].id, name: up[0].name } } : {}),
      depth: up.length,
      height: h,
      ...(h ? { rank: RANKS[Math.min(h, RANKS.length) - 1] } : {}),
      reports: mine.map((r) => r.id),
      supervising: under(w).filter((r) => isBusy(r.status)).map((r) => r.name),
      ...look.get(lead.id)!,
    });
  }
  return spots;
}

/**
 * `workers` in the order given, but with each team together where its first member was: the lead,
 * then everyone under it, each boss followed by its own people.
 */
export function byTeam<W extends Ranked>(workers: W[], spots: Map<string, Spot>): W[] {
  const byId = new Map(workers.map((w) => [w.id, w]));
  const out: W[] = [];
  const done = new Set<string>();
  const add = (id: string) => {
    const w = byId.get(id);
    if (!w || done.has(id)) return;
    done.add(id);
    out.push(w);
    for (const r of spots.get(id)?.reports ?? []) add(r);
  };
  for (const w of workers) add(spots.get(w.id)?.lead.id ?? w.id);
  for (const w of workers) add(w.id);
  return out;
}
