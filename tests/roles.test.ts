import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs as queueArgs, buildRequest as queueRequest, ROLES as QUEUE_ROLES } from '../bin/office-queue.js';
import { parseArgs as workerArgs, formatWorker, ROLES, TOOLS, UsageError } from '../bin/office-workers.js';
import { landedWork } from '../src/server/leave-on-merge.js';
import { hiredRole, readHireRequest, workerRow } from '../src/server/office-workers.js';
import { idleWorkerFor, type ReuseView } from '../src/server/queue-reuse.js';
import { RoleMatcher, parseMatch } from '../src/server/role-match.js';
import { TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import { briefed, roleBrief } from '../src/server/roles.js';
import { PROMPTS, PROMPT_GROUPS } from '../src/shared/prompts.js';
import type { GhPull, QueueTask, WorkerInfo } from '../src/shared/protocol.js';
import { ROLE_CHOICES, ROLE_META, ROLE_WAIT, TASK_ROLES, WORKER_ROLES, isWorkerRole, roleFor, roleList } from '../src/shared/roles.js';

/** Lets anyone change any task: these tests are about the queue, not who may (see queue-auth.test.ts). */
const anyone = () => undefined;

test("without the model, a task's own words say which job it calls for", () => {
  assert.equal(roleFor('Make the settings modal responsive and fix the button styling'), 'frontend');
  assert.equal(roleFor('Add an API endpoint that returns the user schema from the database'), 'backend');
  assert.equal(roleFor('The login tests are flaky: reproduce it and raise coverage'), 'qa');
  assert.equal(roleFor('Fix the Docker build in the CI pipeline and the deploy script'), 'devops');
  assert.equal(roleFor('Fix the typos in the README and write a getting-started guide'), 'docs');
  // Matching is by whole words, in any case.
  assert.equal(roleFor('REWRITE THE CSS'), 'frontend');
  assert.equal(roleFor('Tidy up the capital city list'), undefined, '"capital" is not "api"');
});

test('by its words alone, a task no job stands out for goes to a generalist, and never to a project manager', () => {
  assert.equal(roleFor(''), undefined);
  assert.equal(roleFor('Rename foo to bar'), undefined);
  // One word for each of two jobs: neither stands out.
  assert.equal(roleFor('Update the README for the new deploy'), undefined);
  assert.equal(roleFor('Plan the project, manage it and break the work into chunks'), undefined);
  assert.equal(ROLE_META.pm.calls, undefined);
});

/** The CLI's JSON envelope around an answer. */
const says = (role: string) => JSON.stringify({ structured_output: { role } });

test('the model picks the job for a task, a project manager included', async () => {
  const asked: string[] = [];
  const matcher = (answer: string | null) => new RoleMatcher('claude', {}, () => 'Pick a job.', async (_bin, _env, system, input) => (asked.push(`${system}|${input}`), answer));
  assert.deepEqual(await matcher(says('pm')).match('Build the billing system: API, UI, tests and docs'), { role: 'pm', by: 'model' });
  assert.equal(asked[0], 'Pick a job.|Build the billing system: API, UI, tests and docs');
  // The model outranks the words: "CSS" alone would have said frontend.
  assert.deepEqual(await matcher(says('qa')).match('Rewrite the CSS'), { role: 'qa', by: 'model' });
  assert.deepEqual(await matcher(says('general')).match('Rewrite the CSS'), { role: undefined, by: 'model' });
});

test("when the model can't be asked or talks nonsense, the task's words decide", async () => {
  const failing = (answer: string | null | Error) => new RoleMatcher('claude', {}, () => '', async () => { if (answer instanceof Error) throw answer; return answer; });
  for (const answer of [null, 'not json', says('ceo'), JSON.stringify({ is_error: true, structured_output: { role: 'pm' } }), new Error('boom')]) {
    assert.deepEqual(await failing(answer).match('Rewrite the CSS'), { role: 'frontend', by: 'words' });
  }
  let calls = 0;
  const none = new RoleMatcher(null, {}, () => '', async () => (calls++, says('pm')));
  assert.deepEqual(await none.match('Rewrite the CSS'), { role: 'frontend', by: 'words' });
  // Nothing to read: nobody is asked.
  assert.deepEqual(await new RoleMatcher('claude', {}, () => '', async () => (calls++, says('pm'))).match('  '), { by: 'words' });
  assert.equal(calls, 0);
  assert.equal(parseMatch(JSON.stringify({ result: '```json\n{"role":"Docs"}\n```' })), 'docs');
  assert.equal(isWorkerRole('general'), false);
});

test('every job has a brief the office can rewrite, and the commands know the same jobs', () => {
  assert.match(PROMPTS['queue.match'].text, /\{\{roles\}\}/);
  assert.match(PROMPTS['queue.match'].text, /- pm: Project manager/);
  for (const role of WORKER_ROLES) {
    const def = PROMPTS[`role.${role}`];
    assert.equal(def.group, 'roles');
    assert.ok(PROMPT_GROUPS[def.group]);
    assert.match(def.text, new RegExp(ROLE_META[role].label, 'i'));
  }
  assert.deepEqual(ROLES, [...ROLE_CHOICES]);
  assert.deepEqual(QUEUE_ROLES, [...ROLE_CHOICES]);
  const hire = TOOLS.find((t) => t.name === 'hire_worker') as { inputSchema: { properties: { role: { enum: string[] } } } };
  assert.deepEqual(hire.inputSchema.properties.role.enum, [...ROLE_CHOICES]);
});

test("a project manager is told the jobs it can hire for, and how", () => {
  const brief = roleBrief('pm');
  assert.doesNotMatch(brief, /\{\{/);
  assert.match(brief, /office-workers hire --role <job>/);
  for (const role of TASK_ROLES.filter((r) => r !== 'pm')) assert.ok(brief.includes(`- ${role}: ${ROLE_META[role].label}`), role);
  assert.ok(!roleList().includes('- pm:'), 'a project manager does not hire project managers');
});

test("a worker's first message has its job's brief ahead of its task", () => {
  const task = 'Fix the header';
  assert.equal(briefed({ kind: 'agent', prompt: task }), task);
  const first = briefed({ kind: 'agent', role: 'frontend', prompt: task })!;
  assert.ok(first.startsWith(roleBrief('frontend')));
  assert.ok(first.endsWith(`\n\n${task}`));
  // Hired with no task yet: the brief alone, and it waits.
  assert.ok(briefed({ kind: 'agent', role: 'qa' })!.endsWith(ROLE_WAIT));
  assert.equal(briefed({ kind: 'agent' }), undefined);
  // A later first message (woken with no session to carry on) is briefed the same way.
  assert.ok(briefed({ kind: 'agent', role: 'qa', prompt: task }, undefined, 'Now the footer')!.endsWith('\n\nNow the footer'));
  assert.equal(briefed({ kind: 'shell', role: 'qa', prompt: 'ls' }), 'ls');
  // A brief rewritten to nothing leaves the task as it is.
  const empty = { text: () => '', agent: () => undefined };
  assert.equal(briefed({ kind: 'agent', role: 'qa', prompt: task }, empty), task);
});

test('the queue hires a worker with the job its task was given, and keeps it through a retry and a restart', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-roles-'));
  const workers: WorkerInfo[] = [];
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, _worktree, kind, provider, _model, _effort, _meeting, _owner, _repos, more) {
      const w: WorkerInfo = { id: `w${workers.length}`, deskId, kind, provider, prompt, name: 'Test', color: '#fff', status: 'working', acked: false, createdBy: by, createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [], ...more };
      workers.push(w);
      return w;
    },
    kill: () => Promise.resolve({}),
  };
  const events = { update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {} };
  const q = new TaskQueue(dir, manager, false, events);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(q.add('Fix the CSS', 'Tester', undefined, undefined, undefined, undefined, undefined, undefined, 'frontend'), undefined);
  assert.equal(q.add('Rename foo', 'Tester'), undefined);
  assert.deepEqual(workers.map((w) => w.role), ['frontend', undefined]);
  assert.deepEqual(q.state().tasks.map((x) => x.role), ['frontend', undefined]);
  workers[0].status = 'done';
  q.onWorker(workers[0]);
  q.retry(q.state().tasks[0].id, anyone);
  assert.equal(workers[2].role, 'frontend');
  q.shutdown();
  const again = new TaskQueue(dir, manager, false, events);
  assert.equal(again.state().tasks.find((x) => x.prompt === 'Fix the CSS')?.role, 'frontend');
  again.shutdown();
});

test('hiring from a worker takes a job by name, or has the model pick it', async () => {
  const providers = ['claude' as const];
  const ask = (body: object) => readHireRequest(body, providers) as Exclude<ReturnType<typeof readHireRequest>, string>;
  const model = async () => ({ role: 'pm' as const });
  assert.equal(ask({ prompt: 'x', role: 'backend' }).role, 'backend');
  assert.equal(await hiredRole(ask({ prompt: 'x', role: 'backend' }), model), 'backend');
  assert.equal(ask({ prompt: 'Build everything', role: 'auto' }).role, 'auto');
  assert.equal(await hiredRole(ask({ prompt: 'Build everything', role: 'auto' }), model), 'pm');
  // No job asked for, or a generalist: nobody is asked.
  for (const body of [{ prompt: 'x', role: 'general' }, { prompt: 'Fix the flaky tests' }]) {
    assert.equal('role' in ask(body), false);
    assert.equal(await hiredRole(ask(body), () => Promise.reject(new Error('not asked'))), undefined);
  }
  assert.match(readHireRequest({ prompt: 'x', role: 'boss' }, providers) as string, /role is one of pm, frontend/);

  assert.equal((workerArgs(['hire', '--role', 'pm', '--prompt', 'Build it']) as { role?: string }).role, 'pm');
  assert.throws(() => workerArgs(['hire', '--role', 'boss', '--prompt', 'x']), UsageError);
  const added = queueArgs(['add', '--title', 'T', '--role=docs', '--prompt', 'Write it']);
  assert.equal(JSON.parse(queueRequest(added, { url: 'http://x', worker: 'w', token: 't' }).body!).role, 'docs');
  assert.throws(() => queueArgs(['add', '--title', 'T', '--role', 'boss']), /--role is one of/);
});

test("a worker's job is on its row, for whoever is handing work out", () => {
  const w: WorkerInfo = { id: 'a1', kind: 'agent', provider: 'claude', role: 'devops', deskId: 'desk-1', name: 'Mochi', color: '#fff', status: 'idle', acked: true, createdBy: 'Sam', createdAt: 0, cols: 80, rows: 24, viewers: [], viewerIds: [] };
  const row = workerRow(w, { pulls: [], tasks: [] });
  assert.equal(row.role, 'devops');
  assert.match(formatWorker(row), /Mochi \(devops, claude\)/);
  assert.equal('role' in workerRow({ ...w, role: undefined }, { pulls: [], tasks: [] }), false);
});

// --- The queue: matching by the model, and idle workers taking tasks --------------------------------

const worker = (id: string, more: Partial<WorkerInfo> = {}): WorkerInfo => ({
  id, kind: 'agent', provider: 'claude', deskId: `desk-${id.slice(1)}`, name: `W${id}`, color: '#fff', status: 'done', acked: true,
  createdBy: 'Sam', createdAt: 0, waitingSince: 0, prompt: 'Earlier work', cols: 80, rows: 24, viewers: [], viewerIds: [], ...more,
});
const pull = (number: number, state: string, headRefName = `b${number}`): GhPull => ({ number, state, headRefName, headRefOid: 'abc', title: 't', url: 'u', isDraft: false, closes: [], createdAt: new Date(0).toISOString() }) as unknown as GhPull;

/** A queue over workers that can be prompted, the way the real manager's can. */
function office(t: { after(fn: () => void): void }, workers: WorkerInfo[], more: Partial<QueueWorkers> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-reuse-'));
  const prompted: { id: string; text: string; how: 'prompt' | 'resume' }[] = [];
  const toasts: string[] = [];
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, _wt, kind, provider, _m, _e, _meeting, _owner, _repos, more) {
      const w = worker(`h${workers.length}`, { deskId, kind, provider, prompt, createdBy: by, status: 'working', acked: false, ...more });
      workers.push(w);
      return w;
    },
    kill: () => Promise.resolve({}),
    prompt: (id, text) => void prompted.push({ id, text, how: 'prompt' }),
    resume: (id, text) => void prompted.push({ id, text: text ?? '', how: 'resume' }),
    ownerOf: () => undefined,
    ...more,
  };
  const q = new TaskQueue(dir, manager, false, { update() {}, toast: (text) => void toasts.push(text), claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {} });
  t.after(() => { q.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  return { q, prompted, toasts };
}

test("a task waits until the model has picked its job, and one it calls too big goes to a project manager", async (t) => {
  const workers: WorkerInfo[] = [];
  let answer!: (m: { role?: 'pm' }) => void;
  const { q } = office(t, workers, { matchRole: () => new Promise((resolve) => (answer = resolve)) });
  assert.equal(q.add('Build the billing system: API, UI, tests and docs', 'Sam'), undefined);
  // A task whose author named the job isn't matched, but keeps its place behind the one that is.
  assert.equal(q.add('Fix the header', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'frontend'), undefined);
  assert.deepEqual(q.state().tasks.map((x) => [x.status, x.matching, x.role]), [['queued', true, undefined], ['queued', undefined, 'frontend']]);
  assert.equal(workers.length, 0);
  answer({ role: 'pm' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(q.state().tasks.map((x) => [x.status, x.matching, x.role]), [['running', undefined, 'pm'], ['running', undefined, 'frontend']]);
  assert.deepEqual(workers.map((w) => w.role), ['pm', 'frontend']);
});

test('a task goes to an idle worker with its job before anyone new is hired', (t) => {
  const idle = worker('w1', { role: 'frontend', pr: { number: 7, url: 'u' } });
  const other = worker('w2', { role: 'backend', pr: { number: 8, url: 'u' } });
  const workers = [other, idle];
  const { q, prompted, toasts } = office(t, workers);
  q.onPulls([pull(7, 'MERGED'), pull(8, 'MERGED')]);
  q.add('Restyle the header', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'frontend');
  assert.deepEqual(prompted, [{ id: 'w1', text: 'Restyle the header', how: 'prompt' }]);
  assert.equal(workers.length, 2, 'nobody was hired');
  const task = () => q.state().tasks[0];
  assert.deepEqual([task().status, task().workerId, task().workerName], ['running', 'w1', 'Ww1']);
  assert.match(toasts.at(-1)!, /Ww1, frontend developer, was free and took/);
  // Its status still says "done" from its last task: that doesn't finish this one.
  q.pump();
  assert.equal(task().status, 'running');
  // While it's on the task, what merged before isn't a reason to send it home.
  assert.equal(landedWork(idle, [pull(7, 'MERGED')], q.state().tasks), undefined);
  idle.status = 'working'; q.onWorker(idle);
  idle.status = 'done'; q.onWorker(idle);
  assert.deepEqual([task().status, task().outcome], ['done', 'done']);
  // A second frontend task takes it again; a QA task has nobody, so someone is hired for it.
  q.add('Fix the footer', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'frontend');
  q.add('Fix the flaky test', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'qa');
  assert.equal(prompted.length, 2);
  assert.equal(prompted[1].id, 'w1');
  assert.deepEqual(workers.map((w) => w.role), ['backend', 'frontend', 'qa']);
});

test('an idle worker that is asleep is woken with the task, and one that never gets going on it gives it back', (t) => {
  const asleep = worker('w1', { role: 'docs', status: 'offline', pr: { number: 7, url: 'u' } });
  const { q, prompted } = office(t, [asleep]);
  q.onPulls([pull(7, 'MERGED')]);
  q.add('Write the guide', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'docs');
  assert.deepEqual(prompted, [{ id: 'w1', text: 'Write the guide', how: 'resume' }]);
  assert.equal(q.state().tasks[0].status, 'running');
  // It never woke: once it has had its minute, the task stopped short and can be requeued.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(61_000);
  q.pump();
  assert.deepEqual([q.state().tasks[0].status, q.state().tasks[0].outcome], ['done', 'exited']);
});

test('which workers count as idle with the right job', () => {
  const task = (more: Partial<QueueTask> = {}): QueueTask => ({ id: 't', provider: 'claude', role: 'frontend', title: 'T', prompt: 'P', addedBy: 'Sam', addedAt: 0, status: 'queued', ...more });
  const view = (workers: WorkerInfo[], more: Partial<ReuseView> = {}): ReuseView => ({ workers, pulls: [], tasks: [], worktrees: false, defaultProvider: 'claude', ownerOf: () => undefined, settleMs: 60_000, now: 1_000_000, ...more });
  const pick = (w: WorkerInfo, t = task(), more: Partial<ReuseView> = {}) => idleWorkerFor(t, view([w], more))?.id;
  const fe = (more: Partial<WorkerInfo> = {}) => worker('w1', { role: 'frontend', ...more });
  // Finished, looked at, no pull request, and it has had time to open one.
  assert.equal(pick(fe()), 'w1');
  assert.equal(pick(fe({ acked: false })), undefined, 'nobody has looked at what it did yet');
  assert.equal(pick(fe({ waitingSince: 999_000 })), undefined, 'it only just stopped');
  // Hired for the job with no task yet: it's waiting for exactly this.
  assert.equal(pick(fe({ prompt: undefined, acked: false, waitingSince: 999_000 })), 'w1');
  // Its pull request merged: free. Still open: it may be asked for changes.
  assert.equal(pick(fe({ pr: { number: 7, url: 'u' }, acked: false }), task(), { pulls: [pull(7, 'MERGED')] }), 'w1');
  assert.equal(pick(fe({ pr: { number: 7, url: 'u' } }), task(), { pulls: [pull(7, 'OPEN')] }), undefined);
  // The job has to be the task's: a generalist for a task with none, and not for one with a job.
  assert.equal(pick(fe({ role: 'backend' })), undefined);
  assert.equal(pick(fe({ role: undefined })), undefined);
  assert.equal(pick(fe({ role: undefined }), task({ role: undefined })), 'w1');
  assert.equal(pick(fe(), task({ role: undefined })), undefined);
  // And the agent, the model when the task names one, and the account.
  assert.equal(pick(fe({ provider: 'codex' })), undefined);
  assert.equal(pick(fe({ model: 'opus' }), task({ model: 'sonnet' })), undefined);
  assert.equal(pick(fe({ model: 'opus' })), 'w1');
  assert.equal(pick(fe(), task({ owner: 'ana' })), undefined);
  assert.equal(pick(fe(), task({ owner: 'ana' }), { ownerOf: () => 'ana' }), 'w1');
  // Never one that's busy, watched, on a queue task, at a board or the meeting table, or without the queue's kind of folder.
  for (const status of ['working', 'needs_input', 'starting'] as const) assert.equal(pick(fe({ status })), undefined, status);
  assert.equal(pick(fe({ viewers: ['Sam'] })), undefined);
  assert.equal(pick(fe(), task(), { tasks: [task({ id: 'other', status: 'running', workerId: 'w1' })] }), undefined);
  assert.equal(pick(fe({ deskId: 'station-queue' })), undefined);
  assert.equal(pick(fe({ meeting: 'm1' })), undefined);
  assert.equal(pick(fe(), task(), { worktrees: true }), undefined);
  assert.equal(pick(fe({ kind: 'shell' })), undefined);
  // Nor a boss whose people are still at it.
  const boss = fe({ role: 'pm' });
  assert.equal(idleWorkerFor(task({ role: 'pm' }), view([boss, worker('w2', { chain: ['w1'], status: 'working' })]))?.id, undefined);
  assert.equal(idleWorkerFor(task({ role: 'pm' }), view([boss, worker('w2', { chain: ['w1'], status: 'done' })]))?.id, 'w1');
  // Whoever's work merged goes first, then whoever has waited longest.
  const a = worker('w1', { role: 'frontend', waitingSince: 5 });
  const b = worker('w2', { role: 'frontend', waitingSince: 1 });
  const c = worker('w3', { role: 'frontend', waitingSince: 9, pr: { number: 7, url: 'u' } });
  assert.equal(idleWorkerFor(task(), view([a, b]))?.id, 'w2');
  assert.equal(idleWorkerFor(task(), view([a, b, c], { pulls: [pull(7, 'MERGED')] }))?.id, 'w3');
});

test('a task given to a worker in a worktree tells it to start a fresh branch, and follows it there', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-reuse-wt-'));
  const idle = worker('w1', { role: 'backend', pr: { number: 7, url: 'u' }, worktree: { path: 'wt', branch: 'office/w1', base: 'abc', from: 'main' } });
  const prompted: string[] = [];
  const manager: QueueWorkers = { defaultProvider: 'claude', list: () => [idle], deskOccupied: () => true, spawn: () => 'no desk', kill: () => Promise.resolve({}), prompt: (_id, text) => void prompted.push(text), resume: () => undefined, ownerOf: () => undefined };
  const q = new TaskQueue(dir, manager, true, { update() {}, toast() {}, claimIssue: async () => undefined, refreshGitHub() {}, hiringPaused: () => undefined, emptied() {} });
  t.after(() => { q.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  q.onPulls([pull(7, 'MERGED', 'office/w1')]);
  q.add('Add the invoices endpoint', 'Sam', undefined, undefined, undefined, undefined, undefined, undefined, 'backend');
  assert.match(prompted[0], /^Add the invoices endpoint\n\nThis is a new task from the queue/);
  assert.match(prompted[0], /origin\/main/);
  const task = () => q.state().tasks[0];
  assert.deepEqual([task().branch, task().reusedFrom, task().pr], [undefined, 'office/w1', undefined], "its last task's branch and pull request aren't this one's");
  idle.status = 'working';
  idle.worktree = { ...idle.worktree!, branch: 'invoices' };
  q.onWorker(idle);
  assert.equal(task().branch, 'invoices');
  q.onPulls([pull(7, 'MERGED', 'office/w1'), pull(9, 'OPEN', 'invoices')]);
  assert.equal(task().pr?.number, 9);
});
