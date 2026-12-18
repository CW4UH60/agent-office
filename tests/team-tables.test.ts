// A supervisor's people sit at its table, and the table is hung with their team's name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_MAPS, OFFICE_PLAN, planOf } from '../src/shared/maps/index.js';
import { deskBuilt } from '../src/shared/layout.js';
import { ranksOf } from '../src/shared/ranks.js';
import { tablesOf, teamDesk, teamNear, teamTables } from '../src/shared/team-tables.js';
import { tableText } from '../src/client/features/team-tables/index.js';

const DESKS = OFFICE_PLAN.desks;

/** A worker at `deskId`, hired at `createdAt` by the chain given. */
const worker = (id: string, deskId: string, createdAt: number, chain?: string[]) => ({ id, name: id[0].toUpperCase() + id.slice(1), status: 'working' as const, createdAt, deskId, chain });

test("the office's tables are its pods of four and the back office's pairs, and every map's desks are at one", () => {
  assert.deepEqual(
    tablesOf(DESKS).map((t) => t.desks),
    [
      ['desk-1', 'desk-2', 'desk-3', 'desk-4'],
      ['desk-5', 'desk-6', 'desk-7', 'desk-8'],
      ['desk-9', 'desk-10', 'desk-11', 'desk-12'],
      ['desk-13', 'desk-14', 'desk-15', 'desk-16'],
      ['desk-17', 'desk-18'],
      ['desk-19', 'desk-20'],
    ],
  );
  for (const m of BUILTIN_MAPS) {
    const desks = planOf(m.id).desks;
    assert.equal(tablesOf(desks).flatMap((t) => t.desks).length, desks.length, m.id);
    assert.ok(tablesOf(desks).length < desks.length, `${m.id}: desks share tables`);
  }
});

test("a hire sits at its boss's table, else a teammate's, else an empty one", () => {
  const taken = new Set(['desk-1', 'desk-2', 'desk-5']);
  const free = (d: { id: string }) => !taken.has(d.id);
  // Its boss is at desk-5: the next desk free at that pod.
  assert.equal(teamDesk(DESKS, ['desk-5'], free), 'desk-6');
  // The boss's pod is full: a teammate's table.
  for (const id of ['desk-6', 'desk-7', 'desk-8']) taken.add(id);
  assert.equal(teamDesk(DESKS, ['desk-5', 'desk-1'], free), 'desk-3');
  // No room with anyone of its team: the biggest empty table, so the next hires can join.
  for (const id of ['desk-3', 'desk-4']) taken.add(id);
  assert.equal(teamDesk(DESKS, ['desk-5', 'desk-1'], free), 'desk-9');
  // Its boss on a bean bag, every table with someone at it: wherever's free.
  for (const id of ['desk-9', 'desk-13', 'desk-17', 'desk-19']) taken.add(id);
  assert.equal(teamDesk(DESKS, ['beanbag-1'], free), undefined);
  // The back office isn't there until the floor is built out.
  const unbuilt = (d: (typeof DESKS)[number]) => deskBuilt(d, 0) && !taken.has(d.id);
  taken.delete('desk-17');
  assert.equal(teamDesk(DESKS, ['beanbag-1'], unbuilt), undefined);
});

test('a hire looks to its boss first, then those above, then the rest of the team', () => {
  const ws = [worker('mochi', 'desk-9', 1), worker('pixel', 'desk-1', 2, ['mochi']), worker('bolt', 'desk-14', 3, ['mochi']), worker('nova', 'desk-5', 4)];
  const spots = ranksOf(ws);
  assert.deepEqual(teamNear(ws[1], ws, spots), ['desk-1', 'desk-9', 'desk-14']);
  // A boss with nobody yet: just its own desk.
  assert.deepEqual(teamNear(ws[3], ws, spots), ['desk-5']);
});

test("a table with two or more of a team on it is hung with the team's name", () => {
  const ws = [worker('mochi', 'desk-1', 1), worker('pixel', 'desk-2', 2, ['mochi']), worker('bolt', 'desk-9', 3, ['mochi']), worker('nova', 'desk-10', 4)];
  const signs = teamTables(DESKS, ws, ranksOf(ws));
  assert.equal(signs.length, 1);
  const [t] = signs;
  assert.deepEqual([t.name, t.lead, t.members, t.desks], ['Team Mochi', 'mochi', ['mochi', 'pixel'], ['desk-1', 'desk-2', 'desk-3', 'desk-4']]);
  assert.match(t.color, /^#/);
  // Bolt alone with someone not on the team: no sign there.
  assert.ok(!signs.some((s) => s.desks.includes('desk-9')));

  // Two teams at one table: the one with more there, the older on a tie.
  const two = [...ws, worker('kit', 'desk-3', 5), worker('dot', 'desk-4', 6, ['kit'])];
  assert.equal(teamTables(DESKS, two, ranksOf(two))[0].name, 'Team Mochi');
  const more = [...two, worker('zed', 'desk-11', 7, ['kit']), worker('ivy', 'desk-12', 8, ['kit'])];
  more.find((w) => w.id === 'pixel')!.deskId = 'desk-11';
  more.find((w) => w.id === 'zed')!.deskId = 'desk-2';
  assert.equal(teamTables(DESKS, more, ranksOf(more)).find((s) => s.desks.includes('desk-1'))?.name, 'Team Kit');
});

test("a team's sign says what its lead is on, cut short", () => {
  assert.equal(tableText({ name: 'Team Mochi' }, undefined), 'Team Mochi');
  assert.equal(tableText({ name: 'Team Mochi' }, '  Fix   Login '), 'Team Mochi · Fix Login');
  assert.equal(tableText({ name: 'Team Mochi' }, 'Rebuild the whole authentication flow end to end'), 'Team Mochi · Rebuild the whole authentic…');
});
