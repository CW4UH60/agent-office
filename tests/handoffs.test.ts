// Hand-offs: when a worker opens a pull request or finishes a task, the office seats another worker
// to take it from there (see server/handoffs.ts and office/handoffs.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Handoffs, eventKey, handoffPrompt, readRule } from '../src/server/handoffs.js';
import { runHandoffs } from '../src/server/office/handoffs.js';
import { glabText } from '../src/shared/forge-words.js';
import type { HandoffRule, HandoffsState, WorkerInfo } from '../src/shared/protocol.js';

const PROVIDERS = ['claude', 'codex', 'opencode'] as const;

function worker(over: Partial<WorkerInfo> = {}): WorkerInfo {
  return { id: 'w1', kind: 'agent', provider: 'claude', deskId: 'desk-1', name: 'Byte', color: '#fff', status: 'working', acked: true, createdBy: 'Ada', createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [], prompt: 'Fix the login redirect', ...over };
}

const tmp = () => mkdtempSync(path.join(tmpdir(), 'handoffs-'));

test('a rule is checked as it comes in', () => {
  assert.match(readRule({ when: 'soon', do: 'review', to: 'codex', on: true } as never, PROVIDERS) as string, /Say when/);
  assert.match(readRule({ when: 'pr', do: 'review', to: 'visitor', on: true }, PROVIDERS) as string, /which agent/);
  assert.match(readRule({ when: 'pr', do: 'review', to: 'grok', on: true }, PROVIDERS) as string, /which agent/);
  assert.match(readRule({ when: 'pr', do: 'custom', to: 'codex', on: true, text: '  ' }, PROVIDERS) as string, /what the next worker should do/);
  assert.match(readRule({ when: 'pr', do: 'review', to: 'claude', model: 'gpt-5', on: true }, PROVIDERS) as string, /Invalid Claude model/);
  assert.deepEqual(readRule({ when: 'pr', do: 'review', from: 'claude', to: 'codex', model: ' gpt-5.5 ', effort: 'high', on: true, text: 'ignored' }, PROVIDERS), {
    on: true,
    when: 'pr',
    from: 'claude',
    to: 'codex',
    model: 'gpt-5.5',
    effort: 'high',
    do: 'review',
  });
});

test('what sets a rule off: a pull request, or a task finished after working', () => {
  assert.equal(eventKey('pr', worker()), undefined);
  assert.equal(eventKey('pr', worker({ pr: { number: 7, url: 'u' } })), 'pr:w1:7');
  assert.equal(eventKey('done', worker({ status: 'done' })), undefined, 'done without ever working');
  assert.equal(eventKey('done', worker({ status: 'done', workedMs: 5000, task: { name: 'Fix login', summary: '' } })), 'done:w1:Fix login');
});

test('a rule fires once for each pull request, never for what happened before it, and never for the workers it seated', () => {
  const dir = tmp();
  const states: HandoffsState[] = [];
  const h = new Handoffs(dir, (s) => states.push(s));
  const before = worker({ id: 'old', pr: { number: 3, url: 'u3' } });
  const floors = [{ id: 'f1', workers: [before] }];
  const rule = h.save({ when: 'pr', do: 'review', from: 'claude', to: 'codex', on: true }, 'Ada', PROVIDERS, floors) as HandoffRule;
  assert.equal(typeof rule, 'object');
  assert.equal(states.length, 1);
  assert.deepEqual(h.due(floors), [], 'the PR that was already open');

  const byte = worker({ pr: { number: 7, url: 'u7' } });
  const codex = worker({ id: 'cx', provider: 'codex', pr: { number: 8, url: 'u8' } });
  const reviewer = worker({ id: 'rv', pr: { number: 9, url: 'u9' } });
  const board = worker({ id: 'bd', deskId: 'station-issues', pr: { number: 10, url: 'u10' } });
  h.markSeated('rv');
  const now = [{ id: 'f1', workers: [before, byte, codex, reviewer, board] }];
  const due = h.due(now);
  assert.deepEqual(due.map((d) => d.worker.id), ['w1'], 'only Claude workers, not the reviewer it seated');
  h.markFired(due[0].key);
  assert.deepEqual(h.due(now), []);
  // A new pull request from the same worker is a new hand-off.
  assert.equal(h.due([{ id: 'f1', workers: [worker({ pr: { number: 11, url: 'u11' } })] }]).length, 1);

  // Off: nothing. Kept across a restart.
  h.save({ ...rule, on: false }, 'Ada', PROVIDERS, now);
  assert.deepEqual(h.due([{ id: 'f1', workers: [worker({ pr: { number: 12, url: 'u12' } })] }]), []);
  const again = new Handoffs(dir, () => {});
  assert.equal(again.state().rules[0].on, false);
  assert.equal(again.isSeated('rv'), true);
  assert.ok(JSON.parse(readFileSync(path.join(dir, 'handoffs.json'), 'utf8')).fired.length >= 2);
  assert.equal(again.remove(rule.id)?.id, rule.id);
  assert.deepEqual(again.state().rules, []);
});

test("the next worker's prompt carries what the first was asked and where its work is", () => {
  const rule = { id: 'r', on: true, when: 'pr', to: 'codex', do: 'review', by: 'Ada', at: 1 } as HandoffRule;
  const w = worker({ pr: { number: 7, url: 'https://github.com/a/b/pull/7' }, activity: 'Opened the PR', task: { name: 'Fix login', summary: 'Redirect loop' }, worktree: { path: 'x', branch: 'office/byte-1', base: 'abc', from: 'main' } });
  const p = handoffPrompt(rule, w);
  assert.match(p, /Byte \(Claude Code\) opened pull request #7 \(https:\/\/github.com\/a\/b\/pull\/7\)/);
  assert.match(p, /> Fix the login redirect/);
  assert.match(p, /You're its reviewer\. Check out its branch \(`gh pr checkout 7`\)/);
  assert.match(p, /office-workers tell w1 --prompt/);
  // On a GitLab floor, in GitLab's words.
  const lab = glabText(p);
  assert.match(lab, /opened merge request !7/);
  assert.match(lab, /`glab mr checkout 7`/);
  assert.match(lab, /`glab mr comment 7`/);

  const custom = handoffPrompt({ ...rule, do: 'custom', text: 'Write release notes for {{url}} from {{worker}} ({{nope}})' }, w);
  assert.match(custom, /Write release notes for https:\/\/github.com\/a\/b\/pull\/7 from Byte \(\{\{nope\}\}\)/);
  const done = handoffPrompt({ ...rule, when: 'done', do: 'test' }, worker({ status: 'done', worktree: { path: 'x', branch: 'office/byte-1', base: 'abc', from: 'main' } }));
  assert.match(done, /finished a task on branch office\/byte-1/);
  assert.match(done, /git diff main\.\.\.office\/byte-1/);
});

test('the office seats the worker a rule calls for, and says so', async () => {
  const toasts: string[] = [];
  const spawned: unknown[][] = [];
  const workers = [worker({ id: 'cl' })];
  const floor = {
    id: 'f1',
    def: { name: 'App' },
    plan: { wing: 0 },
    project: { agentProviders: ['claude', 'codex'], branch: 'main' },
    workers: {
      list: () => workers,
      deskOccupied: (id: string) => id === 'desk-1',
      fetchBase: async () => {},
      spawn: (...args: unknown[]) => {
        spawned.push(args);
        return { id: 'new', name: 'Mochi' };
      },
    },
  };
  const h = new Handoffs(tmp(), () => {});
  const ctx = { floors: new Map([['f1', floor]]), handoffs: h, toastFloor: (_f: unknown, text: string) => toasts.push(text) };
  h.save({ when: 'pr', do: 'review', from: 'claude', to: 'codex', model: 'gpt-5.5', on: true }, 'Ada', PROVIDERS, [{ id: 'f1', workers }]);
  await runHandoffs(ctx as never);
  assert.deepEqual(spawned, []);

  workers[0] = worker({ id: 'cl', pr: { number: 4, url: 'https://github.com/a/b/pull/4' } });
  await runHandoffs(ctx as never);
  await runHandoffs(ctx as never);
  assert.equal(spawned.length, 1, 'once');
  const [desk, by, prompt, worktree, kind, provider, model] = spawned[0] as string[];
  assert.notEqual(desk, 'desk-1');
  assert.deepEqual([by, worktree, kind, provider, model], ['Byte (hand-off)', true, 'agent', 'codex', 'gpt-5.5']);
  assert.match(prompt, /pull request #4/);
  assert.deepEqual(toasts, ['🤝 Byte handed PR #4 to Mochi (Codex) to review']);
  assert.equal(h.isSeated('new'), true);
});
