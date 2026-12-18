import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import { findFloor, moveQueueTask, otherFloors, transferTask, transferred, type TransferFloor } from '../src/server/queue-transfer.js';
import type { AgentProvider, QueueTask, WorkerInfo } from '../src/shared/protocol.js';

/** Lets anyone change any task: these tests are about the queue, not who may (see queue-auth.test.ts). */
const anyone = () => undefined;

/** A floor with a real TaskQueue on its own folder, whose workers never get going unless `room`. */
function floor(id: string, remote: string | undefined, opts: { providers?: AgentProvider[]; maxWorkers?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), `office-transfer-${id}-`));
  const workers: WorkerInfo[] = [];
  let hired = 0;
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, worktree, kind, provider, model, effort) {
      const w: WorkerInfo = {
        id: `${id}-worker-${hired++}`, deskId, kind, provider, model, effort, prompt, name: 'Test',
        color: '#ffffff', status: 'working', acked: false, createdBy: by,
        createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [],
        worktree: worktree ? { path: `wt/${id}`, branch: `office/${id}-${hired}`, base: 'abc' } : undefined,
      };
      workers.push(w);
      return w;
    },
    kill(wid) {
      const i = workers.findIndex((w) => w.id === wid);
      if (i >= 0) workers.splice(i, 1);
      return Promise.resolve({});
    },
  };
  const queue = new TaskQueue(dir, manager, true, {
    update() {}, toast() {}, claimIssue: async () => undefined,
    refreshGitHub() {}, hiringPaused: () => undefined, emptied() {},
  });
  queue.setLimit(opts.maxWorkers ?? 0);
  const f: TransferFloor & { queue: TaskQueue; workers: WorkerInfo[]; dir: string; close(): void } = {
    id, queue, workers, dir,
    project: { name: id, remote, agentProviders: opts.providers ?? ['claude', 'opencode'] },
    close() { queue.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
  return f;
}

const GH_A = 'git@github.com:acme/alpha.git';
const GH_B = 'https://github.com/acme/beta.git';

test('a waiting task moves to the other floor as it was queued, and is saved there', (t) => {
  const a = floor('alpha', GH_A); const b = floor('beta', GH_B);
  t.after(() => { a.close(); b.close(); });
  assert.equal(a.queue.add('Fix the beta login', 'Ann', 'Beta login', undefined, 'opencode', undefined, undefined, 'acct-1', 'backend'), undefined);
  const id = a.queue.state().tasks[0].id;
  const r = transferTask(a, b, id, anyone);
  assert.equal(typeof r, 'object');
  assert.equal(a.queue.state().tasks.length, 0);
  const [moved] = b.queue.state().tasks;
  assert.deepEqual(
    { id: moved.id, title: moved.title, prompt: moved.prompt, provider: moved.provider, owner: moved.owner, role: moved.role, status: moved.status, addedBy: moved.addedBy },
    { id, title: 'Beta login', prompt: 'Fix the beta login', provider: 'opencode', owner: 'acct-1', role: 'backend', status: 'queued', addedBy: 'Ann' },
  );
  // Both floors' files say so, so a restart doesn't bring it back where it was.
  assert.equal(JSON.parse(readFileSync(path.join(a.dir, 'queue.json'), 'utf8')).tasks.length, 0);
  assert.equal(JSON.parse(readFileSync(path.join(b.dir, 'queue.json'), 'utf8')).tasks[0].id, id);
});

test('a moved task is seated on its new floor, not the old one', (t) => {
  const a = floor('alpha', GH_A); const b = floor('beta', GH_B, { maxWorkers: 1 });
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Do beta things', 'Ann', undefined, undefined, 'claude', undefined, undefined, undefined, 'general');
  transferTask(a, b, a.queue.state().tasks[0].id, anyone);
  assert.equal(a.workers.length, 0);
  assert.equal(b.workers.length, 1);
  assert.equal(b.queue.state().tasks[0].status, 'running');
});

test('a finished task keeps its record, but not its worker or branch, which stay behind', (t) => {
  const a = floor('alpha', GH_A, { maxWorkers: 1 }); const b = floor('beta', GH_B);
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Fix it', 'Ann', undefined, 7, 'claude', undefined, undefined, undefined, 'general');
  const w = a.workers[0];
  w.status = 'needs_input'; a.queue.onWorker(w);
  w.status = 'done'; a.queue.onWorker(w);
  a.queue.onPulls([{ number: 12, url: 'https://github.com/acme/alpha/pull/12', title: 'Fix', state: 'OPEN', isDraft: false, headRefName: w.worktree!.branch, closes: [7], createdAt: new Date().toISOString() } as never]);
  const done = a.queue.state().tasks[0];
  assert.equal(done.status, 'done');
  assert.equal(done.pr?.number, 12);
  const r = transferTask(a, b, done.id, anyone);
  assert.equal(typeof r, 'object');
  const [moved] = b.queue.state().tasks;
  assert.equal(moved.status, 'done');
  assert.equal(moved.outcome, 'done');
  assert.equal(moved.pr?.number, 12);
  assert.equal(moved.workerName, done.workerName);
  assert.equal(moved.workerId, undefined);
  assert.equal(moved.branch, undefined);
  // Another project: its issue #7 is a different issue.
  assert.equal(moved.issue, undefined);
  assert.equal(a.queue.state().tasks.length, 0);
  // It can be requeued from there, and is seated on that floor.
  b.queue.setLimit(1);
  assert.equal(b.queue.retry(moved.id, anyone), undefined);
  assert.equal(b.workers.length, 1);
});

test('the issue goes with the task between floors of the same project', () => {
  const t: QueueTask = { id: 'x', title: '#3 Bug', prompt: 'p', addedBy: 'A', addedAt: 1, status: 'queued', issue: 3, workerId: 'w', branch: 'b' };
  assert.equal(transferred(t, true).issue, 3);
  assert.equal(transferred(t, false).issue, undefined);
  assert.equal(transferred(t, true).workerId, undefined);
  const a = floor('alpha', GH_A); const b = floor('alpha-dev', 'https://github.com/acme/alpha');
  try {
    a.queue.add('Fix #3', 'Ann', undefined, 3, 'claude', undefined, undefined, undefined, 'general');
    transferTask(a, b, a.queue.state().tasks[0].id, anyone);
    assert.equal(b.queue.state().tasks[0].issue, 3);
  } finally { a.close(); b.close(); }
});

test('what a transfer refuses leaves the task where it was', (t) => {
  const a = floor('alpha', GH_A, { maxWorkers: 1 }); const b = floor('beta', GH_B, { providers: ['claude'] });
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Running one', 'Ann', undefined, undefined, 'claude', undefined, undefined, undefined, 'general');
  a.queue.setLimit(0);
  a.queue.add('Opencode one', 'Ann', undefined, undefined, 'opencode', undefined, undefined, undefined, 'general');
  const [running, oc] = a.queue.state().tasks;
  assert.equal(running.status, 'running');
  assert.match(transferTask(a, b, running.id, anyone) as string, /stop it first/);
  assert.match(transferTask(a, b, oc.id, anyone) as string, /doesn't run opencode/);
  assert.equal(transferTask(a, b, 'nope', anyone), 'No such task');
  assert.match(transferTask(a, a, oc.id, anyone) as string, /already on this floor/);
  assert.equal(a.queue.state().tasks.length, 2);
  assert.equal(b.queue.state().tasks.length, 0);
});

test('the other floor refuses an issue it already has waiting', (t) => {
  const a = floor('alpha', GH_A); const b = floor('alpha-dev', GH_A);
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Fix #5', 'Ann', undefined, 5, 'claude', undefined, undefined, undefined, 'general');
  b.queue.add('Fix #5 too', 'Bo', undefined, 5, 'claude', undefined, undefined, undefined, 'general');
  assert.match(transferTask(a, b, a.queue.state().tasks[0].id, anyone) as string, /Issue #5 is already on the queue/);
  assert.equal(a.queue.state().tasks.length, 1);
});

test('a task still being matched to a job is matched on its new floor', async (t) => {
  const a = floor('alpha', GH_A); const b = floor('beta', GH_B);
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Write the docs for the API', 'Ann', undefined, undefined, 'claude');
  // No model to ask in the fixture, so the job is worked out from the words straight away: put it back to matching.
  const task = { ...a.queue.state().tasks[0], matching: true as const, role: undefined };
  assert.equal(b.queue.adopt(task), undefined);
  const [moved] = b.queue.state().tasks;
  assert.equal(moved.matching, undefined);
  assert.equal(moved.status, 'queued');
});

test('a floor is found by its id, its name or its repository, and a wrong name lists the floors', (t) => {
  const a = floor('f1', GH_A); const b = floor('f2', GH_B); const c = floor('f3', 'git@gitlab.example.com:team/gamma.git');
  t.after(() => { a.close(); b.close(); c.close(); });
  const all = [a, b, c];
  assert.equal(findFloor(all, 'f2'), b);
  assert.equal(findFloor(all, 'F2'), b);
  assert.equal(findFloor(all, 'nope'), 'No floor goes by nope. The floors: f1 (f1), f2 (f2), f3 (f3)');
  assert.equal(findFloor(all, 'acme/beta'), b);
  assert.equal(findFloor(all, 'https://github.com/Acme/Beta'), b);
  assert.equal(findFloor(all, 'gitlab.example.com/team/gamma'), c);
  assert.equal(findFloor(all, ' '), 'Say which floor');
  const twin = floor('f4', GH_B);
  t.after(() => twin.close());
  assert.match(findFloor([...all, twin], 'acme/beta') as string, /More than one floor goes by acme\/beta: give its id, one of f2, f4/);
  assert.deepEqual(otherFloors(all, a), [{ id: 'f2', name: 'f2', repo: 'acme/beta' }, { id: 'f3', name: 'f3', repo: 'gitlab.example.com/team/gamma' }]);
});

test('moving a task tells both floors who moved what where', (t) => {
  const a = floor('alpha', GH_A); const b = floor('beta', GH_B);
  t.after(() => { a.close(); b.close(); });
  a.queue.add('Beta work', 'Ann', 'Beta work', undefined, 'claude', undefined, undefined, undefined, 'general');
  const toasts: [string, string][] = [];
  const office = { toastFloor: (f: TransferFloor, text: string) => void toasts.push([f.id, text]) };
  const r = moveQueueTask(office, a, b, a.queue.state().tasks[0].id, 'The Queue agent', anyone);
  assert.equal(typeof r, 'object');
  assert.deepEqual(toasts, [
    ['alpha', '📋 The Queue agent moved “Beta work” to the beta floor'],
    ['beta', '📋 The Queue agent moved “Beta work” here from the alpha floor'],
  ]);
  assert.equal(moveQueueTask(office, a, b, 'gone', 'Ann', anyone), 'No such task');
  assert.equal(toasts.length, 2);
});
