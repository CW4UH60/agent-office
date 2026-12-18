import test from 'node:test';
import assert from 'node:assert/strict';
import { bossHere, byTeam, chainUnder, isSupervising, rankedName, ranksOf, spotLine, TEAM_COLORS, TEAM_PATTERNS, type Ranked } from '../src/shared/ranks.ts';
import { workerRow } from '../src/server/office-workers.ts';
import type { WorkerInfo, WorkerStatus } from '../src/shared/protocol.ts';

let hired = 0;
const worker = (id: string, boss?: Ranked, status: WorkerStatus = 'working'): Ranked => ({ id, name: id[0].toUpperCase() + id.slice(1), status, createdAt: ++hired, ...(boss ? { chain: chainUnder(boss) } : {}) });

test('a worker that hires is a boss, and one of its own that hires makes it a manager', () => {
  const mochi = worker('mochi', undefined, 'done');
  const pixel = worker('pixel', mochi, 'done');
  const biscuit = worker('biscuit', pixel);
  const waffle = worker('waffle', mochi, 'done');
  const loner = worker('loner');
  assert.deepEqual(biscuit.chain, ['pixel', 'mochi']);
  const spots = ranksOf([loner, waffle, biscuit, pixel, mochi]);
  assert.equal(spots.has('loner'), false, 'nobody hired it and it hired nobody: no team');

  const lead = spots.get('mochi')!;
  assert.deepEqual([lead.rank, lead.depth, lead.height, lead.boss], ['Manager', 0, 2, undefined]);
  assert.deepEqual(lead.reports, ['pixel', 'waffle']);
  assert.deepEqual(lead.supervising, ['Biscuit'], 'everyone under it at any level that is still at it');
  const mid = spots.get('pixel')!;
  assert.deepEqual([mid.rank, mid.depth, mid.height, mid.boss?.name], ['Supervisor', 1, 1, 'Mochi']);
  const leaf = spots.get('biscuit')!;
  assert.deepEqual([leaf.rank, leaf.depth, leaf.height, leaf.boss?.name, leaf.lead.name], [undefined, 2, 0, 'Pixel', 'Mochi']);

  // One team: one color and pattern.
  for (const id of ['pixel', 'biscuit', 'waffle']) assert.deepEqual([spots.get(id)!.color, spots.get(id)!.pattern], [lead.color, lead.pattern]);

  assert.equal(rankedName('Mochi', lead), '★★ Mochi');
  assert.equal(rankedName('Pixel', mid), '› ★ Pixel');
  assert.equal(rankedName('Biscuit', leaf), '›› Biscuit');
  assert.equal(rankedName('Loner', undefined), 'Loner');
  assert.equal(spotLine(lead), 'Manager of Team Mochi · supervising Biscuit');
  assert.equal(spotLine(mid), 'Supervisor in Team Mochi · under Mochi · supervising Biscuit');
  assert.equal(spotLine(leaf), 'Team Mochi · under Pixel');
});

test('a boss supervises only while its own turn is over and someone under it is at it', () => {
  const mochi = worker('mochi');
  const pixel = worker('pixel', mochi, 'working');
  const at = (boss: WorkerStatus, report: WorkerStatus) => isSupervising(ranksOf([{ ...mochi, status: boss }, { ...pixel, status: report }]).get('mochi'), boss);
  assert.equal(at('done', 'working'), true);
  assert.equal(at('idle', 'needs_input'), true);
  assert.equal(at('idle', 'starting'), true);
  assert.equal(at('working', 'working'), false, 'at work itself: that is what it says');
  assert.equal(at('needs_input', 'working'), false);
  assert.equal(at('done', 'done'), false, 'everyone is finished');
  assert.equal(at('done', 'offline'), false);
  assert.equal(isSupervising(undefined, 'done'), false);
  // In a line for a list, a boss at work doesn't say it's supervising.
  const spot = ranksOf([mochi, pixel]).get('mochi')!;
  assert.equal(spotLine(spot, 'working'), 'Supervisor of Team Mochi');
  assert.equal(spotLine(spot, 'done'), 'Supervisor of Team Mochi · supervising Pixel');
});

test('a team holds together when someone in the middle goes home', () => {
  const mochi = worker('mochi');
  const pixel = worker('pixel', mochi);
  const biscuit = worker('biscuit', pixel);
  const spots = ranksOf([mochi, biscuit]);
  assert.equal(spots.get('biscuit')!.boss?.name, 'Mochi');
  assert.deepEqual([spots.get('mochi')!.rank, spots.get('biscuit')!.depth], ['Supervisor', 1]);
  // The lead gone: the next one down leads what's left, and one left alone is in no team.
  assert.equal(ranksOf([pixel, biscuit]).get('biscuit')!.lead.name, 'Pixel');
  assert.equal(ranksOf([biscuit]).size, 0);
});

test('ranks stop at Chief, and a chain that names itself or loops ends', () => {
  const chain = [worker('a')];
  for (const id of ['b', 'c', 'd', 'e', 'f']) chain.push(worker(id, chain[chain.length - 1]));
  const spots = ranksOf(chain);
  assert.deepEqual(chain.map((w) => spots.get(w.id)!.rank), ['Chief', 'Chief', 'Director', 'Manager', 'Supervisor', undefined]);
  assert.equal(rankedName('A', spots.get('a')), '★★★★ A');
  const x: Ranked = { id: 'x', name: 'X', status: 'done', createdAt: 1, chain: ['x', 'y'] };
  const y: Ranked = { id: 'y', name: 'Y', status: 'done', createdAt: 2, chain: ['x'] };
  assert.doesNotThrow(() => ranksOf([x, y]));
});

test('teams never share a color and pattern while there are enough to go round', () => {
  const all: Ranked[] = [];
  for (let i = 0; i < TEAM_COLORS.length * TEAM_PATTERNS.length; i++) {
    const lead = worker(`lead${i}`);
    all.push(lead, worker(`hand${i}`, lead));
  }
  const spots = ranksOf(all);
  const looks = new Set(all.filter((w) => !w.chain).map((w) => `${spots.get(w.id)!.color} ${spots.get(w.id)!.pattern}`));
  assert.equal(looks.size, TEAM_COLORS.length * TEAM_PATTERNS.length);
  // A team keeps its look when a newer one comes or goes.
  const first = spots.get('lead0')!;
  const fewer = ranksOf(all.slice(0, 2)).get('lead0')!;
  assert.deepEqual([fewer.color, fewer.pattern], [first.color, first.pattern]);
});

test('a list keeps each team together under its lead', () => {
  const solo = worker('solo');
  const mochi = worker('mochi');
  const other = worker('other');
  const pixel = worker('pixel', mochi);
  const biscuit = worker('biscuit', pixel);
  const waffle = worker('waffle', mochi);
  const all = [biscuit, solo, waffle, other, mochi, pixel];
  assert.deepEqual(byTeam(all, ranksOf(all)).map((w) => w.id), ['mochi', 'pixel', 'biscuit', 'waffle', 'solo', 'other']);
});

test('an agent listing the workers is told who answers to whom', () => {
  const info = (id: string, more: Partial<WorkerInfo> = {}): WorkerInfo => ({ id, kind: 'agent', deskId: 'desk-1', name: id[0].toUpperCase() + id.slice(1), color: '#fff', status: 'done', acked: false, createdBy: 'Ada', createdAt: ++hired, cols: 80, rows: 24, viewers: [], viewerIds: [], ...more });
  const mochi = info('mochi');
  const pixel = info('pixel', { chain: chainUnder(mochi), status: 'working' });
  const spots = ranksOf([mochi, pixel]);
  const view = { pulls: [], tasks: [] };
  const boss = workerRow(mochi, view, undefined, spots.get('mochi'));
  assert.deepEqual([boss.rank, boss.boss, boss.supervising, boss.team], ['Supervisor', undefined, ['Pixel'], 'Supervisor of Team Mochi · supervising Pixel']);
  const hand = workerRow(pixel, view, undefined, spots.get('pixel'));
  assert.deepEqual([hand.rank, hand.boss, hand.supervising, hand.team], [undefined, 'Mochi', undefined, 'Team Mochi · under Mochi']);
  assert.equal('team' in workerRow(mochi, view), false);
});

test("a worker whose boss is still here finishes quietly: that boss takes its work, not you", async () => {
  const { waitsOnNobody } = await import('../src/server/workers/lifecycle.ts');
  const mochi = worker('mochi');
  const pixel = worker('pixel', mochi);
  const byte = worker('byte', pixel);
  const here = (ids: string[]) => (id: string) => ids.includes(id);
  assert.equal(bossHere(pixel, here(['mochi', 'pixel'])), true);
  // Its own boss went home, but the one above that is still here.
  assert.equal(bossHere(byte, here(['mochi', 'byte'])), true);
  // Everyone above it went home, or nobody hired it: it's yours to look at.
  assert.equal(bossHere(byte, here(['byte'])), false);
  assert.equal(bossHere(mochi, here(['mochi', 'pixel'])), false);
  const info = (more: Partial<WorkerInfo>): WorkerInfo => ({ id: 'x', kind: 'agent', deskId: 'desk-1', name: 'X', color: '#fff', status: 'done', acked: false, createdBy: 'Ada', createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [], ...more });
  assert.equal(waitsOnNobody(info({ chain: ['mochi'] }), here(['mochi'])), true);
  assert.equal(waitsOnNobody(info({ chain: ['mochi'] }), here([])), false);
  assert.equal(waitsOnNobody(info({}), here(['mochi'])), false);
});
