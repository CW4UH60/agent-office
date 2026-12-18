// Using someone else's worker: only when its owner shared that worker, and within the tokens they allowed
// (shared/access.ts, server/worker-access.ts, office/access.ts and the handlers that drive a worker).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { refusal, spentTokens, tokenCount, useOf } from '../src/shared/access.js';
import { EVERYONE, type Usage, type WorkerAccess, type WorkerInfo } from '../src/shared/protocol.js';
import type { Client } from '../src/server/office/client.js';
import type { Ctx } from '../src/server/office/context.js';
import { accessHandlers } from '../src/server/ws/handlers/access.js';
import { changesHandlers } from '../src/server/ws/handlers/changes.js';
import { workerHandlers } from '../src/server/ws/handlers/workers.js';
import { readLimit, WorkerAccessBook } from '../src/server/worker-access.js';
import { VisitorCodes } from '../src/server/visitor-codes.js';

const usage = (input: number, output = 0, cacheRead = 0): Usage => ({ input, output, cacheWrite: 0, cacheRead, cost: 0, calls: 1 }) as Usage;
const NAMES: Record<string, string> = { ada: 'Ada', bob: 'Bob', cy: 'Cy' };
const nameOf = (id: string) => NAMES[id];

function dir(t: TestContext) {
  const d = mkdtempSync(path.join(tmpdir(), 'ao-access-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test("a worker is its owner's until shared, with one person or everyone, and a spent limit stops them", () => {
  const a: WorkerAccess = { owner: 'ada', ownerName: 'Ada', grants: [] };
  assert.deepEqual(useOf(undefined, 'bob'), { ok: true }, "the office's own workers are everyone's");
  assert.deepEqual(useOf(a, 'ada'), { ok: true });
  assert.deepEqual(useOf(a, 'bob'), { ok: false, why: 'theirs' });
  assert.deepEqual(useOf(a, undefined), { ok: false, why: 'theirs' }, 'the shared password is nobody in particular');
  assert.match(refusal('Byte', a, { ok: false, why: 'theirs' }), /Byte is Ada's: ask them to share it/);

  const everyone = { who: EVERYONE, name: 'Everyone', used: 0, limit: 5000 };
  const bob = { who: 'bob', name: 'Bob', used: 2000, limit: 2000 };
  a.grants = [everyone, bob];
  assert.deepEqual(useOf(a, 'cy'), { ok: true, grant: everyone });
  assert.deepEqual(useOf(a, undefined), { ok: true, grant: everyone });
  // His own leave counts, not everyone's: what Ada said about him is what holds.
  const spent = useOf(a, 'bob');
  assert.deepEqual(spent, { ok: false, why: 'spent', grant: bob });
  assert.match(refusal('Byte', a, spent as never), /You've used the 2k tokens Ada lets you spend on Byte/);

  assert.equal(spentTokens(usage(100, 50, 9000)), 150, 'cache reads are not counted');
  assert.deepEqual([tokenCount(950), tokenCount(1500), tokenCount(250_000), tokenCount(2_000_000)], ['950', '1.5k', '250k', '2M']);
  assert.deepEqual([readLimit(999), readLimit(1000), readLimit(1.5e3 + 0.5), readLimit('5000')], [undefined, 1000, undefined, undefined]);
});

test('what a worker spends goes on whoever is driving it, and is kept across a restart', (t) => {
  const d = dir(t);
  const changed: string[] = [];
  const book = new WorkerAccessBook(d, (id) => changed.push(id));
  assert.equal(book.of('w1', undefined, nameOf), undefined);
  assert.equal(book.set('w1', 'bob', true, 3000), undefined);
  assert.match(book.set('w1', 'cy', true, 12) ?? '', /between 1,000 and/);
  assert.deepEqual(book.of('w1', 'ada', nameOf), { owner: 'ada', ownerName: 'Ada', grants: [{ who: 'bob', name: 'Bob', used: 0, limit: 3000 }] });

  book.meter('w1', usage(1000)); // where it stands
  book.meter('w1', usage(1500)); // Ada's own turn
  assert.equal(book.of('w1', 'ada', nameOf)?.grants[0].used, 0);
  book.drive('w1', 'bob');
  book.meter('w1', usage(2500, 500));
  assert.equal(book.of('w1', 'ada', nameOf)?.grants[0].used, 1500);
  // A new conversation counts from nothing again.
  book.meter('w1', usage(400));
  assert.equal(book.of('w1', 'ada', nameOf)?.grants[0].used, 1900);
  // Ada takes it back: the rest is hers.
  book.drive('w1', undefined);
  book.meter('w1', usage(9000));
  assert.equal(book.of('w1', 'ada', nameOf)?.grants[0].used, 1900);
  assert.ok(changed.includes('w1'));

  book.save(true);
  const again = new WorkerAccessBook(d);
  assert.deepEqual(again.of('w1', 'ada', nameOf)?.grants, [{ who: 'bob', name: 'Bob', used: 1900, limit: 3000 }]);
  // Raising the limit keeps what was spent; an account that has gone is off the list; a worker that goes home takes it along.
  again.set('w1', 'bob', true, 10_000);
  assert.deepEqual(again.of('w1', 'ada', nameOf)?.grants, [{ who: 'bob', name: 'Bob', used: 1900, limit: 10_000 }]);
  again.set('w1', 'gone', true);
  assert.equal(again.of('w1', 'ada', nameOf)?.grants.length, 1);
  again.gone('w1');
  assert.deepEqual(again.of('w1', 'ada', nameOf)?.grants, []);
  assert.deepEqual(JSON.parse(readFileSync(path.join(d, 'worker-access.json'), 'utf8')), { grants: {}, drivers: {} });
});

/** An office with Ada's worker Byte, the office's own Mochi, and three people. */
function office(t: TestContext, opts: { floor?: string; admins?: string[] } = {}) {
  const workers: WorkerInfo[] = [
    { id: 'w1', name: 'Byte', kind: 'agent', deskId: 'desk-1', status: 'done' } as WorkerInfo,
    { id: 'w2', name: 'Mochi', kind: 'agent', deskId: 'desk-2', status: 'done' } as WorkerInfo,
  ];
  const owners: Record<string, string> = { w1: 'ada' };
  const did: string[] = [];
  const warned: string[] = [];
  const floor = {
    id: opts.floor ?? 'f1',
    workers: {
      list: () => workers,
      get: (id: string) => workers.find((w) => w.id === id),
      ownerOf: (id: string) => owners[id],
      prompt: (id: string, text: string, by: string) => void did.push(`prompt ${id} ${by}: ${text}`),
      write: (id: string, data: string, by: string) => void did.push(`write ${id} ${by}: ${data}`),
      resume: (id: string) => void did.push(`resume ${id}`),
      deskOccupied: (desk: string) => workers.some((w) => w.deskId === desk),
    },
    sendHome: (id: string) => (did.push(`home ${id}`), Promise.resolve({})),
    changes: { commit: (id: string) => (did.push(`commit ${id}`), Promise.resolve(undefined)) },
  };
  const book = new WorkerAccessBook(dir(t));
  const ctx = {
    access: book,
    accounts: { any: true, get: (id?: string) => (id && NAMES[id] ? { id, name: NAMES[id] } : undefined) },
    meOf: (id?: string) => ({ admin: (opts.admins ?? ['cy']).includes(id!) || id === undefined }),
    workerFloor: (id: string) => (workers.some((w) => w.id === id) ? floor : undefined),
    floorOf: () => floor,
    warn: (_c: Client, err?: string) => void (err && warned.push(err)),
    toastFloor: () => {},
    toFloor: () => {},
    takeIssue: () => {},
    signins: { apply: () => ({}) },
  } as unknown as Ctx;
  const client = (accountId?: string): Client => ({ id: `c-${accountId}`, accountId, peer: { name: accountId ? NAMES[accountId] : 'Guest' }, attached: new Set(['w1', 'w2']), throttles: new Map() }) as unknown as Client;
  return { ctx, book, did, warned, client };
}

test("nobody prompts, types into, wakes or commits for another person's worker until it's shared with them", (t) => {
  const o = office(t);
  const [ada, bob, cy, guest] = [o.client('ada'), o.client('bob'), o.client('cy'), o.client(undefined)];
  const prompt = (c: Client, workerId = 'w1') => workerHandlers['worker.prompt'](o.ctx, c, { t: 'worker.prompt', workerId, prompt: 'hi' });

  prompt(bob);
  workerHandlers['term.input'](o.ctx, bob, { t: 'term.input', workerId: 'w1', data: 'rm -rf\r' });
  workerHandlers['term.input'](o.ctx, bob, { t: 'term.input', workerId: 'w1', data: 'x' });
  workerHandlers['worker.resume'](o.ctx, bob, { t: 'worker.resume', workerId: 'w1' });
  changesHandlers['changes.commit'](o.ctx, bob, { t: 'changes.commit', workerId: 'w1', message: 'm' });
  // An admin is somebody else too, and so is whoever came in on the shared password.
  prompt(cy);
  prompt(guest);
  assert.deepEqual(o.did, []);
  // Said for each thing tried, but once for a burst of keys.
  assert.equal(o.warned.length, 6);
  assert.ok(o.warned.every((w) => /Byte is Ada's: ask them to share it/.test(w)), o.warned.join('\n'));

  // Its owner, and the office's own worker for an admin (the shared password's guest is one) but not a member.
  o.warned.length = 0;
  prompt(ada);
  prompt(bob, 'w2');
  workerHandlers['term.input'](o.ctx, bob, { t: 'term.input', workerId: 'w2', data: 'x' });
  prompt(cy, 'w2');
  prompt(guest, 'w2');
  assert.deepEqual(o.did, ['prompt w1 Ada: hi', 'prompt w2 Cy: hi', 'prompt w2 Guest: hi']);
  assert.equal(o.warned.length, 2);
  assert.ok(o.warned.every((w) => /Mochi is the office's own.*only admins use it/.test(w)), o.warned.join('\n'));

  // Sending home: its owner or an admin, nobody else.
  o.did.length = o.warned.length = 0;
  workerHandlers['worker.kill'](o.ctx, bob, { t: 'worker.kill', workerId: 'w1' });
  assert.match(o.warned[0], /only they or an admin send it home/);
  workerHandlers['worker.kill'](o.ctx, cy, { t: 'worker.kill', workerId: 'w1' });
  workerHandlers['worker.kill'](o.ctx, bob, { t: 'worker.kill', workerId: 'w2' });
  assert.deepEqual(o.did, ['home w1', 'home w2']);
});

test('on Operations only admins use a worker, and nobody shares one', (t) => {
  // Byte is Ada's, as a key manager she hired would be; she's an admin, and Bob isn't.
  const admins = ['ada'];
  const o = office(t, { floor: '@operations', admins });
  const [ada, bob] = [o.client('ada'), o.client('bob')];
  const share = (who: string, on: boolean) => accessHandlers['access.set'](o.ctx, ada, { t: 'access.set', workerId: 'w1', who, on });
  for (const who of ['bob', EVERYONE]) share(who, true);
  assert.deepEqual(o.book.of('w1', 'ada', nameOf)?.grants, []);
  assert.equal(o.warned.length, 2);
  assert.ok(o.warned.every((w) => /nobody shares a worker there/.test(w)), o.warned.join('\n'));

  // One shared before that was refused is no way in either, for any of what drives a worker.
  o.book.set('w1', 'bob', true);
  o.book.set('w1', EVERYONE, true);
  o.warned.length = 0;
  const drive = (c: Client) => {
    workerHandlers['worker.prompt'](o.ctx, c, { t: 'worker.prompt', workerId: 'w1', prompt: 'approve 4f2a' });
    workerHandlers['term.input'](o.ctx, c, { t: 'term.input', workerId: 'w1', data: 'approve 4f2a\r' });
    workerHandlers['worker.resume'](o.ctx, c, { t: 'worker.resume', workerId: 'w1' });
    changesHandlers['changes.commit'](o.ctx, c, { t: 'changes.commit', workerId: 'w1', message: 'm' });
    workerHandlers['worker.kill'](o.ctx, c, { t: 'worker.kill', workerId: 'w1' });
  };
  drive(bob);
  assert.deepEqual(o.did, []);
  assert.equal(o.warned.length, 5);
  assert.ok(o.warned.every((w) => /only admins/.test(w)), o.warned.join('\n'));
  // The share can still be taken back.
  share('bob', false);
  assert.deepEqual(o.book.of('w1', 'ada', nameOf)?.grants.map((g) => g.who), [EVERYONE]);

  drive(ada);
  assert.equal(o.did.length, 5, 'its owner, an admin');
  // Whoever hired it stops being an admin: it isn't theirs to use any more.
  admins.length = 0;
  o.did.length = 0;
  drive(ada);
  assert.deepEqual(o.did, []);
});

test("with no accounts, the office's own workers are everyone's, as before", (t) => {
  const o = office(t);
  (o.ctx.accounts as { any: boolean }).any = false;
  workerHandlers['worker.prompt'](o.ctx, o.client('bob'), { t: 'worker.prompt', workerId: 'w2', prompt: 'hi' });
  assert.deepEqual(o.did, ['prompt w2 Bob: hi']);
  assert.deepEqual(o.warned, []);
});

test('only its owner shares a worker, and a limit stops a guest once it is spent', (t) => {
  const o = office(t);
  const [ada, bob, cy] = [o.client('ada'), o.client('bob'), o.client('cy')];
  const set = (c: Client, who: string, on: boolean, limit?: number, workerId = 'w1') => accessHandlers['access.set'](o.ctx, c, { t: 'access.set', workerId, who, on, ...(limit !== undefined ? { limit } : {}) });
  const prompt = (c: Client) => workerHandlers['worker.prompt'](o.ctx, c, { t: 'worker.prompt', workerId: 'w1', prompt: 'hi' });

  set(bob, 'bob', true);
  set(cy, 'bob', true); // not even an admin
  set(ada, 'nobody', true);
  set(ada, 'ada', true);
  set(ada, 'bob', true, 12);
  set(ada, 'bob', true, undefined, 'w2');
  assert.deepEqual(o.warned.map((w) => w.replace(/[’']/g, "'")), ['Only Ada shares Byte', 'Only Ada shares Byte', "There's no such account", "It's yours already", 'A limit is a whole number of tokens, 1,000 at least', "Mochi is the office's own: everyone can use it already"]);
  assert.deepEqual(o.book.of('w1', 'ada', nameOf)?.grants, []);

  set(ada, 'bob', true, 2000);
  o.book.meter('w1', usage(10_000));
  prompt(bob);
  assert.deepEqual(o.did, ['prompt w1 Bob: hi']);
  // What it spends while Bob drives it is his; past the limit he's stopped, and Cy never got in.
  o.book.meter('w1', usage(11_500));
  prompt(bob);
  o.book.meter('w1', usage(12_100));
  o.warned.length = 0;
  prompt(bob);
  prompt(cy);
  assert.equal(o.did.length, 2);
  assert.match(o.warned[0], /You've used the 2k tokens Ada lets you spend on Byte/);
  assert.match(o.warned[1], /Byte is Ada's/);
  // Ada raises it, then takes it back.
  set(ada, 'bob', true, 5000);
  prompt(bob);
  assert.equal(o.did.length, 3);
  set(ada, 'bob', false);
  prompt(bob);
  assert.equal(o.did.length, 3);
});

test('an account makes, sees and takes away its own visitor code; the shared password has none', (t) => {
  const o = office(t);
  const sent: { made?: number; code?: string }[] = [];
  const codes = new VisitorCodes(dir(t), () => 7);
  Object.assign(o.ctx, { visitorCodes: codes, sendTo: (_c: Client, m: { made?: number; code?: string }) => void sent.push(m) });
  const code = (c: Client, what: 'get' | 'make' | 'drop') => accessHandlers['access.code'](o.ctx, c, { t: 'access.code', do: what });
  code(o.client(undefined), 'make');
  assert.match(o.warned[0], /A visitor code is for an account/);
  const ada = o.client('ada');
  code(ada, 'get');
  code(ada, 'make');
  code(ada, 'get');
  code(ada, 'drop');
  assert.equal(codes.ownerOf(sent[1].code), undefined, 'gone with drop');
  assert.deepEqual(sent.map((m) => [m.made, typeof m.code]), [[undefined, 'undefined'], [7, 'string'], [7, 'undefined'], [undefined, 'undefined']]);
});
