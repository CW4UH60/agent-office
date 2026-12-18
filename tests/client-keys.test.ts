import test from 'node:test';
import assert from 'node:assert/strict';
import type { KeysState, KeyTargets, ServerMsg } from '../src/shared/protocol.js';

// The store reads what the browser remembers as it's made: stand that in first.
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const f = await import('../src/client/ui/keys/format.js');
const { store } = await import('../src/client/state/index.js');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ZONE = '0123456789abcdef0123456789abcdef';
const t: KeyTargets = {
  accounts: [{ id: 'office', name: "The office's own workers" }, { id: 'a1', name: 'Ana' }],
  agents: [{ id: 'claude', label: 'Claude' }],
  floors: [{ id: 'f1', name: 'shop' }],
  workers: [{ id: 'w1', name: 'Pixel', floor: 'f1', agent: 'claude' }],
};

test('durations and countdowns in words', () => {
  assert.equal(f.durationText(MIN), '1 minute');
  assert.equal(f.durationText(8 * HOUR), '8 hours');
  assert.equal(f.durationText(36 * HOUR), '1 day 12 hours');
  assert.equal(f.countdown(0), 'time’s up');
  assert.equal(f.countdown(900), '1s left');
  assert.equal(f.countdown(5 * MIN + 3000), '5m 03s left');
  assert.equal(f.countdown(2 * HOUR + 4 * MIN), '2h 04m left');
  assert.equal(f.countdown(3 * DAY + HOUR), '3d 01h left');
});

test('a duration fills the form with the biggest unit it is a whole number of', () => {
  assert.deepEqual(f.splitDuration(2 * DAY), { n: 2, unit: 'days' });
  assert.deepEqual(f.splitDuration(36 * HOUR), { n: 36, unit: 'hours' });
  assert.deepEqual(f.splitDuration(90 * MIN), { n: 90, unit: 'minutes' });
});

test('a policy lets keys last between a minute and 30 days', () => {
  assert.equal(f.durationProblem(MIN), undefined);
  assert.equal(f.durationProblem(30 * DAY), undefined);
  for (const ms of [NaN, 0, -HOUR, MIN - 1, 30 * DAY + 1]) assert.ok(f.durationProblem(ms), String(ms));
});

test('who a policy is for, in words; a line with no parts is nobody, never everyone', () => {
  assert.equal(f.namesSomeone({}), false);
  assert.match(f.whoText({}, t), /^nobody/);
  assert.equal(f.whoText({ account: 'a1' }, t), 'every worker Ana hired');
  assert.equal(f.whoText({ account: 'office' }, t), 'every worker of the office’s own');
  assert.equal(f.whoText({ account: 'a1', agent: 'claude', floor: 'f1' }, t), 'every Claude worker on shop, if Ana hired it');
  assert.equal(f.whoText({ account: 'gone' }, t), 'every worker an account that’s gone hired');
  assert.equal(f.whoText({ worker: 'w1' }, t), 'Pixel');
});

test('a scope on one zone always says which zone', () => {
  assert.deepEqual(f.splitScope(`abc@${ZONE}`), { group: 'abc', zone: ZONE });
  assert.deepEqual(f.splitScope('abc'), { group: 'abc', zone: '' });
  assert.equal(f.joinScope('abc', ZONE), `abc@${ZONE}`);
  assert.equal(f.joinScope('abc', ''), 'abc');
  // However the office names it: with the zone at the end, or without.
  for (const name of [`DNS Write@${ZONE}`, 'DNS Write']) assert.equal(f.scopeText({ id: `abc@${ZONE}`, name }), `DNS Write · zone ${ZONE}`);
  assert.equal(f.scopeText({ id: 'abc', name: 'DNS Write' }), 'DNS Write');
  assert.equal(f.zoneProblem(''), undefined);
  assert.equal(f.zoneProblem(ZONE), undefined);
  assert.ok(f.zoneProblem('example.com'));
});

test('where a worker sits, by name, falling back to what the request says once they are gone', () => {
  assert.equal(f.holderText({ id: 'w1', name: 'Pixel', floor: 'f1', agent: 'claude', account: 'a1' }, t), 'shop · Claude · hired by Ana');
  assert.equal(f.holderText({ id: 'w1', name: 'Pixel', floor: 'f9', agent: 'claude' }, t), 'f9 · Claude · the office’s own');
});

test('a line of the history says what was done, not just to what', () => {
  assert.equal(f.auditText({ at: 1, event: 'credential.deleted', by: 'Ana', what: 'Registry login' }), 'deleted a credential: Registry login');
  assert.equal(f.auditText({ at: 1, event: 'key.approved', by: 'Ana', what: 'Pixel’s request for DNS Write' }), 'approved Pixel’s request for DNS Write');
});

test('the store keeps what the office says about its keys', () => {
  let heard = 0;
  const off = store.on('keys', () => heard++);
  const state: KeysState = { credentials: [], policies: [], pending: [], leases: [], past: [], targets: t, audit: [] };
  store.apply({ t: 'keys', state } as ServerMsg);
  off();
  assert.equal(heard, 1);
  assert.equal(store.keys, state);
});
