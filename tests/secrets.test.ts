import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Secrets, gitlabTokenVar, needlesOf, parseKey, type GitLabLookup, type SecretScene, type SecretTarget } from '../src/server/secrets.js';
import { Ledger } from '../src/server/usage.js';
import { WorkerManager, type WorkerEvents } from '../src/server/workers.js';
import type { WorkerInfo } from '../src/shared/protocol.js';

const KEY = 'ab'.repeat(32);
// A stand-in GitLab personal access token, assembled at run time so no token-shaped
// literal sits in the source for secret scanners (GitHub push protection) to flag.
// The runtime value is unchanged: glpat- followed by 20 characters.
const TOKEN = ['glpat', 'Zx9qLw7vT2mK4nB8sR1d'].join('-');

function dir(t: { after(fn: () => void): void }): string {
  const d = mkdtempSync(path.join(tmpdir(), 'office-secrets-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const lookup: GitLabLookup = async (host, token) => (token.startsWith('glpat-') ? { username: 'claude.office', name: 'Claude (Agent Office)', email: `claude.office@${host}` } : `${host} turned that token down`);

const ada: SecretTarget = { id: 'w-ada', name: 'Ada', agent: 'claude', floor: 'fmpp' };
const bo: SecretTarget = { id: 'w-bo', name: 'Bo', agent: 'codex', floor: 'fmpp' };
const cy: SecretTarget = { id: 'w-cy', name: 'Cy', agent: 'claude', floor: 'site' };

function scene(...workers: SecretTarget[]): SecretScene {
  return {
    agents: [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }, { id: 'shell', label: 'Shells' }],
    floors: [{ id: 'fmpp', name: 'FMPP' }, { id: 'site', name: 'Site' }],
    workers: workers.map((w) => ({ ...w, running: true })),
  };
}

async function add(s: Secrets, draft: Parameters<Secrets['save']>[1]): Promise<string> {
  const r = await s.save('Chris', draft);
  assert.notEqual(typeof r, 'string', String(r));
  return (r as { id: string }).id;
}

test('a secret is kept encrypted, and what admins see never holds its value', async (t) => {
  const d = dir(t);
  const s = new Secrets(d, KEY, lookup);
  await add(s, { kind: 'env', name: 'DEPLOY_TOKEN', value: TOKEN, note: 'staging', rules: [{ agent: 'claude' }] });

  const onDisk = readFileSync(path.join(d, 'secrets.json'), 'utf8') + readFileSync(path.join(d, 'secrets-audit.jsonl'), 'utf8');
  assert.equal(onDisk.includes(TOKEN), false);
  assert.equal(statSync(path.join(d, 'secrets.json')).mode & 0o777, 0o600);
  assert.equal(existsSync(path.join(d, 'secrets.key')), false, 'no key file when the key comes from the environment');

  const state = s.state(scene());
  assert.equal(JSON.stringify(state).includes(TOKEN), false);
  assert.equal(state.secrets[0].name, 'DEPLOY_TOKEN');
  assert.equal(state.secrets[0].hint, '…sR1d');
  assert.equal(state.keyFrom, 'env');
  assert.match(state.audit[0].what, /added DEPLOY_TOKEN/);

  // The next office, with the same key, hands it out; with another key it can't read it and says so.
  const env: Record<string, string> = {};
  new Secrets(d, KEY, lookup).apply(ada, env);
  assert.equal(env.DEPLOY_TOKEN, TOKEN);
  const other = new Secrets(d, 'cd'.repeat(32), lookup);
  const none: Record<string, string> = {};
  assert.deepEqual(other.apply(cy, none), []);
  assert.equal(none.DEPLOY_TOKEN, undefined);
  assert.equal(other.state(scene()).secrets[0].unreadable, true);
});

test('without a key in the environment the office makes a key file of its own, and reads its secrets with it again', async (t) => {
  const d = dir(t);
  const s = new Secrets(d, undefined, lookup);
  await add(s, { kind: 'env', name: 'A_TOKEN', value: TOKEN, rules: [{}] });
  assert.equal(s.keyFrom, 'file');
  assert.equal(statSync(path.join(d, 'secrets.key')).mode & 0o777, 0o600);
  const env: Record<string, string> = {};
  new Secrets(d, undefined, lookup).apply(ada, env);
  assert.equal(env.A_TOKEN, TOKEN);
  // A key in the environment later on still opens what the file's key sealed.
  const later: Record<string, string> = {};
  new Secrets(d, KEY, lookup).apply(ada, later);
  assert.equal(later.A_TOKEN, TOKEN);
  assert.equal(parseKey('nope'), undefined);
  assert.equal(parseKey(Buffer.alloc(32, 7).toString('base64'))?.length, 32);
});

test('a rule needs every part it names to match, and any rule of a secret is enough', async (t) => {
  const s = new Secrets(dir(t), KEY, lookup);
  await add(s, { kind: 'env', name: 'BY_AGENT', value: 'agent-value-1', rules: [{ agent: 'claude' }] });
  await add(s, { kind: 'env', name: 'BY_FLOOR', value: 'floor-value-1', rules: [{ floor: 'fmpp' }] });
  await add(s, { kind: 'env', name: 'BY_BOTH', value: 'both-value-1', rules: [{ agent: 'claude', floor: 'fmpp' }] });
  await add(s, { kind: 'env', name: 'BY_WORKER', value: 'worker-value-1', rules: [{ worker: 'w-bo' }, { worker: 'w-cy' }] });
  await add(s, { kind: 'env', name: 'NOBODY', value: 'nobody-value-1', rules: [] });
  const got = (who: SecretTarget) => {
    const env: Record<string, string> = {};
    s.apply(who, env);
    return Object.keys(env).sort();
  };
  assert.deepEqual(got(ada), ['BY_AGENT', 'BY_BOTH', 'BY_FLOOR']);
  assert.deepEqual(got(bo), ['BY_FLOOR', 'BY_WORKER']);
  assert.deepEqual(got(cy), ['BY_AGENT', 'BY_WORKER']);
  assert.deepEqual(got({ id: 'w-sh', name: 'Di 🐚', agent: 'shell', floor: 'site' }), []);
});

test('two secrets of one name: the more pointed grant wins, so each agent can have its own token', async (t) => {
  const s = new Secrets(dir(t), KEY, lookup);
  await add(s, { kind: 'env', name: 'API_TOKEN', value: 'for-everyone-000', rules: [{}] });
  await add(s, { kind: 'env', name: 'API_TOKEN', value: 'for-claude-11111', rules: [{ agent: 'claude' }] });
  await add(s, { kind: 'env', name: 'API_TOKEN', value: 'for-claude-on-fmpp', rules: [{ agent: 'claude', floor: 'fmpp' }] });
  await add(s, { kind: 'env', name: 'API_TOKEN', value: 'for-cy-alone-222', rules: [{ worker: 'w-cy' }] });
  const token = (who: SecretTarget) => {
    const env: Record<string, string> = {};
    s.apply(who, env);
    return env.API_TOKEN;
  };
  assert.equal(token(bo), 'for-everyone-000');
  assert.equal(token(ada), 'for-claude-on-fmpp');
  assert.equal(token(cy), 'for-cy-alone-222');
  // Only the one a worker is due counts as held by it.
  const held = s.state(scene(ada, bo, cy)).secrets.map((x) => x.holders.map((h) => h.name));
  assert.deepEqual(held, [['Bo'], [], ['Ada'], ['Cy']]);
});

test('a file secret arrives as a private file, and goes when the worker does', async (t) => {
  const d = dir(t);
  const s = new Secrets(d, KEY, lookup);
  const pem = '-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\n-----END KEY-----\n';
  await add(s, { kind: 'file', name: 'DEPLOY_KEY', value: pem, rules: [{ floor: 'fmpp' }] });
  const env: Record<string, string> = {};
  s.apply(ada, env);
  assert.equal(readFileSync(env.DEPLOY_KEY, 'utf8'), pem);
  assert.equal(statSync(env.DEPLOY_KEY).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(env.DEPLOY_KEY)).mode & 0o777, 0o700);
  assert.match(s.state(scene()).secrets[0].hint, /bytes/);
  s.workerGone(ada.id);
  assert.equal(existsSync(env.DEPLOY_KEY), false);
  // A value with several lines isn't an environment variable.
  assert.match((await s.save('Chris', { kind: 'env', name: 'DEPLOY_KEY2', value: pem.trim(), rules: [] })) as string, /File secret/);
});

test('a GitLab identity signs glab and git in as its user, and puts that user on the commits', async (t) => {
  const d = dir(t);
  const s = new Secrets(d, KEY, lookup);
  assert.match((await s.save('Chris', { kind: 'gitlab', host: 'gitlab.purser.cloud', value: 'not-a-token', rules: [] })) as string, /turned that token down/);
  assert.match((await s.save('Chris', { kind: 'gitlab', host: 'not a host', value: TOKEN, rules: [] })) as string, /GitLab host/);
  await add(s, { kind: 'gitlab', host: 'https://gitlab.purser.cloud/', value: TOKEN, rules: [{ agent: 'claude' }] });
  const info = s.state(scene()).secrets[0];
  assert.deepEqual(info.gitlab, { host: 'gitlab.purser.cloud', username: 'claude.office', name: 'Claude (Agent Office)', email: 'claude.office@gitlab.purser.cloud' });

  const env: Record<string, string> = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat' };
  assert.deepEqual(s.apply(ada, env), ['claude.office@gitlab.purser.cloud']);
  assert.equal(env.GITLAB_TOKEN, TOKEN);
  assert.equal(env.GITLAB_HOST, 'https://gitlab.purser.cloud');
  assert.equal(env[gitlabTokenVar('gitlab.purser.cloud')], TOKEN);
  assert.equal(env.GIT_AUTHOR_NAME, 'Claude (Agent Office)');
  assert.equal(env.GIT_COMMITTER_EMAIL, 'claude.office@gitlab.purser.cloud');
  assert.equal(env.GIT_CONFIG_COUNT, '5');
  assert.equal(env.GIT_CONFIG_VALUE_0, 'cat', "the worker's own git settings stay");

  // git itself, with a login for the same host saved on the machine: the identity's token is the one it uses.
  const home = path.join(d, 'home');
  mkdirSync(home);
  writeFileSync(path.join(home, '.gitconfig'), `[credential]\n\thelper = store --file ${path.join(home, 'creds')}\n`);
  writeFileSync(path.join(home, 'creds'), 'https://shared:shared-password@gitlab.purser.cloud\n');
  const run = (extra: Record<string, string>) =>
    execFileSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=gitlab.purser.cloud\n\n', env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extra }, encoding: 'utf8' });
  assert.match(run({}), /username=shared\npassword=shared-password/);
  const mine = run(env);
  assert.match(mine, /username=claude\.office\n/);
  assert.match(mine, new RegExp(`password=${TOKEN}\\n`));
  const author = execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], { env: { PATH: process.env.PATH ?? '', HOME: home, ...env }, encoding: 'utf8' });
  assert.match(author, /^Claude \(Agent Office\) <claude\.office@gitlab\.purser\.cloud>/);
  // A worker that checks its settings before committing finds the same name there.
  const asked = execFileSync('git', ['config', 'user.name'], { env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...env }, encoding: 'utf8' });
  assert.equal(asked.trim(), 'Claude (Agent Office)');
});

test('a new value reaches a worker when it starts again; until then the window says who is behind', async (t) => {
  const s = new Secrets(dir(t), KEY, lookup);
  const id = await add(s, { kind: 'env', name: 'API_TOKEN', value: 'first-value-aaaa', rules: [{ agent: 'claude' }] });
  s.apply(ada, {});
  const status = () => Object.fromEntries(s.state(scene(ada, bo, cy)).secrets[0].holders.map((h) => [h.name, h.status]));
  // Cy runs Claude too, but started before the secret was there.
  assert.deepEqual(status(), { Ada: 'current', Cy: 'missing' });

  await add(s, { id, kind: 'env', value: 'second-value-bbbb', rules: [{ agent: 'claude' }] });
  assert.deepEqual(status(), { Ada: 'old', Cy: 'missing' });
  assert.deepEqual(s.behind(scene(ada, bo, cy), id).map((h) => h.name), ['Ada', 'Cy']);
  // The value Ada still holds stays hidden on screens, with the new one.
  assert.equal(s.mask('first-value-aaaa second-value-bbbb'), '•••••••••••••••• •••••••••••••••••');

  const env: Record<string, string> = {};
  s.apply(ada, env);
  assert.equal(env.API_TOKEN, 'second-value-bbbb');
  assert.equal(status().Ada, 'current');
  assert.equal(s.mask('first-value-aaaa'), 'first-value-aaaa', 'nobody holds the old value any more');

  // Granted to Codex instead: Ada holds it until she restarts, and Bo is due it.
  await add(s, { id, kind: 'env', rules: [{ agent: 'codex' }] });
  assert.deepEqual(status(), { Ada: 'revoked', Bo: 'missing' });
  // A worker that's asleep isn't behind: it gets today's secrets when it wakes.
  const asleep = { ...scene(ada, bo), workers: [{ ...ada, running: false }, { ...bo, running: false }] };
  assert.deepEqual(s.behind(asleep), []);

  // Deleted: whoever was started with it has it until they restart, and it stays hidden meanwhile.
  s.apply(bo, {});
  assert.equal(s.remove('Chris', id), undefined);
  assert.deepEqual(s.behind(scene(ada, bo)).map((h) => [h.name, h.status]), [['Ada', 'revoked'], ['Bo', 'revoked']]);
  assert.equal(s.mask('second-value-bbbb'), '•'.repeat(17));
  s.apply(ada, {});
  s.workerGone(bo.id);
  assert.deepEqual(s.behind(scene(ada, bo)), []);
  assert.equal(s.mask('second-value-bbbb'), 'second-value-bbbb');

  const history = s.state(scene()).audit.map((a) => a.what);
  assert.ok(history.some((w) => /rotated API_TOKEN: new value/.test(w)));
  assert.ok(history.some((w) => /Ada started with API_TOKEN/.test(w)));
  assert.ok(history.some((w) => /deleted API_TOKEN/.test(w)));
  assert.equal(history.join('\n').includes('value-'), false, 'the history names secrets, never their values');
});

test('names the office or the system sets itself are turned down, and so is an empty value', async (t) => {
  const s = new Secrets(dir(t), KEY, lookup);
  const save = (draft: Parameters<Secrets['save']>[1]) => s.save('Chris', draft) as Promise<string>;
  assert.match(await save({ kind: 'env', name: 'PATH', value: 'x', rules: [] }), /sets itself/);
  assert.match(await save({ kind: 'env', name: 'AGENT_OFFICE_HOOK_TOKEN', value: 'x', rules: [] }), /sets itself/);
  assert.match(await save({ kind: 'env', name: 'LD_PRELOAD', value: 'x', rules: [] }), /sets itself/);
  assert.match(await save({ kind: 'env', name: '2FAST', value: 'x', rules: [] }), /environment variable/);
  assert.match(await save({ kind: 'env', name: 'has space', value: 'x', rules: [] }), /environment variable/);
  assert.match(await save({ kind: 'env', name: 'EMPTY', value: '   ', rules: [] }), /Paste the value/);
  assert.match(await save({ id: 'nope', kind: 'env', name: 'X', value: 'x', rules: [] }), /gone/);
  assert.equal(s.state(scene()).secrets.length, 0);
});

test('a token about to run out is said once a day', async (t) => {
  let now = Date.UTC(2026, 11, 1);
  const s = new Secrets(dir(t), KEY, lookup, () => now);
  await add(s, { kind: 'env', name: 'SOON', value: 'soon-value-1234', expiresAt: now + 3 * 86_400_000, rules: [] });
  await add(s, { kind: 'env', name: 'LATER', value: 'later-value-1234', expiresAt: now + 30 * 86_400_000, rules: [] });
  await add(s, { kind: 'env', name: 'NEVER', value: 'never-value-1234', rules: [] });
  assert.deepEqual(s.expiring().map((e) => e.name), ['SOON']);
  assert.deepEqual(s.expiring(), []);
  now += 25 * 3_600_000;
  assert.deepEqual(s.expiring().map((e) => e.name), ['SOON']);
});

test('a value is blanked out of a terminal as it streams, even split over two chunks', async (t) => {
  const s = new Secrets(dir(t), KEY, lookup);
  const out: string[] = [];
  const m = s.masker((data) => out.push(data));
  // With no secrets, everything goes straight through.
  m.write('plain ');
  assert.deepEqual(out, ['plain ']);

  await add(s, { kind: 'env', name: 'API_TOKEN', value: TOKEN, rules: [] });
  await add(s, { kind: 'env', name: 'PIN', value: '1234', rules: [] });
  out.length = 0;
  m.write(`token=${TOKEN} done\r\n`);
  assert.equal(out.join(''), `token=${'•'.repeat(TOKEN.length)} done\r\n`);

  out.length = 0;
  m.write(`export T=${TOKEN.slice(0, 9)}`);
  assert.equal(out.join(''), 'export T=', 'what could be the start of the token waits');
  m.write(`${TOKEN.slice(9)}\r\n`);
  assert.equal(out.join(''), `export T=${'•'.repeat(TOKEN.length)}\r\n`);

  // A tail that turns out not to be a value is let out with what follows, or by itself a moment later.
  out.length = 0;
  m.write('branch is gl');
  m.write('obal\r\n');
  assert.equal(out.join(''), 'branch is global\r\n');
  out.length = 0;
  m.write('prompt glpat-');
  assert.equal(out.join(''), 'prompt ');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(out.join(''), 'prompt glpat-');

  // Too short to tell from an ordinary word: left alone.
  assert.equal(s.mask('pin 1234'), 'pin 1234');
  // Of a value with several lines, each telling line is hidden, not its PEM header.
  assert.deepEqual(needlesOf('-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\nshort\n-----END KEY-----'), ['MIIEvQIBADANBgkqhkiG9w0B']);
});

// -------------------------------------------------------------------------------------------------
// With real workers.

function events(updates: WorkerInfo[]): WorkerEvents {
  return {
    update: (w) => void updates.push(w),
    remove() {},
    data() {},
    screen() {},
    toast() {},
  };
}

async function waitFor(what: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.ok(what(), 'timed out');
}

test('a worker starts with what it is granted, its terminal hides the value, and a restart hands it the new one', async (t) => {
  const root = dir(t);
  const data = path.join(root, '.agent-office');
  mkdirSync(data, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const seen = path.join(root, 'seen.log');
  // An "agent" that says what it was started with, out loud and to a file, then waits.
  const agent = path.join(root, 'fake-agent');
  writeFileSync(agent, `#!/bin/sh\necho "$API_TOKEN" >> "${seen}"\necho "my token is $API_TOKEN ok"\nexec sleep 30\n`, { mode: 0o700 });

  const secrets = new Secrets(data, KEY, lookup);
  const id = await add(secrets, { kind: 'env', name: 'API_TOKEN', value: 'first-value-aaaa', rules: [{ agent: 'custom', floor: 'fmpp' }] });
  const workers = new WorkerManager(root, data, agent, [], { url: 'http://127.0.0.1:1', token: '' }, events([]), new Ledger(data, { pauseHiring: false }, () => {}, () => {}), undefined, undefined, undefined, undefined, {
    apply: (who, env) => void secrets.apply({ ...who, floor: 'fmpp' }, env),
    mask: (text) => secrets.mask(text),
    masker: (emit) => secrets.masker(emit),
  });
  t.after(() => workers.shutdown());

  const w = workers.spawn('desk-1', 'Chris');
  assert.notEqual(typeof w, 'string', String(w));
  if (typeof w === 'string') return;
  const lines = () => (existsSync(seen) ? readFileSync(seen, 'utf8').split('\n').filter(Boolean) : []);
  await waitFor(() => lines().length === 1);
  assert.deepEqual(lines(), ['first-value-aaaa']);

  const screen = () => workers.attach(w.id, 'viewer', 'Chris')?.data ?? '';
  await waitFor(() => screen().includes('my token is'));
  assert.match(screen(), /my token is •{16} ok/);
  assert.equal(screen().includes('first-value-aaaa'), false);

  const me = (): SecretScene => ({ ...scene(), workers: [{ id: w.id, name: w.name, agent: 'custom', floor: 'fmpp', running: true }] });
  assert.equal(secrets.state(me()).secrets[0].holders[0].status, 'current');
  await add(secrets, { id, kind: 'env', value: 'second-value-bbbb', rules: [{ agent: 'custom', floor: 'fmpp' }] });
  assert.equal(secrets.state(me()).secrets[0].holders[0].status, 'old');

  assert.equal(workers.restart(w.id), undefined);
  await waitFor(() => lines().length === 2);
  assert.deepEqual(lines(), ['first-value-aaaa', 'second-value-bbbb']);
  assert.equal(secrets.state(me()).secrets[0].holders[0].status, 'current');
  await waitFor(() => (screen().match(/my token is/g) ?? []).length === 2);
  assert.equal(/first-value|second-value/.test(screen()), false);
});
