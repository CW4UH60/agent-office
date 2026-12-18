// Teams at tables. A supervisor's people sit together: a worker another worker hires takes a desk
// at its boss's table when one is free there (else at a table its team already has, else at the
// biggest empty one, so the hires after it can join it), and a table where a team sits is hung with the team's
// name in its colors. A table is the desks that stand together on the building's map: a pod of four
// in the office, a pair in the back office, a long table in the castle. It's worked out from where
// the map puts each desk, so it's the same on every map, the server (where hires sit) and the
// browser (the sign) alike.

import type { DeskDef } from './layout.js';
import type { Ranked, Spot, TeamPattern } from './ranks.js';

/** Desks this close (m, middle to middle) are at one table: a pod's diagonal, not the aisle between pods. */
export const TABLE_REACH = 2.6;

/** The fewest of a team at one table for it to be hung with their name. */
export const TEAM_AT_TABLE = 2;

/** A table: its desks, in the map's order, and its middle. */
export interface Table {
  desks: string[];
  x: number;
  z: number;
}

const tablesBy = new WeakMap<readonly DeskDef[], Table[]>();

/** A map's desks, grouped into tables: desks within TABLE_REACH of one another, and so on along. */
export function tablesOf(desks: readonly DeskDef[]): Table[] {
  const known = tablesBy.get(desks);
  if (known) return known;
  const group = new Map<string, number>();
  const tables: DeskDef[][] = [];
  for (const d of desks) {
    if (group.has(d.id)) continue;
    const table: DeskDef[] = [d];
    group.set(d.id, tables.length);
    for (let i = 0; i < table.length; i++) {
      for (const e of desks) {
        if (group.has(e.id) || Math.hypot(e.x - table[i].x, e.z - table[i].z) > TABLE_REACH) continue;
        group.set(e.id, tables.length);
        table.push(e);
      }
    }
    tables.push(table);
  }
  const order = new Map(desks.map((d, i) => [d.id, i]));
  const out = tables.map((t) => ({
    desks: t.map((d) => d.id).sort((a, b) => order.get(a)! - order.get(b)!),
    x: t.reduce((s, d) => s + d.x, 0) / t.length,
    z: t.reduce((s, d) => s + d.z, 0) / t.length,
  }));
  tablesBy.set(desks, out);
  return out;
}

/**
 * Where a worker hired by someone sits, to be with its team: a free desk at the table of the first
 * of `near` (its boss, then the rest of its team) that has one, else at the biggest empty table, with
 * room for the hires after it. Undefined when none will do (its boss is on a bean bag and every table has someone
 * at it, say): it sits wherever's free.
 */
export function teamDesk(desks: readonly DeskDef[], near: readonly string[], free: (desk: DeskDef) => boolean): string | undefined {
  const tables = tablesOf(desks);
  const byId = new Map(desks.map((d) => [d.id, d]));
  const freeAt = (t: Table) => t.desks.map((id) => byId.get(id)!).find(free);
  for (const id of near) {
    const t = tables.find((t) => t.desks.includes(id));
    const d = t && freeAt(t);
    if (d) return d.id;
  }
  const empty = tables.filter((t) => t.desks.length >= TEAM_AT_TABLE && t.desks.every((id) => free(byId.get(id)!)));
  empty.sort((a, b) => b.desks.length - a.desks.length);
  return empty[0]?.desks[0];
}

/** A table hung with a team's name. */
export interface TeamTable extends Table {
  lead: string;
  name: string;
  color: string;
  pattern: TeamPattern;
  /** Its people there. */
  members: string[];
}

/**
 * The tables to hang a team's name over: each where TEAM_AT_TABLE or more of one team sit, the team
 * with the most there when two share it (the older team on a tie).
 */
export function teamTables(desks: readonly DeskDef[], workers: Iterable<Ranked & { deskId: string }>, spots: ReadonlyMap<string, Spot>): TeamTable[] {
  const at = new Map<string, (Ranked & { deskId: string })[]>();
  for (const w of workers) {
    const list = at.get(w.deskId);
    if (list) list.push(w);
    else at.set(w.deskId, [w]);
  }
  const out: TeamTable[] = [];
  for (const t of tablesOf(desks)) {
    const teams = new Map<string, { spot: Spot; members: string[]; since: number }>();
    for (const id of t.desks) {
      for (const w of at.get(id) ?? []) {
        const spot = spots.get(w.id);
        if (!spot) continue;
        const team = teams.get(spot.lead.id) ?? { spot, members: [], since: Infinity };
        team.members.push(w.id);
        team.since = Math.min(team.since, w.createdAt);
        teams.set(spot.lead.id, team);
      }
    }
    const best = [...teams.values()].sort((a, b) => b.members.length - a.members.length || a.since - b.since)[0];
    if (!best || best.members.length < TEAM_AT_TABLE) continue;
    const { lead, color, pattern } = best.spot;
    out.push({ ...t, lead: lead.id, name: `Team ${lead.name}`, color, pattern, members: best.members });
  }
  return out;
}

/**
 * The desks a worker hired by `boss` would like to sit near, closest first: its boss's, then those
 * of everyone above the boss, then the rest of their team.
 */
export function teamNear(boss: Ranked & { deskId: string }, workers: readonly (Ranked & { deskId: string })[], spots: ReadonlyMap<string, Spot>): string[] {
  const byId = new Map(workers.map((w) => [w.id, w]));
  const lead = spots.get(boss.id)?.lead.id ?? boss.id;
  const above = (boss.chain ?? []).map((id) => byId.get(id)).filter((w) => !!w);
  const rest = workers.filter((w) => w !== boss && !above.includes(w) && (spots.get(w.id)?.lead.id ?? w.id) === lead);
  return [boss, ...above, ...rest].map((w) => w.deskId);
}
