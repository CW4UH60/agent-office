// Keys from end to end (docs/keys.md): an admin sets them up over the WebSocket, workers at their desks
// ask with the office-keys on their PATH, and a stand-in Cloudflare makes and deletes them. Here: who
// gets a key, who doesn't, and that its value shows up nowhere else. How keys end is in
// keys-e2e-endings.test.ts.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ACCOUNT, DNS, HOUR, OTHER_ACCOUNT, OTHER_ROOT, ROOT, refused, startKeysOffice, until, type KeysOffice } from './support/keys-e2e.js';

let o: KeysOffice;
before(async () => void (o = await startKeysOffice()));
after(() => o?.close());

test('approved by the policy: a command runs with the key, and giving it back deletes it at Cloudflare', async () => {
  const worker = await o.hire();
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id });
  const asked = Date.now();
  const r = await o.ask(worker, cred.label, '--keep -- env');
  assert.equal(r.code, 0, r.err);

  const token = o.cloudflare.tokenOf(r.id);
  assert.match(r.out, new RegExp(`^CLOUDFLARE_API_TOKEN=${token.value}$`, 'm'), 'the command sees the key');
  assert.deepEqual([token.account, token.body.policies], [ACCOUNT, [{ effect: 'allow', resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: { 'com.cloudflare.api.account.zone.*': '*' } }, permission_groups: [{ id: DNS }] }]], 'for what was asked, and no more');
  const lasts = Date.parse(token.body.expires_on) - asked;
  assert.ok(lasts > HOUR - 2000 && lasts < HOUR + 30_000, `Cloudflare ends it after the hour too, not ${lasts} ms`);
  assert.equal((await o.reaches(r.id, 'active')).worker.id, worker.id, 'the admin sees who has it');
  assert.equal(token.deleted, false);

  const back = await worker.run(`office-keys revoke ${r.id}`);
  assert.equal(back.code, 0, back.err);
  assert.equal(token.deleted, true, 'it’s gone at Cloudflare by the time the command is done');
  const mine = o.cloudflare.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path} ${c.status}`);
  assert.deepEqual(mine, ['POST /tokens 200', `DELETE /tokens/${token.id} 200`]);
  assert.match((await worker.run(`office-keys status ${r.id}`)).out, / revoked /);
});

test('approved by the key manager: it’s nudged, says yes, and only the worker that asked collects, once', async () => {
  const [worker, manager] = [await o.hire(), await o.keyManager()];
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id }, 'manager');
  const asked = await o.ask(worker, cred.label);
  assert.deepEqual([asked.code, asked.out], [3, ''], 'nobody has answered, and nothing on stdout looks like a key');
  await until('a nudge in the key manager’s terminal', () => manager.heard().includes(asked.id));
  assert.ok(!manager.heard().includes('Point the site'), 'the reason is another agent’s words: not typed to the manager');
  assert.match((await manager.run('office-keys pending')).out, new RegExp(`^${asked.id}  ${worker.name}[^]*"Point the site at its host"`));
  refused(await worker.run(`office-keys collect ${asked.id} --print`), /still waiting for the key manager/);

  const yes = await manager.run(`office-keys approve ${asked.id}`);
  assert.equal(yes.code, 0, yes.err);
  const { value } = o.cloudflare.tokenOf(asked.id);
  // It isn't told that there is one: that would say which ids are real.
  refused(await manager.run(`office-keys collect ${asked.id} --print`), /You have no such key request/, 'the manager collects what it approved');

  await until('word to the worker that its key is ready', () => worker.heard().includes(`(request ${asked.id}) is ready. Use it with \`office-keys run ${asked.id} --`));
  assert.ok(!worker.heard().includes(value), 'the message doesn’t have the key in it');
  assert.match((await worker.run(`office-keys status ${asked.id}`)).out, new RegExp(` ready .*office-keys run ${asked.id}`));
  const got = await worker.run(`office-keys collect ${asked.id} --print`);
  assert.deepEqual([got.code, got.out], [0, `${value}\n`], got.err);
  refused(await worker.run(`office-keys collect ${asked.id} --print`), /collected it already/);
  for (const r of o.ran.filter((x) => x.worker === manager.id)) assert.ok(!`${r.out}${r.err}`.includes(value), `the manager saw the key in ${r.command}`);
});

test('a worker that waits for its answer gets its key as soon as the manager says yes', async () => {
  const [worker, manager] = [await o.hire(), await o.keyManager()];
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id }, 'manager');
  const waiting = worker.run(`office-keys request --credential '${cred.label}' --scope 'DNS Write' --duration 1h --reason x --wait 60 --print`);
  const { id } = await until('request', () => o.latest(worker));
  assert.equal((await manager.run(`office-keys approve ${id}`)).code, 0);
  const r = await waiting;
  assert.deepEqual([r.code, r.out], [0, `${o.cloudflare.tokenOf(id).value}\n`], r.err);
});

test('whoever isn’t allowed a key is refused, and Cloudflare is never asked for one', async () => {
  const bob = await o.member('Bob');
  const [worker, stranger, bobs] = [await o.hire(), await o.hire(), await o.hireFor(bob)];
  const [cred, offices, elsewhere] = [await o.credential(), await o.credential(), await o.credential(OTHER_ACCOUNT)];
  await o.policy(cred.id, { worker: worker.id });
  await o.policy(offices.id, { account: 'office' });
  await o.policy(elsewhere.id, { worker: stranger.id });
  const before = o.cloudflare.calls.length;
  const request = (credential: string, scope = 'DNS Write', duration = '1h') => `office-keys request --credential '${credential}' --scope '${scope}' --duration ${duration} --reason x`;
  const asks: [string, typeof worker, string, RegExp][] = [
    ['a worker no policy covers', stranger, request(cred.label), /No key policy lets you/],
    ['another account’s worker', bobs, request(offices.label), /No key policy lets you/],
    ['a scope the policy doesn’t have', worker, request(cred.label, 'Workers Scripts Write'), /isn’t among the scopes you may have: DNS Write/],
    ['one more scope than it has', worker, `${request(cred.label)} --scope 'Workers Scripts Write'`, /isn’t among the scopes you may have/],
    ['longer than it allows', worker, request(cred.label, 'DNS Write', '3h'), /longest a key from there may last for you is 2 hours/],
    ['a credential for another Cloudflare account', worker, request(elsewhere.label), /No key policy lets you/],
  ];
  for (const [what, who, command, why] of asks) refused(await who.run(command), why, what);
  assert.match((await stranger.run('office-keys list')).out, new RegExp(elsewhere.label));
  assert.doesNotMatch((await stranger.run('office-keys list')).out, new RegExp(`${cred.label} `), 'it isn’t even told of one it can’t have');
  assert.equal(o.cloudflare.calls.length, before, 'Cloudflare heard of none of it');
  const history = await until('refusals in the history', () => o.keys()!.audit.filter((a) => a.event === 'key.refused').length >= asks.length && o.keys()!.audit);
  assert.ok(history.some((a) => a.event === 'key.refused' && a.by === bobs.name));

  // The same policy for Bob's account is what it takes for his worker, so it was the account that counted.
  await o.policy(offices.id, { account: bob.accountId });
  const his = await o.ask(bobs, offices.label, '--print');
  assert.equal(his.out, `${o.cloudflare.tokenOf(his.id).value}\n`, his.err);
});

test('nobody but the key manager approves, and not its own request', async () => {
  const [worker, other, manager] = [await o.hire(), await o.hire(), await o.keyManager()];
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id }, 'manager');
  await o.policy(cred.id, { worker: manager.id }, 'manager');
  const [asked, own] = [await o.ask(worker, cred.label), await o.ask(manager, cred.label)];
  const made = o.cloudflare.count('POST');
  for (const [what, who, id, why] of [
    ['the worker that asked', worker, asked.id, /Only the key manager/],
    ['some other worker', other, asked.id, /Only the key manager/],
    ['the key manager, for itself', manager, own.id, /your own request/],
  ] as const) {
    for (const command of [`office-keys approve ${id}`, `office-keys deny ${id} --reason x`]) refused(await who.run(command), why, `${what}: ${command}`);
  }
  assert.deepEqual([(await o.reaches(asked.id, 'pending')).id, o.cloudflare.count('POST')], [asked.id, made], 'it still waits, and no key was made');

  const no = await manager.run(`office-keys deny ${asked.id} --reason 'Ask for one zone'`);
  assert.equal(no.code, 0, no.err);
  await until('word to the worker that it was denied', () => new RegExp(`request ${asked.id}\\) was denied\\..*"Ask for one zone"`).test(worker.heard()));
  assert.match((await worker.run(`office-keys status ${asked.id}`)).out, / denied .*Ask for one zone/);
  // Its own is an admin's to answer.
  o.admin.say({ t: 'keys.approve', id: own.id });
  await o.reaches(own.id, 'ready');
});

test('a wrong hook token gets nothing, whoever it says it is', async () => {
  const [worker, other] = [await o.hire(), await o.hire()];
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id });
  const made = o.cloudflare.count('POST');
  for (const token of ['nonsense', other.env.AGENT_OFFICE_HOOK_TOKEN]) {
    for (const command of ['office-keys list', `office-keys request --credential '${cred.label}' --scope 'DNS Write' --duration 1h --reason x`]) {
      refused(await o.runAs(worker, command, { ...worker.env, AGENT_OFFICE_HOOK_TOKEN: token }), /didn't accept this worker's token \(401\)/);
    }
  }
  assert.equal(o.cloudflare.count('POST'), made);
});

test('a root token for another Cloudflare account isn’t kept', async () => {
  const had = o.keys()!.credentials.length;
  const r = await o.save({ t: 'keys.credential.save', draft: { label: 'Mixed up', provider: 'cloudflare', account: ACCOUNT, value: OTHER_ROOT } });
  assert.match(r.error ?? '', /token didn’t work/);
  assert.equal(o.keys()!.credentials.length, had);
});

test('a key printed in a worker’s terminal is blanked out for everyone watching', async () => {
  const worker = await o.hire();
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id });
  const screen = () => o.admin.inbox.flatMap((m) => ((m.t === 'term.data' || m.t === 'term.snapshot') && m.workerId === worker.id ? [m.data] : [])).join('');
  worker.type(`key=$(office-keys request --credential '${cred.label}' --scope 'DNS Write' --duration 1h --reason x --print 2>/dev/null); printf '%s-%s<%s>%s-%s\\n' be gin "$key" e nd`);
  const line = await until('the printed line', () => /be-gin<([^]*?)>e-nd/.exec(screen()));
  const { value } = o.cloudflare.tokenOf(o.latest(worker).id);
  assert.equal(line[1], '•'.repeat(value.length), 'a dot for each character, and none of them');
  // A root token has no business there either, wherever a worker would have it from.
  worker.type(`printf '%s-%s<%s%s>%s-%s\\n' ro ot '${ROOT.slice(0, 9)}' '${ROOT.slice(9)}' e nd`);
  assert.equal((await until('the other line', () => /ro-ot<([^]*?)>e-nd/.exec(screen())))[1], '•'.repeat(ROOT.length));
  // Someone who opens the terminal afterwards gets it all at once.
  const from = o.admin.inbox.length;
  o.admin.say({ t: 'worker.detach', workerId: worker.id });
  o.admin.say({ t: 'worker.attach', workerId: worker.id });
  const snap = await until('snapshot', () => o.admin.inbox.slice(from).find((m) => m.t === 'term.snapshot' && m.workerId === worker.id));
  assert.ok(snap.t === 'term.snapshot' && snap.data.includes('be-gin<'), 'the line is in it');
  assert.ok(!snap.data.includes(value));
});

test('after all of that, no key and no root token is on disk, in the log or in a browser', async () => {
  // It looked where there was something to find.
  const [saved, history] = ['keys.json', 'keys-audit.jsonl'].map((f) => path.join(o.dataDir, f));
  for (const f of [saved, history]) assert.equal(statSync(f).mode & 0o777, 0o600, `${f} is the office user’s alone`);
  const lines = readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; id?: string });
  for (const { body } of o.cloudflare.tokens) {
    const id = /key (\w{16})/.exec(body.name)![1];
    assert.ok(readFileSync(saved, 'utf8').includes(id), `${id} is on disk`);
    for (const event of ['key.requested', 'key.approved', 'key.minted']) assert.ok(lines.some((l) => l.event === event && l.id === id), `${event} of ${id} is in the history`);
  }
  assert.ok(o.cloudflare.tokens.length >= 5 && o.log.length > 0 && o.people.every((p) => p.raw.length > 0));
  assert.ok(o.admin.raw.some((m) => m.includes(ROOT.slice(-4))), 'the admin does see a root token’s last four');
  assert.deepEqual(o.leaks(), []);
});
