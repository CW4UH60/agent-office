import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Building, type FloorDef } from '../src/server/building.js';
import { GitHub } from '../src/server/github.js';
import { RemoteFloors, checkoutOf, findProject, gitEnvFor, listProjects, notOnGitHub, officeGitEnv, whyRemoteCloneFailed, type FoundProject, type RemoteLogin } from '../src/server/remote-floors.js';
import { Worktrees } from '../src/server/worktrees.js';
import { normalizeRepo } from '../src/shared/floors.js';
import { floorRepo, normalizeRemote, projectPick, sameRemote, siteOf } from '../src/shared/remotes.js';

const HOST = 'gitlab.test';
const claude: RemoteLogin = { host: HOST, username: 'claude.office', token: 'glpat-claude-000000000001' };
const codex: RemoteLogin = { host: HOST, username: 'codex.office', token: 'glpat-codex-0000000000002' };

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A GitLab's answers, by "<token> <path and query>"; anything else is a 404. Remembers what it was asked. */
function gitlab(answers: Record<string, { status?: number; body?: unknown } | Error>) {
  const asked: { url: string; token: string | null; redirect?: string }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const token = new Headers(init?.headers).get('PRIVATE-TOKEN');
    asked.push({ url, token, redirect: init?.redirect });
    const a = answers[`${token} ${url.replace(`https://${HOST}/api/v4/`, '')}`];
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a?.body ?? { message: '404 Project Not Found' }), { status: a?.status ?? (a ? 200 : 404) });
  }) as typeof fetch;
  return { fetchFn, asked };
}

test('an address names a project on another host, and nothing else does', () => {
  const want = { host: 'gitlab.purser.cloud', path: 'wcpurser/fmpp', url: 'https://gitlab.purser.cloud/wcpurser/fmpp', key: 'gitlab.purser.cloud/wcpurser/fmpp' };
  for (const typed of [
    'https://gitlab.purser.cloud/wcpurser/fmpp',
    'https://gitlab.purser.cloud/wcpurser/fmpp.git',
    'https://GitLab.Purser.Cloud/wcpurser/fmpp/',
    'gitlab.purser.cloud/wcpurser/fmpp',
    'git@gitlab.purser.cloud:wcpurser/fmpp.git',
    'ssh://git@gitlab.purser.cloud:2222/wcpurser/fmpp.git',
    'https://gitlab.purser.cloud/wcpurser/fmpp/-/merge_requests/3?tab=notes',
    '  https://oauth2@gitlab.purser.cloud/wcpurser/fmpp#readme ',
  ])
    assert.deepEqual(normalizeRemote(typed), want, typed);
  assert.equal(normalizeRemote('https://gitlab.example.com:8443/group/sub/team/app')?.key, 'gitlab.example.com:8443/group/sub/team/app');

  // GitHub's are the Building's (normalizeRepo), and owner/name alone is GitHub.
  for (const typed of ['wcpurser/fmpp', 'https://github.com/acme/api', 'git@github.com:acme/api.git', 'www.github.com/acme/api']) assert.equal(normalizeRemote(typed), undefined, typed);
  // Never an option, a path, a host with no project, or anything with a space in it.
  for (const typed of ['--upload-pack=touch /tmp/x', '-c/core/x', '/etc/passwd', '../../x/y/z', 'gitlab.test', 'gitlab.test/group', 'localhost/group/app', 'gitlab.test/group/..', 'gitlab.test/gr oup/app', 'gitlab.test/group/app.git/x', 'gitlab.test/-x/app', '', 42, null])
    assert.equal(normalizeRemote(typed), undefined, String(typed));
  // And an address is never mistaken for a GitHub repository.
  for (const typed of ['gitlab.purser.cloud/wcpurser/fmpp', 'https://gitlab.purser.cloud/wcpurser/fmpp', 'git@gitlab.purser.cloud:wcpurser/fmpp.git']) assert.equal(normalizeRepo(typed), undefined, typed);

  assert.ok(sameRemote('https://gitlab.test/Group/App.git', 'gitlab.test/group/app'));
  assert.ok(!sameRemote('gitlab.test/group/app', 'gitlab.test/group/api'));
  assert.ok(!sameRemote(undefined, undefined));
});

test('the elevator picks owner/name on GitHub or host/group/project anywhere else', () => {
  assert.equal(projectPick('acme/api'), 'acme/api');
  assert.equal(projectPick('https://github.com/acme/api/issues/12'), 'acme/api');
  assert.equal(projectPick('https://gitlab.test/group/app.git'), 'gitlab.test/group/app');
  assert.equal(projectPick('nothing'), undefined);
  assert.equal(siteOf('acme/api'), 'GitHub');
  assert.equal(siteOf('gitlab.test/group/app'), 'gitlab.test');
  assert.equal(floorRepo({ repo: 'acme/api' }), 'acme/api');
  assert.equal(floorRepo({ remote: 'https://gitlab.test/group/app' }), 'gitlab.test/group/app');
  assert.equal(floorRepo({}), undefined);
});

test('a project is asked about as each identity until one can see it, and only at its own host', async () => {
  const wanted = normalizeRemote('gitlab.test/Group/App')!;
  const { fetchFn, asked } = gitlab({ [`${codex.token} projects/Group%2FApp`]: { body: { path_with_namespace: 'group/app', path: 'app', empty_repo: false } } });
  const found = (await findProject(wanted, [claude, codex], fetchFn)) as FoundProject;
  // As GitLab spells it, and as the identity that can see it.
  assert.equal(found.remote.url, 'https://gitlab.test/group/app');
  assert.equal(found.name, 'app');
  assert.equal(found.empty, false);
  assert.equal(found.login.username, 'codex.office');
  assert.deepEqual(asked.map((a) => [a.url, a.token, a.redirect]), [
    ['https://gitlab.test/api/v4/projects/Group%2FApp', claude.token, 'manual'],
    ['https://gitlab.test/api/v4/projects/Group%2FApp', codex.token, 'manual'],
  ]);

  // Nobody can see it: who to add, and never a token in the words.
  const none = await findProject(wanted, [claude, codex], gitlab({}).fetchFn);
  assert.match(none as string, /None of the office's GitLab identities for gitlab\.test \(claude\.office, codex\.office\) can see Group\/App/);
  assert.ok(!(none as string).includes('glpat-'));
  // Every token turned down.
  const refused = await findProject(wanted, [claude], gitlab({ [`${claude.token} projects/Group%2FApp`]: { status: 401 } }).fetchFn);
  assert.match(refused as string, /turned down the office's GitLab token \(claude\.office\)/);
  // A redirect isn't followed (it could carry the token elsewhere), so it's not an answer.
  assert.match((await findProject(wanted, [claude], gitlab({ [`${claude.token} projects/Group%2FApp`]: { status: 301 } }).fetchFn)) as string, /can see Group\/App/);
  // No identity for that host: nothing is asked at all.
  const quiet = gitlab({});
  assert.match((await findProject(wanted, [], quiet.fetchFn)) as string, /no GitLab identity for gitlab\.test.*Secrets/);
  assert.equal(quiet.asked.length, 0);
  assert.match((await findProject(wanted, [claude], gitlab({ [`${claude.token} projects/Group%2FApp`]: new Error('getaddrinfo ENOTFOUND gitlab.test') }).fetchFn)) as string, /Couldn't reach gitlab\.test: getaddrinfo/);
});

test("the elevator lists the projects the office's identities are members of", async () => {
  const q = 'projects?membership=true&archived=false&order_by=last_activity_at&per_page=100';
  const { fetchFn } = gitlab({
    [`${claude.token} ${q}`]: { body: [{ path_with_namespace: 'group/app', description: 'The app', visibility: 'private', last_activity_at: '2026-12-01T00:00:00Z' }, { path_with_namespace: 'bad path' }] },
    [`${codex.token} ${q}`]: { body: [{ path_with_namespace: 'group/app', visibility: 'private' }, { path_with_namespace: 'group/site', visibility: 'public', last_activity_at: '2026-12-03T00:00:00Z' }] },
  });
  assert.deepEqual(await listProjects([claude, codex], fetchFn), [
    { name: 'gitlab.test/group/site', description: undefined, private: false, pushedAt: '2026-12-03T00:00:00Z' },
    { name: 'gitlab.test/group/app', description: 'The app', private: true, pushedAt: '2026-12-01T00:00:00Z' },
  ]);
  // One identity's token expired: the other's projects are still listed. Nobody answered: it says why.
  assert.equal((await listProjects([claude, codex], gitlab({ [`${claude.token} ${q}`]: { status: 401 }, [`${codex.token} ${q}`]: { body: [{ path_with_namespace: 'group/site' }] } }).fetchFn)).length, 1);
  await assert.rejects(listProjects([claude], gitlab({ [`${claude.token} ${q}`]: { status: 401 } }).fetchFn), /gitlab\.test turned down claude\.office's token/);
  assert.deepEqual(await listProjects([], gitlab({}).fetchFn), []);
});

test("the office's own git signs in to that GitLab only, on top of the settings its environment has", () => {
  const env = gitEnvFor(claude, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Office' });
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_1, 'credential.https://gitlab.test.helper');
  assert.equal(env.GIT_CONFIG_VALUE_1, '');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  // The token is in a variable, never in git's settings (which `git config --list` would print).
  assert.ok(!Object.entries(env).some(([k, v]) => k.startsWith('GIT_CONFIG_') && v.includes(claude.token)));

  // What git itself makes of it: this host gets the identity, another host gets nothing.
  const fill = (url: string) => {
    try {
      return execFileSync('git', ['credential', 'fill'], { input: `url=${url}\n\n`, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', ...gitEnvFor(claude, {}) }, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      return '';
    }
  };
  const mine = fill('https://gitlab.test/group/app.git');
  assert.match(mine, /^username=claude\.office$/m);
  assert.match(mine, new RegExp(`^password=${claude.token}$`, 'm'));
  assert.ok(!fill('https://elsewhere.test/group/app.git').includes(claude.token));

  // A floor's fetches use the identity it was cloned as, while the office still has it.
  const logins = (host?: string) => [claude, codex].filter((l) => !host || l.host === host);
  const helper = (env: Record<string, string>) => Object.values(env).find((v) => v.startsWith('!f()')) ?? '';
  assert.match(helper(officeGitEnv({ remote: 'https://gitlab.test/group/app', remoteAs: 'codex.office' }, logins)), /'codex\.office'/);
  assert.match(helper(officeGitEnv({ remote: 'https://gitlab.test/group/app', remoteAs: 'gone.office' }, logins)), /'claude\.office'/);
  assert.deepEqual(officeGitEnv({ repo: 'acme/api' } as { remote?: string }, logins), {});
  assert.deepEqual(officeGitEnv({ remote: 'https://other.test/group/app' }, logins), {});
  assert.deepEqual(officeGitEnv({ remote: 'https://gitlab.test/group/app' }, undefined), {});
});

test('a clone that failed says what to do about it', () => {
  const found: FoundProject = { remote: normalizeRemote('gitlab.test/group/app')!, name: 'app', empty: false, login: claude };
  assert.match(whyRemoteCloneFailed("Cloning into 'app'...\nremote: HTTP Basic: Access denied.\nfatal: Authentication failed for 'https://gitlab.test/group/app.git/'", found), /didn't let claude\.office sign in.*read_repository/);
  assert.match(whyRemoteCloneFailed("remote: You are not allowed to download code from this project.\nfatal: unable to access 'https://gitlab.test/group/app.git/': The requested URL returned error: 403\nremote: The project you were looking for could not be found or you don't have permission to view it.", found), /Reporter role or higher/);
  assert.match(whyRemoteCloneFailed("fatal: unable to access 'https://gitlab.test/group/app.git/': Could not resolve host: gitlab.test", found), /couldn't reach gitlab\.test/);
  assert.equal(whyRemoteCloneFailed('Receiving objects:  42% (42/100)\nfatal: early EOF', found), 'fatal: early EOF');
  assert.equal(whyRemoteCloneFailed('', found), 'git failed');
});

/**
 * An office with a GitLab beside it: bare repositories under <root>/remote that git reaches at
 * https://gitlab.test/ (an insteadOf in the environment), and a stand-in for its API.
 */
function office(t: { after(fn: () => void): void }, projects: string[] = ['group/app']) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-office-remote-'));
  const dataDir = path.join(root, '.agent-office');
  mkdirSync(dataDir);
  const seed = path.join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(seed, 'README.md'), '# app\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@test', 'commit', '-q', '-m', 'first');
  for (const p of projects) {
    mkdirSync(path.dirname(path.join(root, 'remote', `${p}.git`)), { recursive: true });
    git(root, 'clone', '-q', '--bare', seed, path.join(root, 'remote', `${p}.git`));
  }
  // On top of whatever git settings the environment the tests run in already carries.
  const before = { ...process.env };
  const n = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  process.env.GIT_CONFIG_COUNT = String(n + 1);
  process.env[`GIT_CONFIG_KEY_${n}`] = `url.file://${path.join(root, 'remote')}/.insteadOf`;
  process.env[`GIT_CONFIG_VALUE_${n}`] = `https://${HOST}/`;
  t.after(() => {
    for (const k of ['GIT_CONFIG_COUNT', `GIT_CONFIG_KEY_${n}`, `GIT_CONFIG_VALUE_${n}`]) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
    rmSync(root, { recursive: true, force: true });
  });
  const projectsDir = path.join(root, 'workspace');
  const building = new Building(dataDir, projectsDir);
  let logins: RemoteLogin[] = [claude];
  const remotes = new RemoteFloors(building, (host) => logins.filter((l) => !host || l.host === host), path.join(dataDir, 'clones'), () => {}, { tickMs: 20 });
  const asked: string[] = [];
  remotes.find = async (wanted, ls) => {
    asked.push(wanted.key);
    if (!ls.length) return `The office has no GitLab identity for ${wanted.host}`;
    const p = projects.find((x) => x.toLowerCase() === wanted.path.toLowerCase());
    return p ? { remote: normalizeRemote(`${wanted.host}/${p}`)!, name: path.basename(p), empty: false, login: ls[0] } : `None of the office's GitLab identities can see ${wanted.path}`;
  };
  return { root, dataDir, projectsDir, building, remotes, asked, seed, setLogins: (l: RemoteLogin[]) => (logins = l) };
}

test('a GitLab project is cloned as an identity and becomes a floor that stays one', async (t) => {
  const { dataDir, projectsDir, building, remotes, seed, root } = office(t);
  assert.ok(remotes.handles('https://gitlab.test/group/app'));
  assert.ok(!remotes.handles('acme/api'));
  assert.ok(!remotes.handles('nonsense'));

  const started: FloorDef[] = [];
  const pendingThen: string[] = [];
  const def = (await remotes.add('https://gitlab.test/Group/App.git', 'Sam', (d) => {
    started.push({ ...d });
    pendingThen.push(...remotes.pending().map((p) => floorRepo(p)!));
  })) as FloorDef;
  assert.equal(typeof def, 'object', String(def));
  // On its way, the elevator names it; then it's a floor with an id and colors of its own.
  assert.deepEqual(pendingThen, ['gitlab.test/group/app']);
  assert.equal(started[0].id, 'cloning-1');
  assert.deepEqual(remotes.pending(), []);
  assert.equal(def.id, 'app');
  assert.equal(def.repo, undefined);
  assert.equal(def.remote, 'https://gitlab.test/group/app');
  assert.equal(def.remoteAs, 'claude.office');
  assert.equal(def.dir, path.join(projectsDir, 'gitlab.test', 'group', 'app'));
  assert.equal(def.addedBy, 'Sam');
  assert.ok(existsSync(path.join(def.dir, 'README.md')));
  // Its origin is the plain address: no token in the checkout for a worker to find.
  assert.equal(git(def.dir, 'config', '--get', 'remote.origin.url'), 'https://gitlab.test/group/app.git');
  assert.ok(!readFileSync(path.join(def.dir, '.git', 'config'), 'utf8').includes(claude.token));
  assert.equal(checkoutOf(def.dir, normalizeRemote(def.remote)!, false), 'ok');

  // floors.json keeps where it's from, and the next office reads it back.
  const again = new Building(dataDir, projectsDir).list();
  assert.deepEqual(again.map((d) => [d.id, d.remote, d.remoteAs]), [['app', 'https://gitlab.test/group/app', 'claude.office']]);

  // Once is enough, however it's spelled.
  assert.equal(await remotes.add('git@gitlab.test:group/app.git', 'Sam', () => {}), 'gitlab.test/group/app already has a floor');

  // Taken off the building, its checkout stays; added again, it moves back in without a second clone.
  writeFileSync(path.join(def.dir, 'left-here.txt'), 'x');
  assert.equal(typeof building.remove('app'), 'object');
  const back = (await remotes.add('gitlab.test/group/app', 'Kim', () => {})) as FloorDef;
  assert.equal(back.dir, def.dir);
  assert.ok(existsSync(path.join(back.dir, 'left-here.txt')));

  // New worktrees start from the latest there: the office fetches with what a GitLab floor hands it.
  writeFileSync(path.join(seed, 'more.txt'), 'more\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@test', 'commit', '-q', '-m', 'second');
  git(seed, 'push', '-q', path.join(root, 'remote', 'group', 'app.git'), 'main');
  let handed = 0;
  await new Worktrees(back.dir, () => (handed++, {})).fetch();
  assert.equal(handed, 1);
  assert.equal(git(back.dir, 'log', '-1', '--format=%s', 'origin/main'), 'second');
});

test("a project nobody can see, or a host the office has no identity for, doesn't become a floor", async (t) => {
  const { building, remotes, projectsDir, setLogins, asked } = office(t, ['group/app', 'group/broken']);
  assert.match((await remotes.add('gitlab.test/group/secret', 'Sam', () => {})) as string, /can see group\/secret/);
  assert.equal(await remotes.add('not an address', 'Sam', () => {}), 'Pick a project, or type its address');
  assert.deepEqual(asked, ['gitlab.test/group/secret']);

  // A folder in the way that isn't its checkout is left alone.
  const dest = path.join(projectsDir, 'gitlab.test', 'group', 'app');
  mkdirSync(dest, { recursive: true });
  writeFileSync(path.join(dest, 'notes.txt'), 'mine');
  assert.match((await remotes.add('gitlab.test/group/app', 'Sam', () => {})) as string, /already exists and isn't a checkout of gitlab\.test\/group\/app/);
  assert.equal(readFileSync(path.join(dest, 'notes.txt'), 'utf8'), 'mine');

  // The clone itself fails (the repository isn't there to read): it says so, and nothing is left on the list.
  rmSync(path.join(projectsDir, '..', 'remote', 'group', 'broken.git'), { recursive: true });
  const failed = (await remotes.add('gitlab.test/group/broken', 'Sam', () => {})) as string;
  assert.match(failed, /^Couldn't clone gitlab\.test\/group\/broken: /);
  assert.ok(!failed.includes(claude.token));
  assert.deepEqual(remotes.pending(), []);

  setLogins([]);
  assert.match((await remotes.add('gitlab.test/group/app', 'Sam', () => {})) as string, /no GitLab identity for gitlab\.test/);
  assert.deepEqual(building.list(), []);
});

test("on a floor that isn't on GitHub the boards say so, and gh is never run", async () => {
  const said = notOnGitHub('https://gitlab.test/group/app');
  assert.match(said, /This project is on gitlab\.test\..*glab/);
  let issues = '';
  let pulls = '';
  const github = new GitHub(tmpdir(), (s) => (issues = s.error ?? ''), (s) => (pulls = s.error ?? ''), () => Promise.reject(new Error(said)));
  await github.refresh();
  assert.equal(issues, said);
  assert.equal(pulls, said);
});
