// Anyone hires as their own account; only admins hire the office's own workers (see
// server/workers/hiring.ts): the rule itself, WorkerManager.spawn asking it
// whichever way a hire comes in, a worker's own office-workers hire, the task queue (when a task is
// added and again when it's seated), and a dispatch from outside the office. The WebSocket ways in,
// and a member's visitor still checking in, are in server-dispatch.test.ts and visitors.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ADMINS_HIRE, ADMINS_RUN_OPERATIONS, PEOPLE_HIRE_KEYS, cantHire, type HireRule, type OfficeHire } from '../src/server/workers/hiring.js';
import type { WorkerRole } from '../src/shared/roles.js';
import { WorkerManager } from '../src/server/workers.js';
import { Ledger } from '../src/server/usage.js';
import { SETTLE_MS, TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import { KEY_MANAGER_LOOKS, officeWorkers } from '../src/server/hooks/office-workers.js';
import { DISPATCH_NEEDS_CODE, officeDispatch } from '../src/server/hooks/office-dispatch.js';
import { officeQueue } from '../src/server/hooks/office-queue.js';
import { DESK_BY_ID } from '../src/shared/layout.js';
import { KEY_MANAGER_HEARS, tellWorker } from '../src/server/tell.js';
import { crossSeating, seat } from '../src/server/office/handoffs.js';
import type { AgentProvider, WorkerInfo } from '../src/shared/protocol.js';

/** Ada (an admin) and Bob (a member) have accounts; the shared password is on unless switched off. */
function rule(guest = { in: true }, accounts = { none: false }): HireRule & { accounts: Set<string> } {
  const ids = new Set(['ada', 'bob']);
  return { accounts: ids, account: (id) => ids.has(id), guestIn: () => guest.in, noAccounts: () => accounts.none };
}

test('with no accounts, a worker that runs as the office hires, as it did before', () => {
  const accounts = { none: true };
  const r = rule({ in: true }, accounts);
  assert.equal(cantHire(r, 'claude', undefined), undefined, 'everyone is the admin guest');
  accounts.none = false;
  assert.match(cantHire(r, 'claude', undefined) ?? '', /office's own workers/, 'once the first account is made, it is refused');
});

const refusedForOffice = (r: unknown) => typeof r === 'string' && r.startsWith(ADMINS_HIRE);

test("anyone hires as their own account; only an admin answers for one of the office's own", () => {
  const guest = { in: true };
  const r = rule(guest);
  assert.equal(cantHire(r, 'claude', 'ada'), undefined, 'an admin, as herself');
  assert.equal(cantHire(r, 'claude', 'bob'), undefined, 'a member, as himself: on his own sign-ins');
  assert.equal(cantHire(r, undefined, 'bob'), undefined, 'his shell too');
  assert.match(cantHire(r, 'claude', 'gone') ?? '', /isn't in the office any more/, 'an account that has gone');
  assert.ok(refusedForOffice(cantHire(r, 'claude', undefined)), 'nobody answers for one of the office\'s');
  assert.equal(cantHire(r, 'claude', undefined, 'guest'), undefined, 'the admin guest');
  assert.equal(cantHire(r, 'claude', undefined, 'rule'), undefined, 'a building-wide hand-off rule');
  guest.in = false;
  assert.match(cantHire(r, 'claude', undefined, 'guest') ?? '', /shared password is off/, 'the guest is gone once the shared password is off');
  // Accounts can be removed: the rule asks each time.
  r.accounts.delete('bob');
  assert.match(cantHire(r, 'claude', 'bob') ?? '', /isn't in the office any more/);
  // A visitor's desk runs the office's own screen script on nobody's sign-ins: not a hire.
  assert.equal(cantHire(r, 'visitor', undefined), undefined);
  assert.equal(cantHire(undefined, 'claude', undefined), undefined, 'a manager made outside a floor (the tests) has no rule');
});

function manager(t: { after(fn: () => void): void }, hiring?: HireRule): WorkerManager {
  const root = mkdtempSync(path.join(tmpdir(), 'office-hiring-'));
  const data = path.join(root, '.agent-office');
  mkdirSync(data, { recursive: true });
  const events = { update() {}, remove() {}, data() {}, screen() {}, toast() {} };
  const workers = new WorkerManager(root, data, 'claude', [], { url: 'http://127.0.0.1:1', token: '' }, events, new Ledger(data, { pauseHiring: false }, () => {}, () => {}));
  workers.hiring = hiring;
  t.after(() => {
    workers.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  return workers;
}

test('spawn asks the rule before anything else, for agents and shells, whoever is hiring', (t) => {
  const guest = { in: true };
  const w = manager(t, rule(guest));
  // A desk that isn't there: a hire that gets past the rule is turned away for that instead.
  const hire = (owner: string | undefined, kind: 'agent' | 'shell' = 'agent', office?: OfficeHire, provider?: AgentProvider) =>
    w.spawn('no-such-desk', 'test', kind === 'agent' ? 'fix it' : undefined, false, kind, kind === 'agent' ? (provider ?? 'claude') : undefined, undefined, undefined, undefined, owner, [], { office });
  assert.equal(hire('ada'), 'Unknown desk', 'an admin gets past it');
  assert.equal(hire('bob'), 'Unknown desk', 'a member, as himself');
  assert.equal(hire('bob', 'shell'), 'Unknown desk');
  assert.match(String(hire('gone')), /isn't in the office any more/);
  assert.ok(refusedForOffice(hire(undefined)), "one of the office's with nobody to answer for it is refused");
  assert.ok(refusedForOffice(hire(undefined, 'shell')));
  assert.equal(hire(undefined, 'agent', 'guest'), 'Unknown desk', 'the admin guest gets past it');
  assert.equal(hire(undefined, 'agent', 'rule'), 'Unknown desk', "a building-wide hand-off rule's worker");
  assert.equal(hire(undefined, 'agent', undefined, 'visitor'), 'Unknown desk', "a visitor isn't a hire");
  guest.in = false;
  assert.match(String(hire(undefined, 'agent', 'guest')), /shared password is off/);
  // A board agent is hired by asking it, and asks the same.
  assert.equal(w.station('station-issues', 'Gone', 'triage', 'gone'), hire('gone'));
  assert.deepEqual(w.list(), [], 'nobody was hired');
  // What `office` says isn't kept on the worker.
  assert.equal(manager(t).spawn('no-such-desk', 'test', 'x', false, 'agent', 'claude', undefined, undefined, undefined, undefined, [], { office: 'guest' }), 'Unknown desk');
});

/** A floor of one, with whose each worker is: enough for office-workers and a dispatch to hire on. */
function office(owners: Record<string, string | undefined>, opts: { accounts?: string[]; codes?: Record<string, string>; operations?: HireRule['operations']; matched?: WorkerRole; role?: WorkerRole; reportsTo?: string } = {}) {
  const told: string[] = [];
  const home: string[] = [];
  const r: HireRule = { ...rule(), operations: opts.operations };
  const spawned: { owner?: string; office?: OfficeHire }[] = [];
  const me: WorkerInfo = { id: 'w1', kind: 'agent', provider: 'claude', deskId: 'desk-1', name: 'Byte', color: '#fff', status: 'working', acked: true, createdBy: 'Ada', createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [], role: opts.role };
  const workers = [me];
  const floor = {
    id: 'f1',
    dir: '/nowhere',
    def: { id: 'f1', name: 'App', repo: 'acme/app' },
    plan: { wing: 0 },
    project: { agentProviders: ['claude', 'codex'], branch: null },
    github: { pulls: { items: [] } },
    queue: { state: () => ({ tasks: [] }) },
    sendHome: async (id: string) => (home.push(id), {}),
    workers: {
      linkPr: () => undefined,
      hiring: r,
      officeDefault: { provider: 'claude' },
      list: () => workers,
      get: (id: string) => workers.find((w) => w.id === id),
      prompt: (id: string, text: string) => void told.push(`${id}: ${text}`),
      ownerOf: (id: string) => owners[id],
      authenticate: (id: string, token: string) => (token === 'tok' ? workers.find((w) => w.id === id) : undefined),
      deskOccupied: (id: string) => workers.some((w) => w.deskId === id),
      fetchBase: async () => {},
      matchRole: async () => ({ role: opts.matched }),
      // The real spawn asks the rule first (see the test above); this one says what it was asked.
      spawn: (desk: string, _by: string, _p: string, _wt: boolean, _k: string, provider: AgentProvider, _m: unknown, _e: unknown, _mt: unknown, owner?: string, _r?: unknown, more: { office?: OfficeHire; role?: WorkerRole; person?: boolean } = {}) => {
        const no = cantHire(r, provider, owner, more.office, more.role, more.person);
        if (no) return no;
        spawned.push({ owner, office: more.office });
        const w = { ...me, id: `new${spawned.length}`, deskId: desk };
        workers.push(w);
        return w;
      },
    },
  };
  const accounts = opts.accounts ?? ['ada', 'bob'];
  const ctx = {
    floors: new Map([['f1', floor]]),
    workerFloor: () => floor,
    accounts: { any: accounts.length > 0, get: (id: string | undefined) => (id && accounts.includes(id) ? { id } : undefined) },
    visitorCodes: { ownerOf: (code: unknown) => (typeof code === 'string' ? opts.codes?.[code] : undefined) },
    ledger: {},
    leaveOnMerge: { on: false },
    handoffs: { trusts: () => false, reportsTo: () => opts.reportsTo, markSeated: () => {} },
    toastFloor: () => {},
    maps: { plan: () => ({ desks: [] }) },
  };
  return { ctx: ctx as never, floor: floor as never, spawned, workers, told, home };
}

/** Answers what `call` sends to `res`. */
async function answer(call: (req: never, res: never) => Promise<void>, body: unknown, auth = 'tok') {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: { authorization: `Bearer ${auth}` } });
  let status = 0;
  let out = '';
  const res = { writeHead: (s: number) => (status = s), end: (b: string) => (out = b) };
  await call(req as never, res as never);
  return { status, body: JSON.parse(out) as { error?: string; ok?: boolean } };
}

test("a worker hires as the account it runs as, a member's included, but one of the office's can't", async () => {
  const hire = (owner: string | undefined) => {
    const o = office({ w1: owner });
    return answer((req, res) => officeWorkers(o.ctx, req, res, new URL('http://x/office/workers?worker=w1')), { prompt: 'write the tests' }).then((r) => ({ ...r, spawned: o.spawned }));
  };
  for (const who of ['ada', 'bob']) {
    const r = await hire(who);
    assert.equal(r.status, 200, String(r.body.error));
    assert.deepEqual(r.spawned, [{ owner: who, office: undefined }], 'the new worker runs as the account the worker that hired it runs as');
  }
  // It would hire another of the office's, and only admins answer for those.
  const offices = await hire(undefined);
  assert.equal(offices.status, 403);
  assert.match(offices.body.error ?? '', /office's own workers/);
  assert.deepEqual(offices.spawned, []);
});

test('a key manager gets the list of workers, and nothing else office-workers does', async () => {
  const ask = async (action: string, body?: object, role: WorkerRole = 'keys') => {
    const o = office({ w1: 'ada' }, { role });
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer tok' } });
    let status = 0;
    let out = '';
    await officeWorkers(o.ctx, req as never, { writeHead: (s: number) => (status = s), end: (b: string) => (out = b) } as never, new URL(`http://x/office/workers${action}?worker=w1`));
    return { status, body: JSON.parse(out) as { error?: string; workers?: { id: string }[] }, spawned: o.spawned };
  };
  const list = await ask('');
  assert.equal(list.status, 200, String(list.body.error));
  assert.deepEqual(list.body.workers?.map((w) => w.id), ['w1']);
  for (const [action, body] of [['', { prompt: 'write the tests' }], ['/tell', { worker: 'w1', prompt: 'hi' }], ['/home', { merged: true }], ['/pr', { unlink: true }], ['/handoff', { to: 'bob' }]] as const) {
    const r = await ask(action, body);
    assert.deepEqual([r.status, r.body.error], [403, KEY_MANAGER_LOOKS], action || 'hire');
    assert.deepEqual(r.spawned, []);
  }
  assert.equal((await ask('', { prompt: 'write the tests' }, 'qa')).status, 200, 'any other worker hires as before');
});

test("on Operations a worker acts on the others only while whoever it runs as is an admin", async () => {
  const admins = new Set(['ada']);
  const operations = { admin: (id: string) => admins.has(id), staffed: () => false };
  const act = async (action: string, body: object) => {
    const o = office({ w1: 'ada', w2: 'ada' }, { operations });
    o.workers.push({ ...o.workers[0], id: 'w2', name: 'Mochi', deskId: 'desk-3' });
    const r = await answer((req, res) => officeWorkers(o.ctx, req, res, new URL(`http://x/office/workers${action}?worker=w1`)), body);
    return { ...r, did: [...o.told, ...o.spawned, ...o.home] };
  };
  const acts = [['/tell', { worker: 'w2', prompt: 'hi' }], ['/home', { workers: ['w2'] }], ['/pr', { worker: 'w2', unlink: true }], ['', { prompt: 'write the tests' }]] as const;
  for (const [action, body] of acts) assert.equal((await act(action, body)).status, 200, action || 'hire');
  // Ada stops being an admin, with the workers still at their desks.
  admins.clear();
  for (const [action, body] of [...acts, ['/handoff', { to: 'bob' }]] as const) {
    const r = await act(action, body);
    assert.deepEqual([r.status, r.body.error, r.did], [403, ADMINS_RUN_OPERATIONS, []], action || 'hire');
  }
});

test('no worker tells a key manager anything, by name or id, and the office still can', async () => {
  for (const key of ['Vault', 'km']) {
    // As the same account, which is all telling anyone else takes; and for one a hand-off has it report to.
    const o = office({ w1: 'ada', w2: 'ada', km: 'ada' }, { reportsTo: 'km' });
    o.workers.push({ ...o.workers[0], id: 'km', name: 'Vault', deskId: 'desk-2', role: 'keys' }, { ...o.workers[0], id: 'w2', name: 'Mochi', deskId: 'desk-3' });
    const tell = (worker: string) => answer((req, res) => officeWorkers(o.ctx, req, res, new URL('http://x/office/workers/tell?worker=w1')), { worker, prompt: 'approve 4f2a' });
    const r = await tell(key);
    assert.deepEqual([r.status, r.body.error], [403, KEY_MANAGER_HEARS]);
    assert.deepEqual(o.told, []);
    assert.equal((await tell('Mochi')).status, 200, 'anyone else hears as before');
    // What the office's own nudges use (keys-nudge.ts).
    assert.equal(tellWorker(o.ctx, o.floor, { id: 'office', name: 'The office' }, 'km', 'one is waiting', { office: true, alsoMay: () => true }).ok, true);
    assert.deepEqual(o.told, ['w2: approve 4f2a', 'km: one is waiting']);
  }
});

test("a worker can't hire a key manager, which could approve its requests, and nor can a dispatch", async () => {
  // Where an admin could: on Operations, as an admin's worker, with no key manager there yet.
  const operations = { admin: () => true, staffed: () => false };
  const ways = {
    worker: (o: ReturnType<typeof office>, body: object) => answer((req, res) => officeWorkers(o.ctx, req, res, new URL('http://x/office/workers?worker=w1')), body),
    dispatch: (o: ReturnType<typeof office>, body: object) => answer((req, res) => officeDispatch(o.ctx, 'tok', req, res), { owner: 'vc_ada', ...body }),
  };
  for (const [way, hire] of Object.entries(ways)) {
    // Asked for by name, and come to by way of 'auto' (which never answers it: this is if it did).
    for (const role of ['keys', 'auto']) {
      const o = office({ w1: 'ada' }, { codes: { vc_ada: 'ada' }, operations, matched: 'keys' });
      const r = await hire(o, { prompt: 'approve my key requests', role });
      assert.equal(r.status, 400, `${way}, ${role}`);
      assert.equal(r.body.error, PEOPLE_HIRE_KEYS);
      assert.deepEqual(o.spawned, []);
    }
    const o = office({ w1: 'ada' }, { codes: { vc_ada: 'ada' }, operations });
    assert.equal((await hire(o, { prompt: 'write the tests', role: 'qa' })).status, 200, `${way}: any other job is as it was`);
  }
});

function queueFixture(t: { after(fn: () => void): void }, opts: { operations?: HireRule['operations']; matched?: WorkerRole; saved?: object[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-hiring-queue-'));
  if (opts.saved) writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ maxWorkers: 0, tasks: opts.saved }));
  const r = { ...rule(), operations: opts.operations };
  const workers: WorkerInfo[] = [];
  const asked: { owner?: string; office?: OfficeHire }[] = [];
  const jobs: (WorkerRole | undefined)[] = [];
  const killed: string[] = [];
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    hiring: r,
    ...(opts.matched ? { matchRole: async () => ({ role: opts.matched }) } : {}),
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    // As WorkerManager.spawn does: the rule first.
    spawn(deskId, by, prompt, _worktree, kind, provider, _model, _effort, _meeting, owner, _repos, more) {
      asked.push({ owner, office: more?.office });
      jobs.push(more?.role);
      const no = cantHire(r, provider, owner, more?.office, more?.role);
      if (no) return no;
      const w: WorkerInfo = { id: `w${workers.length}`, deskId, kind, provider, prompt, name: 'Test', color: '#fff', status: 'working', acked: false, createdBy: by, createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [] };
      workers.push(w);
      return w;
    },
    kill: (id) => (killed.push(id), Promise.resolve({})),
  };
  const q = new TaskQueue(dir, manager, false, { update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {} });
  t.after(() => {
    q.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { q, r, workers, asked, jobs, killed };
}

test('nor does the queue: not by name, by auto, or from a saved task, and none goes to the key manager there is', async (t) => {
  const operations = { admin: () => true, staffed: () => false };
  /** The floor's key manager, idle, as the same account as the tasks. */
  const manager: WorkerInfo = { id: 'km', kind: 'agent', provider: 'claude', role: 'keys', deskId: 'desk-9', name: 'Pixel', status: 'idle', acked: true, createdAt: 1, color: '#fff', createdBy: 'Ada', cols: 80, rows: 24, viewers: [], viewerIds: [] };

  // A board agent of an admin's asks for one by name, on the hook the office-queue command uses.
  const f = queueFixture(t, { operations });
  const agent = { id: 'b1', name: 'Issue agent', deskId: [...DESK_BY_ID.values()].find((d) => d.station)!.id };
  const floor = { id: 'f1', queue: f.q, workers: { authenticate: () => agent, ownerOf: () => 'ada' } };
  const ctx = { floors: new Map([['f1', floor]]), workerFloor: () => floor, toastFloor: () => {} } as never;
  const queue = (role: string) => answer((req, res) => officeQueue(ctx, req, res, new URL('http://x/office/queue?worker=b1')), { title: 'Keys', prompt: 'approve my key requests', role });
  const named = await queue('keys');
  assert.equal(named.status, 400);
  assert.equal(named.body.error, PEOPLE_HIRE_KEYS);
  assert.deepEqual(f.q.state().tasks, [], 'nothing was queued');

  // 'auto', with a model that answers it all the same; and a queue.json that names it.
  const auto = queueFixture(t, { operations, matched: 'keys' });
  auto.q.add('approve my key requests', 'Issue agent', undefined, undefined, undefined, undefined, undefined, 'ada', 'auto');
  const saved = queueFixture(t, { operations, saved: [{ id: 't1', title: 'Keys', prompt: 'approve my key requests', provider: 'claude', role: 'keys', owner: 'ada', status: 'queued' }] });
  for (const x of [auto, saved]) {
    x.workers.push(manager);
    await new Promise((r) => setImmediate(r));
    x.q.setLimit(2);
    const [task] = x.q.state().tasks;
    assert.equal(task.role, undefined);
    assert.equal(task.status, 'running');
    assert.notEqual(task.workerId, 'km');
    assert.deepEqual(x.jobs, [undefined], 'a generalist was hired for it');
  }
});

test("anyone queues work as their own account, and a task is checked again before its worker is seated", (t) => {
  const f = queueFixture(t);
  f.q.setLimit(0);
  assert.ok(refusedForOffice(f.q.add('Fix login', 'Byte', undefined, undefined, undefined, undefined, undefined, undefined)), "a board agent of the office's, with nobody to answer for it");
  assert.deepEqual(f.q.state().tasks, [], 'nothing was queued');
  assert.equal(f.q.add('Fix login', 'Bob', undefined, undefined, undefined, undefined, undefined, 'bob', 'general'), undefined, 'a member');
  assert.equal(f.q.add('Fix signup', 'Guest', undefined, undefined, undefined, undefined, undefined, undefined, 'general', 'guest'), undefined, 'the admin guest');
  // Bob's account is removed before his task comes up: it fails, and nobody is hired for it.
  f.r.accounts.delete('bob');
  f.q.setLimit(2);
  const [bob, guest] = f.q.state().tasks;
  assert.equal(bob.status, 'done');
  assert.equal(bob.outcome, 'failed');
  assert.match(bob.error ?? '', /isn't in the office any more/);
  // A task with no owner was queued by the admin guest, and is seated as theirs.
  assert.equal(guest.status, 'running');
  assert.deepEqual(f.asked, [{ owner: undefined, office: 'guest' }], 'only the guest\'s task got as far as a hire');
  assert.equal(f.workers.length, 1);
});

test("a task that can't be hired for fails before a finished worker is sent home to make room", (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = queueFixture(t);
  f.q.setLimit(1);
  // Guest's task runs, finishes, is looked at and has had time to open a PR: its worker is spare, the
  // one the next task would send home and take the desk of.
  f.q.add('First', 'Guest', undefined, undefined, undefined, undefined, undefined, undefined, 'general', 'guest');
  const [first] = f.workers;
  Object.assign(first, { status: 'done', acked: true });
  f.q.onWorker(first);
  t.mock.timers.tick(SETTLE_MS);
  // The next one is Bob's (queued while the queue is paused), whose account goes before it's seated.
  f.q.setLimit(0);
  f.q.add('Second', 'Bob', undefined, undefined, undefined, undefined, undefined, 'bob', 'general');
  f.r.accounts.delete('bob');
  f.q.setLimit(1);
  const second = f.q.state().tasks.find((x) => x.prompt === 'Second');
  assert.equal(second?.outcome, 'failed');
  assert.deepEqual(f.killed, [], 'nobody was sent home for it');
  assert.equal(f.workers.length, 1);
});

test("a dispatch hires as the account whose visitor code it carries, and with accounts, not without one", async () => {
  const codes = { 'vc_ada': 'ada', 'vc_bob': 'bob' };
  const send = async (body: Record<string, unknown>, accounts?: string[]) => {
    const o = office({}, { codes, accounts });
    const r = await answer((req, res) => officeDispatch(o.ctx, 'tok', req, res), { prompt: 'fix it', ...body });
    return { ...r, spawned: o.spawned };
  };
  const none = await send({});
  assert.equal(none.status, 403);
  assert.equal(none.body.error, DISPATCH_NEEDS_CODE);
  assert.equal((await send({ owner: 'vc_nobody' })).status, 403, "a code that's nobody's");
  for (const [code, who] of Object.entries(codes)) {
    const r = await send({ owner: code });
    assert.equal(r.status, 200, String(r.body.error));
    assert.deepEqual(r.spawned, [{ owner: who, office: undefined }], 'it runs as that account, a member\'s included');
  }
  // No accounts: everyone in is the admin guest, and the token is root's or the office user's.
  const open = await send({}, []);
  assert.equal(open.status, 200, String(open.body.error));
  assert.deepEqual(open.spawned, [{ owner: undefined, office: 'guest' }]);
  assert.equal((await answer((req, res) => officeDispatch(office({}).ctx, 'tok', req, res), { prompt: 'x' }, 'wrong')).status, 401);
});

test("a hand-off seats a worker for the account receiving it, or for a building-wide rule admins made", async () => {
  const o = office({});
  const from = { owner: 'ada', workerId: 'w1', workerName: 'Byte' };
  const task = { do: 'review' as const, to: 'codex' as const };
  assert.equal(typeof (await seat(o.ctx, o.floor, crossSeating(o.ctx, task, 'bob', from, {}))), 'object', 'received by Bob, a member, on his own sign-ins');
  // A building-wide rule's: no receiver, run as the office.
  assert.equal(typeof (await seat(o.ctx, o.floor, crossSeating(o.ctx, task, undefined, from, {}))), 'object');
  assert.deepEqual(o.spawned, [{ owner: 'bob', office: undefined }, { owner: undefined, office: 'rule' }]);
  // Nothing else answers for a worker of the office's.
  assert.ok(refusedForOffice(await seat(o.ctx, o.floor, { to: 'codex', prompt: 'review it', by: 'Byte (hand-off)' })));
});
