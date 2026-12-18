// A Claude worker that supervises others starts with Claude Code's advisor on (see workers/advisor.ts),
// for its own session only: nothing is typed into a running one, and no shared settings change.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claude } from '../src/server/providers/claude.js';
import { ADVISOR_MODEL, startsWithAdvisor, supervises } from '../src/server/workers/advisor.js';

const info = (id: string, more: Record<string, unknown> = {}) => ({ id, kind: 'agent', provider: 'claude', ...more }) as never;

test('a worker supervises once anyone on the floor answers to it, at any level', () => {
  const floor = [{ chain: undefined }, { chain: ['boss'] }, { chain: ['mid', 'top'] }];
  assert.equal(supervises('boss', floor), true);
  assert.equal(supervises('top', floor), true);
  assert.equal(supervises('loner', floor), false);
});

test('a Claude worker with people under it, or hired as a project manager, starts with the advisor; nobody else does', () => {
  const floor = [info('boss'), info('pixel', { chain: ['boss'] }), info('cx', { provider: 'codex' }), info('cx2', { chain: ['cx'] })];
  assert.equal(startsWithAdvisor(info('boss'), floor), true);
  assert.equal(startsWithAdvisor(info('pm', { role: 'pm' }), floor), true);
  assert.equal(startsWithAdvisor(info('pixel', { chain: ['boss'] }), floor), false);
  assert.equal(startsWithAdvisor(info('qa', { role: 'qa' }), floor), false);
  assert.equal(startsWithAdvisor(info('cx', { provider: 'codex' }), floor), false);
  assert.equal(startsWithAdvisor(info('sh', { kind: 'shell' }), [info('x', { chain: ['sh'] })]), false);
});

test("the advisor is on the supervisor's command line alone: the settings its account's other workers share don't change", () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'advisor-'));
  const setup = claude.prepare!({ dataDir, dshProfile: 'default' });
  const before = Object.fromEntries(readdirSync(dataDir).map((f) => [f, readFileSync(path.join(dataDir, f), 'utf8')]));
  const run = (supervisor: boolean) => claude.launch({ h: { info: {} } as never, args: [], cwd: '/work', setup, supervisor, prompt: 'go' }).args;

  const boss = run(true);
  const at = boss.indexOf('--advisor');
  assert.deepEqual(boss.slice(at, at + 2), ['--advisor', ADVISOR_MODEL]);
  assert.ok(at < boss.indexOf('--'), 'the flag goes before the prompt');
  // An ordinary worker on the same setup: no advisor of the office's, so its own preference stands.
  const plain = run(false);
  assert.equal(plain.includes('--advisor'), false);
  assert.equal(plain.includes('/advisor'), false);
  // Launching wrote nothing: the hook settings every worker loads don't say advisorModel.
  const after = Object.fromEntries(readdirSync(dataDir).map((f) => [f, readFileSync(path.join(dataDir, f), 'utf8')]));
  assert.deepEqual(after, before);
  for (const text of Object.values(after)) assert.equal(text.includes('advisorModel'), false);
});

test('hiring types nothing into the boss: a draft at its prompt is left alone', async () => {
  // The hire route reaches the boss only through the floor's workers; none of them writes to a terminal.
  const src = readFileSync(path.join(import.meta.dirname, '../src/server/hooks/office-workers.ts'), 'utf8');
  assert.equal(/\.(write|prompt)\(\s*me\.id/.test(src), false);
  assert.equal(src.includes('/advisor'), false);
  const mod = await import('../src/server/workers/advisor.js');
  assert.deepEqual(Object.keys(mod).sort(), ['ADVISOR_MODEL', 'startsWithAdvisor', 'supervises']);
});
