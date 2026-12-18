// Who may change a task on the queue (src/server/queue-auth.ts): a task runs as the account that
// queued it, on its sign-ins and personal secrets, so another member putting it back on the queue or
// moving it to another floor would launch it as them. These go through the ways in themselves: the
// browser's queue window and the board agents' office-queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type http from 'node:http';
import { TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import { queueHandlers } from '../src/server/ws/handlers/queue.js';
import { officeQueue } from '../src/server/hooks/office-queue.js';
import { officeWorkers } from '../src/server/hooks/office-workers.js';
import { githubHandlers } from '../src/server/ws/handlers/github.js';
import { gates } from '../src/server/office/gates.js';
import type { Floor } from '../src/server/floor.js';
import { OPERATIONS } from '../src/shared/floors.js';
import { SEATS } from '../src/shared/layout.js';
import type { Ctx } from '../src/server/office/context.js';
import type { Client } from '../src/server/office/client.js';
import type { QueueTask, WorkerInfo } from '../src/shared/protocol.js';

const ANN = 'acct-ann';
const BOB = 'acct-bob';
const ADA = 'acct-ada'; // an admin

/** A task as queue.json keeps it: finished (so it can be retried) unless said otherwise. */
const saved = (id: string, owner: string | undefined, status: QueueTask['status'] = 'done'): Partial<QueueTask> => ({
  id, title: `Task ${id}`, prompt: `Do ${id}`, addedBy: 'someone', provider: 'claude', status, addedAt: 1,
  ...(owner ? { owner } : {}), ...(status === 'done' ? { outcome: 'exited', finishedAt: 2 } : {}),
});

/** A floor with a real TaskQueue on its own folder, holding `tasks` and seating up to `limit`, whose hires say who they run as. */
function floor(id: string, tasks: Partial<QueueTask>[], { limit = 3, remote = `https://github.com/acme/${id}.git` as string | undefined, here = [] as WorkerInfo[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), `office-qauth-${id}-`));
  writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ maxWorkers: 0, tasks }));
  const workers: WorkerInfo[] = [...here];
  /** The workers the queue sent home to make room (recycled). */
  const killed: string[] = [];
  /** Who each worker the queue hired runs as: the account whose sign-ins and secrets it gets. */
  const hiredAs: (string | undefined)[] = [];
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, _wt, kind, provider, _model, _effort, _meeting, owner) {
      hiredAs.push(owner);
      const w = { id: `${id}-w${workers.length}`, deskId, kind, provider, prompt, name: 'Test', color: '#fff', status: 'working', acked: false, createdBy: by, createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [] } as WorkerInfo;
      workers.push(w);
      return w;
    },
    kill: (wid) => { killed.push(wid); return Promise.resolve({}); },
  };
  const queue = new TaskQueue(dir, manager, false, { update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {} });
  queue.setLimit(limit);
  const file = () => JSON.parse(readFileSync(path.join(dir, 'queue.json'), 'utf8')) as { tasks: QueueTask[] };
  return {
    id, queue, hiredAs, killed, file,
    project: { name: id, remote, agentProviders: ['claude'] as const },
    workers: { ownerOf: (_w: string) => undefined as string | undefined, authenticate: (_w: string, _t: string): WorkerInfo | undefined => undefined },
    close() { queue.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}
type TestFloor = ReturnType<typeof floor>;

/** A worker the queue hired for `task`, finished, looked at and left alone: spare, the next task takes its desk. */
const finishedWorker = (id: string): WorkerInfo => ({ id, deskId: SEATS[0].id, kind: 'agent', provider: 'claude', name: 'Spare', color: '#fff', status: 'done', acked: true, createdBy: 'Ann (queue)', createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [] }) as WorkerInfo;

/** The office as the handlers see it: who's an admin is asked each time, so it can change mid-test. */
function office(floors: TestFloor[], admins = new Set([ADA])) {
  const warned: string[] = [];
  const ctx = {
    floors: new Map(floors.map((f) => [f.id, f])),
    floorOf: (c: Client) => floors.find((f) => f.id === c.peer.floor),
    workerFloor: (wid: string) => floors.find((f) => wid.startsWith(f.id)),
    meOf: (account: string | undefined) => ({ admin: account ? admins.has(account) : true }),
    accounts: { any: true },
    warn: (_c: Client, text: string | undefined) => { if (text) warned.push(text); },
    toastFloor() {},
  } as unknown as Ctx;
  return { ctx, warned, admins };
}

const client = (account: string | undefined, on: string) => ({ accountId: account, peer: { name: account ?? 'guest', floor: on } }) as unknown as Client;
const statusOf = (f: TestFloor, id: string) => f.queue.state().tasks.find((t) => t.id === id)?.status;

test("a member can't retry another account's task: it stays finished, nobody is hired as its owner", (t) => {
  const a = floor('alpha', [saved('ann1', ANN)]);
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  queueHandlers['queue.retry'](ctx, client(BOB, 'alpha'), { t: 'queue.retry', taskId: 'ann1' });
  assert.match(warned[0], /only they or an admin/);
  assert.equal(statusOf(a, 'ann1'), 'done');
  assert.deepEqual(a.hiredAs, []);
  assert.equal(a.file().tasks[0].status, 'done');
});

test('its owner retries it, and it runs as them', (t) => {
  const a = floor('alpha', [saved('ann1', ANN)]);
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  queueHandlers['queue.retry'](ctx, client(ANN, 'alpha'), { t: 'queue.retry', taskId: 'ann1' });
  assert.deepEqual(warned, []);
  assert.equal(statusOf(a, 'ann1'), 'running');
  assert.deepEqual(a.hiredAs, [ANN]);
});

test("an admin retries anyone's task, and it still runs as whoever queued it", (t) => {
  const a = floor('alpha', [saved('ann1', ANN)]);
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  queueHandlers['queue.retry'](ctx, client(ADA, 'alpha'), { t: 'queue.retry', taskId: 'ann1' });
  assert.deepEqual(warned, []);
  assert.deepEqual(a.hiredAs, [ANN]);
  assert.equal(a.queue.state().tasks[0].owner, ANN);
});

test("the office's own task (no owner) is the admins': a member can't retry or move it", (t) => {
  const a = floor('alpha', [saved('ofc', undefined)]);
  const b = floor('beta', [], { limit: 0 });
  t.after(() => { a.close(); b.close(); });
  const { ctx, warned } = office([a, b]);
  queueHandlers['queue.retry'](ctx, client(BOB, 'alpha'), { t: 'queue.retry', taskId: 'ofc' });
  queueHandlers['queue.transfer'](ctx, client(BOB, 'alpha'), { t: 'queue.transfer', taskId: 'ofc', floor: 'beta' });
  assert.equal(warned.length, 2);
  for (const w of warned) assert.match(w, /only admins/);
  assert.equal(statusOf(a, 'ofc'), 'done');
  assert.equal(b.queue.state().tasks.length, 0);
});

test("a member can't move another account's task to another floor, where it would be seated as its owner", (t) => {
  const a = floor('alpha', [saved('ann1', ANN, 'queued')], { limit: 0 });
  const b = floor('beta', [], { limit: 0 });
  t.after(() => { a.close(); b.close(); });
  const { ctx, warned } = office([a, b]);
  queueHandlers['queue.transfer'](ctx, client(BOB, 'alpha'), { t: 'queue.transfer', taskId: 'ann1', floor: 'beta' });
  assert.match(warned[0], /only they or an admin/);
  assert.equal(statusOf(a, 'ann1'), 'queued');
  assert.equal(b.queue.state().tasks.length, 0);
  assert.equal(b.file().tasks.length, 0);
  assert.deepEqual(b.hiredAs, []);
});

test('its owner and an admin move it between floors, and it keeps running as its owner', (t) => {
  const a = floor('alpha', [saved('ann1', ANN), saved('ann2', ANN)]);
  const b = floor('beta', [], { limit: 0 });
  t.after(() => { a.close(); b.close(); });
  const { ctx, warned } = office([a, b]);
  queueHandlers['queue.transfer'](ctx, client(ANN, 'alpha'), { t: 'queue.transfer', taskId: 'ann1', floor: 'beta' });
  queueHandlers['queue.transfer'](ctx, client(ADA, 'alpha'), { t: 'queue.transfer', taskId: 'ann2', floor: 'beta' });
  assert.deepEqual(warned, []);
  assert.deepEqual(b.queue.state().tasks.map((x) => [x.id, x.owner]), [['ann1', ANN], ['ann2', ANN]]);
  // Back on the queue there, it hires as Ann, whoever moved it.
  b.queue.setLimit(3);
  queueHandlers['queue.retry'](ctx, client(ADA, 'beta'), { t: 'queue.retry', taskId: 'ann2' });
  assert.deepEqual(b.hiredAs, [ANN]);
});

test("a member can't take off, reorder or clear another account's tasks", (t) => {
  const a = floor('alpha', [saved('ann1', ANN, 'queued'), saved('bob1', BOB, 'queued'), saved('ann2', ANN), saved('bob2', BOB)], { limit: 0 });
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  const bob = client(BOB, 'alpha');
  queueHandlers['queue.remove'](ctx, bob, { t: 'queue.remove', taskId: 'ann1' });
  queueHandlers['queue.move'](ctx, bob, { t: 'queue.move', taskId: 'ann1', delta: 1 });
  assert.equal(warned.length, 2);
  assert.deepEqual(a.queue.state().tasks.map((x) => x.id), ['ann1', 'bob1', 'ann2', 'bob2']);
  // Clearing takes off only Bob's own finished task.
  queueHandlers['queue.clear'](ctx, bob);
  assert.deepEqual(a.queue.state().tasks.map((x) => x.id), ['ann1', 'bob1', 'ann2']);
  // His own he moves and takes off.
  queueHandlers['queue.move'](ctx, bob, { t: 'queue.move', taskId: 'bob1', delta: -1 });
  assert.deepEqual(a.queue.state().tasks.map((x) => x.id), ['bob1', 'ann1', 'ann2']);
  queueHandlers['queue.remove'](ctx, bob, { t: 'queue.remove', taskId: 'bob1' });
  assert.equal(warned.length, 2);
  assert.deepEqual(a.queue.state().tasks.map((x) => x.id), ['ann1', 'ann2']);
});

test('on Operations only an admin changes the queue, asked afresh: owning the task is not enough', (t) => {
  const ops = floor(OPERATIONS, [saved('ann1', ANN), saved('ann2', ANN)], { remote: undefined });
  t.after(() => ops.close());
  const { ctx, warned, admins } = office([ops], new Set([ADA, ANN]));
  // Ann queued them as an admin, and isn't one any more.
  admins.delete(ANN);
  const ann = client(ANN, OPERATIONS);
  queueHandlers['queue.retry'](ctx, ann, { t: 'queue.retry', taskId: 'ann1' });
  queueHandlers['queue.remove'](ctx, ann, { t: 'queue.remove', taskId: 'ann1' });
  queueHandlers['queue.clear'](ctx, ann);
  queueHandlers['queue.limit'](ctx, ann, { t: 'queue.limit', maxWorkers: 0 });
  assert.equal(warned.length, 3);
  for (const w of warned) assert.match(w, /Only admins change the Operations floor's queue/);
  assert.deepEqual(ops.queue.state().tasks.map((x) => x.status), ['done', 'done']);
  assert.equal(ops.queue.limit, 3);
  assert.deepEqual(ops.hiredAs, []);
  // An admin still does.
  queueHandlers['queue.retry'](ctx, client(ADA, OPERATIONS), { t: 'queue.retry', taskId: 'ann1' });
  assert.equal(warned.length, 3);
  assert.equal(statusOf(ops, 'ann1'), 'running');
});

/** Calls the board agents' office-queue as the queue agent `agent` on `f`, which runs as `owner`. */
async function asBoardAgent(ctx: Ctx, f: TestFloor, owner: string | undefined, method: string, query: string, body = '') {
  const agent = { id: `${f.id}-board`, name: 'Queue agent', deskId: 'station-queue' } as WorkerInfo;
  f.workers.authenticate = (wid, token) => (wid === agent.id && token === 'tok' ? agent : undefined);
  f.workers.ownerOf = (wid) => (wid === agent.id ? owner : undefined);
  const req = Object.assign(Readable.from([Buffer.from(body)]), { method, headers: { authorization: 'Bearer tok' } }) as unknown as http.IncomingMessage;
  let status = 0;
  let out = '';
  const res = { writeHead: (s: number) => { status = s; }, end: (s: string) => { out = s; } } as unknown as http.ServerResponse;
  await officeQueue(ctx, req, res, new URL(`http://office/office-queue?worker=${agent.id}${query}`));
  return { status, body: JSON.parse(out) as { error?: string } };
}

test("a member's board agent can't move or take off another account's task either", async (t) => {
  const a = floor('alpha', [saved('ann1', ANN, 'queued')], { limit: 0 });
  const b = floor('beta', [], { limit: 0 });
  t.after(() => { a.close(); b.close(); });
  const { ctx } = office([a, b]);
  const moved = await asBoardAgent(ctx, a, BOB, 'PATCH', '', JSON.stringify({ task: 'ann1', floor: 'beta' }));
  assert.equal(moved.status, 400);
  assert.match(moved.body.error!, /only they or an admin/);
  const removed = await asBoardAgent(ctx, a, BOB, 'DELETE', '&task=ann1');
  assert.match(removed.body.error!, /only they or an admin/);
  // A board agent that runs as the office is no admin once the office has accounts.
  const office_ = await asBoardAgent(ctx, a, undefined, 'PATCH', '', JSON.stringify({ task: 'ann1', floor: 'beta' }));
  assert.match(office_.body.error!, /only they or an admin/);
  assert.equal(statusOf(a, 'ann1'), 'queued');
  assert.equal(b.queue.state().tasks.length, 0);
  // Ann's own board agent moves it, and it's still Ann's.
  const mine = await asBoardAgent(ctx, a, ANN, 'PATCH', '', JSON.stringify({ task: 'ann1', floor: 'beta' }));
  assert.equal(mine.status, 200);
  assert.equal(b.queue.state().tasks[0].owner, ANN);
});

test("a refused retry or move recycles nobody's worker; the owner's own retry does", (t) => {
  const spare = finishedWorker('alpha-spare');
  const a = floor('alpha', [{ ...saved('old', ANN), workerId: spare.id }, saved('ann1', ANN), saved('ann2', ANN)], { here: [spare] });
  const bSpare = finishedWorker('beta-spare');
  const b = floor('beta', [{ ...saved('bold', ANN), workerId: bSpare.id }], { here: [bSpare] });
  t.after(() => { a.close(); b.close(); });
  const { ctx, warned } = office([a, b]);
  const bob = client(BOB, 'alpha');
  queueHandlers['queue.retry'](ctx, bob, { t: 'queue.retry', taskId: 'ann1' });
  queueHandlers['queue.transfer'](ctx, bob, { t: 'queue.transfer', taskId: 'ann2', floor: 'beta' });
  assert.equal(warned.length, 2);
  assert.deepEqual([a.killed, b.killed, a.hiredAs, b.hiredAs], [[], [], [], []]);
  // The same retry by Ann sends the spare worker home for it, and hires as her.
  queueHandlers['queue.retry'](ctx, client(ANN, 'alpha'), { t: 'queue.retry', taskId: 'ann1' });
  assert.deepEqual([a.killed, a.hiredAs], [[spare.id], [ANN]]);
});

// Handing an issue to a worker takes the issue's waiting task off the queue, so nobody else is seated
// for it. Only whoever may change that task takes it off: somebody else's stays, to run as them.

/** A waiting task for issue #`n`, queued by `owner`. */
const issueTask = (id: string, n: number, owner: string | undefined) => ({ ...saved(id, owner, 'queued'), issue: n });

/** `f` with what handing it an issue needs: who the forge assigns it as, and the claims made there. */
function withForge(f: TestFloor, actingAs: (account: string | undefined) => string | object = () => ({})) {
  const claimed: number[] = [];
  const closed: number[] = [];
  const floor = Object.assign(f, {
    def: { id: f.id, name: f.id },
    actingAs,
    github: {
      pulls: { items: [] },
      claim: async (n: number) => (claimed.push(n), undefined),
      close: async (_k: string, n: number) => (closed.push(n), undefined),
    },
  });
  return { floor: floor as unknown as Floor, claimed, closed };
}

test("a worker handed someone else's issue by hand leaves their waiting task on the queue", async (t) => {
  const a = floor('alpha', [issueTask('ann7', 7, ANN), issueTask('ofc8', 8, undefined)], { limit: 0 });
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  const { floor: f, claimed } = withForge(a);
  const { takeIssue } = gates(ctx);
  takeIssue(client(BOB, 'alpha'), f, 7);
  takeIssue(client(BOB, 'alpha'), f, 8);
  assert.deepEqual(a.queue.state().tasks.map((x) => [x.id, x.status, x.owner]), [['ann7', 'queued', ANN], ['ofc8', 'queued', undefined]]);
  assert.equal(a.file().tasks.length, 2);
  assert.match(warned[0], /Issue #7 stays on the queue: .*only they or an admin/);
  assert.match(warned[1], /Issue #8 stays on the queue: .*only admins/);
  // Bob's own worker still gets the issue assigned to him on the forge: that's his to do.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(claimed, [7, 8]);
});

test("someone else's waiting task survives a hand-off whose forge assignment fails too", (t) => {
  const a = floor('alpha', [issueTask('ann7', 7, ANN)], { limit: 0 });
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  const { floor: f, claimed } = withForge(a, () => 'no GitHub sign-in');
  gates(ctx).takeIssue(client(BOB, 'alpha'), f, 7);
  assert.equal(statusOf(a, 'ann7'), 'queued');
  assert.equal(warned.length, 2);
  assert.match(warned[1], /Couldn't assign issue #7/);
  assert.deepEqual(claimed, []);
});

test('its owner or an admin handing the issue to a worker takes its waiting task off', (t) => {
  const a = floor('alpha', [issueTask('ann7', 7, ANN), issueTask('ann9', 9, ANN), issueTask('ofc8', 8, undefined)], { limit: 0 });
  t.after(() => a.close());
  const { ctx, warned } = office([a]);
  const { floor: f } = withForge(a);
  const { takeIssue } = gates(ctx);
  takeIssue(client(ANN, 'alpha'), f, 7);
  takeIssue(client(ADA, 'alpha'), f, 9);
  takeIssue(client(ADA, 'alpha'), f, 8);
  assert.deepEqual(warned, []);
  assert.deepEqual(a.queue.state().tasks, []);
});

test('closing an issue on the forge takes its waiting task off, whoever queued it', async (t) => {
  const a = floor('alpha', [issueTask('ann7', 7, ANN)], { limit: 0 });
  t.after(() => a.close());
  const { ctx } = office([a]);
  const { closed } = withForge(a);
  Object.assign(ctx, { withGitHub: (_c: Client, go: (as: undefined) => void) => go(undefined), sendTo() {} });
  githubHandlers['gh.close'](ctx, client(BOB, 'alpha'), { t: 'gh.close', kind: 'issue', number: 7 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(closed, [7]);
  assert.deepEqual(a.queue.state().tasks, []);
});

/** Has the worker `hirer` on `f` (running as `owner`) hire another for issue #`n` through office-workers. */
async function hireFor(ctx: Ctx, f: TestFloor, owner: string | undefined, n: number) {
  const hirer = { id: `${f.id}-hirer`, name: 'Byte', kind: 'agent', deskId: SEATS[5].id, status: 'working', viewers: [] } as unknown as WorkerInfo;
  const { floor: withIt, claimed } = withForge(f);
  Object.assign(withIt, {
    plan: { wing: 0 },
    project: { ...f.project, branch: null },
    workers: {
      ...f.workers,
      hiring: undefined,
      officeDefault: { provider: 'claude' },
      authenticate: (wid: string, token: string) => (wid === hirer.id && token === 'tok' ? hirer : undefined),
      ownerOf: (wid: string) => (wid === hirer.id ? owner : undefined),
      list: () => [hirer],
      get: (wid: string) => (wid === hirer.id ? hirer : undefined),
      deskOccupied: (desk: string) => desk === hirer.deskId,
      fetchBase: async () => {},
      spawn: (desk: string) => ({ ...hirer, id: `${f.id}-new`, deskId: desk }),
    },
  });
  Object.assign(ctx, { maps: { plan: () => ({ desks: [] }) } });
  const body = JSON.stringify({ prompt: `Fix issue #${n}`, issue: n, role: 'backend' });
  const req = Object.assign(Readable.from([Buffer.from(body)]), { method: 'POST', headers: { authorization: 'Bearer tok' } }) as unknown as http.IncomingMessage;
  let status = 0;
  let out = '';
  const res = { writeHead: (s: number) => { status = s; }, end: (s: string) => { out = s; } } as unknown as http.ServerResponse;
  await officeWorkers(ctx, req, res, new URL(`http://office/office/workers?worker=${hirer.id}`));
  return { status, body: JSON.parse(out) as { ok?: boolean; note?: string; error?: string }, claimed };
}

test("a worker hiring for someone else's issue leaves their waiting task on the queue", async (t) => {
  const a = floor('alpha', [issueTask('ann7', 7, ANN)], { limit: 0 });
  t.after(() => a.close());
  const { ctx } = office([a]);
  const bobs = await hireFor(ctx, a, BOB, 7);
  assert.equal(bobs.status, 200, String(bobs.body.error));
  assert.match(bobs.body.note ?? '', /Issue #7 stays on the queue: .*only they or an admin/);
  // One running as the office is no admin once the office has accounts (this floor has no hiring rule, so it gets as far as the queue).
  const office_ = await hireFor(ctx, a, undefined, 7);
  assert.match(office_.body.note ?? '', /Issue #7 stays on the queue/);
  assert.deepEqual(a.queue.state().tasks.map((x) => [x.id, x.status, x.owner]), [['ann7', 'queued', ANN]]);
  // Ann's own worker hiring for it takes it off.
  const anns = await hireFor(ctx, a, ANN, 7);
  assert.equal(anns.status, 200, String(anns.body.error));
  assert.equal(anns.body.note, undefined);
  assert.deepEqual(a.queue.state().tasks, []);
});
