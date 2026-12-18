import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CARRIED_IDLE_MS, SETTLE_MS, TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import type { AgentEffort, AgentProvider, GhPull, WorkerInfo } from '../src/shared/protocol.js';

/** Lets anyone change any task: these tests are about the queue, not who may (see queue-auth.test.ts). */
const anyone = () => undefined;

function fixture(defaultProvider: AgentProvider = 'claude') {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-queue-'));
  const workers: WorkerInfo[] = [];
  let hired = 0;
  const manager: QueueWorkers = {
    defaultProvider,
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, worktree, kind, provider, model, effort) {
      const id = `worker-${hired++}`;
      const worker: WorkerInfo = {
        id, deskId, kind, provider, model, effort, prompt, name: 'Test',
        color: '#ffffff', status: 'working', acked: false, createdBy: by,
        createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [],
        worktree: worktree ? { path: `.agent-office/worktrees/${id}`, branch: `office/${id}`, base: 'abc' } : undefined,
      };
      workers.push(worker);
      return worker;
    },
    kill(id) {
      // Gone from the desks right away, the way the real one does it (before its worktree is dealt with).
      const i = workers.findIndex((w) => w.id === id);
      if (i >= 0) workers.splice(i, 1);
      return Promise.resolve({});
    },
  };
  const queues: TaskQueue[] = [];
  let emptied = 0;
  const open = (room?: () => number, worktrees = false) => {
    const queue = new TaskQueue(dir, manager, worktrees, {
      update() {}, toast() {}, claimIssue: async () => undefined,
      refreshGitHub() {}, hiringPaused: () => undefined, emptied: () => emptied++, room,
    });
    queues.push(queue);
    return queue;
  };
  return { dir, workers, open, emptied: () => emptied, close() { queues.forEach((q) => q.shutdown()); rmSync(dir, { recursive: true, force: true }); } };
}

test('queue seats the selected provider and preserves it through completion and retry', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'opencode'), undefined);
  assert.equal(f.workers[0].provider, 'opencode');
  f.workers[0].status = 'needs_input'; q.onWorker(f.workers[0]);
  assert.equal(q.state().tasks[0].status, 'running');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  assert.equal(q.state().tasks[0].outcome, 'done');
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].provider, 'opencode');
});

test('queued provider survives restart even when the configured default differs', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(); q.setLimit(0);
  q.add('Fix login', 'Tester', undefined, undefined, 'opencode'); q.shutdown();
  const restored = f.open(); restored.setLimit(1);
  assert.equal(f.workers[0].provider, 'opencode');
});

test('queued Pi model and thinking survive restart and retry', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(); q.setLimit(0);
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'pi', 'openai/gpt-4.1', 'high'), undefined);
  q.shutdown();
  const restored = f.open(); restored.setLimit(1);
  const first = f.workers[0];
  assert.deepEqual([first.provider, first.model, first.effort], ['pi', 'openai/gpt-4.1', 'high']);
  first.status = 'done'; restored.onWorker(first);
  const task = restored.state().tasks[0];
  assert.equal(restored.retry(task.id, anyone), undefined);
  assert.deepEqual([f.workers[1].provider, f.workers[1].model, f.workers[1].effort], ['pi', 'openai/gpt-4.1', 'high']);
});

test('queued Cursor model survives restart and retry', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(); q.setLimit(0);
  assert.match(q.add('Fix login', 'Tester', undefined, undefined, 'cursor', '--force') ?? '', /Invalid Cursor model/);
  assert.match(q.add('Fix login', 'Tester', undefined, undefined, 'cursor', 'gpt-5', 'high') ?? '', /effort/i);
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'cursor', 'claude-opus-4-8[effort=high]'), undefined);
  q.shutdown();
  const restored = f.open(); restored.setLimit(1);
  const first = f.workers[0];
  assert.deepEqual([first.provider, first.model, first.effort], ['cursor', 'claude-opus-4-8[effort=high]', undefined]);
  first.status = 'done'; restored.onWorker(first);
  const task = restored.state().tasks[0];
  assert.equal(restored.retry(task.id, anyone), undefined);
  assert.deepEqual([f.workers[1].provider, f.workers[1].model, f.workers[1].effort], ['cursor', 'claude-opus-4-8[effort=high]', undefined]);
});

test('new and legacy tasks without a provider use the configured agent', (t) => {
  const f = fixture('custom'); t.after(() => f.close());
  writeFileSync(path.join(f.dir, 'queue.json'), JSON.stringify({ maxWorkers: 0, tasks: [
    { id: 'legacy', title: 'Legacy', prompt: 'Legacy task', status: 'queued' },
  ] }));
  const q = f.open();
  q.add('New task', 'Tester'); q.setLimit(2);
  assert.deepEqual(f.workers.map((w) => w.provider), ['custom', 'custom']);
});

test('invalid or unavailable providers are rejected before a task is queued', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'bad' as AgentProvider) ?? '', /provider/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'custom') ?? '', /provider/i);
  assert.equal(q.state().tasks.length, 0);
});

test('queue preserves the selected OpenCode model through seating, retry, and restart', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'opencode', 'openai/gpt-5/nested'), undefined);
  assert.equal(f.workers[0].model, 'openai/gpt-5/nested');
  assert.equal(q.state().tasks[0].model, 'openai/gpt-5/nested');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].model, 'openai/gpt-5/nested');

  q.setLimit(0);
  q.add('Queued', 'Tester', undefined, undefined, 'opencode', 'anthropic/claude-sonnet-4');
  q.shutdown();
  const restored = f.open();
  restored.setLimit(2);
  assert.equal(f.workers[2].model, 'anthropic/claude-sonnet-4');
});

test('queue seats a DeepSeek Harness task with its opaque model and effort, through retry and restart', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  // DSH catalog ids are opaque, so a `vendor/model` shape is simply one of the ids it may accept.
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'dsh', 'deepseek-v4-pro', 'high'), undefined);
  assert.equal(f.workers[0].provider, 'dsh');
  assert.equal(f.workers[0].model, 'deepseek-v4-pro');
  assert.equal(f.workers[0].effort, 'high');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].model, 'deepseek-v4-pro');
  assert.equal(f.workers[1].effort, 'high');

  q.setLimit(0);
  q.add('Queued', 'Tester', undefined, undefined, 'dsh', 'some-vendor/model-2');
  q.shutdown();
  const restored = f.open();
  restored.setLimit(2);
  assert.equal(f.workers[2].provider, 'dsh');
  assert.equal(f.workers[2].model, 'some-vendor/model-2');
});

test('queue rejects models unless they are valid Claude aliases, OpenCode model ids, Grok/Muse model ids or DeepSeek Harness catalog ids', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'claude', 'openai/gpt-5') ?? '', /model/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'opencode', 'gpt-5') ?? '', /model|format|provider/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'opencode', 'openai/gpt 5') ?? '', /model|format|whitespace/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'grok', 'openai/gpt-5') ?? '', /model/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'muse', 'openai/gpt-5') ?? '', /model/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'dsh', 'broken\u0001id') ?? '', /model/i);
  assert.equal(q.state().tasks.length, 0);
});

test('queue preserves a Grok model and effort through seating, retry, and restart', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'grok', 'grok-4.6', 'high'), undefined);
  assert.equal(f.workers[0].model, 'grok-4.6');
  assert.equal(f.workers[0].effort, 'high');
  assert.equal(q.state().tasks[0].model, 'grok-4.6');
  assert.equal(q.state().tasks[0].effort, 'high');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].model, 'grok-4.6');
  assert.equal(f.workers[1].effort, 'high');

  q.setLimit(0);
  q.add('Queued', 'Tester', undefined, undefined, 'grok', 'grok-4.5', 'low');
  q.shutdown();
  const restored = f.open();
  restored.setLimit(2);
  assert.equal(f.workers[2].model, 'grok-4.5');
  assert.equal(f.workers[2].effort, 'low');
});

test('queue preserves a Muse model and effort through seating, retry, and restart', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'muse', 'muse-spark-1.3-contributor', 'high'), undefined);
  assert.equal(f.workers[0].model, 'muse-spark-1.3-contributor');
  assert.equal(f.workers[0].effort, 'high');
  assert.equal(q.state().tasks[0].model, 'muse-spark-1.3-contributor');
  assert.equal(q.state().tasks[0].effort, 'high');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].model, 'muse-spark-1.3-contributor');
  assert.equal(f.workers[1].effort, 'high');

  q.setLimit(0);
  q.add('Queued', 'Tester', undefined, undefined, 'muse', 'muse-spark-1.3-contributor', 'low');
  q.shutdown();
  const restored = f.open();
  restored.setLimit(2);
  assert.equal(f.workers[2].model, 'muse-spark-1.3-contributor');
  assert.equal(f.workers[2].effort, 'low');
});

test('queue rejects a reasoning effort nobody knows, whichever provider the task is for', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'opencode', undefined, 'overdrive' as AgentEffort) ?? '', /Invalid effort/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'codex', undefined, 'overdrive' as AgentEffort) ?? '', /Invalid effort/i);
  assert.match(q.add('Task', 'Tester', undefined, undefined, 'claude', undefined, 'overdrive' as AgentEffort) ?? '', /effort/i);
  assert.equal(q.state().tasks.length, 0);
});

test('queue preserves a Claude model and effort through seating, retry, and restart', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  assert.equal(q.add('Fix login', 'Tester', undefined, undefined, 'claude', 'haiku', 'low'), undefined);
  assert.equal(f.workers[0].model, 'haiku');
  assert.equal(f.workers[0].effort, 'low');
  assert.equal(q.state().tasks[0].model, 'haiku');
  assert.equal(q.state().tasks[0].effort, 'low');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(f.workers[1].model, 'haiku');
  assert.equal(f.workers[1].effort, 'low');

  q.setLimit(0);
  q.add('Queued', 'Tester', undefined, undefined, 'claude', 'opus', 'max');
  q.shutdown();
  const restored = f.open();
  restored.setLimit(2);
  assert.equal(f.workers[2].model, 'opus');
  assert.equal(f.workers[2].effort, 'max');
});

test('queue takes Fable and restores it from queue.json', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  q.setLimit(0);
  assert.equal(q.add('Big task', 'Tester', undefined, undefined, 'claude', 'fable', 'xhigh'), undefined);
  q.shutdown();
  const saved = JSON.parse(readFileSync(path.join(f.dir, 'queue.json'), 'utf8'));
  assert.equal(saved.tasks[0].model, 'fable');
  const restored = f.open();
  assert.equal(restored.state().tasks[0].model, 'fable');
  restored.setLimit(1);
  assert.equal(f.workers[0].model, 'fable');
  assert.equal(f.workers[0].effort, 'xhigh');
});

test('the queue says it emptied once, when its last task gets done', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  q.add('First', 'Tester'); q.add('Second', 'Tester');
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  assert.equal(f.emptied(), 0, 'the second task is still running');
  f.workers[1].status = 'done'; q.onWorker(f.workers[1]);
  assert.equal(f.emptied(), 1);
  q.onWorker({ ...f.workers[1], status: 'idle' }); q.onWorker(f.workers[1]);
  assert.equal(f.emptied(), 1, 'finished tasks never empty it again');
});

test('the queue does not celebrate a task that stopped short, or one taken off it', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  q.add('Crashes', 'Tester');
  f.workers[0].status = 'exited'; q.onWorker(f.workers[0]);
  assert.equal(q.state().tasks[0].outcome, 'exited');
  q.setLimit(0);
  q.add('Never starts', 'Tester');
  q.remove(q.state().tasks[1].id, anyone);
  assert.equal(f.emptied(), 0);
});

test('a board agent at work does not hold one of the queue\'s slots', (t) => {
  const f = fixture(); t.after(() => f.close());
  f.workers.push({
    id: 'issues-agent', deskId: 'station-issues', kind: 'agent', provider: 'claude', name: 'Issues agent',
    color: '#ef476f', status: 'working', acked: true, createdBy: 'Ada', createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [],
  });
  const q = f.open(); q.setLimit(1);
  q.add('Fix login', 'Tester');
  assert.equal(q.state().tasks[0].status, 'running');
  // Its seat is a desk, never the kiosk.
  assert.match(f.workers[1].deskId, /^desk-/);
});

test('workers hired by hand, or left at their prompt after a restart, do not hold the queue\'s slots', (t) => {
  const f = fixture(); t.after(() => f.close());
  // A room full of workers from before the restart, back at their prompts, and a couple at work.
  for (let i = 1; i <= 6; i++) {
    f.workers.push({
      id: `resumed-${i}`, deskId: `desk-${i}`, kind: 'agent', provider: 'claude', name: `Resumed ${i}`,
      color: '#ffffff', status: i <= 4 ? 'idle' : 'working', acked: true, createdBy: 'Ada', createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [],
    });
  }
  const q = f.open(); q.setLimit(2);
  q.add('First', 'Tester'); q.add('Second', 'Tester'); q.add('Third', 'Tester');
  // Only the queue's own tasks count against its limit.
  assert.deepEqual(q.state().tasks.map((t) => t.status), ['running', 'running', 'queued']);
  assert.deepEqual(f.workers.slice(6).map((w) => w.deskId), ['desk-7', 'desk-8']);
  // One of its tasks finishes: the third takes the slot, whatever the other workers are up to.
  f.workers[6].status = 'done'; q.onWorker(f.workers[6]);
  assert.deepEqual(q.state().tasks.map((t) => t.status), ['done', 'running', 'running']);
});

test('an office at its worker limit holds the queue, and a finished queue worker makes room', (t) => {
  const f = fixture(); t.after(() => f.close());
  let limit = 1;
  const q = f.open(() => limit - f.workers.length);
  q.add('First', 'Tester'); q.add('Second', 'Tester');
  assert.deepEqual(q.state().tasks.map((t) => t.status), ['running', 'queued']);
  assert.equal(f.workers.length, 1);
  // The first finishes: its worker goes home to make room, and the second task gets the seat.
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  assert.deepEqual(q.state().tasks.map((t) => t.status), ['done', 'running']);
  assert.deepEqual(f.workers.map((w) => w.id), ['worker-1']);
  // The limit lowered past who's there: nobody is sent home and nothing fails, the queue just waits.
  q.add('Third', 'Tester');
  limit = 0;
  f.workers[0].status = 'done'; q.onWorker(f.workers[0]);
  assert.deepEqual(q.state().tasks.map((t) => [t.status, t.outcome]), [['done', 'done'], ['done', 'done'], ['queued', undefined]]);
  assert.equal(f.workers.length, 1);
  // Room again: it carries on.
  limit = 2; q.pump();
  assert.equal(q.state().tasks[2].status, 'running');
});

test('a worktree task waits for the fetch of what its worktree starts from, then sits down', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-queue-'));
  const workers: WorkerInfo[] = [];
  let fetches = 0;
  let fetched: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let fresh = false;
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, worktree, kind, provider) {
      assert.equal(worktree, true);
      assert.ok(fresh, 'seated before its base was fetched');
      const worker: WorkerInfo = {
        id: `worker-${workers.length}`, deskId, kind, provider, prompt, name: 'Test', color: '#ffffff', status: 'working',
        acked: false, createdBy: by, createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [],
      };
      workers.push(worker);
      return worker;
    },
    kill: () => Promise.resolve({}),
    fetchBase() {
      if (fresh) return undefined;
      if (!inFlight) fetches++;
      inFlight ??= new Promise<void>((resolve) => (fetched = () => { fresh = true; resolve(); }));
      return inFlight;
    },
  };
  const q = new TaskQueue(dir, manager, true, {
    update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {},
  });
  t.after(() => { q.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  q.add('Fix login', 'Tester');
  q.add('Fix logout', 'Tester');
  assert.equal(workers.length, 0);
  assert.equal(q.state().tasks[0].status, 'queued');
  q.pump();
  assert.equal(workers.length, 0);
  fetched!();
  await new Promise((r) => setImmediate(r));
  // One fetch for the pair of them.
  assert.equal(workers.length, 2);
  assert.deepEqual(q.state().tasks.map((x) => x.status), ['running', 'running']);
  assert.equal(fetches, 1);
});

test("a queue that has nowhere to seat anyone doesn't fetch", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-queue-'));
  let fetches = 0;
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => [],
    deskOccupied: () => false,
    spawn: () => 'unreachable',
    kill: () => Promise.resolve({}),
    fetchBase() {
      fetches++;
      return new Promise<void>(() => {});
    },
  };
  const q = new TaskQueue(dir, manager, true, {
    update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {}, room: () => 0,
  });
  t.after(() => { q.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  q.add('Fix login', 'Tester');
  assert.equal(fetches, 0);
});

test("a queue worker that switches to a branch of its own takes its task's branch along, so the PR from there is linked", (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(undefined, true);
  assert.equal(q.add('Fix login', 'Tester'), undefined);
  const w = f.workers[0];
  assert.equal(q.state().tasks[0].branch, 'office/worker-0');
  w.status = 'done';
  q.onWorker(w);
  assert.equal(q.state().tasks[0].outcome, 'done');
  // The office noticed it had run `git checkout -b fix-login` (see Workers.syncBranch).
  w.worktree = { ...w.worktree!, branch: 'fix-login', made: 'office/worker-0' };
  q.onWorker(w);
  assert.equal(q.state().tasks[0].branch, 'fix-login');
  q.onPulls([{
    number: 242, title: 'Fix login', state: 'OPEN', isDraft: false, url: 'https://github.com/o/r/pull/242', author: '', labels: [], reviewDecision: '',
    headRefName: 'fix-login', baseRefName: 'main', createdAt: new Date().toISOString(), updatedAt: '', additions: 0, deletions: 0, checks: 'none', body: '', closes: [],
  }]);
  assert.equal(q.state().tasks[0].pr?.number, 242);
});

/** The pull request a queue worker opened from its worktree branch, as GitHub lists it. */
function pullFrom(w: WorkerInfo, number: number, state: GhPull['state']): GhPull {
  return { number, title: 'Fix', url: `https://example.test/pull/${number}`, state, isDraft: false, headRefName: w.worktree!.branch, closes: [], createdAt: new Date().toISOString() } as unknown as GhPull;
}

test('the next task takes the desk of a finished worker whose PR merged and that someone has looked at, instead of a new desk', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(undefined, true);
  q.add('One', 'Tester');
  const first = f.workers[0];
  first.status = 'done'; q.onWorker(first);
  q.onPulls([pullFrom(first, 7, 'OPEN')]);

  // Its PR is still open: it may be needed for the review, so the next task gets a desk of its own.
  first.acked = true;
  q.add('Two', 'Tester');
  assert.equal(f.workers.length, 2);
  const second = f.workers[1];
  assert.notEqual(second.deskId, first.deskId);
  second.status = 'done'; q.onWorker(second);
  q.onPulls([pullFrom(first, 7, 'MERGED'), pullFrom(second, 8, 'MERGED')]);

  // Both merged, but nobody has looked at the second yet: the first one's desk is the one reused.
  q.add('Three', 'Tester');
  assert.deepEqual(f.workers.map((w) => w.id), ['worker-1', 'worker-2']);
  assert.equal(f.workers[1].deskId, first.deskId);

  // Looked at, but its terminal is open: it stays.
  second.acked = true; second.viewers = ['Tester'];
  q.add('Four', 'Tester');
  assert.equal(f.workers.length, 3);
  assert.ok(f.workers.includes(second));
});

test('a worker left idle after a restart, its PR merged, is reused too', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(undefined, true);
  q.add('One', 'Tester');
  const first = f.workers[0];
  first.status = 'done'; q.onWorker(first);
  q.onPulls([pullFrom(first, 7, 'MERGED')]);
  first.status = 'idle'; first.acked = true; q.onWorker(first);
  q.add('Two', 'Tester');
  assert.deepEqual(f.workers.map((w) => [w.id, w.deskId]), [['worker-1', first.deskId]]);
});

test('a finished worker with no PR is reused once it has been looked at and has had time to open one', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = fixture(); t.after(() => f.close());
  const q = f.open();
  q.add('One', 'Tester');
  const first = f.workers[0];
  first.status = 'done'; first.acked = true; q.onWorker(first);
  q.add('Two', 'Tester');
  assert.equal(f.workers.length, 2, 'just finished: its PR may not be listed yet');
  f.workers[1].status = 'done'; q.onWorker(f.workers[1]);
  t.mock.timers.tick(SETTLE_MS);
  q.add('Three', 'Tester');
  assert.deepEqual(f.workers.map((w) => w.id), ['worker-1', 'worker-2']);
  assert.equal(f.workers[1].deskId, first.deskId);
});

test('a task waiting on the limit of workers at once is not held up, and a merge seats nobody new by itself', (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(undefined, true); q.setLimit(1);
  q.add('One', 'Tester'); q.add('Two', 'Tester');
  const first = f.workers[0];
  first.status = 'done'; first.acked = true; q.onWorker(first);
  // The second task had a free slot and a free desk, and the first worker's PR wasn't merged yet.
  assert.equal(f.workers.length, 2);
  q.onPulls([pullFrom(first, 7, 'MERGED')]);
  assert.equal(f.workers.length, 2, 'nothing is queued: the merged worker stays until a task wants its desk');
});

test('a task whose worker outlives a restart is still running, and nobody else is hired for it', async (t) => {
  const f = fixture(); t.after(() => f.close());
  const q = f.open(); q.setLimit(1);
  q.add('First', 'Tester'); q.add('Second', 'Tester');
  q.shutdown();
  // The office comes back: until its workers do, they all read as asleep.
  f.workers[0].status = 'offline';
  let back!: () => void;
  const restored = f.open();
  restored.hold(new Promise<void>((resolve) => { back = resolve; }));
  restored.pump();
  assert.deepEqual(restored.state().tasks.map((x) => x.status), ['running', 'queued']);
  // Its terminal was still going: the task carries on and keeps its slot.
  f.workers[0].status = 'working';
  back(); await new Promise((r) => setImmediate(r));
  assert.deepEqual(restored.state().tasks.map((x) => x.status), ['running', 'queued']);
  assert.equal(f.workers.length, 1);
  // It finishes like any other, and the next task is seated.
  f.workers[0].status = 'done'; restored.onWorker(f.workers[0]);
  assert.deepEqual(restored.state().tasks.map((x) => [x.status, x.outcome]), [['done', 'done'], ['running', undefined]]);
});

test('a task carried over a restart stops when its worker is gone, asleep, or left at its prompt', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = fixture(); t.after(() => f.close());
  const q = f.open(); q.setLimit(4);
  q.add('Gone', 'Tester'); q.add('Asleep', 'Tester'); q.add('At its prompt', 'Tester'); q.add('Waking', 'Tester');
  q.shutdown();
  f.workers.shift();
  const [asleep, prompt, waking] = f.workers;
  for (const w of f.workers) w.status = 'offline';
  const restored = f.open();
  restored.hold(Promise.resolve());
  restored.setLimit(0);
  asleep.status = 'offline'; prompt.status = 'idle'; waking.status = 'starting';
  await new Promise((r) => setImmediate(r));
  const stand = () => restored.state().tasks.map((x) => [x.status, x.error]);
  const restarted = 'The office restarted while it was running';
  assert.deepEqual(stand(), [['done', restarted], ['done', restarted], ['running', undefined], ['running', undefined]]);
  // On its way to its turn, a worker waking up passes through its prompt: that's not stopping.
  waking.status = 'idle'; restored.onWorker(waking);
  waking.status = 'working'; restored.onWorker(waking);
  t.mock.timers.tick(CARRIED_IDLE_MS);
  restored.pump();
  assert.deepEqual(stand(), [['done', restarted], ['done', restarted], ['done', restarted], ['running', undefined]]);
  // From then on it's a task like any other: back at its prompt mid-task doesn't end it.
  waking.status = 'idle'; restored.onWorker(waking);
  t.mock.timers.tick(CARRIED_IDLE_MS * 2);
  restored.pump();
  assert.equal(restored.state().tasks[3].status, 'running');
});
