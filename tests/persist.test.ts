// What the office reads back from workers.json: a file that went wrong costs as little as it can.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { restoreWorkers } from '../src/server/workers/persist.js';
import type { Worker } from '../src/server/workers/types.js';

function fixture(t: { after(fn: () => void): void }, content: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-office-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'workers.json');
  writeFileSync(file, content);
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.join(' '));
  t.after(() => (console.error = realError));
  const workers = new Map<string, Worker>();
  restoreWorkers(file, workers, 'claude', () => false);
  return { file, workers, errors };
}

test('one entry that is wrong in workers.json does not lose the workers after it', (t) => {
  const worker = (id: string, deskId: string) => ({ id, kind: 'agent', provider: 'claude', deskId, name: id });
  const f = fixture(t, JSON.stringify([worker('ada', 'desk-1'), null, { id: 'odd', deskId: 'desk-2', pr: 'nope', pastPrs: 7 }, worker('grace', 'desk-3')]));
  assert.deepEqual([...f.workers.keys()], ['ada', 'odd', 'grace']);
  assert.equal(f.workers.get('grace')!.info.status, 'offline');
});

test('a workers.json that cannot be read is kept aside, and said out loud', (t) => {
  const f = fixture(t, '[{"id":"ada","deskId":"desk-1"');
  assert.equal(f.workers.size, 0);
  assert.equal(readFileSync(`${f.file}.corrupt`, 'utf8'), '[{"id":"ada","deskId":"desk-1"');
  assert.match(f.errors[0], /workers\.json\.corrupt/);
  assert.ok(existsSync(f.file));
});

test('agent-office prune removes nothing when workers.json is there but unreadable', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  const { prune } = await import('../src/server/prune.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-office-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const tree = path.join(dir, '.agent-office', 'worktrees', 'ada-0001');
  git('worktree', 'add', '-q', '-b', 'office/ada-0001', tree);
  mkdirSync(path.join(dir, '.agent-office'), { recursive: true });
  writeFileSync(path.join(dir, '.agent-office', 'workers.json'), '[{"id":"ada","worktree":{"branch":"office/ada-');
  const said: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void said.push(args.join(' '));
  t.after(() => (console.error = realError));
  assert.equal(await prune([dir, '--force']), 1);
  assert.match(said.join('\n'), /can't be read.*Nothing was removed/);
  assert.ok(existsSync(tree), "the worker's worktree is still there");
});
