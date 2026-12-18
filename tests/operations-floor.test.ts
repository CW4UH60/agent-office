// The Operations floor (server/operations.ts): the real office is booted, with stand-ins for Claude
// Code and for gh and glab that write down every time they're run, and then restarted on the same data.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../src/server/config.js';
import type { Ctx } from '../src/server/office/context.js';
import { people } from '../src/server/office/people.js';
import { DISPATCH_TOKEN_FILE } from '../src/server/hooks/office-dispatch.js';
import { gh } from '../src/server/github.js';
import { NO_REPOSITORY } from '../src/server/operations.js';
import { isKeyManager, keyManager } from '../src/server/key-manager.js';
import { operationsHome } from '../src/server/operations-folder.js';
import { startServer } from '../src/server/server.js';
import { OPERATIONS, OPERATIONS_PALETTE } from '../src/shared/floors.js';
import type { FloorInfo, ServerMsg } from '../src/shared/protocol.js';

type Office = Awaited<ReturnType<typeof startServer>>;
type Msg<T extends ServerMsg['t']> = Extract<ServerMsg, { t: T }>;

const PASSWORD = 'operations-test';
const envBefore = { ...process.env };
let tmp = '';
let dataDir = '';
let ops = '';
let office: Office;
let base = '';

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
/** Where gh and glab were run, one folder to a line. */
const forgeRuns = () => (existsSync(path.join(tmp, 'forge.log')) ? readFileSync(path.join(tmp, 'forge.log'), 'utf8').split('\n').filter(Boolean) : []);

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

class Browser {
  private inbox: ServerMsg[] = [];
  private wake: (() => void) | undefined;

  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      this.inbox.push(JSON.parse(raw.toString()));
      this.wake?.();
    });
  }

  static open(cookie: string, floor?: string): Promise<Browser> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws${floor ? `?floor=${encodeURIComponent(floor)}` : ''}`, { headers: { cookie, origin: base } });
      const b = new Browser(ws);
      ws.once('open', () => resolve(b));
      ws.once('error', reject);
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  async take<T extends ServerMsg['t']>(t: T, ok: (m: Msg<T>) => boolean = () => true, ms = 8000): Promise<Msg<T>> {
    const until = Date.now() + ms;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === t && ok(m as Msg<T>));
      if (i >= 0) return this.inbox.splice(i, 1)[0] as Msg<T>;
      const left = until - Date.now();
      if (left <= 0) throw new Error(`no ${t} within ${ms}ms; got ${this.inbox.map((m) => (m.t === 'toast' ? `toast(${m.text})` : m.t)).join(', ') || 'nothing'}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => (clearTimeout(timer), resolve());
      });
      this.wake = undefined;
    }
  }

  /** A toast that says `what`. */
  told = (what: RegExp) => this.take('toast', (m) => what.test(m.text));
}

async function start(args: string[] = [path.join(tmp, 'project')], home = 'home') {
  const port = await freePort();
  const cfg = loadConfig([...args, '--home', path.join(tmp, home), '--projects', path.join(tmp, 'projects'), '--port', String(port), '--password', PASSWORD, '--no-open', '--weather', 'clear', '--agent', path.join(tmp, 'bin', 'claude')]);
  office = await startServer(cfg, { publicDir: path.join(tmp, 'public') });
  base = `http://127.0.0.1:${port}`;
  return cfg.dataDir;
}

async function signIn(name?: string, password = PASSWORD): Promise<string> {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, password }) });
  assert.equal(res.status, 200, await res.text());
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

async function account(name: string, role: 'admin' | 'member') {
  const invite = office.accounts.invite('test', role, name);
  assert.ok(typeof invite !== 'string');
  const a = await office.accounts.join(invite.token, name, 'a-long-enough-password');
  assert.ok(typeof a !== 'string', String(a));
  return a;
}

const operations = () => office.floors().find((f) => f.id === OPERATIONS)!;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'agent-office-operations-'));
  const bin = path.join(tmp, 'bin');
  const project = path.join(tmp, 'project');
  for (const d of ['home', 'project', 'public/assets', 'bin', 'projects']) mkdirSync(path.join(tmp, d), { recursive: true });
  git(project, 'init', '-q', '-b', 'main');
  git(project, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(tmp, 'public', `${page}.html`), '<!doctype html>');
  // An agent that stays at its desk until it's sent home.
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ -t 0 ] && exec sleep 60\nexit 0\n');
  for (const f of ['gh', 'glab']) writeFileSync(path.join(bin, f), `#!/bin/sh\npwd >> '${path.join(tmp, 'forge.log')}'\necho 'not signed in (test stand-in)' >&2\nexit 1\n`);
  for (const f of ['claude', 'gh', 'glab']) chmodSync(path.join(bin, f), 0o755);
  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  dataDir = await start();
  ops = operationsHome(dataDir);
});

after(() => {
  office?.shutdown();
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
  Object.assign(process.env, envBefore);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('every building has an Operations floor: last, marked as its own, in a repository with nothing behind it', async () => {
  const b = await Browser.open(await signIn());
  const { floors, floor } = await b.take('welcome');
  assert.deepEqual(floors.map((f) => [f.name, f.operations]), [['project', undefined], ['Operations', true]]);
  assert.equal(floors[1].palette, OPERATIONS_PALETTE);
  assert.equal(floor, 'project', "you arrive on a project's floor");
  assert.equal(git(ops, 'rev-parse', '--show-toplevel'), ops, "a repository of its own, though it's inside a project's checkout");
  assert.equal(git(ops, 'rev-list', '--count', 'HEAD'), '1');
  assert.equal(git(ops, 'remote'), '');
  assert.equal(git(path.join(tmp, 'project'), 'status', '--porcelain'), '', "the project doesn't see it");
  assert.equal(operations().info().operations, true, "the server's own FloorInfo says so too");
  // It isn't one of the building's projects.
  assert.ok(!readFileSync(path.join(dataDir, 'floors.json'), 'utf8').includes(OPERATIONS));
  b.ws.close();
});

test("it can't be taken off the building", async () => {
  const b = await Browser.open(await signIn());
  b.send({ t: 'floor.remove', floor: OPERATIONS });
  await b.told(/can't be taken off/);
  assert.ok(operations());
  b.ws.close();
});

test('nothing asks GitHub or a GitLab about it', async () => {
  const b = await Browser.open(await signIn());
  b.send({ t: 'floor.go', floor: OPERATIONS });
  await b.take('floor.enter', (m) => m.floor === OPERATIONS);
  const f = operations();
  await f.github.refresh();
  assert.equal(f.github.issues.error, NO_REPOSITORY);
  assert.equal(f.github.pulls.error, NO_REPOSITORY);
  await assert.rejects(gh(['pr', 'create'], path.join(ops, '.agent-office', 'worktrees', 'x')), { message: NO_REPOSITORY }, "nor from a worker's worktree there");
  assert.equal(f.workers.fetchBase(), undefined, 'there is nowhere to fetch from');
  // The project beside it does ask, so the stand-ins would have noticed.
  await office.floors()[0].github.refresh();
  assert.ok(forgeRuns().length > 0);
  assert.deepEqual(forgeRuns().filter((d) => d.startsWith(ops)), []);
  b.ws.close();
});

test("only admins hire there, a key manager only there, and there's one", async () => {
  const ada = await account('Ada', 'admin');
  const bob = await account('Bob', 'member');
  const f = operations();
  const project = office.floors()[0];
  const member = await Browser.open(await signIn('Bob', 'a-long-enough-password'), OPERATIONS);
  assert.equal((await member.take('welcome')).floor, OPERATIONS, 'anyone may visit');
  member.send({ t: 'worker.spawn', deskId: 'desk-1', kind: 'shell' });
  await member.told(/Only admins hire on the Operations floor/);
  member.send({ t: 'operations.staff' });
  await member.told(/Only admins hire on the Operations floor/);
  // Whichever way a hire comes in.
  assert.match(String(f.workers.spawn('desk-1', 'Bob', 'x', false, 'agent', undefined, undefined, undefined, undefined, bob.id)), /Only admins hire/);
  assert.match(String(f.queue.add('x', 'Bob', undefined, undefined, undefined, undefined, undefined, bob.id)), /Only admins hire/);
  const dispatch = async (floor?: string) => {
    const token = readFileSync(path.join(dataDir, DISPATCH_TOKEN_FILE), 'utf8').trim();
    const res = await fetch(`http://127.0.0.1:${office.hookPort}/office/dispatch`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ floor, prompt: 'x' }) });
    return { status: res.status, error: ((await res.json()) as { error?: string }).error ?? '' };
  };
  for (const name of [OPERATIONS, 'Operations']) assert.equal((await dispatch(name)).status, 404);
  assert.match((await dispatch()).error, /visitor code/, 'with one project, a dispatch that names no floor still means it');
  assert.match(String(f.workers.spawn('desk-1', 'someone', undefined, false, 'agent', 'visitor', undefined, undefined, undefined, bob.id)), /for the office's own workers/);
  assert.deepEqual(f.workers.list(), []);

  // The shared password's guest is an admin too.
  const admin = await Browser.open(await signIn());
  await admin.take('welcome');
  admin.send({ t: 'operations.staff' });
  await admin.told(/go there to hire it/);
  admin.send({ t: 'worker.spawn', deskId: 'desk-1', role: 'keys', prompt: 'x' });
  await admin.told(/works on the Operations floor/);
  assert.deepEqual(project.workers.list(), []);

  admin.send({ t: 'floor.go', floor: OPERATIONS });
  await admin.take('floor.enter', (m) => m.floor === OPERATIONS);
  assert.deepEqual(f.workers.list(), [], 'nobody is hired by someone walking in');
  assert.match(String(f.workers.spawn('desk-1', 'Byte', 'x', false, 'agent', undefined, undefined, undefined, undefined, ada.id, [], { role: 'keys' })), /Only a person hires a key manager/, "not for a worker, an admin's included");
  admin.send({ t: 'operations.staff' });
  await admin.told(/as the key manager/);
  const [w] = f.workers.list();
  assert.deepEqual([w.role, w.kind, w.worktree], ['keys', 'agent', undefined]);
  admin.send({ t: 'operations.staff' });
  await admin.told(/has its key manager already/);
  assert.equal(f.workers.list().length, 1);
  // A member can't send it home, though it's the office's own.
  member.send({ t: 'worker.kill', workerId: w.id });
  await member.told(/only admins send it home/);
  assert.equal(f.workers.list().length, 1);
  for (const b of [member, admin]) b.ws.close();
});

test('it is the same floor after a restart, with its key manager', async () => {
  const head = git(ops, 'rev-parse', 'HEAD');
  const { id } = operations().workers.list()[0];
  office.shutdown();
  // One saved as a key manager on a project's floor: no hire makes that.
  writeFileSync(path.join(tmp, 'project', '.agent-office', 'workers.json'), JSON.stringify([{ id: 'stray', kind: 'agent', provider: 'claude', role: 'keys', deskId: 'desk-1', name: 'Stray' }]));
  await start();
  assert.deepEqual(office.floors()[0].workers.list().map((w) => [w.id, w.role]), [['stray', undefined]]);
  assert.deepEqual(office.floors().map((f) => f.id), ['project', OPERATIONS]);
  assert.equal(git(ops, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(operations().workers.list().map((w) => [w.id, w.role]), [[id, 'keys']]);
});

test('a key manager whose owner stops being an admin no longer holds the place, until they are one again: then the first hired answers', async (t) => {
  const f = operations();
  const ada = office.accounts.state(new Set()).accounts.find((a) => a.name === 'Ada')!;
  await f.sendHome(f.workers.list()[0].id);
  const b = await Browser.open(await signIn(), OPERATIONS);
  const staffed = (floors: FloorInfo[]) => floors.find((x) => x.operations)?.staffed;
  assert.equal(staffed((await b.take('welcome')).floors), undefined);
  const a = await Browser.open(await signIn('Ada', 'a-long-enough-password'), OPERATIONS);
  a.send({ t: 'signins.office', which: 'claude' });
  await a.take('signins', (m) => m.state.claude.how === 'office');
  a.send({ t: 'operations.staff' });
  await a.told(/as the key manager/);
  await b.take('floors', (m) => staffed(m.floors) === true);
  // Nothing happened on Operations: an account changed.
  b.send({ t: 'accounts.role', accountId: ada.id, role: 'member' });
  await b.take('floors', (m) => staffed(m.floors) === undefined);
  b.send({ t: 'operations.staff' });
  await b.told(/as the key manager/);
  await b.take('floors', (m) => staffed(m.floors) === true);
  const [adas, second] = f.workers.list().filter((w) => w.role === 'keys');
  const ctx = { floors: new Map([[OPERATIONS, f]]), accounts: office.accounts, workerFloor: () => f } as unknown as Ctx;
  const answer = () => [adas, second].map((w) => isKeyManager(ctx, w.id));
  assert.deepEqual(answer(), [false, true]);
  const warn = t.mock.method(console, 'warn', () => {});
  b.send({ t: 'accounts.role', accountId: ada.id, role: 'admin' });
  await b.told(/made Ada an admin/);
  assert.deepEqual(answer(), [true, false], 'one at a time');
  assert.equal(keyManager(ctx)?.worker, adas);
  assert.equal(warn.mock.callCount(), 1, 'said once, however often it is asked');
  assert.match(String(warn.mock.calls[0].arguments[0]), new RegExp(`2 key managers: .*${adas.id}.*hired first.*${second.id}`));
  for (const x of [a, b]) x.ws.close();
});

test("the floor list is looked at again whenever the accounts change, as who's an admin decides whether Operations is staffed", () => {
  let looked = 0;
  people({ clients: new Map(), floorsChanged: () => looked++ } as unknown as Ctx).accountsChanged();
  assert.equal(looked, 1);
});

test('an office with no projects still greets people in the lobby, with Operations to ride to', async () => {
  office.shutdown();
  const data = await start([], 'empty');
  assert.ok(existsSync(path.join(operationsHome(data), '.git')));
  const cookie = await signIn();
  for (const was of [undefined, 'gone']) {
    const b = await Browser.open(cookie, was);
    const w = await b.take('welcome');
    assert.equal(w.floor, null);
    assert.deepEqual(w.floors.map((f) => f.id), [OPERATIONS]);
    b.ws.close();
  }
  const back = await Browser.open(cookie, OPERATIONS);
  assert.equal((await back.take('welcome')).floor, OPERATIONS);
  back.ws.close();
});
