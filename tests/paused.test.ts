// A worker that ended its turn but is watching or waiting on something, and carries on by itself: what
// Claude's Stop hook says of it (server/workers/pause.ts), and what its card and the lists show.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkerInfo, WorkerPause } from '../src/shared/protocol.js';
import { pausedOf } from '../src/client/shared/paused.js';
import { pausedCard } from '../src/client/features/workers/paused.js';
import { supervisorCard } from '../src/client/features/ranks/index.js';
import { bubbleFor, tuckedLabel } from '../src/client/world/character/worker-badges.js';
import { claude } from '../src/server/providers/claude.js';
import { readPause, savedPause } from '../src/server/workers/pause.js';

const shell = (description: string, command: string) => ({ id: 'b1', type: 'shell', status: 'running', description, command });

test('a Stop hook says what the worker is still waiting on', () => {
  // As Claude Code 2.1.352 sends them.
  assert.deepEqual(readPause({ background_tasks: [shell('Wait for the pipeline', 'sleep 12')], session_crons: [] }), { kind: 'waiting', what: 'Wait for the pipeline' });
  assert.deepEqual(readPause({ background_tasks: [], session_crons: [{ id: 'c', schedule: '55 13 17 12 *', recurring: false, prompt: 'Check the deploy', next_fire_at: 1797537300000 }] }), { kind: 'scheduled', what: 'Check the deploy', until: 1797537300000 });
  // Watching goes first, and a wake-up beside a task is only its fallback.
  assert.deepEqual(readPause({ background_tasks: [shell('Build', 'make'), { type: 'monitor', description: 'deploy logs' }], session_crons: [{ prompt: 'look again' }] }), { kind: 'watching', what: 'deploy logs', more: 1 });
  // The soonest wake-up, and a self-paced loop's marker isn't anything to read.
  assert.deepEqual(readPause({ session_crons: [{ prompt: 'later', next_fire_at: 9 }, { prompt: '<<autonomous-loop-dynamic>>', next_fire_at: 5 }] }), { kind: 'scheduled', what: 'its next check', more: 1, until: 5 });
  assert.equal(readPause({ background_tasks: [shell('', 'x'.repeat(500))] })!.what.length <= 80, true);
});

test('nothing running, an older Claude Code or a malformed payload is simply done', () => {
  for (const p of [{ background_tasks: [], session_crons: [] }, {}, null, 'junk', { background_tasks: 'x', session_crons: 7 }, { background_tasks: [null, 3] }]) assert.equal(readPause(p), undefined, JSON.stringify(p));
  assert.deepEqual(readPause({ background_tasks: [{}] }), { kind: 'waiting', what: 'a background task' });
  assert.deepEqual(readPause({ session_crons: [{ prompt: 5, next_fire_at: 'soon' }] }), { kind: 'scheduled', what: 'its next check' });
});

test('a server left running is not waited on; a job that ends is', () => {
  for (const c of ['npm run dev', 'cd app && pnpm dev --port 5173', 'PORT=3000 npm start', 'npx vite', 'npx vite --host', 'python3 -m http.server 8000', 'python manage.py runserver', 'docker compose up', 'tail -f log.txt', 'tail -n 5 -f log.txt', 'tsc --watch', 'next dev', 'npx serve dist', 'flask run']) {
    assert.equal(readPause({ background_tasks: [shell('Run it', c)] }), undefined, c);
  }
  for (const c of ['npm test', 'npm run build', 'npx vite build', 'bash wait.sh', 'glab ci status --live', 'gh run watch 123', 'sleep 60; cat server.log', 'docker compose build', 'cargo test', 'tail -5 log.txt']) {
    assert.equal(readPause({ background_tasks: [shell('Run it', c)] })?.what, 'Run it', c);
  }
});

test('what is saved comes back only if it still makes sense', () => {
  const p: WorkerPause = { kind: 'scheduled', what: 'Check', more: 2, until: 5 };
  assert.deepEqual(savedPause(JSON.parse(JSON.stringify(p))), p);
  for (const bad of [undefined, null, 'x', { kind: 'nope', what: 'x' }, { kind: 'waiting' }]) assert.equal(savedPause(bad), undefined);
  assert.deepEqual(savedPause({ kind: 'waiting', what: 'x', more: -1, until: 'soon' }), { kind: 'waiting', what: 'x' });
});

test("Claude's hooks keep it: set as the turn ends, whoever says so first, and gone with the next one", () => {
  const info = { status: 'working' } as WorkerInfo;
  let told = 0;
  const h = { info, tracker: {}, scheduleScan() {}, persist() {}, emit: () => void told++, notePrompt() {}, setStatus: (s: WorkerInfo['status']) => void ((info.status = s), told++) } as never;
  const stop = { background_tasks: [shell('Wait for the pipeline', 'bash wait.sh')] };
  const hook = claude.hook!.handle as (h: never, event: string, payload: unknown) => boolean;
  hook(h, 'Stop', stop);
  assert.deepEqual([info.status, info.pausedOn?.what, told], ['done', 'Wait for the pipeline', 1]);
  hook(h, 'UserPromptSubmit', { prompt: 'It finished' });
  assert.deepEqual([info.status, info.pausedOn], ['working', undefined]);
  // Its terminal's progress said the turn was over before the hook came: everyone still hears.
  info.status = 'done';
  told = 0;
  hook(h, 'Stop', stop);
  assert.deepEqual([info.pausedOn?.what, told], ['Wait for the pipeline', 1]);
  hook(h, 'Stop', { background_tasks: [], session_crons: [] });
  assert.equal(info.pausedOn, undefined);
});

test('its card and the lists say so while it rests, and only then', () => {
  const now = new Date(2026, 11, 17, 14, 0).getTime();
  const w = (pausedOn: WorkerPause | undefined, over: Partial<WorkerInfo> = {}) => ({ status: 'done', pausedOn, ...over }) as WorkerInfo;
  const job: WorkerPause = { kind: 'waiting', what: 'the pipeline', more: 2 };
  assert.deepEqual(pausedOf(w(job)), { icon: '⏳', words: 'waiting', line: 'Waiting on: the pipeline (+2 more)' });
  assert.equal(pausedOf(w({ kind: 'watching', what: 'logs' }))?.words, 'watching');
  const at: WorkerPause = { kind: 'scheduled', what: 'Check the deploy', until: now + 35 * 60_000 };
  assert.match(pausedOf(w(at), now)!.words, /^back .*35/);
  assert.equal(pausedOf(w(at), now + 60 * 60_000)?.words, 'waiting', 'its time has come');
  for (const status of ['working', 'needs_input', 'idle', 'starting', 'exited', 'offline'] as const) assert.equal(pausedOf(w(job, { status })), undefined, status);
  assert.equal(pausedOf(w(job, { lost: { branch: 'here' } })), undefined);
  assert.equal(pausedOf(w(undefined)), undefined);

  const task = { name: 'Fix login', summary: 'Opened a pull request.' };
  assert.equal(pausedCard(w(undefined), task), task);
  const card = pausedCard(w(job), task)!;
  assert.deepEqual([card.name, card.summary, card.chip?.text], ['Fix login', 'Waiting on: the pipeline (+2 more)', '⏳ WAITING']);
  assert.equal(pausedCard(w(job), undefined)?.name, 'Waiting on: the pipeline (+2 more)', 'with no task of its own');
  // It stays up once someone has looked, and is drawn again when what it's waiting on changes.
  assert.equal(tuckedLabel('done', false, false, card, undefined, false), undefined);
  assert.notEqual(bubbleFor('done', false, card, undefined, false).key, bubbleFor('done', false, pausedCard(w({ ...job, what: 'the deploy' }), task), undefined, false).key);
  // A boss with people still at it is supervising them first; the line still says what else it's on.
  const boss = supervisorCard(w(job), card, { supervising: ['Pixel'], lead: { name: 'Mochi' } } as never)!;
  assert.deepEqual([boss.chip?.text, boss.summary], ['🧑‍💼 SUPERVISING 1', card.summary]);
});
