// Personal secrets: anyone with an account keeps their own, which only their own workers get, and a
// personal GitLab identity their own board actions can act as (see server/secrets-owners.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GitHub } from '../src/server/github.js';
import { gitlabGh } from '../src/server/gitlab-gh.js';
import { asGitLab, workerLogin } from '../src/server/gitlab-workers.js';
import { MAX_PERSONAL } from '../src/server/secrets-owners.js';
import { OFFICE, Secrets, viewerOf, type SecretScene, type SecretTarget, type SecretViewer } from '../src/server/secrets.js';

const KEY = 'ab'.repeat(32);
const HOST = 'gitlab.test';

const ann: SecretViewer = { account: 'acc-ann', admin: false };
const ben: SecretViewer = { account: 'acc-ben', admin: false };
const boss: SecretViewer = { account: 'acc-boss', admin: true };

// Ann's worker, Ben's worker, and one the office hired itself (the shared password, or before accounts).
const annW: SecretTarget = { id: 'w-ann', name: 'Ada', agent: 'claude', floor: 'fmpp', owner: 'acc-ann' };
const benW: SecretTarget = { id: 'w-ben', name: 'Bo', agent: 'claude', floor: 'fmpp', owner: 'acc-ben' };
const officeW: SecretTarget = { id: 'w-office', name: 'Cy', agent: 'claude', floor: 'fmpp' };
const workers = [annW, benW, officeW];

function scene(): SecretScene {
  return {
    agents: [{ id: 'claude', label: 'Claude Code' }],
    floors: [{ id: 'fmpp', name: 'FMPP' }],
    workers: workers.map((w) => ({ id: w.id, name: w.name, floor: w.floor, agent: w.agent, owner: w.owner, running: true })),
  };
}

/** A Secrets in a new folder, whose stand-in GitLab says a token is the user named after glpat-. */
function office(t: { after(fn: () => void): void }): Secrets {
  const d = mkdtempSync(path.join(tmpdir(), 'secrets-personal-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return new Secrets(d, KEY, async (_host, token) => {
    const username = token.replace(/^glpat-/, '').replace(/-\d+$/, '');
    return { username, name: username, email: `${username}@example.com` };
  });
}

async function add(s: Secrets, who: SecretViewer, draft: Parameters<Secrets['save']>[1]): Promise<string> {
  const r = await s.save(who.account ?? 'Office', draft, who, workers);
  assert.notEqual(typeof r, 'string', String(r));
  return (r as { id: string }).id;
}

const envOf = (s: Secrets, w: SecretTarget) => {
  const env: Record<string, string> = {};
  s.apply(w, env);
  return env;
};

test('who may use Secrets: admins and the shared password for the office, anyone with an account for their own', () => {
  assert.deepEqual(viewerOf({ admin: true }, undefined), { account: undefined, admin: true }, 'the shared password: office-wide only');
  assert.deepEqual(viewerOf({ admin: true, account: { name: 'Boss', role: 'admin' } }, 'acc-boss'), boss);
  assert.deepEqual(viewerOf({ admin: false, account: { name: 'Ann', role: 'member' } }, 'acc-ann'), ann);
  assert.equal(viewerOf({ admin: false }, 'acc-gone'), undefined, 'a revoked account: nothing');
});

test("a non-admin can't add or change office-wide secrets, and sees only their own", async (t) => {
  const s = office(t);
  const shared = await add(s, OFFICE, { kind: 'env', name: 'SHARED', value: 'office-value-1', rules: [{}] });

  assert.equal(await s.save('Ann', { kind: 'env', name: 'X', value: 'v', rules: [], personal: false }, ann, workers), 'Only admins can add office-wide secrets');
  assert.equal(await s.save('Ann', { id: shared, kind: 'env', value: 'stolen', rules: [] }, ann, workers), 'That secret is gone');
  assert.equal(s.remove('Ann', shared, ann), 'That secret is gone');
  // Without saying, a non-admin's new secret is their own.
  const mine = await add(s, ann, { kind: 'env', name: 'ANN_TOKEN', value: 'ann-value-0001', rules: [{}] });
  const theirs = await add(s, ben, { kind: 'env', name: 'BEN_TOKEN', value: 'ben-value-0001', rules: [{}] });

  const annSees = s.state(scene(), ann);
  assert.deepEqual(annSees.secrets.map((x) => [x.name, x.personal]), [['ANN_TOKEN', true]]);
  assert.deepEqual(annSees.targets.workers.map((w) => [w.id, w.mine]), [['w-ann', true]], 'only her own workers to pick from');
  assert.equal(annSees.othersPersonal, undefined);
  assert.ok(annSees.audit.every((a) => a.owner === 'acc-ann'), 'only her own part of the history');
  // Ben can't touch Ann's, even knowing its id.
  assert.equal(s.remove('Ben', mine, ben), 'That secret is gone');
  assert.equal(await s.save('Ben', { id: mine, kind: 'env', value: 'x', rules: [] }, ben, workers), 'That secret is gone');

  // An admin sees the office-wide ones and their own, and how many others keep: never what they are.
  const bossSees = s.state(scene(), boss);
  assert.deepEqual(bossSees.secrets.map((x) => x.name), ['SHARED']);
  assert.equal(bossSees.othersPersonal, 2);
  assert.equal(s.remove('Boss', theirs, boss), 'That secret is gone');
  assert.equal(JSON.stringify(bossSees).includes('ben-value'), false);
  // The shared password can't keep personal ones: it has no account.
  assert.match(String(await s.save('Office', { kind: 'env', name: 'Y', value: 'v', rules: [], personal: true }, OFFICE, workers)), /account of your own/);
  // The history is each person's own part; an admin's has the office-wide part too, never someone else's.
  assert.equal(s.state(scene(), ben).audit.find((a) => /BEN_TOKEN/.test(a.what))?.owner, 'acc-ben');
  assert.equal(s.state(scene(), boss).audit.some((a) => /BEN_TOKEN/.test(a.what)), false);
  assert.equal(s.state(scene(), boss).audit.some((a) => /SHARED/.test(a.what)), true);
  // A person's own secret can't be named for where their sign-ins come from.
  assert.match(String(await s.save('Ben', { kind: 'env', name: 'CLAUDE_CONFIG_DIR', value: '/root/.claude', rules: [] }, ben, workers)), /sign-ins/);
});

test("a non-admin's rules can't name another person's worker", async (t) => {
  const s = office(t);
  assert.equal(await s.save('Ann', { kind: 'env', name: 'T', value: 'v', rules: [{ worker: 'w-ben' }] }, ann, workers), 'Your secrets can only go to workers you hired');
  assert.equal(await s.save('Ann', { kind: 'env', name: 'T', value: 'v', rules: [{ worker: 'w-office' }] }, ann, workers), 'Your secrets can only go to workers you hired');
  assert.equal(await s.save('Ann', { kind: 'env', name: 'T', value: 'v', rules: [{ worker: 'w-nobody' }] }, ann, workers), 'Your secrets can only go to workers you hired');
  const id = await add(s, ann, { kind: 'env', name: 'T', value: 'ann-value-0002', rules: [{ worker: 'w-ann' }] });
  // Her worker has left since: the rule that named it can stay while she edits the secret.
  assert.deepEqual(await s.save('Ann', { id, kind: 'env', note: 'later', rules: [{ worker: 'w-ann' }] }, ann, []), { id });
  // Nor can an admin point their own secret at someone else's worker.
  assert.equal(await s.save('Boss', { kind: 'env', name: 'T', value: 'v', rules: [{ worker: 'w-ann' }], personal: true }, boss, workers), 'Your secrets can only go to workers you hired');
});

test("a personal secret reaches only its owner's workers, and beats an office-wide one of the same name", async (t) => {
  const s = office(t);
  await add(s, OFFICE, { kind: 'env', name: 'DEPLOY_TOKEN', value: 'office-value-0001', rules: [{}] });
  // Granted to "every worker", it still only goes to Ann's.
  await add(s, ann, { kind: 'env', name: 'DEPLOY_TOKEN', value: 'ann-value-00001', rules: [{ agent: 'claude' }] });
  await add(s, ann, { kind: 'file', name: 'ANN_KEY', value: 'ann-file-contents', rules: [{}] });

  assert.equal(envOf(s, annW).DEPLOY_TOKEN, 'ann-value-00001', 'personal wins for her workers, even with a less pointed rule');
  assert.ok(envOf(s, annW).ANN_KEY);
  assert.equal(envOf(s, benW).DEPLOY_TOKEN, 'office-value-0001');
  assert.equal(envOf(s, benW).ANN_KEY, undefined);
  assert.equal(envOf(s, officeW).DEPLOY_TOKEN, 'office-value-0001');
  assert.equal(envOf(s, officeW).ANN_KEY, undefined, "the office's own workers never get a person's");

  // Her values are hidden on every screen, like the office's.
  assert.equal(s.mask('ann-value-00001 and office-value-0001'), `${'•'.repeat(15)} and ${'•'.repeat(17)}`);
  // Who is behind: Ann hears only of her own worker.
  assert.deepEqual(s.behind(scene(), undefined, ann).map((h) => h.workerId), []);
  await add(s, ann, { kind: 'env', name: 'LATER', value: 'ann-value-00002', rules: [{}] });
  assert.deepEqual(s.behind(scene(), undefined, ann).map((h) => h.workerId), ['w-ann']);
});

test("a person's own GitLab identity is who their workers are on that GitLab, before the office's", async (t) => {
  const s = office(t);
  await add(s, OFFICE, { kind: 'gitlab', host: HOST, value: 'glpat-claude.office', rules: [{}] });
  await add(s, ann, { kind: 'gitlab', host: HOST, value: 'glpat-ann.lee', rules: [{}] });
  assert.equal(envOf(s, annW).GIT_AUTHOR_NAME, 'ann.lee');
  assert.equal(envOf(s, benW).GIT_AUTHOR_NAME, 'claude.office');
  // A worker's merge request goes out as the same one (Floor.prAs).
  assert.equal(workerLogin(s, annW, HOST)?.username, 'ann.lee');
  assert.equal(workerLogin(s, benW, HOST)?.username, 'claude.office');
  // The office's own look at its floors never uses a person's token.
  assert.deepEqual(s.gitlabTokens(HOST).map((l) => l.username), ['claude.office']);
});

test("board actions act as the clicker's own identity, then the office's pick, never someone else's", async (t) => {
  const s = office(t);
  await add(s, OFFICE, { kind: 'gitlab', host: HOST, value: 'glpat-claude.office', rules: [] });
  const annId = await add(s, ann, { kind: 'gitlab', host: HOST, value: 'glpat-ann.lee', rules: [], boards: true });
  await add(s, ben, { kind: 'gitlab', host: HOST, value: 'glpat-ben.ng', rules: [] });
  assert.equal(s.boardsToken(HOST, 'acc-ann')?.username, 'ann.lee');
  assert.equal(s.boardsToken(HOST, 'acc-ben'), undefined, "Ben didn't tick his, and nobody picked one for everyone");
  assert.equal(s.boardsToken(HOST), undefined);
  // An admin's pick for everyone: Ben falls back to it, Ann keeps her own.
  const officeBoss = await add(s, OFFICE, { kind: 'gitlab', host: HOST, value: 'glpat-boards.bot', rules: [], boards: true });
  assert.equal(s.boardsToken(HOST, 'acc-ben')?.username, 'boards.bot');
  assert.equal(s.boardsToken(HOST, 'acc-ann')?.username, 'ann.lee');
  // Ticking her own didn't untick the office's, nor the other way round.
  assert.ok(s.state(scene(), OFFICE).secrets.find((x) => x.id === officeBoss)?.boards);
  assert.ok(s.state(scene(), ann).secrets.find((x) => x.id === annId)?.boards);

  // Through the floor's GitLab: a merge as Ann goes out with her token; with nobody's, the office's pick.
  const sent: { method: string; url: string; token: string | null }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    sent.push({ method, url: String(input), token: new Headers(init?.headers).get('PRIVATE-TOKEN') });
    return new Response(JSON.stringify({ iid: 7, state: 'merged' }), { status: 200 });
  }) as typeof fetch;
  const remote = { host: HOST, path: 'group/app', url: `https://${HOST}/group/app`, key: `${HOST}/group/app` };
  const runner = gitlabGh(remote, (host) => s.gitlabTokens(host), undefined, { fetchFn, actAs: (host) => s.boardsToken(host) });
  const github = new GitHub(tmpdir(), () => {}, () => {}, runner);
  const merged = () => sent.findLast((x) => x.method === 'PUT')?.token;

  assert.equal(await github.merge(7, 'squash', false, false, asGitLab(s.boardsToken(HOST, 'acc-ann')!)), undefined);
  assert.equal(merged(), 'glpat-ann.lee');
  assert.equal(await github.merge(7, 'squash', false, false, undefined), undefined);
  assert.equal(merged(), 'glpat-boards.bot');

  // Without a pick for everyone, someone with no identity of their own is told how to pick one.
  s.remove('Office', officeBoss);
  assert.match((await github.merge(7, 'squash', false, false, undefined))!, /tick “Board actions act as me”/);
});

test('limits, reserved names, and an account that goes takes its secrets with it', async (t) => {
  const s = office(t);
  assert.match(String(await s.save('Ann', { kind: 'env', name: 'PATH', value: 'v', rules: [] }, ann, workers)), /sets itself/);
  for (let i = 0; i < MAX_PERSONAL; i++) await add(s, ann, { kind: 'env', name: `T${i}`, value: `ann-value-${i}`, rules: [{}] });
  assert.match(String(await s.save('Ann', { kind: 'env', name: 'ONE_MORE', value: 'v', rules: [] }, ann, workers)), new RegExp(`at most ${MAX_PERSONAL}`));
  // Ben's count is his own.
  await add(s, ben, { kind: 'env', name: 'BEN', value: 'ben-value-0001', rules: [{}] });
  await add(s, OFFICE, { kind: 'env', name: 'SHARED', value: 'office-value-1', rules: [{}] });

  // Ann's worker held one when her account was revoked: it stays hidden on screens until it restarts.
  envOf(s, annW);
  assert.equal(s.ownerGone('acc-ann', 'Boss'), MAX_PERSONAL);
  assert.equal(s.state(scene(), ann).secrets.length, 0);
  assert.equal(envOf(s, benW).T0, undefined);
  assert.equal(s.mask('ann-value-1'), '•'.repeat(11), 'still hidden while a worker may hold it');
  assert.ok(s.state(scene(), boss).audit.some((a) => a.owner === undefined && /personal secrets?: their account is gone/.test(a.what)));
  // At start, accounts revoked while the office was closed go the same way.
  assert.equal(s.forgetOwnersBut(new Set()), 1);
  assert.deepEqual(s.state(scene(), OFFICE).secrets.map((x) => x.name), ['SHARED']);
});
