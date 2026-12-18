// How keys end, from end to end (docs/keys.md): their time runs out, the worker goes home, an admin takes
// them back, or Cloudflare isn't having it. The office, the workers and the stand-in Cloudflare are the
// ones of keys-e2e.test.ts, with the clock moved on where a test says so.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { DNS, HOUR, MINUTE, ROOT, refused, startKeysOffice, until, type Desk, type KeysOffice } from './support/keys-e2e.js';

let o: KeysOffice;
before(async () => void (o = await startKeysOffice()));
after(async () => {
  await o?.close();
});

/** A worker with a key it collected, from a credential and a policy of its own. */
async function holder() {
  const worker = await o.hire();
  const cred = await o.credential();
  const policy = await o.policy(cred.id, { worker: worker.id });
  const key = await o.ask(worker, cred.label, '--keep -- true');
  assert.equal(key.code, 0, key.err);
  await o.reaches(key.id, 'active');
  return { worker, cred, policy, id: key.id, token: o.cloudflare.tokenOf(key.id) };
}
const status = async (worker: Desk, id: string) => (await worker.run(`office-keys status ${id}`)).out;
const deletes = (tokenId: string) => o.cloudflare.calls.filter((c) => c.method === 'DELETE' && c.path === `/tokens/${tokenId}`).map((c) => c.status);

test('a key whose time is up is deleted at Cloudflare, and its holder sees it expired', async () => {
  const { worker, id, token } = await holder();
  await o.pass(HOUR - 5 * MINUTE);
  assert.match(await status(worker, id), / active /, 'not before its time');
  assert.equal(token.deleted, false);
  await o.pass(6 * MINUTE);
  await o.reaches(id, 'expired');
  assert.deepEqual(deletes(token.id), [200]);
  assert.match(await status(worker, id), / expired /);
});

test('a key nobody collects is deleted after a quarter of an hour', async () => {
  const [worker, manager] = [await o.hire(), await o.keyManager()];
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id }, 'manager');
  const { id } = await o.ask(worker, cred.label);
  assert.equal((await manager.run(`office-keys approve ${id}`)).code, 0);
  const token = o.cloudflare.tokenOf(id);
  await o.pass(13 * MINUTE);
  assert.match(await status(worker, id), / ready /, 'it still has two minutes');
  await o.pass(3 * MINUTE);
  await o.reaches(id, 'expired');
  assert.deepEqual(deletes(token.id), [200]);
  assert.match(await status(worker, id), / expired .*wasn’t collected in time/);
  refused(await worker.run(`office-keys collect ${id} --print`), /It’s expired: It wasn’t collected in time/);
});

test('a worker sent home loses its keys and its requests, and the others keep theirs', async () => {
  const [gone, stays] = [await holder(), await holder()];
  await o.policy(gone.cred.id, { worker: gone.worker.id }, 'manager');
  o.admin.say({ t: 'keys.policy.delete', id: gone.policy });
  // Under the policy that's left it would still be allowed; deleting the one it came from ends it all the same.
  await o.reaches(gone.id, 'revoked');
  const waiting = await o.ask(gone.worker, gone.cred.label);
  await o.reaches(waiting.id, 'pending');
  await o.policy(gone.cred.id, { worker: gone.worker.id });
  const second = await o.ask(gone.worker, gone.cred.label, '--keep -- true');
  await o.reaches(second.id, 'active');

  o.admin.say({ t: 'worker.kill', workerId: gone.worker.id });
  const ended = await o.reaches(second.id, 'revoked');
  assert.equal(ended.why, 'The worker left the office');
  await o.reaches(waiting.id, 'cancelled');
  assert.deepEqual(deletes(o.cloudflare.tokenOf(second.id).id), [200]);
  assert.match(await status(stays.worker, stays.id), / active /);
  assert.equal(stays.token.deleted, false);
});

test('deleting a root credential deletes every key made with it, then its policies and the credential', async () => {
  const { worker, cred, id, token } = await holder();
  const second = await o.ask(worker, cred.label, '--keep -- true');
  o.admin.say({ t: 'keys.credential.delete', id: cred.id });
  for (const key of [id, second.id]) await o.reaches(key, 'revoked');
  await until('credential gone', () => !o.keys()!.credentials.some((c) => c.id === cred.id));
  assert.ok(!o.keys()!.policies.some((p) => p.credentialId === cred.id));
  assert.deepEqual([token.deleted, o.cloudflare.tokenOf(second.id).deleted], [true, true]);
  assert.match(await status(worker, id), / revoked .*Its root credential was deleted/);
  refused(await worker.run(`office-keys request --credential '${cred.label}' --scope 'DNS Write' --duration 1h --reason x`), /No key policy lets you have a key from there/);
});

test('an admin’s revoke deletes the key, and its holder is told', async () => {
  const { worker, id, token } = await holder();
  o.admin.say({ t: 'keys.revoke', id });
  const ended = await o.reaches(id, 'revoked');
  assert.match(ended.endedBy ?? '', /^Guest /, 'the history says who');
  assert.deepEqual(deletes(token.id), [200]);
  await until('word to the holder', () => worker.heard().includes(`(request ${id}) was revoked by ${ended.endedBy}.`));
  assert.match(await status(worker, id), / revoked /);
  refused(await worker.run(`office-keys collect ${id} --print`), /It’s revoked/);
});

// People on the shared password pick any name, so a name doesn't say who it was.
test('the holder is told of an admin’s revoke when that admin goes by the worker’s own name', async () => {
  const { worker, id } = await holder();
  const namesake = await o.adminCalled(worker.name);
  namesake.say({ t: 'keys.revoke', id });
  await o.reaches(id, 'revoked');
  await until('word to the holder', () => worker.heard().includes(`(request ${id}) was revoked by`));
});

test('a request fails cleanly when Cloudflare won’t make the key, and the next one works', async (t) => {
  const worker = await o.hire();
  const cred = await o.credential();
  await o.policy(cred.id, { worker: worker.id });
  o.cloudflare.down = /^POST /;
  t.after(() => void (o.cloudflare.down = undefined));
  const made = o.cloudflare.tokens.length;
  const r = await worker.run(`office-keys request --credential '${cred.label}' --scope 'DNS Write' --duration 1h --reason x -- echo ran`);
  refused(r, /couldn’t be made: Cloudflare said 500/, 'the command isn’t run without its key');
  const failed = await until('failed request', () => o.latest(worker)?.status === 'failed' && o.latest(worker));
  assert.equal(o.cloudflare.tokens.length, made);
  assert.match(await status(worker, failed.id), / failed .*Cloudflare said 500/);

  o.cloudflare.down = undefined;
  const next = await o.ask(worker, cred.label, '-- echo ran');
  assert.deepEqual([next.code, next.out], [0, 'ran\n'], next.err);
  await o.reaches(next.id, 'revoked');
  assert.deepEqual(deletes(o.cloudflare.tokenOf(next.id).id), [200], 'and it’s given back as soon as the command ends');
});

test('a key Cloudflare won’t delete stays “revoking”, and is asked for again until it’s gone', async (t) => {
  const { worker, cred, id, token } = await holder();
  o.cloudflare.down = /^DELETE /;
  // Slow to say no, too. The office plans its next try by the clock there is once it has said so, so each try has to be over before the clock is moved on.
  o.cloudflare.slowMs = 300;
  t.after(() => void Object.assign(o.cloudflare, { down: undefined, slowMs: 0 }));
  const r = await worker.run(`office-keys revoke ${id}`);
  refused(r, /hasn’t revoked it yet.*Cloudflare said 500/, 'it doesn’t say it’s revoked when it isn’t');
  await o.reaches(id, 'revoking');
  assert.match(await status(worker, id), / revoking /);
  // Deleting the credential now would leave nothing to revoke the key with: it waits too.
  const from = o.admin.inbox.length;
  o.admin.say({ t: 'keys.credential.delete', id: cred.id });
  await until('word to the admin that it isn’t revoked yet', () => o.admin.inbox.slice(from).some((m) => m.t === 'toast' && /^1 of its keys isn’t revoked yet/.test(m.text)));
  assert.ok(o.keys()!.credentials.find((c) => c.id === cred.id)?.deleting);

  const before = { calls: deletes(token.id).length, tries: o.failedTries(id) };
  await o.pass(2 * HOUR);
  await until('another try that failed', () => o.failedTries(id) > before.tries);
  assert.ok(deletes(token.id).length > before.calls);
  assert.ok(deletes(token.id).every((s) => s === 500));
  await o.reaches(id, 'revoking');
  assert.ok(o.keys()!.credentials.some((c) => c.id === cred.id), 'still there to try with');

  o.cloudflare.down = undefined;
  await o.pass(HOUR);
  await o.reaches(id, 'revoked');
  assert.equal(deletes(token.id).at(-1), 200);
  await until('credential gone', () => !o.keys()!.credentials.some((c) => c.id === cred.id));
});

test('after all of that, every key is gone at Cloudflare, and none leaked', async () => {
  for (const x of o.cloudflare.tokens) assert.ok(x.deleted, x.body.name);
  assert.ok(o.cloudflare.tokens.length >= 9 && o.admin.raw.some((m) => m.includes(ROOT.slice(-4))) && o.admin.raw.some((m) => m.includes(DNS)), 'there was something to look through');
  assert.deepEqual(o.leaks(), []);
});
