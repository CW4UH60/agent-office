// What the key vault makes of a keys.json that something other than the office wrote in
// (server/keys/store.ts), how long its history gets, and which Cloudflare permissions it never gives out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { KeyPolicyInfo } from '../src/shared/protocol.js';
import type { Fetch } from '../src/server/cf-api.js';
import { KEPT, KeyHistory, kindOf, SPARE } from '../src/server/keys/audit.js';
import { neverGiven } from '../src/server/keys/cloudflare-groups.js';
import { tokenPolicies } from '../src/server/keys/cloudflare.js';
import { KeyError } from '../src/server/keys/types.js';
import { KeyVault } from '../src/server/keys/vault.js';
import { Secrets } from '../src/server/secrets.js';

const HOUR = 3_600_000;
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ROOT = 'root-token-THIS-MUST-NEVER-LEAK-1234';
const DNS = 'a'.repeat(32);
const SETTINGS = 'b'.repeat(32);
const none = { agents: [], floors: [], workers: [], accounts: [] };

/** keys.json as it is on disk. */
type File = { v: number; gen?: number; mac?: string; credentials: any[]; policies: any[]; requests: any[] };

async function setup(t: { after(fn: () => void): void }, envKey: string | undefined = randomBytes(32).toString('hex')) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-keys-mac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cf = { tokens: new Map<string, string>(), lists: 0, down: false };
  let n = 0;
  const fetchCf: Fetch = async (url, init) => {
    const answer = (result: unknown) => ({ status: 200, ok: true, json: async () => ({ success: true, result }) });
    if (url.endsWith('/tokens/verify')) return answer({ status: 'active' });
    if (url.endsWith('/permission_groups')) {
      return answer([
        { id: DNS, name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] },
        { id: SETTINGS, name: 'Account Settings Write', scopes: ['com.cloudflare.api.account'] },
      ]);
    }
    if (init.method === 'DELETE') {
      cf.tokens.delete(url.split('/').pop()!);
      return answer({});
    }
    if (init.method === 'GET') {
      cf.lists++;
      if (cf.down) return { status: 500, ok: false, json: async () => ({}) };
      return answer([...cf.tokens].map(([id, name]) => ({ id, name })));
    }
    const id = `tok${++n}`;
    cf.tokens.set(id, (JSON.parse(init.body!) as { name: string }).name);
    return answer({ id, value: `minted-value-number-${n}-abcdef` });
  };
  const clock = { ahead: 0 };
  const office = (key = envKey) => {
    const secrets = new Secrets(dir, key);
    const vault = new KeyVault({
      dataDir: dir,
      sealer: secrets.sealerFor('keys'),
      worker: (id) => (['pixel', 'mallory'].includes(id) ? { id, name: id, floor: 'shop', agent: 'claude' } : undefined),
      isManager: () => false,
      accountExists: () => true,
      fetch: fetchCf,
      now: () => Date.now() + clock.ahead,
    });
    return { secrets, vault, state: () => vault.state(none) };
  };
  const { vault, secrets, state } = office();
  const c = await vault.saveCredential('Ada', { label: 'Cloudflare', provider: 'cloudflare', account: ACCOUNT, value: ROOT });
  assert.ok(typeof c === 'object', String(c));
  const p = await vault.savePolicy('Ada', { credentialId: c.id, who: [{ worker: 'pixel' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' });
  assert.ok(typeof p === 'object', String(p));
  const file = path.join(dir, 'keys.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as File;
  const edit = (fn: (f: File) => void) => {
    const f = read();
    fn(f);
    writeFileSync(file, JSON.stringify(f));
  };
  /** The file as an office from before any of this left it. */
  const makeOld = () =>
    edit((f) => {
      for (const x of [f, ...f.policies, ...f.requests]) delete x.mac;
      delete f.gen;
      for (const x of f.credentials) x.enc = secrets.sealText(x.provider === 'static' ? 'a-static-value' : ROOT);
    });
  const injected = { id: 'evil', credentialId: c.id, who: [{ worker: 'mallory' }], scopes: [{ id: DNS, name: 'DNS Write' }], maxMs: HOUR, approval: 'auto', createdBy: 'Ada', createdAt: 1 };
  return { dir, cf, clock, vault, secrets, state, office, credentialId: c.id, policyId: p.id, file, read, edit, makeOld, injected };
}

const ASK = { credential: 'cloudflare', scopes: ['DNS Write'], durationMs: HOUR };
const refused = (r: unknown) => assert.equal(r instanceof KeyError ? r.code : JSON.stringify(r), 'not-covered');
const given = <T>(r: T | KeyError | string): T => {
  assert.ok(!(r instanceof KeyError) && typeof r !== 'string', String(r));
  return r as T;
};

/** An admin confirming everything there is, as the window has them do it. */
async function confirmAll(v: { vault: KeyVault; state: () => ReturnType<KeyVault['state']> }) {
  for (const c of v.state().credentials) assert.equal(await v.vault.confirmCredential('Bea', c.id), undefined);
  for (const p of v.state().policies) given(await v.vault.savePolicy('Bea', { ...p, scopes: p.scopes.map((s) => s.id) }));
}

test('a restart changes nothing for a file the office saved itself', async (t) => {
  const { vault, office, cf } = await setup(t);
  const held = given(await vault.request('pixel', ASK));
  given(vault.collect('pixel', held.id));
  for (let i = 0; i < 2; i++) {
    const next = office();
    await next.vault.sweep();
    const s = next.state();
    assert.deepEqual([s.policies[0].tampered, s.policies[0].unconfirmed, s.credentials[0].unconfirmed, s.leases[0].id, s.leases[0].status], [undefined, undefined, undefined, held.id, 'active']);
    assert.ok(!s.audit.some((a) => /tampered|unconfirmed/.test(a.event)));
  }
  assert.equal(cf.tokens.size, 1);
});

test('a policy written into the file gives nothing, until an admin has confirmed it', async (t) => {
  const { office, edit, injected, policyId, credentialId } = await setup(t);
  edit((f) => {
    f.policies.unshift(injected);
    f.policies[1].maxMs *= 2;
  });
  for (let restarts = 0; restarts < 2; restarts++) {
    const { vault, state } = office();
    for (const who of ['mallory', 'pixel']) {
      refused(await vault.request(who, ASK));
      assert.deepEqual(vault.offers(who), []);
    }
    assert.deepEqual(state().policies.map((p) => [p.id, p.unconfirmed, p.tampered]), [['evil', true, undefined], [policyId, undefined, true]]);
    assert.equal(state().credentials[0].unconfirmed, true);
    assert.deepEqual(state().audit.map((a) => a.event).filter((e) => /tampered|unconfirmed/.test(e)), ['policy.unconfirmed', 'policy.tampered'], 'said once, not at every start');
    assert.ok(!JSON.stringify(state()).includes('"mac"'));
  }
  const next = office();
  const draft = { id: policyId, credentialId, who: [{ worker: 'pixel' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' as const };
  assert.match(String(await next.vault.savePolicy('Bea', draft)), /Confirm the root credential first/);
  assert.match(String(await next.vault.scopesOf(credentialId)), /Confirm the root credential first/);
  assert.equal(await next.vault.confirmCredential('Bea', credentialId), undefined);
  refused(await next.vault.request('pixel', ASK));
  given(await next.vault.savePolicy('Bea', draft));
  given(await next.vault.request('pixel', ASK));
  refused(await next.vault.request('mallory', ASK));
  assert.equal(await next.vault.deletePolicy('Bea', 'evil'), undefined);
  const after = office().state();
  assert.deepEqual(after.policies.map((p) => [p.id, p.tampered, p.createdBy]), [[policyId, undefined, 'Bea']]);
  assert.equal(after.credentials[0].unconfirmed, undefined);
  assert.deepEqual(after.audit.slice(0, 20).map((a) => a.event).filter((e) => /confirmed|deleted/.test(e)), ['policy.deleted', 'policy.confirmed', 'credential.confirmed', 'policy.unconfirmed']);
});

test('an unsigned file is never signed by itself: not a worker’s own, with a copy of a Secret in it', async (t) => {
  const { office, makeOld, edit, injected, secrets, dir, file, credentialId } = await setup(t);
  // The office's Secrets are sealed with the same key, in a file next to this one.
  makeOld();
  const stolen = secrets.sealText('a Secret of somebody else');
  edit((f) => {
    f.credentials.push({ id: 'mine', label: 'Mail', provider: 'static', account: 'x', last4: 'good', addedBy: 'Ada', addedAt: 1, version: 1, enc: stolen });
    f.policies.push({ ...injected, credentialId: 'mine', scopes: [{ id: 'full', name: 'All of it' }] }, { ...injected, id: 'evil2' });
  });
  const written = readFileSync(file);
  for (const counter of [true, false]) {
    writeFileSync(file, written);
    if (!counter) rmSync(path.join(dir, 'keys-generation.json'));
    for (let restarts = 0; restarts < 2; restarts++) {
      const { vault, state } = office();
      refused(await vault.request('mallory', { credential: 'Mail', durationMs: HOUR }));
      refused(await vault.request('mallory', ASK));
      refused(await vault.request('pixel', ASK));
      assert.ok(state().policies.length === 3 && state().policies.every((p) => p.unconfirmed));
      assert.ok(state().credentials.every((c) => c.unconfirmed));
      assert.equal(state().credentials[1].last4, 'else', 'the end of what’s really in it');
      assert.match((await vault.confirmCredential('Bea', 'mine'))!, /paste it again/, 'no admin can vouch for it either');
    }
  }
  // The real one can be confirmed, since Cloudflare says whose it is, and nobody is ever handed it.
  const next = office();
  assert.equal(await next.vault.confirmCredential('Bea', credentialId), undefined);
  given(await next.vault.savePolicy('Bea', { credentialId, who: [{ worker: 'pixel' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' }));
  assert.equal(office().state().credentials[0].unconfirmed, undefined);
  given(await office().vault.request('pixel', ASK));
  // A static one takes its value again.
  given(await next.vault.saveCredential('Bea', { id: 'mine', label: 'Mail', value: 'what it really is' }));
  assert.equal(next.state().credentials[1].unconfirmed, undefined);
});

test('what a policy nobody stands for says of itself isn’t shown', async (t) => {
  const { office, edit, injected, policyId } = await setup(t);
  edit((f) => {
    f.policies.push({ ...injected, scopes: [{ id: SETTINGS, name: 'DNS Read' }], note: 'for the docs', createdBy: 'Ada' });
    f.policies.push({ ...injected, id: policyId, who: [null, 5, { worker: 7 }, { worker: 'x', more: 1 }], scopes: [null, { id: 1 }], approval: {}, createdBy: {}, createdAt: 'x', note: [] });
    for (let i = 0; i < 300; i++) f.policies.push({ ...injected, id: `evil${i}` });
  });
  const { state } = office();
  const [good, lying, odd, ...rest] = state().policies;
  assert.deepEqual([good.id, good.scopes[0].name, good.createdBy, good.unconfirmed], [policyId, DNS, 'someone', true], 'signed at some time, and shown like any other');
  assert.deepEqual([lying.scopes[0].name, lying.createdBy, lying.note], [SETTINGS, 'someone', undefined]);
  assert.notEqual(odd.id, policyId);
  assert.deepEqual({ ...odd, id: '' }, { id: '', credentialId: injected.credentialId, who: [], scopes: [], maxMs: HOUR, approval: 'manager', createdBy: 'someone', createdAt: 0, unconfirmed: true });
  assert.ok(rest.length < 60);
});

test('an older file put back isn’t gone by, with or without the counter beside it', async (t) => {
  const { vault, office, credentialId, policyId, dir, file } = await setup(t);
  const counter = path.join(dir, 'keys-generation.json');
  const keep = (to: string) => [file, counter].forEach((f) => copyFileSync(f, `${f}.${to}`));
  keep('old');
  // An admin narrows the policy, and a worker would like it as it was.
  given(await vault.savePolicy('Ada', { id: policyId, credentialId, who: [{ worker: 'nobody' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' }));
  keep('new');
  const nobody = (why: string, v = office()) => {
    assert.equal(v.state().policies[0].unconfirmed, true, why);
    assert.equal(v.state().policies[0].scopes[0].name, DNS, 'by its id: the name in it may be anyone’s');
    return v.vault.request('pixel', ASK).then(refused);
  };
  copyFileSync(`${file}.old`, file);
  await nobody('the file alone');
  // Both, some time later, and made to look like they were there all along.
  await new Promise((r) => setTimeout(r, 1100));
  for (const how of [copyFileSync, renameSync]) {
    const { atime, mtime } = statSync(`${file}.old`);
    how(`${counter}.old`, counter);
    how(`${file}.old`, file);
    utimesSync(file, atime, mtime);
    copyFileSync(counter, `${counter}.old`);
    copyFileSync(file, `${file}.old`);
    await nobody(how.name);
  }
  // Without a counter at all, or with somebody else's.
  copyFileSync(`${file}.new`, file);
  for (const bad of ['null', '{ half', JSON.stringify({ gen: 2, at: statSync(file).ctimeMs, mac: 'AAAA' })]) {
    copyFileSync(`${file}.new`, file);
    writeFileSync(counter, bad);
    const v = office();
    assert.equal(v.state().credentials[0].unconfirmed, true, bad);
  }
  // Deleting the file is seen too.
  office();
  rmSync(file);
  assert.match(office().state().audit[0].what, /keys\.json is gone/);
});

test('a key is revoked whatever became of its record', async (t) => {
  const { vault, office, edit, cf } = await setup(t);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = given(await vault.request('pixel', ASK));
    given(vault.collect('pixel', r.id));
    ids.push(r.id);
  }
  cf.tokens.set('theirs', 'agent-office key 0123456789abcdef · pixel');
  cf.tokens.set('forged', `agent-office key 0123456789abcdef.${'0'.repeat(24)} · pixel`);
  cf.tokens.set('root', 'the office');
  const at = (f: File, i: number) => f.requests.find((r) => r.id === ids[i]);
  edit((f) => {
    Object.assign(at(f, 0), { status: 'expired', endedAt: 1, endedBy: 'office' });
    at(f, 1).tokenId = 'root';
    f.requests = f.requests.filter((r) => r.id !== ids[2]);
  });
  const next = office();
  const lists = cf.lists;
  await next.vault.sweep();
  // The office's own record of what's out (keys-open.json) has the three whose records were changed or deleted
  // revoked at once, with the root they were made with, and never the token this file names instead.
  assert.deepEqual([...cf.tokens.keys()], ['tok4', 'theirs', 'forged', 'root']);
  assert.equal(cf.lists, lists, 'nothing listed on this file’s word');
  assert.equal(next.state().leases.length, 1);
  cf.down = true;
  await confirmAll(next);
  await next.vault.sweep();
  assert.equal(next.state().leases.length, 0, 'the one that’s as the office signed it is revoked by its record');
  cf.down = false;
  await next.vault.sweep();
  assert.equal(cf.tokens.size, 3, 'not asked again at once');
  const later = office();
  given(later.vault.collect('pixel', given(await later.vault.request('pixel', ASK)).id));
  await later.vault.sweep();
  assert.deepEqual([...cf.tokens.keys()].filter((k) => !k.startsWith('tok')), ['theirs', 'forged', 'root'], 'only the office’s own');
  assert.equal(cf.tokens.size, 4, 'and not the one that’s out');
  assert.equal(later.state().audit.filter((a) => /no record/.test(a.what)).length, 3);
  const n = cf.lists;
  await later.vault.sweep();
  assert.equal(cf.lists, n, 'once is enough');
});

test('a provider that won’t say which keys there are is asked again later', async (t) => {
  const { cf, clock, office } = await setup(t);
  cf.down = true;
  const { vault } = office();
  await vault.sweep();
  const n = cf.lists;
  await vault.sweep();
  assert.equal(cf.lists, n);
  cf.down = false;
  clock.ahead = 6 * 60_000;
  await vault.sweep();
  assert.equal(cf.lists, n + 1);
});

test('a key being made while the provider is asked is left alone', async (t) => {
  const { vault, cf } = await setup(t);
  const [r] = await Promise.all([vault.request('pixel', ASK), vault.sweep()]);
  given(vault.collect('pixel', given(r).id));
  assert.equal(cf.tokens.size, 1);
});

test('a credential can’t be made into another kind, or put under another’s policies', async (t) => {
  const { vault, office, edit, credentialId, file } = await setup(t);
  const mail = given(await vault.saveCredential('Ada', { label: 'Mail', provider: 'static', account: 'shop', value: 'a-static-value' }));
  given(await vault.savePolicy('Ada', { credentialId: mail.id, who: [{ worker: 'mallory' }], scopes: ['full'], maxMs: HOUR, approval: 'auto' }));
  const good = readFileSync(file, 'utf8');
  edit((f) => (f.credentials[0].provider = 'static'));
  let next = office();
  assert.equal(next.state().credentials[0].unreadable, true);
  assert.match((await next.vault.confirmCredential('Bea', credentialId))!, /can’t be read/);
  writeFileSync(file, good);
  edit((f) => (f.credentials[1].enc = f.credentials[0].enc));
  next = office();
  assert.match((await next.vault.confirmCredential('Bea', mail.id))!, /can’t be read/);
  // Sealed as what it is, a static one can be confirmed.
  writeFileSync(file, good);
  next = office();
  assert.equal(await next.vault.confirmCredential('Bea', mail.id), undefined);
});

test('only the key in use signs: one in the data folder doesn’t count beside AGENT_OFFICE_SECRETS_KEY', async (t) => {
  const { dir, office } = await setup(t, '');
  assert.equal(office().state().policies[0].unconfirmed, undefined);
  assert.equal(statSync(path.join(dir, 'secrets.key')).isFile(), true);
  const next = office(randomBytes(32).toString('hex'));
  assert.equal(next.state().policies[0].tampered, true);
  assert.equal(next.state().credentials[0].unconfirmed, true);
  await confirmAll(next);
  given(await next.vault.request('pixel', ASK));
});

test('the history keeps each kind of line on its own, so no worker pushes out what an admin did', async (t) => {
  const { dir } = await setup(t);
  const file = path.join(dir, 'keys-audit.jsonl');
  const lines = () => readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const count = (event: string) => lines().filter((l) => l.includes(`"${event}"`)).length;
  const history = new KeyHistory(file);
  const add = (event: 'key.refused' | 'key.cancelled' | 'policy.tampered' | 'policy.changed', n: number) => {
    for (let i = 0; i < n; i++) history.add({ at: i, event, by: 'x', from: event.startsWith('key.') ? 'worker' : 'admin', what: `#${i}` });
  };
  add('policy.changed', 5);
  add('policy.tampered', KEPT.security + 5);
  add('key.refused', SPARE);
  add('key.cancelled', KEPT.worker + SPARE);
  assert.ok(lines().length <= KEPT.security + KEPT.refused + KEPT.worker + SPARE + 10, String(lines().length));
  const again = new KeyHistory(file);
  assert.deepEqual([count('credential.added'), count('policy.added'), count('policy.changed')], [1, 1, 5]);
  assert.match(lines().at(-1)!, new RegExp(`#${KEPT.worker + SPARE - 1}"`));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const shown = again.shown();
  assert.equal(shown[0].event, 'key.cancelled');
  assert.equal(shown.at(-1)!.event, 'credential.added', 'in the window too');
  assert.ok(shown.length <= 180);
  // One that's long already, with some of it broken.
  writeFileSync(file, `${`${JSON.stringify({ at: 1, event: 'key.revoked', by: 'x', from: 'worker', what: 'old' })}\n`.repeat(KEPT.worker + SPARE)}null\n{ half\n${JSON.stringify({ at: 2, event: 'policy.added', by: 'x', what: 'last' })}\n`);
  assert.equal(new KeyHistory(file).shown()[0].what, 'last');
  assert.equal(lines().length, KEPT.worker + 1);
});

test('only permissions known neither to make nor to show credentials are given out', () => {
  const never = [
    'API Tokens Write', 'Account API Tokens Write', 'Account API Tokens Read', 'Account Settings Write', 'Account Settings Read', 'Memberships Write', 'SCIM Provisioning', 'SSO Connector Write', 'OAuth Client Write',
    'Access: Service Tokens Write', 'Access: Service Tokens Read', 'Access: Apps and Policies Write', 'Access: Apps and Policies Read', 'Access: Identity Providers Read', 'Access: Organizations Revoke', 'Zero Trust Write', 'Zero Trust Read',
    'Cloudflare Tunnel Write', 'Cloudflare Tunnel Read', 'Cloudflare One Connector: cloudflared Read', 'Magic WAN Read', 'SSL and Certificates Write', 'SSL and Certificates Read',
    'AI Search Write', 'Workers CI Write', 'Artifacts Edit', 'MoQ Write', 'MoQ Read', 'Calls Write', 'Realtime Read', 'Stream Read', 'Stream Write', 'Images Read', 'Turnstile Sites Read', 'Secrets Store Write', 'Workers R2 Data Catalog Write',
    'Logs Read', 'Workers Scripts Write', 'Workers Tail Read', 'Pages Write', 'Network Quality Write', 'Notifications Read', 'Something New Read', 'DNS Writer', 'Not DNS Write', '', 'constructor',
  ];
  const fine = ['DNS Write', 'DNS Read', 'DNS Firewall Read', 'dns write ', 'Zone Write', 'Zone Settings Write', 'Workers Scripts Read', 'Workers KV Storage Write', 'Workers R2 Storage Read', 'Pages Read', 'Cache Purge', 'Account Firewall Access Rules Write'];
  for (const name of never) assert.ok(neverGiven(name), name);
  for (const name of fine) assert.equal(neverGiven(name), undefined, name);
});

test('they show as unavailable, can’t go in a policy, and one from before gives nothing', async (t) => {
  const { vault, office, credentialId, policyId, cf } = await setup(t);
  const options = given(await vault.scopesOf(credentialId));
  assert.match(options.find((o) => o.id === SETTINGS)!.unavailable!, /who is in the account/);
  const draft = { credentialId, who: [{ worker: 'pixel' }], maxMs: HOUR, approval: 'auto' as const };
  assert.match(String(await vault.savePolicy('Ada', { ...draft, scopes: [DNS, SETTINGS] })), /Account Settings Write isn’t given out/);
  const next0 = office();
  // One the office signed before this was so.
  const stored = (next0.vault as unknown as { store: { data: { policies: KeyPolicyInfo[] }; save(): boolean } }).store;
  stored.data.policies[0].scopes.push({ id: SETTINGS, name: 'Account Settings Write' });
  assert.ok(stored.save());
  const { vault: next, state } = office();
  assert.deepEqual(next.offers('pixel')[0].scopes.map((s) => s.name), ['DNS Write']);
  refused(await next.request('pixel', { ...ASK, scopes: ['Account Settings Write'] }));
  assert.equal(state().audit[0].event, 'key.refused');
  assert.equal(cf.tokens.size, 0);
  given(await next.request('pixel', ASK));
  assert.match(String(await next.savePolicy('Ada', { ...draft, id: policyId, scopes: [DNS, SETTINGS] })), /isn’t given out/);
  given(await next.savePolicy('Ada', { ...draft, id: policyId, scopes: [DNS] }));
});

test('an office updated with more policies than it keeps of strangers’ asks to confirm every one it signed', async (t) => {
  const { vault, office, credentialId, file, dir, edit } = await setup(t);
  for (let i = 0; i < 60; i++) given(await vault.savePolicy('Ada', { credentialId, who: [{ worker: `w${i}` }], scopes: [DNS], maxMs: HOUR, approval: 'auto' }));
  // As !61 left it: each policy signed, the file not.
  edit((f) => {
    delete f.mac;
    delete f.gen;
  });
  rmSync(path.join(dir, 'keys-generation.json'));
  for (let restarts = 0; restarts < 2; restarts++) {
    const { state } = office();
    assert.equal(state().policies.length, 61);
    assert.ok(state().policies.every((p) => p.unconfirmed && !p.tampered));
  }
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as File).policies.length, 61);
});

test('the history says whose doing each line was, and a worker’s don’t push out an admin’s or the office’s', async (t) => {
  const { vault, office, dir } = await setup(t);
  const a = given(await vault.request('pixel', ASK));
  given(vault.collect('pixel', a.id));
  assert.equal(await vault.revoke({ kind: 'admin', name: 'Ada' }, a.id), undefined);
  const b = given(await vault.request('pixel', ASK));
  assert.equal(await vault.revoke({ kind: 'holder', workerId: 'pixel' }, b.id), undefined);
  const from = (event: string, by: string) => office().state().audit.find((x) => x.event === event && x.by === by)?.from;
  assert.deepEqual([from('key.revoked', 'Ada'), from('key.revoked', 'pixel'), from('key.minted', 'office'), from('key.approved', 'policy'), from('key.requested', 'pixel')], ['admin', 'worker', 'office', 'office', 'worker']);
  // A worker that asks and takes it back, over and over, as long as it likes.
  const history = new KeyHistory(path.join(dir, 'keys-audit.jsonl'));
  history.add({ at: 1, event: 'key.revoked', by: 'office', from: 'office', what: 'a key with no record of being out' });
  for (let i = 0; i < KEPT.worker + SPARE + 10; i++) history.add({ at: 2, event: i % 2 ? 'key.cancelled' : 'key.requested', by: 'pixel', from: 'worker', what: `#${i}` });
  const kept = readFileSync(path.join(dir, 'keys-audit.jsonl'), 'utf8');
  assert.match(kept, /"by":"Ada","from":"admin"/);
  assert.match(kept, /no record of being out/);
  assert.match(kept, /"event":"key.minted"/);
  // Each kind on its own: a policy's approvals and the key manager's answers apart from what workers and the office do.
  const k = (event: string, from?: string, by = 'x') => kindOf({ at: 1, event: event as never, by, what: '', ...(from ? { from: from as never } : {}) });
  assert.deepEqual(
    [k('key.approved', 'office', 'policy'), k('key.denied', 'manager'), k('key.approved', 'manager'), k('key.minted', 'office'), k('key.requested', 'worker'), k('key.revoked', 'admin'), k('key.stray-revoked', 'office')],
    ['policy', 'manager', 'manager', 'office', 'worker', 'admin', 'security'],
  );
  // Lines from before they said whose they were can't be told apart, so they have a limit of their own.
  assert.deepEqual([k('key.approved'), k('policy.added'), k('key.revoked')], ['legacy', 'legacy', 'legacy']);
  const legacy = path.join(dir, 'legacy.jsonl');
  writeFileSync(legacy, `${JSON.stringify({ at: 1, event: 'policy.added', by: 'Ada', what: 'old' })}\n`.repeat(KEPT.legacy + SPARE + 5));
  assert.equal((new KeyHistory(legacy) as unknown as { entries: unknown[] }).entries.length, KEPT.legacy);
});

test('at mint time the permission ids Cloudflare names Logs Read, Workers Tail Read, Workers Scripts Write and Pages Write are refused, whatever a policy says', () => {
  const groups = [
    { id: 'l'.repeat(32), name: 'Logs Read', scopes: ['com.cloudflare.api.account.zone'], selectable: true },
    { id: 'w'.repeat(32), name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'], selectable: true },
    { id: 't'.repeat(32), name: 'Workers Tail Read', scopes: ['com.cloudflare.api.account'], selectable: true },
    { id: 'p'.repeat(32), name: 'Pages Write', scopes: ['com.cloudflare.api.account'], selectable: true },
    { id: DNS, name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'], selectable: true },
  ];
  for (const id of ['l'.repeat(32), `${'l'.repeat(32)}@${'f'.repeat(32)}`, 'w'.repeat(32), 't'.repeat(32), 'p'.repeat(32)]) {
    assert.throws(() => tokenPolicies(ACCOUNT, [DNS, id], groups), (e: Error) => e instanceof KeyError && /isn’t given out/.test(e.message), id);
  }
  assert.equal(tokenPolicies(ACCOUNT, [DNS], groups).length, 1);
});

test('keys a policy approves by itself, made and given back all day, don’t push out an admin’s doings or what says something is wrong', async (t) => {
  const { vault, edit, office, clock, cf, dir } = await setup(t);
  // A key the office has no record of, found and revoked: the kind of line an incident is looked into by.
  const lost = given(await vault.request('pixel', ASK));
  given(vault.collect('pixel', lost.id));
  edit((f) => (f.requests = f.requests.filter((r) => r.id !== lost.id)));
  const next = office();
  await confirmAll(next);
  await next.vault.sweep();
  assert.ok(next.state().audit.some((a) => a.event === 'key.stray-revoked'), 'the stray was revoked');
  assert.equal(await next.vault.revoke({ kind: 'admin', name: 'Bea' }, given(await next.vault.request('pixel', ASK)).id), undefined);
  // Then a worker's churn, with a policy that approves by itself: approved, made, collected and given back.
  // The office's own quota is cut down for this, so a few dozen keys do what a thousand would.
  const quota = KEPT.office;
  KEPT.office = 40;
  t.after(() => (KEPT.office = quota));
  for (let i = 0; i < 60; i++) {
    if (i % 25 === 0) clock.ahead += 11 * 60_000;
    const r = given(await next.vault.request('pixel', ASK));
    given(next.vault.collect('pixel', r.id));
    assert.equal(await next.vault.revoke({ kind: 'holder', workerId: 'pixel' }, r.id), undefined);
  }
  assert.ok(cf.tokens.size <= 1);
  // What's kept is what a start reads back.
  const kept = (new KeyHistory(path.join(dir, 'keys-audit.jsonl')) as unknown as { entries: { event: string; by: string; from?: string }[] }).entries;
  const has = (event: string, by: string) => kept.some((a) => a.event === event && a.by === by);
  assert.equal(kept.filter((a) => kindOf(a as Parameters<typeof kindOf>[0]) === 'office').length, KEPT.office, 'the churn did fill what the office does by itself');
  assert.ok(has('key.stray-revoked', 'office'), 'the stray key’s revocation is kept');
  assert.ok(has('policy.unconfirmed', 'office') && has('key.revoked', 'Bea') && has('credential.confirmed', 'Bea') && has('credential.added', 'Ada'));
  // And in the window too.
  const shown = office().state().audit;
  assert.ok(shown.some((a) => a.event === 'key.stray-revoked') && shown.some((a) => a.event === 'key.revoked' && a.by === 'Bea'));
});

test('a link planted where the office writes, or put in place of its files, never passes for what it saved', async (t) => {
  const { vault, office, credentialId, policyId, dir, file } = await setup(t);
  const counter = path.join(dir, 'keys-generation.json');
  const narrow = { id: policyId, credentialId, who: [{ worker: 'nobody' }], scopes: [DNS], maxMs: HOUR, approval: 'auto' as const };
  // The attack as reported: keys.json.tmp a link to the worker's own file, which the office would write
  // generation N into, and whose change time the counter would hold.
  const theirs = path.join(dir, 'theirs.json');
  writeFileSync(theirs, 'mine');
  for (const name of [`${file}.tmp`, `${counter}.tmp`]) symlinkSync(theirs, name);
  given(await vault.savePolicy('Ada', narrow));
  assert.equal(readFileSync(theirs, 'utf8'), 'mine', 'nothing is written through a link');
  assert.ok(lstatSync(file).isFile() && lstatSync(counter).isFile());
  assert.deepEqual(readdirSync(dir).filter((f) => /\.[0-9a-f]{16}\.tmp$/.test(f)), [], 'no temporary file is left behind');
  // …and its end: the worker's file put in place, with the counter as it was.
  copyFileSync(file, theirs);
  const keptCounter = readFileSync(counter);
  given(await vault.savePolicy('Ada', { ...narrow, who: [{ worker: 'nobody-else' }] }));
  renameSync(theirs, file);
  writeFileSync(counter, keptCounter);
  assert.equal(office().state().policies[0].unconfirmed, true, 'an older file put back isn’t the latest');

  // keys.json itself a link, to an exact copy of the last one the office saved: refused, never read through.
  await confirmAll(office());
  assert.equal(office().state().policies[0].unconfirmed, undefined);
  copyFileSync(file, theirs);
  rmSync(file);
  symlinkSync(theirs, file);
  const linked = office();
  assert.equal(linked.state().unreadable, true);
  const r = await linked.vault.request('pixel', ASK);
  assert.equal(r instanceof KeyError && r.code, 'unavailable');
});

test('only the very file the office wrote is the latest: no copy, however soon, and no link kept to it', async (t) => {
  const { office, file, dir } = await setup(t);
  const counter = path.join(dir, 'keys-generation.json');
  // An exact copy put in its place at once, well inside a second.
  const text = readFileSync(file);
  rmSync(file);
  writeFileSync(file, text);
  assert.equal(office().state().credentials[0].unconfirmed, true, 'a copy put back at once');
  // A hard link kept to the file the office wrote, then moved back over a later one with the counter of its time.
  const next = office();
  await confirmAll(next);
  const kept = path.join(dir, 'kept.json');
  linkSync(file, kept);
  const keptCounter = readFileSync(counter);
  await confirmAll(next);
  renameSync(kept, file);
  writeFileSync(counter, keptCounter);
  assert.equal(office().state().credentials[0].unconfirmed, true, 'a linked file moved back');
});

test('keys.json deleted, with its counter or without: the keys that were out are revoked, and admins are told', async (t) => {
  for (const also of [[], ['keys-generation.json'], ['keys-generation.json', 'keys-open.json']]) {
    const { vault, office, cf, dir, file } = await setup(t);
    const held = given(await vault.request('pixel', ASK));
    given(vault.collect('pixel', held.id));
    assert.equal(cf.tokens.size, 1);
    for (const f of [file, ...also.map((n) => path.join(dir, n))]) rmSync(f);
    const next = office();
    await next.vault.sweep();
    const s = next.state();
    assert.match(s.alarm ?? '', /keys\.json is gone/, also.join(', ') || 'keys.json alone');
    assert.ok(s.audit.some((a) => a.event === 'policy.tampered' && /keys\.json is gone/.test(a.what)));
    // Without the record of what's out the office can't revoke it, but it still says so.
    assert.equal(cf.tokens.size, also.includes('keys-open.json') ? 1 : 0, also.join(', '));
    assert.equal(office().state().alarm, s.alarm, 'still said after a restart');
    given(await next.vault.saveCredential('Bea', { label: 'Cloudflare', provider: 'cloudflare', account: ACCOUNT, value: ROOT }));
    assert.equal(next.state().alarm, undefined, 'until an admin adds the credentials again');
  }
  // Only an office with no keys files and no history at all starts fresh without a word.
  const { office, dir } = await setup(t);
  for (const f of ['keys.json', 'keys-generation.json', 'keys-open.json', 'keys-audit.jsonl']) rmSync(path.join(dir, f));
  assert.equal(office().state().alarm, undefined);
});

test('which collection got a key is in its signed record, and never shown', async (t) => {
  const { vault, office, edit, cf, state } = await setup(t);
  const r = given(await vault.request('pixel', ASK));
  const attempt = 'attempt-AAAAAAAAAAAAAAAA';
  given(vault.collect('pixel', r.id, attempt));
  assert.equal(JSON.stringify([...vault.listFor('pixel'), ...state().leases]).includes(attempt), false, 'not shown to the worker or an admin');
  const signed = (await import('../src/server/keys/signing.js')).requestText;
  const stored = { ...(vault as unknown as { store: { request(id: string): Record<string, unknown> } }).store.request(r.id) };
  assert.notEqual(signed(stored as never), signed({ ...stored, attempt: 'attempt-BBBBBBBBBBBBBBBB' } as never), 'the attempt is part of what is signed');
  // Another attempt written in: the record is no longer the office's, so it can't be used to revoke as that attempt.
  edit((f) => (f.requests.find((x) => x.id === r.id).attempt = 'attempt-BBBBBBBBBBBBBBBB'));
  const next = office();
  await next.vault.sweep();
  assert.equal(next.state().leases.length, 0);
  assert.equal(cf.tokens.size, 0, 'the key itself is revoked, from the office’s own record of what’s out');
});
