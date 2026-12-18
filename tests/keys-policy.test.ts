// Who may have which keys (server/keys/policy.ts): the pure decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { KEY_MAX_MS, type KeyPolicyInfo } from '../src/shared/protocol.js';
import { covered, decide, readWho, whoMatches } from '../src/server/keys/policy.js';
import type { KeyWorker } from '../src/server/keys/types.js';

const HOUR = 3_600_000;
const DNS = 'a'.repeat(32);
const ZONES = 'b'.repeat(32);
const ZONE = '1'.repeat(32);
const OTHER = '2'.repeat(32);
const pixel: KeyWorker = { id: 'w1', name: 'Pixel', floor: 'shop', agent: 'claude', owner: 'ada' };
const office: KeyWorker = { id: 'w2', name: 'Byte', floor: 'shop', agent: 'codex' };
const policy = (more: Partial<KeyPolicyInfo> = {}): KeyPolicyInfo => ({
  id: 'p1', credentialId: 'cf', who: [{ account: 'ada' }], scopes: [{ id: DNS, name: 'DNS Write' }, { id: ZONES, name: 'Zone Read' }], maxMs: HOUR, approval: 'manager', createdBy: 'Ada', createdAt: 1, ...more,
});
const want = (more: object = {}) => ({ credentialId: 'cf', scopes: ['DNS Write'], durationMs: HOUR, ...more });

test('a rule matches when every part it names does, and one that names nothing matches nobody', () => {
  assert.ok(whoMatches({ account: 'ada' }, pixel));
  assert.ok(whoMatches({ account: 'ada', agent: 'claude', floor: 'shop', worker: 'w1' }, pixel));
  for (const no of [{ account: 'bob' }, { account: 'ada', agent: 'codex' }, { floor: 'other' }, { worker: 'w2' }]) assert.ok(!whoMatches(no, pixel), JSON.stringify(no));
  assert.ok(!whoMatches({}, pixel));
  assert.ok(!whoMatches({ nonsense: 1 } as never, pixel));
});

test('a worker nobody hired is the office’s, and no account’s', () => {
  assert.ok(whoMatches({ account: 'office' }, office));
  assert.ok(!whoMatches({ account: 'ada' }, office));
  assert.ok(!whoMatches({ account: 'office' }, pixel));
});

test('rules that can’t be read are refused, not widened', () => {
  assert.deepEqual(readWho([{ account: 'ada', floor: '' }, { account: 'ada' }]), [{ account: 'ada' }]);
  assert.deepEqual(readWho([]), []);
  for (const bad of [undefined, 'ada', [{}], [null], [[]], [{ agent: 123 }], [{ agent: 'claude', acount: 'ada' }], [{ floor: 'x'.repeat(65) }], Array(21).fill({ agent: 'claude' })]) assert.equal(typeof readWho(bad), 'string', JSON.stringify(bad));
});

test('a request has to be wholly inside one policy', () => {
  assert.deepEqual(covered(policy(), pixel, want()), [{ id: DNS, name: 'DNS Write' }]);
  assert.deepEqual(covered(policy(), pixel, want({ scopes: [DNS, 'dns write', 'Zone Read'] })), [{ id: DNS, name: 'DNS Write' }, { id: ZONES, name: 'Zone Read' }]);
  assert.match(String(covered(policy(), pixel, want({ scopes: ['DNS Write', 'Billing Write'] }))), /Billing Write/);
  assert.equal(typeof covered(policy(), pixel, want({ scopes: [] })), 'string');
  assert.match(String(covered(policy(), pixel, want({ durationMs: HOUR + 1 }))), /1 hour/);
  for (const durationMs of [0, -1, NaN, Infinity, 1.5, KEY_MAX_MS + 1, '60000']) assert.equal(typeof covered(policy({ maxMs: KEY_MAX_MS * 2 }), pixel, want({ durationMs })), 'string', String(durationMs));
  assert.equal(typeof covered(policy(), pixel, want({ credentialId: 'other' })), 'string');
  assert.equal(typeof covered(policy(), office, want()), 'string');
  assert.equal(typeof covered(policy({ who: [] }), pixel, want()), 'string');
  // Half from one policy and half from another isn't a key either.
  const halves = [policy({ scopes: [{ id: DNS, name: 'DNS Write' }] }), policy({ id: 'p2', scopes: [{ id: ZONES, name: 'Zone Read' }] })];
  assert.equal(typeof decide(halves, pixel, want({ scopes: ['DNS Write', 'Zone Read'] })), 'string');
});

test('one zone out of all of them is inside a policy; all of them, or another, isn’t inside one zone', () => {
  assert.deepEqual(covered(policy(), pixel, want({ scopes: [`DNS Write@${ZONE}`] })), [{ id: `${DNS}@${ZONE}`, name: `DNS Write@${ZONE}` }]);
  const one = policy({ scopes: [{ id: `${DNS}@${ZONE}`, name: `DNS Write@${ZONE}` }] });
  assert.deepEqual(covered(one, pixel, want({ scopes: [`${DNS}@${ZONE}`] })), [{ id: `${DNS}@${ZONE}`, name: `DNS Write@${ZONE}` }]);
  assert.equal(typeof covered(one, pixel, want({ scopes: ['DNS Write'] })), 'string');
  assert.equal(typeof covered(one, pixel, want({ scopes: [`DNS Write@${OTHER}`] })), 'string');
});

test('no policy, no key; and one that approves by itself goes first', () => {
  assert.equal(typeof decide([], pixel, want()), 'string');
  const d = decide([policy(), policy({ id: 'p2', approval: 'auto' }), policy({ id: 'p3' })], pixel, want());
  assert.ok(typeof d === 'object' && d.policy.id === 'p2');
  // Why not comes from the policy that is for this worker, not one that isn't.
  assert.match(String(decide([policy(), policy({ who: [{ account: 'bob' }] })], pixel, want({ durationMs: 2 * HOUR }))), /longest/);
});
