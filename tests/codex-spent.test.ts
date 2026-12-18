// Codex out of usage ends its turn with no Stop hook: its desk reads that off its terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexSpent } from '../src/server/codex.js';
import type { WorkerInfo, WorkerStatus } from '../src/shared/protocol.js';
import { checkScreen, newTerm } from '../src/server/workers/terminal.js';
import { newWorker } from '../src/server/workers/worker.js';
import { newTracker } from '../src/server/usage.js';

const LIMIT = "■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 11th, 2026 7:13 AM.";
const BOX = ['', '› Ask Codex to do anything', '', '  GPT medium · ~/work', '  ? for shortcuts'];

test("Codex's usage-limit message is read when it's the last thing it printed", () => {
  assert.deepEqual(codexSpent(['› Read the readme', '', LIMIT, ...BOX]), { row: 2, says: 'Out of Codex usage until Dec 11th, 2026 7:13 AM' });
  // Wrapped by a narrow terminal.
  const wrapped = ["■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to", '  purchase more credits or try again at', '  3:05 PM.', ...BOX];
  assert.equal(codexSpent(wrapped)?.says, 'Out of Codex usage until 3:05 PM');
  assert.match(codexSpent(["You've hit your usage limit.", ...BOX])?.says ?? '', /open the terminal/);
  // Quoted in a tool's output, or long past: it's working.
  assert.equal(codexSpent(['  └ tests/x.ts: const LIMIT = "You\'ve hit your usage limit."', ...BOX]), undefined);
  assert.equal(codexSpent([LIMIT, ...Array.from({ length: 20 }, (_, i) => `• Ran step ${i}`), ...BOX]), undefined);
  assert.equal(codexSpent(BOX), undefined);
});

/** A Codex worker with `text` on its screen. */
async function atScreen(text: string) {
  const info = { id: 'w1', name: 'Widget', kind: 'agent', provider: 'codex', status: 'working', cols: 160, rows: 30, viewers: [], viewerIds: [] } as unknown as WorkerInfo;
  const w = newWorker(info, newTracker());
  const term = newTerm(w, { title() {} });
  const write = (s: string) => new Promise<void>((r) => term.write(s.replace(/\n/g, '\r\n'), r));
  await write(text);
  const seen: WorkerStatus[] = [];
  const check = () => checkScreen(w, (s) => (seen.push(s), (info.status = s)));
  return { info, w, write, seen, check };
}

test('a Codex worker out of usage stops being busy, once for each time it says so', async () => {
  const { info, write, seen, check } = await atScreen(`› Read the readme\n\n${LIMIT}\n${BOX.join('\n')}`);
  check();
  assert.deepEqual(seen, ['done']);
  assert.equal(info.activity, 'Out of Codex usage until Dec 11th, 2026 7:13 AM');

  // Prompted again, with that message still on screen: it's working.
  info.status = 'working';
  await write('\n› Try again\n• Working');
  check();
  assert.deepEqual(seen, ['done']);

  // Still out: it says so again, further down.
  await write(`\n${LIMIT}\n${BOX.join('\n')}`);
  check();
  assert.deepEqual(seen, ['done', 'done']);
});

test('a Codex worker that is not mid-turn is left alone', async () => {
  const { info, seen, check } = await atScreen(`${LIMIT}\n${BOX.join('\n')}`);
  info.status = 'idle';
  check();
  assert.deepEqual(seen, []);
});

test('a Codex worker hired while out of usage is done, not waiting on a login', async () => {
  // Its prompt is refused before any hook fires, so it's still 'starting'...
  const starting = await atScreen('');
  starting.info.status = 'starting';
  await starting.write(`>_ OpenAI Codex\n\n› Read the readme\n\n${LIMIT}\n${BOX.join('\n')}`);
  starting.check();
  assert.deepEqual(starting.seen, ['done']);
  assert.equal(starting.info.activity, 'Out of Codex usage until Dec 11th, 2026 7:13 AM');

  // ...or, read a moment too late, already flagged as stuck on its login.
  const flagged = await atScreen(`› Read the readme\n\n${LIMIT}\n${BOX.join('\n')}`);
  flagged.info.status = 'needs_input';
  flagged.w.bootBlocked = true;
  flagged.check();
  assert.deepEqual(flagged.seen, ['done']);
  assert.equal(flagged.w.bootBlocked, false);

  // A question in the middle of a turn is not that.
  const asking = await atScreen(`${LIMIT}\n${BOX.join('\n')}`);
  asking.info.status = 'needs_input';
  asking.check();
  assert.deepEqual(asking.seen, []);
});

test("what the last run left on a resumed Codex worker's screen doesn't count against the new one", async () => {
  const { info, w, write, seen, check } = await atScreen('');
  info.status = 'starting';
  // The history is still being written into the new terminal.
  w.stale = true;
  await write(`${LIMIT}\n${BOX.join('\n')}\n[Widget exited with code 1]\n`);
  check();
  assert.deepEqual(seen, []);
  w.stale = false;
  w.fresh = w.term!.registerMarker(0);
  await write('>_ OpenAI Codex\n\n› Ask Codex to do anything\n');
  check();
  assert.deepEqual(seen, []);
  // The new run says it too.
  await write(`\n${LIMIT}\n${BOX.join('\n')}`);
  check();
  assert.deepEqual(seen, ['done']);
});
