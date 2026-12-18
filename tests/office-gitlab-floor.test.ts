// Boots the real office (as server-dispatch.test.ts does) beside a stand-in GitLab, then does what
// an admin does in a browser: keeps a GitLab identity in Secrets, finds its project in the
// elevator's list, adds it, and rides to the new floor.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../src/server/config.js';
import { startServer } from '../src/server/server.js';
import type { ServerMsg } from '../src/shared/protocol.js';

type Office = Awaited<ReturnType<typeof startServer>>;
type Msg<T extends ServerMsg['t']> = Extract<ServerMsg, { t: T }>;

const HOST = 'gitlab.test';
const TOKEN = 'glpat-office-gitlab-floor-0001';
const PASSWORD = 'gitlab-floor-test';
let tmp = '';
let office: Office;
let base = '';
let cookie = '';
const realFetch = globalThis.fetch;
const envBefore = { ...process.env };
/** What the stand-in GitLab was asked, and with which token. */
const asked: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** A browser's end of the office's WebSocket. */
class Browser {
  private inbox: ServerMsg[] = [];
  private wake: (() => void) | undefined;

  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      this.inbox.push(JSON.parse(raw.toString()));
      this.wake?.();
    });
  }

  static open(): Promise<Browser> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie, origin: base } });
      const b = new Browser(ws);
      ws.once('open', () => resolve(b));
      ws.once('error', reject);
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  /** The first message of type `t` (that `ok` accepts) not taken yet, waiting for it if need be. */
  async take<T extends ServerMsg['t']>(t: T, ok: (m: Msg<T>) => boolean = () => true, ms = 15_000): Promise<Msg<T>> {
    const until = Date.now() + ms;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === t && ok(m as Msg<T>));
      if (i >= 0) return this.inbox.splice(i, 1)[0] as Msg<T>;
      const left = until - Date.now();
      if (left <= 0) throw new Error(`no ${t} within ${ms}ms; got ${this.inbox.map((m) => m.t).join(', ') || 'nothing'}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  close() {
    this.ws.close();
  }
}

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'agent-office-gitlab-floor-'));
  const home = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  const publicDir = path.join(tmp, 'public');
  const bin = path.join(tmp, 'bin');
  for (const d of [home, project, publicDir, path.join(publicDir, 'assets'), bin, path.join(tmp, 'projects'), path.join(tmp, 'remote', 'group')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(project, 'README.md'), '# the office\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']]) execFileSync('git', args, { cwd: project });
  // The project on the stand-in GitLab: a bare repository git reaches at https://gitlab.test/.
  execFileSync('git', ['clone', '-q', '--bare', project, path.join(tmp, 'remote', 'group', 'app.git')]);
  const n = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  process.env.GIT_CONFIG_COUNT = String(n + 1);
  process.env[`GIT_CONFIG_KEY_${n}`] = `url.file://${path.join(tmp, 'remote')}/.insteadOf`;
  process.env[`GIT_CONFIG_VALUE_${n}`] = `https://${HOST}/`;

  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(publicDir, `${page}.html`), `<!doctype html><title>${page}</title>`);
  writeFileSync(path.join(publicDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(path.join(publicDir, 'assets', 'app.js'), 'export {};\n');
  // Stand-ins for Claude Code, and for a gh that isn't signed in: neither real one is ever run.
  const claude = path.join(bin, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 0\n');
  writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "gh: not signed in (test stand-in)" >&2\nexit 1\n');
  for (const f of ['claude', 'gh']) chmodSync(path.join(bin, f), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;

  // The stand-in GitLab's API; everything else (the office itself) goes out as usual.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(`https://${HOST}/`)) return realFetch(input, init);
    const token = new Headers(init?.headers).get('PRIVATE-TOKEN');
    const what = url.replace(`https://${HOST}/api/v4/`, '');
    asked.push(`${token === TOKEN ? 'office' : 'other'} ${what.replace(/\?.*$/, '')}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (token !== TOKEN) return json({ message: '401 Unauthorized' }, 401);
    if (what === 'user') return json({ id: 7, username: 'claude.office', name: 'Claude (Agent Office)', email: 'claude.office@local' });
    if (what === 'projects/group%2Fapp') return json({ path_with_namespace: 'group/app', path: 'app', empty_repo: false });
    if (what.startsWith('projects?')) return json([{ path_with_namespace: 'group/app', description: 'The app', visibility: 'private', last_activity_at: '2026-12-01T00:00:00Z' }]);
    // The floor's boards.
    const opened = /[?&]state=opened\b/.test(what);
    const web = `https://${HOST}/group/app`;
    if (what.startsWith('projects/group%2Fapp/issues?')) return json(opened ? [{ iid: 3, title: 'Fix the login', state: 'opened', web_url: `${web}/-/issues/3`, author: { username: 'wcpurser' }, labels: [], assignees: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', description: '', user_notes_count: 0 }] : []);
    if (what.startsWith('projects/group%2Fapp/merge_requests?')) return json(opened ? [{ iid: 4, title: 'Fix the login', state: 'opened', web_url: `${web}/-/merge_requests/4`, author: { username: 'claude.office' }, labels: [], source_branch: 'office/byte', target_branch: 'main', sha: 'abc', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', description: 'Closes #3' }] : []);
    if (what.startsWith('projects/group%2Fapp/merge_requests/4/pipelines')) return json([{ id: 1, status: 'success', web_url: `${web}/-/pipelines/1` }]);
    return json({ message: '404 Not Found' }, 404);
  }) as typeof fetch;

  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];
  const port = await freePort();
  const cfg = loadConfig([project, '--home', home, '--projects', path.join(tmp, 'projects'), '--port', String(port), '--password', PASSWORD, '--no-open', '--weather', 'clear', '--agent', claude]);
  office = await startServer(cfg, { publicDir });
  base = `http://127.0.0.1:${port}`;
  const ok = await realFetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(ok.status, 200);
  cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0];
});

after(() => {
  office?.shutdown();
  globalThis.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
  for (const [k, v] of Object.entries(envBefore)) process.env[k] = v;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('an admin keeps a GitLab identity, and its project becomes a floor from the elevator', async () => {
  const b = await Browser.open();
  await b.take('welcome');
  const address = `https://${HOST}/group/app`;

  // Before the office has an identity for that GitLab, it goes nowhere near it.
  b.send({ t: 'floor.add', repo: address });
  const early = await b.take('floor.added');
  assert.match(early.error ?? '', /no GitLab identity for gitlab\.test.*Secrets/);
  // (A copy: asserting on `asked` itself tells the compiler it stays empty for the rest of the test.)
  assert.deepEqual([...asked], []);

  b.send({ t: 'secrets.save', draft: { kind: 'gitlab', host: HOST, value: TOKEN, rules: [{ agent: 'claude' }] } });
  const saved = await b.take('secrets.saved');
  assert.equal(saved.error, undefined);

  // The elevator's list has its projects, even though gh has nothing to offer.
  b.send({ t: 'floor.repos', refresh: true });
  const listed = await b.take('floor.repos');
  assert.deepEqual(listed.repos, [{ name: 'gitlab.test/group/app', description: 'The app', private: true, pushedAt: '2026-12-01T00:00:00Z' }]);
  assert.match(listed.error ?? '', /Couldn't list your repositories with gh/);

  // Picked from the list: it's sent the way the list names it.
  b.send({ t: 'floor.add', repo: 'gitlab.test/group/app' });
  const added = await b.take('floor.added');
  assert.equal(added.error, undefined);
  assert.equal(added.floor, 'app');
  // The new floor's boards start reading its GitLab in the background: what adding it asked is the rest.
  const boards = (a: string) => /\/(issues|merge_requests)\b/.test(a);
  assert.deepEqual(asked.filter((a) => !boards(a)), ['office user', 'office projects', 'office projects/group%2Fapp']);

  const floor = office.floors().find((f) => f.id === 'app')!;
  assert.equal(floor.def.remote, address);
  assert.equal(floor.def.remoteAs, 'claude.office');
  assert.equal(floor.def.repo, undefined);
  assert.equal(floor.def.dir, path.join(tmp, 'projects', HOST, 'group', 'app'));
  assert.ok(existsSync(path.join(floor.def.dir, 'README.md')));
  // The elevator names it by where it is, and its origin has no token in it.
  assert.equal(floor.info().repo, 'gitlab.test/group/app');
  assert.equal(execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: floor.def.dir, encoding: 'utf8' }).trim(), `${address}.git`);
  assert.ok(!readFileSync(path.join(floor.def.dir, '.git', 'config'), 'utf8').includes(TOKEN));
  const floors = await b.take('floors', (m) => m.floors.some((f) => f.id === 'app' && !f.cloning));
  assert.equal(floors.floors.find((f) => f.id === 'app')?.repo, 'gitlab.test/group/app');

  // Its boards read that GitLab, as the identity it was cloned as, and never run gh.
  await floor.github.refresh();
  assert.equal(floor.github.issues.error, undefined);
  assert.equal(floor.github.pulls.error, undefined);
  assert.deepEqual(floor.github.issues.items.map((i) => [i.number, i.title, i.state]), [[3, 'Fix the login', 'OPEN']]);
  assert.deepEqual(floor.github.pulls.items.map((p) => [p.number, p.state, p.checks, p.closes]), [[4, 'OPEN', 'pass', [3]]]);
  assert.ok(asked.filter(boards).length > 0);
  assert.ok(asked.every((a) => a.startsWith('office ')), 'every call as the identity the floor was cloned as');

  // Riding there works like any floor, with its boards filled.
  b.send({ t: 'floor.go', floor: 'app' });
  const view = await b.take('floor.enter', (m) => m.floor === 'app');
  assert.deepEqual(view.issues.items.map((i) => i.number), [3]);
  assert.deepEqual(view.pulls.items.map((p) => p.number), [4]);

  // A second floor for it is refused, however the address is written.
  b.send({ t: 'floor.add', repo: `git@${HOST}:group/app.git` });
  assert.equal((await b.take('floor.added')).error, 'gitlab.test/group/app already has a floor');
  b.close();
});
