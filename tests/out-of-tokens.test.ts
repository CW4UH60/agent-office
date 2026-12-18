import test from 'node:test';
import assert from 'node:assert/strict';
import { outOfTokens, windowCovers } from '../src/shared/out-of-tokens.js';
import { TokenWatch } from '../src/server/out-of-tokens.js';
import { awayOf, awayView } from '../src/client/shared/away.js';
import type { OutOfTokensState, PlanLimits, WorkerInfo } from '../src/shared/protocol.js';

const NOW = Date.UTC(2026, 11, 7, 12);
const HOUR = 60 * 60_000;
const plan = (windows: PlanLimits['windows'], blocked = false): PlanLimits => ({ windows, at: NOW, ...(blocked ? { blocked } : {}) });
const worker = (id: string, over: Partial<WorkerInfo> = {}): WorkerInfo => ({ id, kind: 'agent', provider: 'claude', status: 'done', ...over }) as WorkerInfo;

test('a plan with room in every window leaves a worker working', () => {
  assert.equal(outOfTokens(plan([{ label: '5h session', pct: 99, resetsAt: NOW + HOUR }, { label: 'Week', pct: 40 }]), undefined, NOW), undefined);
  assert.equal(outOfTokens(plan([]), 'claude-opus-5-5', NOW), undefined);
});

test('a spent 5-hour session is a daydream, and a spent week a vacation', () => {
  const session = { label: '5h session', pct: 100, resetsAt: NOW + 2 * HOUR };
  const week = { label: 'Week', pct: 100, resetsAt: NOW + 72 * HOUR };
  assert.deepEqual(outOfTokens(plan([session, { label: 'Week', pct: 60 }]), undefined, NOW), { away: 'daydream', window: '5h session', until: NOW + 2 * HOUR });
  // Both spent: it can't work until the later one starts over.
  assert.deepEqual(outOfTokens(plan([session, week]), undefined, NOW), { away: 'vacation', window: 'Week', until: NOW + 72 * HOUR });
  // A week that starts over this afternoon is only a daydream away.
  assert.equal(outOfTokens(plan([{ ...week, resetsAt: NOW + 3 * HOUR }]), undefined, NOW)?.away, 'daydream');
  assert.deepEqual(outOfTokens(plan([{ label: 'Week', pct: 100 }]), undefined, NOW), { away: 'vacation', window: 'Week' });
});

test('numbers read before a window started over say nothing', () => {
  assert.equal(outOfTokens(plan([{ label: '5h session', pct: 100, resetsAt: NOW - 1 }]), undefined, NOW), undefined);
});

test("a model's own week only stops the workers known to run on it", () => {
  const fable = { label: 'Fable week', pct: 100, resetsAt: NOW + 48 * HOUR };
  assert.equal(windowCovers(fable, 'claude-fable-5-2'), true);
  assert.equal(windowCovers(fable, 'fable'), true);
  assert.equal(windowCovers(fable, 'claude-opus-5-5'), false);
  assert.equal(windowCovers(fable, undefined), false);
  assert.equal(windowCovers({ label: 'GPT-5.3-Codex-Spark 5h session', pct: 100 }, 'gpt-5.3-codex-spark'), true);
  for (const label of ['5h session', 'Week', 'Limit', '3h window', '30-day window']) assert.equal(windowCovers({ label, pct: 100 }, undefined), true, label);
  assert.equal(outOfTokens(plan([fable]), 'claude-opus-5-5', NOW), undefined);
  assert.equal(outOfTokens(plan([fable]), 'claude-fable-5-2', NOW)?.window, 'Fable week');
});

test("the provider's word that the plan is spent counts without a window at 100%", () => {
  const windows = [{ label: '5h session', pct: 97, resetsAt: NOW + HOUR }, { label: 'Week', pct: 30, resetsAt: NOW + 90 * HOUR }];
  assert.deepEqual(outOfTokens(plan(windows, true), undefined, NOW), { away: 'daydream', window: '5h session', until: NOW + HOUR });
});

test('the watch reads each worker against the plan it runs on, and tells a floor only what changed', () => {
  const spent = plan([{ label: '5h session', pct: 100, resetsAt: NOW + HOUR }]);
  const fine = plan([{ label: '5h session', pct: 10, resetsAt: NOW + HOUR }]);
  const plans: Record<string, PlanLimits | undefined> = { 'claude:': spent, 'claude:ada': fine, 'codex:': fine };
  const workers = [
    worker('office'),
    worker('adas'),
    worker('unknown'),
    worker('codex', { provider: 'codex' }),
    worker('default', { provider: undefined }),
    worker('asleep', { status: 'offline' }),
    worker('shell', { kind: 'shell' }),
    worker('grok', { provider: 'grok' }),
  ];
  const owners: Record<string, string> = { adas: 'ada', unknown: 'bob' };
  const sent: [string, OutOfTokensState][] = [];
  const watch = new TokenWatch(
    {
      floors: () => [{ id: 'f1', workers }, { id: 'f2', workers: [] }],
      configured: 'claude',
      ownerOf: (id) => owners[id],
      planOf: (provider, owner) => (provider === 'claude' || provider === 'codex' ? plans[`${provider}:${owner ?? ''}`] : undefined),
      send: (floor, state) => sent.push([floor, state]),
    },
    () => NOW,
  );
  const away = { away: 'daydream', window: '5h session', until: NOW + HOUR };
  assert.deepEqual(watch.of(workers), { office: away, default: away });
  watch.sync();
  assert.deepEqual(sent, [['f1', { office: away, default: away }]]);
  watch.sync();
  assert.equal(sent.length, 1);
  plans['codex:'] = plan([{ label: 'Week', pct: 30 }], true);
  plans['claude:'] = fine;
  watch.sync();
  assert.deepEqual(sent[1], ['f1', { codex: { away: 'vacation', window: 'Week' } }]);
  plans['codex:'] = fine;
  watch.sync();
  assert.deepEqual(sent[2], ['f1', {}]);
});

test('a worker that needs you, has lost its worktree or is asleep is not shown away', () => {
  const out: OutOfTokensState = { w: { away: 'vacation', window: 'Week', until: NOW + 72 * HOUR } };
  assert.equal(awayOf(worker('w'), out, NOW)?.words, 'on vacation');
  assert.equal(awayOf(worker('w', { status: 'working' }), out, NOW)?.kind, 'vacation');
  assert.equal(awayOf(worker('w', { status: 'needs_input' }), out, NOW), undefined);
  assert.equal(awayOf(worker('w', { lost: { branch: 'here' } }), out, NOW), undefined);
  assert.equal(awayOf(worker('w', { status: 'exited' }), out, NOW), undefined);
  assert.equal(awayOf(worker('other'), out, NOW), undefined);
});

test('what an away worker says names the window and when it starts over', () => {
  const dream = awayView({ away: 'daydream', window: '5h session', until: NOW + HOUR }, NOW);
  assert.equal(dream.icon, '💭');
  assert.equal(dream.words, 'daydreaming');
  assert.match(dream.line, /^Out of tokens: its plan's 5h session is used up until \S/);
  assert.doesNotMatch(dream.back, /[A-Za-z]{3} \d/);
  const gone = awayView({ away: 'vacation', window: 'Week' }, NOW);
  assert.equal(gone.back, '');
  assert.equal(gone.line, "Out of tokens: its plan's week is used up");
});

test("a worker whose hirer signed out of what it runs on is shown signed out, not against anyone's plan", () => {
  const spent = { windows: [{ label: 'Week', pct: 100, resetsAt: NOW + 72 * HOUR }] } as never;
  const workers = [worker('old', { provider: 'codex' }), worker('mine', { provider: 'codex' }), worker('asleep', { provider: 'codex', status: 'offline' })];
  const watch = new TokenWatch(
    {
      floors: () => [{ id: 'f1', workers }],
      configured: 'claude',
      ownerOf: () => 'ada',
      planOf: () => spent,
      signedOut: (w) => (w.id === 'old' ? undefined : 'ChatGPT / Codex'),
      send: () => {},
    },
    () => NOW,
  );
  assert.deepEqual(watch.of(workers), { old: { away: 'vacation', window: 'Week', until: NOW + 72 * HOUR }, mine: { away: 'signedOut', window: 'ChatGPT / Codex' } });

  const v = awayView({ away: 'signedOut', window: 'ChatGPT / Codex' }, NOW);
  assert.deepEqual([v.icon, v.words, v.pose, v.back, v.short, v.card], ['🔌', 'signed out', 'rest', '', 'its hirer signed out of ChatGPT / Codex', 'no ChatGPT / Codex sign-in']);
  assert.match(v.line, /^Whoever hired it signed out of ChatGPT \/ Codex: it can't go on until they sign in again/);
  // The token looks say what they always did.
  const dream = awayView({ away: 'daydream', window: '5h session', until: NOW + HOUR }, NOW);
  assert.deepEqual([dream.pose, dream.card, dream.short], ['daydream', `tokens back ${dream.back}`, `out of tokens, back ${dream.back}`]);
  assert.deepEqual([awayView({ away: 'vacation', window: 'Week' }, NOW).card, awayView({ away: 'vacation', window: 'Week' }, NOW).short], ['out of tokens', 'out of tokens']);
});
