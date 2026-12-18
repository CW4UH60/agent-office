// The key vault (server/keys/vault.ts): a key from being asked for to being revoked, against a
// Cloudflare that is a stand-in for fetch and keeps which tokens there are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { KeyPolicyDraft, KeyRequestInfo } from '../src/shared/protocol.js';
import { CF_API, type Fetch } from '../src/server/cf-api.js';
import { COLLECT_MS, MAX_OPEN, PENDING_MS } from '../src/server/keys/leases.js';
import { KeyError, type KeyAsk, type KeyEvent, type KeyWorker } from '../src/server/keys/types.js';
import { KeyVault } from '../src/server/keys/vault.js';
import { Secrets } from '../src/server/secrets.js';

const HOUR = 3_600_000;
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ROOT = 'root-token-THIS-MUST-NEVER-LEAK-1234';
const DNS = 'a'.repeat(32);
const KV = 'c'.repeat(32);
const TOKENS = 'd'.repeat(32);
const ZONE = '1'.repeat(32);
const admin = { kind: 'admin', name: 'Ada' } as const;
const manager = { kind: 'manager', workerId: 'boss' } as const;

interface Body {
  name: string;
  expires_on: string;
  policies: { effect: string; resources: Record<string, unknown>; permission_groups: { id: string }[] }[];
}

function fakeCloudflare() {
  const tokens = new Map<string, Body>();
  const values: string[] = [];
  const calls: string[] = [];
  const cf = { tokens, values, calls, down: undefined as RegExp | undefined, gate: undefined as Promise<void> | undefined, root: ROOT, fetchFn: undefined as unknown as Fetch };
  const answer = (status: number, result: unknown, message = '') => ({ status, ok: status < 300, json: async () => ({ success: status < 300, result, errors: message ? [{ code: 1, message }] : [] }) });
  cf.fetchFn = async (url, init) => {
    assert.ok(url.startsWith(`${CF_API}/accounts/${ACCOUNT}/tokens`) || url === `${CF_API}/user/tokens/verify`, url);
    const call = `${init.method} ${url.slice(CF_API.length)}`;
    calls.push(call);
    assert.ok(!url.includes(cf.root));
    if (cf.down?.test(call)) return answer(500, null, 'Simulated failure');
    if (init.headers.authorization !== `Bearer ${cf.root}`) return answer(401, null, 'Invalid API Token');
    if (url.endsWith('/tokens/verify')) return answer(200, { status: 'active' });
    if (url.endsWith('/permission_groups')) {
      return answer(200, [
        { id: DNS, name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'], is_selectable: true },
        { id: KV, name: 'Workers KV Storage Write', scopes: ['com.cloudflare.api.account'], is_selectable: true },
        { id: TOKENS, name: 'Account API Tokens Write', scopes: ['com.cloudflare.api.account'], is_selectable: true },
      ]);
    }
    if (init.method === 'GET') return answer(200, [...tokens].map(([id, b]) => ({ id, name: b.name })));
    if (init.method === 'POST') {
      await cf.gate;
      const id = randomBytes(16).toString('hex');
      const value = `cfat_${randomBytes(20).toString('hex')}`;
      tokens.set(id, JSON.parse(init.body!) as Body);
      values.push(value);
      return answer(200, { id, value });
    }
    return tokens.delete(url.split('/').pop()!) ? answer(200, {}) : answer(404, null, 'Not found');
  };
  return cf;
}

async function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-vault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cf = fakeCloudflare();
  const secrets = new Secrets(dir, randomBytes(32).toString('hex'));
  const workers = new Map<string, KeyWorker>([
    ['pixel', { id: 'pixel', name: 'Pixel', floor: 'shop', agent: 'claude', owner: 'bob' }],
    ['byte', { id: 'byte', name: 'Byte', floor: 'shop', agent: 'codex' }],
    ['boss', { id: 'boss', name: 'Keeper', floor: 'ops', agent: 'claude' }],
  ]);
  const accounts = new Set(['bob']);
  const clock = { now: Date.parse('2026-12-17T12:00:00.500Z') };
  const open = () =>
    new KeyVault({
      dataDir: dir,
      sealer: secrets.sealerFor('keys'),
      worker: (id) => workers.get(id),
      isManager: (id) => id === 'boss',
      accountExists: (id) => accounts.has(id),
      hide: (name, value) => secrets.hideAlso(name, value),
      mask: (text) => secrets.mask(text),
      fetch: cf.fetchFn,
      now: () => clock.now,
    });
  const vault = open();
  const state = (v = vault) => v.state({ agents: [], floors: [], workers: [], accounts: [] });
  const saved = await vault.saveCredential('Ada', { label: 'Cloudflare', provider: 'cloudflare', account: ACCOUNT.toUpperCase(), value: ROOT });
  assert.ok(typeof saved === 'object', String(saved));
  const credentialId = saved.id;
  const allow = async (more: Partial<KeyPolicyDraft> = {}) => {
    const r = await vault.savePolicy('Ada', { credentialId, who: [{ account: 'bob' }], scopes: [DNS], maxMs: HOUR, approval: 'manager', ...more });
    assert.ok(typeof r === 'object', String(r));
    return r.id;
  };
  const ask = (more: Partial<KeyAsk> = {}): KeyAsk => ({ credential: 'cloudflare', scopes: ['DNS Write'], durationMs: HOUR, reason: 'point the shop at the new server', ...more });
  return { dir, cf, secrets, workers, accounts, clock, open, vault, state, credentialId, allow, ask };
}

const good = <T>(r: T | KeyError | string): T => {
  assert.ok(!(r instanceof KeyError) && typeof r !== 'string', r instanceof Error ? r.message : String(r));
  return r as T;
};
const code = (r: unknown) => (r instanceof KeyError ? r.code : `not an error: ${JSON.stringify(r)}`);
const files = (dir: string) => readdirSync(dir).filter((f) => /^keys/.test(f)).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n');

test('asked for, approved by the key manager, collected once by the worker that asked, and revoked', async (t) => {
  const { vault, allow, ask, cf, clock, secrets, state, dir } = await setup(t);
  await allow();
  const events: KeyEvent[] = [];
  vault.on((e) => events.push(e));
  const r = good(await vault.request('pixel', ask()));
  assert.equal(r.status, 'pending');
  assert.equal(code(vault.collect('pixel', r.id)), 'not-ready');
  assert.deepEqual(vault.pendingFor('boss').map((x) => x.id), [r.id]);
  assert.deepEqual(vault.pendingFor('pixel'), []);
  assert.equal(cf.tokens.size, 0);

  const ok = good(await vault.approve(manager, r.id));
  assert.equal(ok.status, 'ready');
  assert.equal(ok.decidedBy, 'Keeper');
  const value = cf.values[0];
  assert.ok(!JSON.stringify([ok, state(), events, vault.listFor('pixel')]).includes(value), 'nobody but the requester sees the value');

  // What Cloudflare was asked for: that scope, in that account, until then.
  const [token] = cf.tokens.values();
  assert.deepEqual(token.policies, [{ effect: 'allow', resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: { 'com.cloudflare.api.account.zone.*': '*' } }, permission_groups: [{ id: DNS }] }]);
  assert.equal(token.expires_on, '2026-12-17T13:00:00Z');
  assert.equal(ok.expiresAt, Date.parse(token.expires_on));

  assert.equal(code(vault.collect('byte', r.id)), 'not-found');
  assert.equal(code(vault.collect('boss', r.id)), 'not-found');
  assert.equal(good(vault.collect('pixel', r.id)).value, value);
  assert.equal(code(vault.collect('pixel', r.id)), 'already-collected');

  assert.equal(secrets.mask(`token ${value}`).includes(value), false);
  assert.equal(code(await vault.revoke({ kind: 'holder', workerId: 'byte' }, r.id)), 'not-found');
  clock.now += 1000;
  assert.equal(await vault.revoke({ kind: 'holder', workerId: 'pixel' }, r.id), undefined);
  assert.equal(cf.tokens.size, 0);
  assert.equal(vault.listFor('pixel')[0].status, 'revoked');
  assert.ok(secrets.mask(value).includes(value), 'a dead key is no longer hidden');
  assert.deepEqual(events.map((e) => [e.type, e.request.status]), [['pending', 'pending'], ['ready', 'ready'], ['over', 'revoked']]);

  const disk = files(dir);
  for (const secret of [value, ROOT]) assert.ok(!disk.includes(secret), 'no value on disk, sealed or in the history');
  assert.deepEqual(state().audit.map((a) => a.event).reverse(), ['credential.added', 'policy.added', 'key.requested', 'key.approved', 'key.minted', 'key.collected', 'key.revoked']);
  assert.equal(statSync(path.join(dir, 'keys.json')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dir, 'keys-audit.jsonl')).mode & 0o777, 0o600);
});

test('outside the policies it’s refused at once, and that’s in the history', async (t) => {
  const { vault, allow, ask, cf, state } = await setup(t);
  assert.equal(code(await vault.request('pixel', ask())), 'not-covered', 'no policy at all');
  await allow();
  const before = cf.calls.length;
  for (const [who, more] of [['byte', {}], ['pixel', { scopes: ['Workers KV Storage Write'] }], ['pixel', { durationMs: HOUR * 2 }], ['pixel', { credential: 'other' }], ['pixel', { scopes: [] }]] as const) {
    assert.equal(code(await vault.request(who, ask(more as Partial<KeyAsk>))), 'not-covered', JSON.stringify(more));
  }
  assert.equal(code(await vault.request('nobody', ask())), 'gone');
  assert.equal(code(await vault.request('pixel', ask({ scopes: [1] as never }))), 'bad-request');
  for (const bad of [null, undefined, 'dns']) assert.equal(code(await vault.request('pixel', bad as never)), 'bad-request');
  assert.equal(cf.calls.length, before, 'Cloudflare never hears of it');
  assert.equal(state().pending.length, 0);
  assert.equal(state().audit.filter((a) => a.event === 'key.refused').length, 6);
  assert.deepEqual(vault.offers('byte'), []);
  assert.equal(vault.offers('pixel')[0].credential, 'Cloudflare');
});

test('an approval goes by what the worker that asked may have then, whoever approves', async (t) => {
  const { vault, allow, ask, cf, workers, accounts } = await setup(t);
  const id = await allow({ approval: 'manager', who: [{ account: 'bob' }, { worker: 'boss' }] });
  // Only a manager, and never its own.
  const one = good(await vault.request('pixel', ask()));
  assert.equal(code(await vault.approve({ kind: 'manager', workerId: 'byte' }, one.id)), 'not-manager');
  assert.equal(code(vault.deny({ kind: 'manager', workerId: 'pixel' }, one.id)), 'not-manager');
  const own = good(await vault.request('boss', ask()));
  assert.equal(code(await vault.approve(manager, own.id)), 'own-request');
  // The requester changed hands: the manager matching the policy doesn't help.
  workers.set('pixel', { ...workers.get('pixel')!, owner: undefined });
  assert.equal(code(await vault.approve(manager, one.id)), 'not-covered');
  assert.equal(vault.listFor('pixel')[0].status, 'denied');
  workers.set('pixel', { ...workers.get('pixel')!, owner: 'bob' });

  const two = good(await vault.request('pixel', ask()));
  accounts.delete('bob');
  assert.equal(code(await vault.approve(admin, two.id)), 'not-covered');
  accounts.add('bob');

  const three = good(await vault.request('pixel', ask()));
  good(await vault.savePolicy('Ada', { id, credentialId: vault.state({ agents: [], floors: [], workers: [], accounts: [] }).credentials[0].id, who: [{ account: 'bob' }], scopes: [DNS], maxMs: HOUR / 2, approval: 'manager' }));
  assert.equal(vault.listFor('pixel')[0].id, three.id);
  assert.equal(vault.listFor('pixel')[0].status, 'denied', 'the policy no longer allows it');
  assert.equal(cf.tokens.size, 0);
});

test('two approvals make one key', async (t) => {
  const { vault, allow, ask, cf } = await setup(t);
  await allow();
  const r = good(await vault.request('pixel', ask()));
  const [a, b] = await Promise.all([vault.approve(manager, r.id), vault.approve(admin, r.id)]);
  good(a);
  assert.equal(code(b), 'over');
  assert.equal(cf.tokens.size, 1);
});

test('a key revoked, or no longer allowed, while it’s being made is never handed over', async (t) => {
  const { vault, allow, ask, cf, workers } = await setup(t);
  await allow({ approval: 'auto' });
  let go = () => {};
  const hold = () => (cf.gate = new Promise((resolve) => (go = resolve)));
  hold();
  const first = vault.request('pixel', ask());
  await new Promise((r) => setTimeout(r, 5));
  const gone = vault.revokeAllFor('pixel');
  go();
  assert.equal(await gone, 0);
  assert.equal(code(await first), 'over');
  hold();
  const second = vault.request('pixel', ask());
  await new Promise((r) => setTimeout(r, 5));
  workers.delete('pixel');
  go();
  assert.equal(code(await second), 'over');
  assert.equal(cf.values.length, 2);
  assert.equal(cf.tokens.size, 0);
});

test('revoking from the event that says a key is ready works', async (t) => {
  const { vault, allow, ask, cf } = await setup(t);
  await allow({ approval: 'auto' });
  let done: Promise<unknown> | undefined;
  vault.on((e) => e.type === 'ready' && (done = vault.revoke(admin, e.request.id)));
  await vault.request('pixel', ask());
  assert.equal(await done, undefined);
  assert.equal(cf.tokens.size, 0);
});

test('the sweeper revokes what ran out, what wasn’t collected, what nobody answered and what lost its holder', async (t) => {
  const { vault, allow, ask, cf, clock, workers, accounts } = await setup(t);
  await allow({ approval: 'auto', maxMs: HOUR * 100 });
  const status = (r: KeyRequestInfo) => vault.listFor('pixel').find((x) => x.id === r.id)!.status;
  const short = good(await vault.request('pixel', ask()));
  const long = good(await vault.request('pixel', ask({ durationMs: HOUR * 50 })));
  const left = good(await vault.request('pixel', ask({ durationMs: HOUR * 50 })));
  good(vault.collect('pixel', short.id));
  good(vault.collect('pixel', long.id));
  await vault.sweep();
  assert.equal(cf.tokens.size, 3);
  clock.now += COLLECT_MS;
  await vault.sweep();
  assert.deepEqual([status(short), status(long), status(left)], ['active', 'active', 'expired']);
  clock.now += HOUR;
  await vault.sweep();
  assert.deepEqual([status(short), status(long)], ['expired', 'active']);
  assert.equal(cf.tokens.size, 1);
  accounts.delete('bob');
  await vault.sweep();
  assert.equal(status(long), 'revoked');
  assert.equal(cf.tokens.size, 0);

  accounts.add('bob');
  good(await vault.request('pixel', ask()));
  workers.delete('pixel');
  await vault.sweep();
  assert.equal(cf.tokens.size, 0, 'sent home without anyone saying so here');

  await allow({ who: [{ agent: 'codex' }] });
  const waiting = good(await vault.request('byte', ask()));
  clock.now += PENDING_MS;
  await vault.sweep();
  assert.equal(vault.listFor('byte')[0].id, waiting.id);
  assert.equal(vault.listFor('byte')[0].status, 'expired');
});

test('what the provider won’t revoke stays, and is asked again until it has', async (t) => {
  const { vault, allow, ask, cf, clock, state, open, secrets } = await setup(t);
  await allow({ approval: 'auto' });
  const r = good(await vault.request('pixel', ask()));
  const { value } = good(vault.collect('pixel', r.id));
  cf.down = /^DELETE/;
  assert.equal(await vault.revokeAllFor('pixel'), 1);
  const [lease] = state().leases;
  assert.equal(lease.status, 'revoking');
  assert.match(lease.why!, /Simulated failure/);
  assert.ok(!secrets.mask(value).includes(value), 'still hidden while it may still work');
  const calls = cf.calls.length;
  await vault.sweep();
  assert.equal(cf.calls.length, calls, 'not hammered');
  cf.down = undefined;
  clock.now += 61_000;
  // The office may even restart in between.
  const next = open();
  await next.sweep();
  assert.equal(next.listFor('pixel')[0].status, 'revoked');
  assert.equal(next.listFor('pixel')[0].why, 'The worker left the office');
  assert.equal(cf.tokens.size, 0);
});

test('a token somebody already deleted at Cloudflare counts as revoked', async (t) => {
  const { vault, allow, ask, cf } = await setup(t);
  await allow({ approval: 'auto' });
  const r = good(await vault.request('pixel', ask()));
  cf.tokens.clear();
  assert.equal(await vault.revoke(admin, r.id), undefined);
});

test('a restart keeps collected keys, and revokes the ones nobody can collect any more', async (t) => {
  const { vault, allow, ask, cf, open } = await setup(t);
  await allow({ approval: 'auto' });
  const held = good(await vault.request('pixel', ask()));
  good(vault.collect('pixel', held.id));
  const lost = good(await vault.request('pixel', ask()));
  const next = open();
  assert.equal(code(next.collect('pixel', lost.id)), 'over');
  await next.sweep();
  assert.deepEqual(next.listFor('pixel').map((r) => r.status), ['revoked', 'active']);
  assert.equal(cf.tokens.size, 1);
});

test('deleting a policy or a credential revokes the keys that came from it', async (t) => {
  const { vault, allow, ask, cf, state, credentialId, secrets } = await setup(t);
  const id = await allow({ approval: 'auto' });
  good(await vault.request('pixel', ask()));
  assert.equal(await vault.deletePolicy('Ada', id), undefined);
  assert.equal(cf.tokens.size, 0);

  await allow({ approval: 'auto' });
  good(await vault.request('pixel', ask()));
  cf.down = /^DELETE/;
  assert.match((await vault.deleteCredential('Ada', credentialId))!, /1 of its keys isn’t revoked/);
  assert.equal(state().credentials[0].deleting, true);
  assert.equal(state().policies.length, 0);
  assert.equal(code(await vault.request('pixel', ask())), 'not-covered');
  assert.equal(typeof (await vault.savePolicy('Ada', { credentialId, who: [{ agent: 'claude' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' })), 'string');
  assert.ok(!secrets.mask(ROOT).includes(ROOT));
  cf.down = undefined;
  assert.equal(await vault.deleteCredential('Ada', credentialId), undefined);
  assert.equal(state().credentials.length, 0);
  assert.equal(cf.tokens.size, 0);
});

test('a static credential is lent out, and needs a new value once it was', async (t) => {
  const { vault, state, dir } = await setup(t);
  const { id } = good<{ id: string }>(await vault.saveCredential('Ada', { label: 'Mail', provider: 'static', account: 'shop@example.com', value: 'correct horse battery' }));
  good(await vault.savePolicy('Ada', { credentialId: id, who: [{ agent: 'claude' }], scopes: ['full'], maxMs: HOUR, approval: 'auto' }));
  const mail = () => state().credentials.find((c) => c.id === id)!;
  const ask = { credential: id, durationMs: HOUR };
  const unused = good(await vault.request('pixel', ask));
  await vault.revoke(admin, unused.id);
  assert.equal(mail().needsRotation, undefined, 'nobody got to see it');
  const r = good(await vault.request('pixel', ask));
  assert.equal(good(vault.collect('pixel', r.id)).value, 'correct horse battery');
  await vault.revoke({ kind: 'holder', workerId: 'pixel' }, r.id);
  assert.equal(mail().needsRotation?.holder, 'Pixel');
  const again = good(await vault.request('pixel', ask));
  good(vault.collect('pixel', again.id));
  good(await vault.saveCredential('Ada', { id, label: 'Mail', value: 'a whole new passphrase' }));
  assert.equal(mail().needsRotation, undefined);
  assert.equal(vault.listFor('pixel')[0].status, 'revoked', 'the old value is over');
  assert.ok(!files(dir).includes('correct horse'));
});

test('a root credential is checked before it’s kept, and keeps its account', async (t) => {
  const { vault, state, credentialId, cf } = await setup(t);
  assert.match(String(await vault.saveCredential('Ada', { label: 'B', provider: 'cloudflare', account: ACCOUNT, value: 'some-other-token-that-is-wrong' })), /didn’t work/);
  assert.equal(typeof (await vault.saveCredential('Ada', { label: 'B', provider: 'cloudflare', account: 'nope', value: ROOT })), 'string');
  assert.equal(typeof (await vault.saveCredential('Ada', { label: 'CLOUDFLARE', provider: 'cloudflare', account: ACCOUNT, value: ROOT })), 'string');
  assert.equal(typeof (await vault.saveCredential('Ada', { id: credentialId, label: 'Cloudflare', account: 'f'.repeat(32) })), 'string');
  assert.equal(typeof (await vault.saveCredential('Ada', { label: 'B', provider: 'constructor' as never, account: 'x', value: 'y' })), 'string');
  good(await vault.saveCredential('Ada', { id: credentialId, label: 'Renamed' }));
  assert.equal(state().credentials.length, 1);
  assert.equal(state().credentials[0].last4, '1234');
  // Scopes are the provider's own, and the ones that could make more tokens are marked.
  assert.deepEqual(await vault.scopesOf(credentialId), [{ id: DNS, name: 'DNS Write', zones: true }, { id: KV, name: 'Workers KV Storage Write' }, { id: TOKENS, name: 'Account API Tokens Write', unavailable: 'it’s about API tokens, and a key mustn’t make others' }]);
  const policy = { credentialId, who: [{ agent: 'claude' }], maxMs: HOUR, approval: 'auto' as const };
  for (const scopes of [[TOKENS], [`${KV}@${ZONE}`], ['e'.repeat(32)], []]) assert.equal(typeof (await vault.savePolicy('Ada', { ...policy, scopes })), 'string');
  good(await vault.savePolicy('Ada', { ...policy, scopes: [`${DNS}@${ZONE}`, KV] }));
  good(await vault.request('pixel', { credential: 'renamed', scopes: [`DNS Write@${ZONE}`, 'Workers KV Storage Write'], durationMs: HOUR }));
  assert.deepEqual([...cf.tokens.values()][0].policies.map((p) => p.resources), [{ [`com.cloudflare.api.account.zone.${ZONE}`]: '*' }, { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' }]);
});

test('a worker has only so many at once, and a key that can’t be made says why', async (t) => {
  const { vault, allow, ask, cf } = await setup(t);
  await allow();
  for (let i = 0; i < MAX_OPEN; i++) good(await vault.request('pixel', ask()));
  assert.equal(code(await vault.request('pixel', ask())), 'over-limit');
  cf.down = /^POST/;
  const [first] = vault.listFor('pixel');
  const r = await vault.approve(admin, first.id);
  assert.equal(code(r), 'provider');
  assert.match((r as KeyError).message, /Simulated failure/);
  assert.equal(await vault.revokeAllFor('pixel'), 0);
  assert.ok(vault.listFor('pixel').every((x) => x.status === 'cancelled' || x.status === 'failed'));
});

test('a value in a reason is blanked out of everything that’s kept', async (t) => {
  const { vault, allow, ask, dir } = await setup(t);
  await allow();
  good(await vault.request('pixel', ask({ reason: `I found\n${ROOT}` })));
  assert.ok(!files(dir).includes(ROOT));
  assert.ok(!vault.pendingFor('boss')[0].reason.includes('\n'));
});

test('a keys file that can’t be read gives nothing out, and isn’t written over', async (t) => {
  const { dir, open, ask, state } = await setup(t);
  writeFileSync(path.join(dir, 'keys.json'), '{ half');
  const v = open();
  assert.equal(code(await v.request('pixel', ask())), 'unavailable');
  assert.equal(typeof (await v.saveCredential('Ada', { label: 'x', provider: 'static', account: 'x', value: 'y' })), 'string');
  assert.equal(state(v).unreadable, true);
  assert.equal(readFileSync(path.join(dir, 'keys.json'), 'utf8'), '{ half');
});
