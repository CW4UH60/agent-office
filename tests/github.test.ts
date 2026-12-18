import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Claims, GitHub, MergeWatch, friendlyGhError } from '../src/server/github.js';
import type { GhIssue, GhPull, GhState } from '../src/shared/protocol.js';

const pull = (number: number, state: string): GhPull => ({
  number, title: `PR ${number}`, state, isDraft: false, url: '', author: '', labels: [], reviewDecision: '',
  headRefName: `b${number}`, baseRefName: 'main', createdAt: '', updatedAt: '', additions: 0, deletions: 0,
  checks: 'none', body: '', closes: [],
});
const numbers = (ps: GhPull[]) => ps.map((p) => p.number);

test('a pull request that was open at the last look and is merged now rings once', () => {
  const w = new MergeWatch();
  assert.deepEqual(numbers(w.look([pull(1, 'OPEN'), pull(2, 'MERGED'), pull(3, 'OPEN')])), [], 'nothing rings on the first look');
  assert.deepEqual(numbers(w.look([pull(1, 'MERGED'), pull(2, 'MERGED'), pull(3, 'CLOSED')])), [1]);
  assert.deepEqual(numbers(w.look([pull(1, 'MERGED'), pull(2, 'MERGED')])), []);
});

test('a merge from the PR window rings right away, and not again when GitHub catches up', () => {
  const w = new MergeWatch();
  w.look([pull(5, 'OPEN'), pull(6, 'OPEN')]);
  assert.equal(w.ring(5), true);
  assert.equal(w.ring(5), false);
  // A look that started before the merge still says open; the next one says merged.
  assert.deepEqual(numbers(w.look([pull(5, 'OPEN'), pull(6, 'OPEN')])), []);
  assert.deepEqual(numbers(w.look([pull(5, 'MERGED'), pull(6, 'MERGED')])), [6]);
});

const issue = (number: number, assignees: string[] = []): GhIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', url: '', author: '', labels: [], assignees, createdAt: '', updatedAt: '', body: '', comments: 0,
});
const taken = (is: GhIssue[]) => is.filter((i) => i.taken).map((i) => i.number);

test('an issue a worker took is marked at once, before GitHub has answered', () => {
  const c = new Claims();
  c.take(7);
  assert.deepEqual(taken(c.mark([issue(6), issue(7)])), [7]);
  // A list that comes back while GitHub is still assigning it doesn't have its assignee yet.
  assert.deepEqual(taken(c.mark([issue(6), issue(7)], 1000)), [7]);
});

test('it stays marked over a list asked for before it was assigned, until one asked for after', () => {
  const c = new Claims();
  const answered = c.take(7);
  answered(true, 2000);
  assert.deepEqual(taken(c.mark([issue(7)], 1500)), [7], 'asked before GitHub had it assigned');
  assert.equal(c.has(7), true);
  const fresh = c.mark([issue(7, ['octocat'])], 2500);
  assert.deepEqual(taken(fresh), [], 'GitHub lists its assignee now, which is what keeps it In progress');
  assert.deepEqual(fresh[0].assignees, ['octocat']);
  assert.equal(c.has(7), false);
});

test("an issue GitHub wouldn't assign goes back to where it was", () => {
  const c = new Claims();
  const answered = c.take(7);
  const shown = c.mark([issue(7)]);
  assert.deepEqual(taken(shown), [7]);
  answered(false);
  const back = c.mark(shown);
  assert.deepEqual(taken(back), []);
  assert.equal('taken' in back[0], false);
});

test('handed over twice, the first answer failing leaves the second one standing', () => {
  const c = new Claims();
  const first = c.take(7);
  const second = c.take(7);
  first(false);
  assert.deepEqual(taken(c.mark([issue(7)])), [7]);
  second(true, 3000);
  assert.deepEqual(taken(c.mark([issue(7, ['octocat'])], 3500)), []);
});

test('gh JSON field errors keep the field that failed', () => {
  assert.equal(
    friendlyGhError('Unknown JSON field: "headRefOid"\nAvailable fields:\n  title\n  updatedAt\n  url'),
    'Unknown JSON field: "headRefOid"',
  );
});

test('pull request listing works when older gh versions reject optional fields', async () => {
  const unsupported = new Set(['url', 'headRefOid', 'updatedAt', 'statusCheckRollup', 'closingIssuesReferences']);
  const calls: string[] = [];
  const runner = async (args: string[]) => {
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'acme/app', squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false });
    assert.deepEqual(args.slice(0, 2), ['pr', 'list']);
    const fields = String(args.at(-1)).split(',');
    calls.push(fields.join(','));
    const bad = fields.find((f) => unsupported.has(f));
    if (bad) throw new Error(`Unknown JSON field: "${bad}"`);
    if (args[args.indexOf('--state') + 1] !== 'open') return '[]';
    return JSON.stringify([
      {
        number: 7,
        title: 'Fix login',
        state: 'OPEN',
        isDraft: false,
        author: { login: 'ada' },
        labels: [{ name: 'bug', color: 'd73a4a' }],
        reviewDecision: '',
        headRefName: 'fix-login',
        baseRefName: 'main',
        createdAt: '2026-01-01T00:00:00Z',
        additions: 4,
        deletions: 2,
        body: 'Closes #1',
      },
    ]);
  };
  let pulls: GhState<GhPull> | undefined;
  const github = new GitHub('/repo', () => {}, (state) => (pulls = state), runner);

  await (github as unknown as { refreshPulls(): Promise<void> }).refreshPulls();

  assert.equal(pulls?.error, undefined);
  assert.equal(pulls?.items.length, 1);
  assert.equal(pulls?.items[0].url, 'https://github.com/acme/app/pull/7');
  assert.equal(pulls?.items[0].updatedAt, '2026-01-01T00:00:00Z');
  assert.equal(pulls?.items[0].checks, 'none');
  assert.ok(calls.some((fields) => !fields.includes('url') && !fields.includes('updatedAt')));
});

test('a new issue and a new label are made through gh, as plain strings', async () => {
  const calls: string[][] = [];
  let listed = 0;
  const runner = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'issue' && args[1] === 'list') {
      listed++;
      return args[args.indexOf('--state') + 1] === 'open' && listed > 2 ? JSON.stringify([{ number: 41, title: 'Dark mode', state: 'OPEN', labels: [] }]) : '[]';
    }
    if (args.includes('repos/{owner}/{repo}/labels?per_page=100')) return '{"name":"bug","color":"d73a4a","description":""}\n';
    if (args.includes('repos/{owner}/{repo}/issues')) return '{"number":41,"url":"https://github.com/acme/app/issues/41"}';
    if (args.includes('repos/{owner}/{repo}/labels')) return '{"name":"design","color":"1d76db","description":"Needs a designer"}';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  let issues: GhState<GhIssue> | undefined;
  const github = new GitHub('/repo', (s) => (issues = s), () => {}, runner);

  assert.deepEqual(await github.newIssue('Dark mode', '@notes.md {owner}', ['bug', 'design']), { number: 41, url: 'https://github.com/acme/app/issues/41' });
  const made = calls.find((a) => a.includes('repos/{owner}/{repo}/issues'))!;
  assert.deepEqual(made.slice(0, 4), ['api', '--method', 'POST', 'repos/{owner}/{repo}/issues']);
  // -f, never -F: a description that starts with @ is not a file to read.
  assert.deepEqual(made.slice(4, 12), ['-f', 'title=Dark mode', '-f', 'body=@notes.md {owner}', '-f', 'labels[]=bug', '-f', 'labels[]=design']);
  // The first look was asked before it was there, so the board looks again and has it.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(issues?.items.map((i) => i.number), [41]);

  assert.deepEqual(await github.newLabel('Bug', '#d73a4a', ''), { error: "There's already a label named “Bug”" });
  assert.deepEqual(await github.newLabel('design', '#1D76DB', 'Needs a designer'), { label: { name: 'design', color: '#1d76db', description: 'Needs a designer' } });
  assert.deepEqual(calls.findLast((a) => a.includes('repos/{owner}/{repo}/labels'))!.slice(4, 10), ['-f', 'name=design', '-f', 'color=1d76db', '-f', 'description=Needs a designer']);
  // The picker's list is asked for again, now that there's one more.
  const lists = () => calls.filter((a) => a.includes('repos/{owner}/{repo}/labels?per_page=100')).length;
  const before = lists();
  await github.repoLabels();
  assert.equal(lists(), before + 1);
});

test("GitHub's answer to a label name that's taken says so", async () => {
  const runner = async (args: string[]) => {
    if (args.includes('repos/{owner}/{repo}/labels?per_page=100')) return '';
    throw new Error('gh: Validation Failed (HTTP 422)');
  };
  const github = new GitHub('/repo', () => {}, () => {}, runner);
  assert.match((await github.newLabel('bug', 'd73a4a', '')).error ?? '', /already a label named “bug”/);
});
