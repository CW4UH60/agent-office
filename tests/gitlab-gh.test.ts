import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GitHub } from '../src/server/github.js';
import { closingIssues, gitlabGh, mergeStateOf, unifiedDiff } from '../src/server/gitlab-gh.js';
import type { GhIssue, GhPull, GhState } from '../src/shared/protocol.js';

const HOST = 'gitlab.test';
const remote = { host: HOST, path: 'group/app', url: `https://${HOST}/group/app`, key: `${HOST}/group/app` };
const claude = { host: HOST, username: 'claude.office', token: 'glpat-claude-000000000001' };
const codex = { host: HOST, username: 'codex.office', token: 'glpat-codex-0000000000002' };
const WEB = `https://${HOST}/group/app`;

const user = (username: string) => ({ id: username.length, username, name: username });
const label = (name: string, color: string) => ({ name, color, description: `${name} things` });

/** GitLab's answers, by path without the query. Remembers every request. */
function gitlab(routes: Record<string, unknown>, status: Record<string, number> = {}) {
  const asked: { url: string; method: string; token: string | null; redirect?: RequestRedirect; body?: any }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const method = init?.method ?? 'GET';
    const sent = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    asked.push({ url, method, token: headers.get('PRIVATE-TOKEN'), redirect: init?.redirect, body: sent });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace('/api/v4/', ''));
    // A write is answered by "<METHOD> <path>", a read by its path.
    const key = method === 'GET' ? path : `${method} ${path}`;
    if (status[key]) return new Response(JSON.stringify({ message: status[key] === 401 ? '401 Unauthorized' : '405 Method Not Allowed' }), { status: status[key] });
    if (!(key in routes)) return new Response(JSON.stringify({ message: '404 Not found' }), { status: 404 });
    const v = routes[key];
    const body = typeof v === 'function' ? (v as (u: URL, sent: any) => unknown)(u, sent) : v;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers: { 'x-next-page': '' } });
  }) as typeof fetch;
  return { fetchFn, asked };
}

const P = 'projects/group/app';
const routes: Record<string, unknown> = {
  user: user('claude.office'),
  [P]: { path_with_namespace: 'group/app', squash_option: 'default_off', merge_method: 'merge' },
  [`${P}/issues`]: (u: URL) =>
    u.searchParams.get('state') === 'opened'
      ? [{ iid: 12, title: 'Login redirect loops', state: 'opened', web_url: `${WEB}/-/issues/12`, author: user('wcpurser'), labels: [label('bug', '#d73a4a')], assignees: [user('claude.office')], created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z', description: 'It loops.', user_notes_count: 2 }]
      : [{ iid: 3, title: 'Old one', state: 'closed', web_url: `${WEB}/-/issues/3`, author: user('wcpurser'), labels: [], assignees: [], created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-02T10:00:00Z', description: null, user_notes_count: 0 }],
  [`${P}/merge_requests`]: (u: URL) =>
    ({
      opened: [{ iid: 7, title: 'Fix login redirect', state: 'opened', draft: false, web_url: `${WEB}/-/merge_requests/7`, author: user('claude.office'), labels: [label('bug', '#d73a4a')], source_branch: 'office/byte', target_branch: 'main', sha: 'abc123', created_at: '2026-12-03T10:00:00Z', updated_at: '2026-12-03T11:00:00Z', description: 'Closes #12, fixes #4 and #5.\n\nSee #9 too.' }],
      merged: [{ iid: 6, title: 'Earlier fix', state: 'merged', draft: false, web_url: `${WEB}/-/merge_requests/6`, author: user('codex.office'), labels: [], source_branch: 'office/mochi', target_branch: 'main', sha: 'def456', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z', description: '' }],
      closed: [{ iid: 5, title: 'Abandoned', state: 'closed', work_in_progress: true, web_url: `${WEB}/-/merge_requests/5`, author: user('wcpurser'), labels: [], source_branch: 'try', target_branch: 'main', sha: '000', created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z', description: '' }],
    })[u.searchParams.get('state') as string],
  [`${P}/merge_requests/7/pipelines`]: [{ id: 99, status: 'failed', web_url: `${WEB}/-/pipelines/99` }],
  [`${P}/merge_requests/7/approvals`]: { approved: true, approvals_left: 0, approved_by: [{ user: user('wcpurser') }] },
  [`${P}/merge_requests/7`]: { iid: 7, state: 'opened', draft: false, description: 'Closes #12', source_branch: 'office/byte', target_branch: 'main', web_url: `${WEB}/-/merge_requests/7`, detailed_merge_status: 'mergeable', head_pipeline: { id: 99, status: 'failed', web_url: `${WEB}/-/pipelines/99` }, updated_at: '2026-12-03T11:00:00Z' },
  [`${P}/merge_requests/7/notes`]: [
    { id: 1, system: true, body: 'added 1 commit', author: user('claude.office'), created_at: '2026-12-03T10:01:00Z' },
    { id: 2, body: 'Looks right to me', author: user('wcpurser'), created_at: '2026-12-03T10:02:00Z' },
    { id: 3, type: 'DiffNote', body: 'Typo here', author: user('wcpurser'), created_at: '2026-12-03T10:03:00Z' },
  ],
  [`${P}/merge_requests/7/commits`]: [{ id: 'a' }, { id: 'b' }],
  [`${P}/pipelines/99/jobs`]: [
    { name: 'test', stage: 'verify', status: 'success', web_url: `${WEB}/-/jobs/1` },
    { name: 'lint', stage: 'verify', status: 'failed', allow_failure: true, web_url: `${WEB}/-/jobs/2` },
    { name: 'deploy', stage: 'deploy', status: 'manual', web_url: `${WEB}/-/jobs/3` },
    { name: 'e2e', stage: 'verify', status: 'failed', web_url: `${WEB}/-/jobs/4` },
  ],
  [`${P}/merge_requests/7/discussions`]: [
    {
      notes: [
        { id: 3, type: 'DiffNote', body: 'Typo here', author: user('wcpurser'), created_at: '2026-12-03T10:03:00Z', position: { new_path: 'src/login.ts', old_path: 'src/login.ts', new_line: 14, old_line: null } },
        { id: 4, type: 'DiffNote', body: 'Fixed', author: user('claude.office'), created_at: '2026-12-03T10:04:00Z', position: { new_path: 'src/login.ts', old_path: 'src/login.ts', new_line: 14, old_line: null } },
      ],
    },
    { notes: [{ id: 5, type: 'DiffNote', body: 'Why gone?', author: user('wcpurser'), created_at: '2026-12-03T10:05:00Z', position: { new_path: 'old.ts', old_path: 'old.ts', new_line: null, old_line: 3 } }] },
    { notes: [{ id: 6, body: 'plain thread', author: user('wcpurser'), created_at: '2026-12-03T10:06:00Z' }] },
  ],
  [`${P}/merge_requests/7/diffs`]: [
    { old_path: 'src/login.ts', new_path: 'src/login.ts', diff: '@@ -1 +1 @@\n-a\n+b\n' },
    { old_path: 'new.ts', new_path: 'new.ts', new_file: true, b_mode: '100644', diff: '@@ -0,0 +1 @@\n+x\n' },
  ],
  [`${P}/issues/12`]: { iid: 12, state: 'opened', description: 'It loops.', web_url: `${WEB}/-/issues/12` },
  [`${P}/issues/12/notes`]: [
    { id: 20, body: 'Seen it too', author: user('codex.office'), created_at: '2026-12-02T09:00:00Z' },
    { id: 21, system: true, body: 'assigned to @claude.office', author: user('wcpurser'), created_at: '2026-12-02T09:01:00Z' },
  ],
  [`${P}/labels`]: [label('bug', '#d73a4a'), label('ready', '#0e8a16')],
};

const chris = { host: HOST, username: 'wcpurser', token: 'glpat-chris-00000000000003' };

function boards(routesHere = routes, opts: { remoteAs?: string; logins?: typeof claude[]; status?: Record<string, number>; actAs?: typeof claude } = {}) {
  const lab = gitlab(routesHere, opts.status);
  const runner = gitlabGh(remote, (host) => (opts.logins ?? [claude, codex]).filter((l) => l.host === host), opts.remoteAs, { fetchFn: lab.fetchFn, actAs: (host) => (opts.actAs?.host === host ? opts.actAs : undefined) });
  let issues: GhState<GhIssue> | undefined;
  let pulls: GhState<GhPull> | undefined;
  const github = new GitHub(tmpdir(), (s) => (issues = s), (s) => (pulls = s), runner);
  return { github, runner, asked: lab.asked, issues: () => issues!, pulls: () => pulls! };
}

test("a GitLab floor's issue and merge request boards fill from its GitLab, as its identity", async () => {
  const b = boards(routes, { remoteAs: 'codex.office' });
  await b.github.refresh();
  const issues = b.issues();
  assert.equal(issues.error, undefined);
  assert.deepEqual(
    issues.items.map((i) => [i.number, i.state, i.author, i.assignees, i.labels, i.comments, i.url]),
    [
      [12, 'OPEN', 'wcpurser', ['claude.office'], [{ name: 'bug', color: '#d73a4a' }], 2, `${WEB}/-/issues/12`],
      [3, 'CLOSED', 'wcpurser', [], [], 0, `${WEB}/-/issues/3`],
    ],
  );
  const pulls = b.pulls();
  assert.equal(pulls.error, undefined);
  const [open, merged, closed] = pulls.items;
  assert.deepEqual([open.number, open.state, open.isDraft, open.headRefName, open.headRefOid, open.baseRefName, open.reviewDecision, open.checks], [7, 'OPEN', false, 'office/byte', 'abc123', 'main', 'APPROVED', 'fail']);
  assert.deepEqual(open.closes, [12, 4, 5], 'what its description closes, not every issue it names');
  assert.deepEqual([merged.number, merged.state, merged.checks], [6, 'MERGED', 'none']);
  assert.deepEqual([closed.number, closed.state, closed.isDraft], [5, 'CLOSED', true]);
  // Only ever its own GitLab's API, as the identity the floor was cloned as, and no redirect followed.
  assert.ok(b.asked.length > 0);
  for (const a of b.asked) {
    assert.ok(a.url.startsWith(`https://${HOST}/api/v4/`), a.url);
    assert.equal(a.token, codex.token);
    assert.equal(a.redirect, 'manual');
  }
});

test('a merge request window: its conversation, approvals, jobs, line comments and diff', async () => {
  const b = boards();
  const d = await b.github.pullDetail(7);
  assert.deepEqual([d.number, d.state, d.mergeable, d.mergeStateStatus, d.commits, d.reviewDecision, d.viewer], [7, 'OPEN', 'MERGEABLE', 'CLEAN', 2, 'APPROVED', 'claude.office']);
  assert.deepEqual(d.repo, { nameWithOwner: 'group/app', methods: ['squash', 'merge'] });
  // GitLab's own notes and line comments aren't the conversation.
  assert.deepEqual(d.comments.map((c) => [c.author, c.body, c.url]), [['wcpurser', 'Looks right to me', `${WEB}/-/merge_requests/7#note_2`]]);
  assert.deepEqual(d.reviews.map((r) => [r.author, r.state]), [['wcpurser', 'APPROVED']]);
  assert.deepEqual(
    d.checks.map((c) => [c.name, c.state]),
    [
      ['verify / test', 'pass'],
      ['verify / lint', 'skip'],
      ['deploy / deploy', 'skip'],
      ['verify / e2e', 'fail'],
    ],
  );
  assert.deepEqual(
    d.reviewComments.map((c) => [c.id, c.replyTo, c.path, c.line, c.side, c.author]),
    [
      [3, undefined, 'src/login.ts', 14, 'RIGHT', 'wcpurser'],
      [4, 3, 'src/login.ts', 14, 'RIGHT', 'claude.office'],
      [5, undefined, 'old.ts', 3, 'LEFT', 'wcpurser'],
    ],
  );
  const diff = await b.github.pullDiff(7);
  assert.equal(diff, 'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+x\n');
});

test("an issue's window and the label picker", async () => {
  const b = boards();
  const i = await b.github.issueDetail(12);
  assert.deepEqual([i.number, i.state, i.body, i.viewer], [12, 'OPEN', 'It loops.', 'claude.office']);
  assert.deepEqual(i.comments.map((c) => [c.author, c.body]), [['codex.office', 'Seen it too']]);
  assert.deepEqual(await b.github.repoLabels(), [
    { name: 'bug', color: '#d73a4a', description: 'bug things' },
    { name: 'ready', color: '#0e8a16', description: 'ready things' },
  ]);
});

test('without an identity, or with a token GitLab turns down, the boards say what to do', async () => {
  const none = boards(routes, { logins: [] });
  await none.github.refresh();
  assert.match(none.issues().error!, /no GitLab identity there.*Secrets/);
  assert.equal(none.asked.length, 0);

  const refused = boards(routes, { status: { [`${P}/issues`]: 401, [`${P}/merge_requests`]: 401 } });
  await refused.github.refresh();
  assert.match(refused.issues().error!, /gitlab\.test turned down claude\.office's token/);
  assert.match(refused.pulls().error!, /turned down/);
});

test('without an identity picked for board actions, they say how to pick one, and nothing is changed', async () => {
  const b = boards();
  const said = await b.github.merge(7, 'squash', true, false);
  assert.match(said!, /Board actions on gitlab\.test act as a GitLab identity an admin picks.*tick/);
  assert.match((await b.github.comment('issue', 12, 'hi')).error!, /Board actions/);
  assert.ok(b.asked.every((a) => a.method === 'GET'));
});

/** The stand-in GitLab, taking writes too. */
const writable: Record<string, unknown> = {
  ...routes,
  'user': user('wcpurser'),
  [`POST ${P}/issues/12/notes`]: (_u: URL, sent: any) => ({ id: 31, body: sent.body, author: user('wcpurser'), created_at: '2026-12-07T19:00:00Z' }),
  [`POST ${P}/merge_requests/12/notes`]: (_u: URL, sent: any) => ({ id: 32, body: sent.body, author: user('wcpurser'), created_at: '2026-12-07T19:00:00Z' }),
  [`POST ${P}/merge_requests/7/notes`]: (_u: URL, sent: any) => ({ id: 33, body: sent.body, author: user('wcpurser'), created_at: '2026-12-07T19:00:00Z' }),
  [`PUT ${P}/merge_requests/7`]: (_u: URL, sent: any) => ({ iid: 7, labels: sent.add_labels ? ['bug', ...String(sent.add_labels).split(',')] : sent.remove_labels ? [] : ['bug'], state: sent.state_event === 'close' ? 'closed' : 'opened', source_branch: 'office/byte', source_project_id: 1, target_project_id: 1 }),
  [`PUT ${P}/issues/12`]: (_u: URL, sent: any) => ({ iid: 12, labels: ['bug'], state: sent.state_event === 'close' ? 'closed' : 'opened' }),
  [`PUT ${P}/merge_requests/7/merge`]: { iid: 7, state: 'merged' },
  [`DELETE ${P}/repository/branches/office/byte`]: '',
  [`${P}/issues/12`]: { iid: 12, state: 'opened', description: 'It loops.', web_url: `${WEB}/-/issues/12`, assignees: [{ id: 5, username: 'claude.office' }] },
};

test('board actions act as the identity picked for them, on the issue or merge request meant', async () => {
  const b = boards(writable, { actAs: chris });
  const asChris = () => b.asked.filter((a) => a.method !== 'GET').every((a) => a.token === chris.token);

  // A comment on issue #12 and one on merge request !12 go to different places.
  const onIssue = await b.github.comment('issue', 12, 'On it');
  assert.deepEqual([onIssue.comment?.author, onIssue.comment?.url], ['wcpurser', `${WEB}/-/issues/12#note_31`]);
  const onMr = await b.github.comment('pull', 12, 'Looks good');
  assert.deepEqual([onMr.comment?.author, onMr.comment?.url], ['wcpurser', `${WEB}/-/merge_requests/12#note_32`]);

  // Labels on a merge request: added, then taken off, with the project's colors.
  const added = await b.github.setLabels('pull', 7, ['ready'], []);
  assert.deepEqual(added.labels, [
    { name: 'bug', color: '#d73a4a' },
    { name: 'ready', color: '#0e8a16' },
  ]);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'PUT')?.body, { add_labels: 'ready' });
  const taken = await b.github.setLabels('pull', 7, [], ['bug']);
  assert.deepEqual(taken.labels, []);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'PUT')?.body, { remove_labels: 'bug' });

  // Merged squashed, the branch going too; or once the pipeline passes.
  assert.equal(await b.github.merge(7, 'squash', true, false), undefined);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'PUT' && a.url.endsWith('/merge'))?.body, { squash: true, should_remove_source_branch: true });
  assert.equal(await b.github.merge(7, 'merge', false, true), undefined);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'PUT' && a.url.endsWith('/merge'))?.body, { squash: false, should_remove_source_branch: false, auto_merge: true, merge_when_pipeline_succeeds: true });

  // Closed with a comment first; a merge request's branch goes when asked.
  assert.equal(await b.github.close('issue', 12, { comment: 'Fixed by !7', reason: 'completed' }), undefined);
  assert.deepEqual(b.asked.filter((a) => a.method !== 'GET').slice(-2).map((a) => [a.method, a.url.replace(/^.*\/api\/v4\//, ''), a.body]), [
    ['POST', 'projects/group%2Fapp/issues/12/notes', { body: 'Fixed by !7' }],
    ['PUT', 'projects/group%2Fapp/issues/12', { state_event: 'close' }],
  ]);
  assert.equal(await b.github.close('pull', 7, { deleteBranch: true }), undefined);
  assert.match(b.asked.findLast((a) => a.method === 'DELETE')?.url ?? '', /repository\/branches\/office%2Fbyte$/);

  // A worker takes the issue: it's assigned to the person too, beside whoever had it.
  assert.equal(await b.github.claim(12), undefined);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'PUT')?.body, { assignee_ids: [5, 8] });

  // Comments from the office appear as the person; reading still goes as the floor's identity.
  assert.equal((await b.github.issueDetail(12)).viewer, 'wcpurser');
  assert.ok(asChris());
  const lists = b.asked.filter((a) => a.method === 'GET' && /\/(issues|merge_requests)\?/.test(a.url));
  assert.ok(lists.length && lists.every((a) => a.token === claude.token), "the boards' lists are read as the floor's identity");
});

test('a new issue and a new label on a GitLab floor, as the identity board actions act as', async () => {
  const b = boards(
    {
      ...routes,
      [`POST ${P}/issues`]: (_u: URL, sent: any) => ({ iid: 13, web_url: `${WEB}/-/issues/13`, title: sent.title }),
      [`POST ${P}/labels`]: (_u: URL, sent: any) => ({ name: sent.name, color: sent.color, description: sent.description ?? null }),
    },
    { actAs: chris },
  );
  assert.deepEqual(await b.github.newIssue('Dark mode', 'Please.', ['bug', 'ready']), { number: 13, url: `${WEB}/-/issues/13` });
  const issue = b.asked.findLast((a) => a.method === 'POST')!;
  assert.deepEqual([issue.url.replace(/^.*\/api\/v4\//, ''), issue.body, issue.token], ['projects/group%2Fapp/issues', { title: 'Dark mode', description: 'Please.', labels: 'bug,ready' }, chris.token]);

  assert.deepEqual(await b.github.newLabel('design', 'A2EEEF', 'Needs a designer'), { label: { name: 'design', color: '#a2eeef', description: 'Needs a designer' } });
  const label = b.asked.findLast((a) => a.method === 'POST')!;
  assert.deepEqual([label.url.replace(/^.*\/api\/v4\//, ''), label.body, label.token], ['projects/group%2Fapp/labels', { name: 'design', color: '#a2eeef', description: 'Needs a designer' }, chris.token]);
  // One the project has already isn't asked for.
  assert.deepEqual(await b.github.newLabel('BUG', '#000000', ''), { error: "There's already a label named “BUG”" });
  assert.match((await b.github.newLabel('a,b', '#000000', '')).error ?? '', /can't have a comma/);

  // Without an identity picked for board actions, nothing is made.
  const none = boards(routes);
  assert.match((await none.github.newIssue('x', '', [])).error ?? '', /Board actions on gitlab\.test act as/);
  assert.equal(none.asked.filter((a) => a.method !== 'GET').length, 0);
});

test("the review panel's review is a comment on the merge request, from its file", async () => {
  const b = boards(writable, { actAs: chris });
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'review-')), 'review.md');
  writeFileSync(file, '## Correctness\n- fine');
  assert.equal(await b.github.review(7, file), `${WEB}/-/merge_requests/7#note_33`);
  assert.deepEqual(b.asked.findLast((a) => a.method === 'POST')?.body, { body: '## Correctness\n- fine' });
});

test('GitLab saying no to a merge is said plainly', async () => {
  const b = boards(writable, { actAs: chris, status: { [`PUT ${P}/merge_requests/7/merge`]: 405 } });
  assert.match((await b.github.merge(7, 'squash', false, false))!, /GitLab won't merge !7 yet/);
});

test('the pieces', () => {
  assert.deepEqual(closingIssues('Fixes #1\nresolves #2, #3 and #4. implements #8\nsee #5, related to #6, Closing: #7'), [1, 2, 3, 4, 8, 7]);
  assert.deepEqual(closingIssues(''), []);
  assert.deepEqual(mergeStateOf({ detailed_merge_status: 'conflict' }), { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
  assert.deepEqual(mergeStateOf({ detailed_merge_status: 'need_rebase' }).mergeStateStatus, 'BEHIND');
  assert.deepEqual(mergeStateOf({ detailed_merge_status: 'ci_must_pass' }).mergeStateStatus, 'BLOCKED');
  assert.deepEqual(mergeStateOf({ detailed_merge_status: 'checking' }), { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' });
  assert.equal(unifiedDiff({ old_path: 'gone.ts', new_path: 'gone.ts', deleted_file: true, a_mode: '100644', diff: '@@ -1 +0,0 @@\n-x' }), 'diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n');
});
