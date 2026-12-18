// A resting worker with a pull request says both: how it stands, and where its pull request does.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bubbleFor, restLabel, tuckedLabel } from '../src/client/world/character/worker-badges.js';

test('a worker that is done, ready or asleep says so before its pull request; a busy one says only what it is at', () => {
  const merged = { number: 18, state: 'merged' } as never;
  const open = { number: 7, state: 'open' } as never;
  assert.equal(restLabel('done', merged), '✅ done · 🎉 PR #18 merged');
  assert.equal(restLabel('idle', open), '💬 ready · 🔀 PR #7 open');
  assert.equal(restLabel('offline', merged), '💤 asleep · 🎉 PR #18 merged');
  assert.equal(restLabel('exited', open), '💤 asleep · 🔀 PR #7 open');
  for (const busy of ['working', 'needs_input', 'starting'] as const) assert.equal(restLabel(busy, merged), undefined);
  assert.equal(restLabel('done', undefined), undefined);
});

test('a worker that is done and looked at puts its card away until you walk up to it', () => {
  const merged = { number: 18, state: 'merged' } as never;
  const task = { name: 'Fix login redirect', summary: 'Opened a pull request.' };
  // Across the room: a tick, and its pull request's icon.
  assert.equal(tuckedLabel('done', false, false, task, undefined, false), '✅');
  assert.equal(tuckedLabel('done', false, false, undefined, merged, false), '✅ 🎉');
  assert.equal(tuckedLabel('done', false, false, task, { number: 7, state: 'open' } as never, false), '✅ 🔀');
  // Nobody has looked yet, or you're next to it: the whole card.
  assert.equal(tuckedLabel('done', true, false, task, merged, false), undefined);
  assert.equal(tuckedLabel('done', false, true, task, merged, false), undefined);
  // Ready or asleep with a card left over (done before the office restarted, say) puts it away too.
  assert.equal(tuckedLabel('idle', false, false, task, merged, false), '💬 🎉');
  assert.equal(tuckedLabel('idle', false, false, task, undefined, false), '💬');
  assert.equal(tuckedLabel('offline', false, false, task, { number: 7, state: 'open' } as never, false), '💤 🔀');
  assert.equal(tuckedLabel('exited', false, false, undefined, merged, false), '💤 🎉');
  assert.equal(tuckedLabel('idle', false, true, task, merged, false), undefined);
  // With no card and no pull request they have nothing to put away.
  for (const status of ['idle', 'offline', 'exited'] as const) assert.equal(tuckedLabel(status, false, false, undefined, undefined, false), undefined);
  // A busy one keeps its card up, and so does one with something else to say.
  for (const status of ['working', 'needs_input', 'starting'] as const) assert.equal(tuckedLabel(status, false, false, task, merged, false), undefined);
  assert.equal(tuckedLabel('done', false, false, task, merged, true), undefined);
  assert.equal(tuckedLabel('done', false, false, task, merged, false, { kind: 'daydream' } as never), undefined);
  assert.equal(tuckedLabel('done', false, false, { ...task, chip: { text: '🧑‍💼 SUPERVISING 2', bg: '#000' } }, merged, false), undefined);
  assert.equal(tuckedLabel('done', false, false, { ...task, pinned: true }, merged, false), undefined);

  // The bubble is a small one, not a card, and changes when you walk up.
  const far = bubbleFor('done', false, task, merged, false, undefined, false);
  const near = bubbleFor('done', false, task, merged, false, undefined, true);
  assert.equal(far.card, false);
  assert.equal(near.card, true);
  assert.notEqual(far.key, near.key);
});
