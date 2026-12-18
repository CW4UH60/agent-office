// A worker whose permission prompt was answered stops needing input, however long what it asked for runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkerInfo, WorkerStatus } from '../src/shared/protocol.js';
import { codex } from '../src/server/providers/codex.js';
import { Ledger, newTracker } from '../src/server/usage.js';
import { WorkerManager } from '../src/server/workers.js';
import { ANSWERED_AFTER_MS } from '../src/server/workers/answered.js';
import { wantsPermission } from '../src/server/workers/lifecycle.js';
import { screenWriter } from '../src/server/workers/secrets.js';
import { approvalOf, flushScreens, newTerm, resumeApproval } from '../src/server/workers/terminal.js';
import type { WorkerEvents, WorkerHandle } from '../src/server/workers/types.js';
import { newWorker } from '../src/server/workers/worker.js';

const RULE = '─'.repeat(60);
// As Codex 0.177 and Claude Code 2.1 draw them. Claude is in the alternate buffer all along.
const SCREENS = {
  codex: {
    start: '',
    prompt: (cmd: string) => `• Running ${cmd}\n\n  Would you like to run the following command?\n\n  $ ${cmd}\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel`,
    busy: `✔ You approved codex to run it this time\n\n• Working (3s • esc to interrupt)\n\n${RULE}\n› Ask Codex to do anything\n${RULE}\n  GPT high · ~/work\n  ? for shortcuts`,
    transcript: '$ cat notes.txt\n• Working (3s • esc to interrupt)\n› Ask Codex to do anything\n^space select\n ↑/↓ to scroll · pgup/pgdn to page · home/end to jump\n q close · f3 find · esc browse prompts',
  },
  claude: {
    start: '\x1b[?1049h',
    prompt: (cmd: string) => `${RULE}\n Bash command\n ${cmd}\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`,
    busy: `● Sleeping\n  ⎿  $ sleep 12\n\n✽ Brewing… (1s · ↓ 127 tokens)\n${RULE}\n❯ \n${RULE}\n  ⏸ manual mode on · esc to interrupt · ← for agents`,
    transcript: `● It says: esc to interrupt\n  ⏸ manual mode on · esc to interrupt\n${RULE}\n  dialog waiting · Showing detailed transcript · ctrl+o to toggle · ? for shortcuts`,
  },
};

function desk(provider: 'codex' | 'claude') {
  const info = { id: 'w1', name: 'Sprocket', kind: 'agent', provider, status: 'working', cols: 120, rows: 30, viewers: [], viewerIds: [] } as unknown as WorkerInfo;
  const w = newWorker(info, newTracker());
  const term = newTerm(w, { title() {} });
  const out = screenWriter(w, term, {} as WorkerEvents);
  const setStatus = (s: WorkerStatus) => void (info.status = s);
  const noop = () => {};
  const h = {
    info, state: w.state, running: true, leftNeedsInputAt: 0, setStatus, emit: noop, persist: noop, notePrompt: noop, noteTool: noop, clearTask: noop, scheduleScan: noop,
    permissionAsked: () => approvalOf(w, setStatus)!.ask(),
  } as unknown as WorkerHandle<any>;
  /** As the worker's process prints it, whole and read. */
  const print = (s: string) => {
    out.write(s.replace(/\n/g, '\r\n'));
    return new Promise<void>((r) => term.write('', r));
  };
  return {
    info, w, h, setStatus, print,
    show: (s: string) => print(`\x1b[2J\x1b[H${s}`),
    hook: (event: string, extra = {}) => assert.equal(codex.hook!.handle(h, event, { session_id: 's', ...extra }), true),
  };
}

const settle = () => new Promise((r) => setTimeout(r, ANSWERED_AFTER_MS + 50));
const bash = (id: string) => ({ tool_name: 'Bash', tool_use_id: id });

for (const provider of ['codex', 'claude'] as const) {
  const { start, prompt, busy, transcript } = SCREENS[provider];
  const at = async () => {
    const d = desk(provider);
    await d.print(start);
    return d;
  };

  test(`${provider}: an answered prompt lets go of the worker while what it approved still runs`, async () => {
    const d = await at();
    await d.show(busy);
    wantsPermission(d.h, 'Bash: sleep 12'); // the hook comes before the prompt is drawn
    await settle();
    assert.equal(d.info.status, 'needs_input');
    await d.show(prompt('sleep 12'));
    await settle();
    assert.equal(d.info.status, 'needs_input', 'nobody answered yet');
    await d.show(busy);
    assert.equal(d.info.status, 'needs_input', 'the next prompt may be on its way');
    await settle(); // with nothing more printed
    assert.equal(d.info.status, 'working');
    assert.equal(d.info.activity, 'Bash: sleep 12');
  });

  test(`${provider}: a prompt drawn before its hook arrives is seen`, async () => {
    const d = await at();
    await d.show(prompt('ls'));
    wantsPermission(d.h, 'Bash');
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: a prompt answered at once is seen, with no flush in between`, async () => {
    const d = await at();
    await d.show(busy);
    wantsPermission(d.h, 'Bash');
    void d.show(prompt('ls'));
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: the first answer does not stand for a second approval whose prompt is still to come`, async () => {
    const d = await at();
    wantsPermission(d.h, 'Bash: a');
    await d.show(prompt('a'));
    await d.show(busy);
    wantsPermission(d.h, 'Bash: b'); // while a's answer is settling
    await settle();
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'needs_input');
    await d.show(prompt('b'));
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: two approvals asked for together each need their answer`, async () => {
    const d = await at();
    wantsPermission(d.h, 'Bash: a');
    await d.show(prompt('a'));
    wantsPermission(d.h, 'Bash: b'); // a's prompt still up
    await d.show(busy);
    await settle();
    await settle();
    assert.equal(d.info.status, 'needs_input', "a's prompt wasn't b's");
    await d.show(prompt('b'));
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: both asked for before either prompt, the second drawn late raises the flag again`, async () => {
    const d = await at();
    wantsPermission(d.h, 'Bash: a');
    wantsPermission(d.h, 'Bash: b');
    await d.show(prompt('a'));
    await d.show(busy);
    await settle();
    await d.show(prompt('b'));
    assert.equal(d.info.status, 'needs_input');
    if (provider === 'codex') {
      d.hook('PreToolUse', bash('other'));
      d.hook('PreToolUse', bash('more'));
      d.hook('PostToolUse', bash('other'));
      assert.equal(d.info.status, 'needs_input', 'and other calls leave it up');
    }
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: text that reads like the working line, over an open prompt, is not an answer`, async () => {
    const d = await at();
    wantsPermission(d.h, 'Bash');
    await d.show(prompt('ls'));
    await d.show(transcript);
    await settle();
    assert.equal(d.info.status, 'needs_input', 'its own transcript');
    await d.show(`${'esc to interrupt\n'.repeat(5)}• Working (3s • esc to interrupt)`);
    await settle();
    assert.equal(d.info.status, 'needs_input', 'output quoting it');
    if (provider === 'codex') {
      await d.print('\x1b[?1049h');
      await d.show(busy); // the very screen, but in another buffer
      await settle();
      assert.equal(d.info.status, 'needs_input', 'an alternate-buffer overlay');
      await d.print('\x1b[?1049l');
    }
    await d.show(prompt('ls'));
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });

  test(`${provider}: an approval open across an office restart still sees its answer`, async () => {
    const d = await at();
    d.info.status = 'needs_input';
    d.info.activity = 'Wants permission: Bash';
    await d.show(prompt('ls'));
    resumeApproval(d.w, d.setStatus);
    await settle();
    assert.equal(d.info.status, 'needs_input');
    await d.show(busy);
    await settle();
    assert.equal(d.info.status, 'working');
  });
}

test('a worker waiting on an unchanged screen costs nothing', async () => {
  const d = desk('codex');
  d.hook('PreToolUse', { tool_name: 'request_user_input', tool_use_id: 'q' });
  await d.show('  Which one?\n› 1. This\n  2. That\n  enter to submit answer | esc to interrupt');
  let checks = 0;
  let frames = 0;
  const flush = () => flushScreens([d.w], { screen: () => frames++ } as unknown as WorkerEvents, () => checks++);
  flush();
  assert.deepEqual([checks, frames], [1, 1]);
  const { buffer } = d.w.term!;
  let reads = 0;
  Object.defineProperty(d.w.term!, 'buffer', { get: () => (reads++, buffer) });
  for (let i = 0; i < 20; i++) flush();
  await settle();
  assert.deepEqual([checks, frames, reads], [1, 1, 0]);
  assert.equal(d.info.status, 'needs_input');
});

test('Codex: the hooks after an answer do not bring the flag back', async () => {
  const d = desk('codex');
  d.hook('UserPromptSubmit', { prompt: 'Review it' });
  d.hook('PreToolUse', bash('checkout'));
  d.hook('PermissionRequest', { tool_name: 'Bash' });
  await d.show(SCREENS.codex.prompt('glab mr checkout 56'));
  await d.show(SCREENS.codex.busy);
  await settle();
  // The checkout never ends (it's a background session now): no PostToolUse for it.
  for (const id of ['a', 'b']) {
    d.hook('PreToolUse', bash(id));
    assert.equal(d.info.status, 'working');
    d.hook('PostToolUse', bash(id));
    assert.equal(d.info.status, 'working');
  }
  d.hook('PermissionRequest', { tool_name: 'Bash' });
  assert.equal(d.info.status, 'needs_input', 'a new prompt still does');
  d.hook('Stop');
  assert.equal(d.info.status, 'done');
});

for (const id of ['q', undefined]) {
  test(`Codex: an approval answered leaves a question it also asked open (${id ? 'with' : 'without'} a call id)`, async () => {
    const d = desk('codex');
    const question = { tool_name: 'request_user_input', tool_use_id: id };
    d.hook('PreToolUse', question);
    d.hook('PreToolUse', bash('a'));
    d.hook('PermissionRequest', { tool_name: 'Bash' });
    await d.show(SCREENS.codex.prompt('ls'));
    await d.show(SCREENS.codex.busy);
    await settle();
    assert.equal(d.info.status, 'needs_input');
    d.hook('PostToolUse', bash('a'));
    assert.equal(d.info.status, 'needs_input', "another call's end is not its answer");
    d.hook('PostToolUse', question);
    assert.equal(d.info.status, 'working');
  });
}

test('a Codex worker in a real terminal goes back to work when its prompt is answered there', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-office-answered-'));
  mkdirSync(path.join(root, 'data'));
  const cli = path.join(root, 'codex');
  // Asks, and once any key is pressed is at work; it never says the call ended.
  writeFileSync(cli, `#!/usr/bin/env node
const show = (s) => process.stdout.write('\\x1b[2J\\x1b[H' + s.replace(/\\n/g, '\\r\\n'));
process.stdin.setRawMode(true);
process.stdin.on('data', () => show(${JSON.stringify(SCREENS.codex.busy)}));
show(${JSON.stringify(SCREENS.codex.prompt('npm test'))});
`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${oldPath}`;
  const none = () => {};
  const workers = new WorkerManager(root, path.join(root, 'data'), cli, [], { url: 'http://127.0.0.1:1', token: '' }, { update: none, remove: none, data: none, screen: none, toast: none }, new Ledger(root, { pauseHiring: false }, none, none));
  t.after(() => {
    workers.shutdown();
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  });
  const info = workers.spawn('desk-1', 'test', 'Run the tests', false, 'agent', 'codex');
  assert.ok(typeof info !== 'string', String(info));
  const w = (workers as any).workers.get(info.id);
  const until = async (what: string, ok: () => boolean) => {
    for (const end = Date.now() + 10_000; !ok(); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, what);
  };
  const hook = (event: string, extra = {}) => assert.equal(workers.handleCodexHook(info.id, w.hookToken, event, { session_id: 's', ...extra }), true);
  hook('UserPromptSubmit', { prompt: 'Run the tests' });
  hook('PreToolUse', bash('long'));
  hook('PermissionRequest', { tool_name: 'Bash' });
  await until('its prompt is up', () => (w.term.buffer.active.getLine(9)?.translateToString(true) ?? '').includes('esc to cancel'));
  await settle();
  assert.equal(info.status, 'needs_input');
  workers.write(info.id, 'y', 'Chris');
  await until('it has its answer', () => info.status === 'working');
});
