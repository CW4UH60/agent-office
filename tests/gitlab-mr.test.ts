// Stage 3 of GitLab floors: a worker's merge request opened from its desk or the Changes window,
// gh routed to a floor's GitLab, merge requests a worker opens itself, and GitLab's words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gh, routeGh } from '../src/server/github.js';
import { gitlabGh } from '../src/server/gitlab-gh.js';
import { readPrRequest } from '../src/server/office-workers.js';
import { ownPr } from '../src/server/workers/pr.js';
import { gitlabWords, mrWords, onGitLab } from '../src/shared/forge-words.js';

const HOST = 'gitlab.test';
const remote = { host: HOST, path: 'group/app', url: `https://${HOST}/group/app`, key: `${HOST}/group/app` };
const office = { host: HOST, username: 'claude.office', token: 'glpat-office-0000000000001' };
const WEB = `https://${HOST}/group/app`;
const P = 'projects/group/app';

/** A stand-in GitLab that keeps the merge requests opened on it. */
function gitlab() {
  const asked: { method: string; key: string; token: string | null; body?: any }[] = [];
  const mrs: any[] = [{ iid: 3, source_branch: 'office/old', web_url: `${WEB}/-/merge_requests/3`, state: 'opened', description: 'Old body', title: 'Old' }];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const key = decodeURIComponent(u.pathname.replace('/api/v4/', ''));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    asked.push({ method, key, token: new Headers(init?.headers).get('PRIVATE-TOKEN'), body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (method === 'GET' && key === P) return json({ path_with_namespace: 'group/app', default_branch: 'trunk' });
    if (method === 'GET' && key === `${P}/merge_requests`) return json(mrs.filter((m) => m.state === 'opened' && (!u.searchParams.get('source_branch') || m.source_branch === u.searchParams.get('source_branch'))));
    if (method === 'POST' && key === `${P}/merge_requests`) {
      if (mrs.some((m) => m.state === 'opened' && m.source_branch === body.source_branch)) return json({ message: ['Another open merge request already exists for this source branch'] }, 409);
      const made = { iid: mrs.length + 3, web_url: `${WEB}/-/merge_requests/${mrs.length + 3}`, state: 'opened', ...body };
      mrs.push(made);
      return json(made, 201);
    }
    const one = /^projects\/group\/app\/merge_requests\/(\d+)$/.exec(key);
    const mr = one && mrs.find((m) => m.iid === Number(one[1]));
    if (mr && method === 'PUT') return json(Object.assign(mr, body));
    if (mr && method === 'GET') return json({ ...mr, target_branch: 'trunk' });
    if (method === 'GET' && /\/(notes|commits)$/.test(key)) return json([]);
    return json({ message: '404 Not found' }, 404);
  }) as typeof fetch;
  return { fetchFn, asked, mrs };
}

/** What Floor.prAs hands over for a worker: its own GitLab identity. */
const asWorker = { AGENT_OFFICE_GITLAB_USER: 'codex.office', AGENT_OFFICE_GITLAB_TOKEN: 'glpat-codex-000000000002' };

test("a worker's merge request is opened as its own identity, into the project's default branch unless told", async () => {
  const lab = gitlab();
  const run = gitlabGh(remote, () => [office], 'claude.office', { fetchFn: lab.fetchFn });
  const url = await run(['pr', 'create', '--head', 'office/byte', '--title', 'Fix login', '--body', 'Closes #12'], '/x', 60_000, asWorker);
  assert.equal(url, `${WEB}/-/merge_requests/4\n`);
  const post = lab.asked.find((a) => a.method === 'POST')!;
  assert.equal(post.token, asWorker.AGENT_OFFICE_GITLAB_TOKEN);
  assert.deepEqual(post.body, { source_branch: 'office/byte', target_branch: 'trunk', title: 'Fix login', description: 'Closes #12', remove_source_branch: true });

  // A second press, or one opened by hand: the one the branch has.
  assert.equal(await run(['pr', 'create', '--head', 'office/byte', '--base', 'main', '--title', 'again', '--body', ''], '/x', 60_000, asWorker), `${WEB}/-/merge_requests/4\n`);
  assert.deepEqual(JSON.parse(await run(['pr', 'list', '--head', 'office/byte', '--state', 'open', '--limit', '1', '--json', 'number,url'], '/x')), [{ number: 4, url: `${WEB}/-/merge_requests/4` }]);
  assert.deepEqual(JSON.parse(await run(['pr', 'list', '--head', 'nothing', '--state', 'open', '--limit', '1', '--json', 'number,url'], '/x')), []);

  // Without an identity handed over, the floor's own opens it.
  await run(['pr', 'create', '--head', 'office/mochi', '--base', 'main', '--title', 'T', '--body', 'B'], '/x');
  assert.equal(lab.asked.findLast((a) => a.method === 'POST')?.token, office.token);
});

test('a merge request is read by its number or URL, and its description changed', async () => {
  const lab = gitlab();
  const run = gitlabGh(remote, () => [office], undefined, { fetchFn: lab.fetchFn });
  assert.equal(await run(['pr', 'view', `${WEB}/-/merge_requests/3`, '--json', 'body', '--jq', '.body'], '/x'), 'Old body\n');
  const v = JSON.parse(await run(['pr', 'view', '3', '--json', 'url,state'], '/x'));
  assert.deepEqual([v.url, v.state], [`${WEB}/-/merge_requests/3`, 'OPEN']);
  assert.equal(await run(['pr', 'edit', `${WEB}/-/merge_requests/3`, '--body', 'New body'], '/x', 60_000, asWorker), '');
  assert.equal(lab.mrs[0].description, 'New body');
  assert.equal(lab.asked.findLast((a) => a.method === 'PUT')?.token, asWorker.AGENT_OFFICE_GITLAB_TOKEN);
});

test("gh run in a GitLab floor's checkout, or a worktree in it, is answered by that floor's GitLab", async () => {
  const floor = mkdtempSync(path.join(tmpdir(), 'routed-'));
  const seen: string[] = [];
  routeGh(floor, async (args, cwd) => {
    seen.push(`${args.join(' ')} @ ${path.relative(floor, cwd) || '.'}`);
    return 'answered\n';
  });
  try {
    assert.equal(await gh(['pr', 'list'], floor), 'answered\n');
    assert.equal(await gh(['pr', 'create'], path.join(floor, '.agent-office', 'worktrees', 'byte')), 'answered\n');
    assert.deepEqual(seen, ['pr list @ .', `pr create @ ${path.join('.agent-office', 'worktrees', 'byte')}`]);
    // A folder that only starts with the same name isn't inside it.
    routeGh(`${floor}-other`, async () => 'other\n');
    assert.equal(await gh(['x'], `${floor}-other`), 'other\n');
    assert.equal(seen.length, 2);
  } finally {
    routeGh(floor, undefined);
    routeGh(`${floor}-other`, undefined);
  }
});

test('a merge request a worker opens itself with glab is its own; its URL links one by hand', () => {
  const mr = `${WEB}/-/merge_requests/9`;
  assert.deepEqual(ownPr('glab mr create --fill --yes', `Creating merge request for office/byte into main in group/app\n\n!9 Fix login (office/byte)\n ${mr}\n`), { repo: `${HOST}/group/app`, number: 9, url: mr });
  assert.deepEqual(ownPr('git push -u origin x && glab  mr  create -f', `remote: To create a merge request for x, visit:\nremote:   ${WEB}/-/merge_requests/new?merge_request%5Bsource_branch%5D=x\n${mr}`)?.number, 9);
  assert.equal(ownPr('glab mr view 9', mr), undefined);
  assert.equal(ownPr('grep -rn "glab mr create" docs', mr), undefined);
  // Subgroups and a port are part of where it is.
  assert.equal(ownPr('glab mr create -f', 'https://git.example.com:8443/a/b/c/-/merge_requests/2')?.repo, 'git.example.com:8443/a/b/c');

  assert.deepEqual(readPrRequest({ pr: `${mr}#note_5` }), { pr: 9, repo: `${HOST}/group/app` });
  assert.deepEqual(readPrRequest({ pr: 'https://github.com/acme/app/pull/12' }), { pr: 12, repo: 'acme/app' });
});

test("GitLab's words on a GitLab floor", () => {
  assert.equal(mrWords('Sam opened PR #12 for Byte'), 'Sam opened MR !12 for Byte');
  assert.equal(mrWords('🔀 Open PR… · 2 PRs · Close this pull request · Pull requests · Open on GitHub'), '🔀 Open MR… · 2 MRs · Close this merge request · Merge requests · Open on GitLab');
  assert.equal(mrWords('APR SPRING'), 'APR SPRING');
  assert.deepEqual(["Couldn't load from GitHub", 'GitHub did not take the labels', 'Posts to GitHub as @sam'].map(gitlabWords), ["Couldn't load from GitLab", 'GitLab did not take the labels', 'Posts to GitLab as @sam']);
  // The board's own name: its sign, its window, the hint when you look at it, the menu.
  assert.deepEqual(['Pull Requests', '🔀 Pull request board', 'Pull requests board', '🔀 at the PR board', 'Refresh from GitHub'].map(mrWords), ['Merge Requests', '🔀 Merge request board', 'Merge requests board', '🔀 at the MR board', 'Refresh from GitLab']);
  // A map's own name for the board stays.
  assert.equal(mrWords('🔀 Docking requests'), '🔀 Docking requests');
  assert.equal(mrWords('No open PRs'), 'No open MRs');
  assert.deepEqual(['https://gitlab.purser.cloud/a/b.git', 'git@gitlab.purser.cloud:a/b.git', 'https://github.com/a/b.git', 'git@github.com:a/b.git', '', undefined, '/srv/repo'].map(onGitLab), [true, true, false, false, false, false, false]);
});

test("a worker's merge request goes out as the GitLab identity Secrets grants it, as Secrets picks it", async () => {
  const { workerLogin, asGitLab } = await import('../src/server/gitlab-workers.js');
  const { Secrets } = await import('../src/server/secrets.js');
  // A real Secrets, whose stand-in GitLab says a token is the user named after glpat-.
  const secrets = new Secrets(mkdtempSync(path.join(tmpdir(), 'gitlab-mr-secrets-')), 'ab'.repeat(32), async (_host, token) => {
    const username = token.replace(/^glpat-/, '');
    return { username, name: username, email: `${username}@example.com` };
  });
  const id = (username: string, rules: object[], host = HOST) => secrets.save('Chris', { kind: 'gitlab', host, value: `glpat-${username}`, rules });
  await id('claude.office', [{ agent: 'claude' }]);
  await id('codex.office', [{ agent: 'codex' }]);
  await id('fmpp.claude', [{ agent: 'claude', floor: 'fmpp' }]);
  await id('wcpurser', []);
  await secrets.save('Chris', { kind: 'env', name: 'DEPLOY_TOKEN', value: 'x', rules: [{}] });
  // An identity on another GitLab, granted to everyone, is no one's here; a Variable isn't an identity.
  await id('elsewhere', [{}], 'other.test');
  const who = (agent: string, floor = 'app', wid = 'w1') => workerLogin(secrets, { id: wid, agent, floor }, HOST)?.username;
  assert.equal(who('claude'), 'claude.office');
  assert.equal(who('codex'), 'codex.office');
  assert.equal(who('claude', 'fmpp'), 'fmpp.claude', 'the more pointed rule wins');
  assert.equal(who('opencode'), undefined, 'nobody granted: the floor opens it');
  const as = asGitLab({ host: HOST, username: 'codex.office', token: 'glpat-codex' });
  assert.equal(as.env.AGENT_OFFICE_GITLAB_USER, 'codex.office');
  assert.equal(as.env.AGENT_OFFICE_GITLAB_TOKEN, 'glpat-codex');
  assert.equal(as.env.PATH, process.env.PATH, "the office's own environment, so git and gh still run");
  assert.ok(Object.values(as.env).some((v) => v.startsWith('!f()')), "git's credentials for that GitLab");
});
