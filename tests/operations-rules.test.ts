// The Operations floor's rules where they can be told apart from a running office: its folder, its id
// and look next to the projects' floors, and the key manager's job never going to an ordinary task.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Building } from '../src/server/building.js';
import { readHireRequest } from '../src/server/office-workers.js';
import { ensureOperations } from '../src/server/operations.js';
import { BESIDE_DATA, operationsHome } from '../src/server/operations-folder.js';
import { PtyHost } from '../src/server/ptys.js';
import { findFloor, otherFloors, transferTask, type TransferFloor } from '../src/server/queue-transfer.js';
import { parseMatch } from '../src/server/role-match.js';
import { roleBrief } from '../src/server/roles.js';
import { PEOPLE_HIRE_KEYS, cantHire, checkKeyManagers, keyManagers, type HireRule } from '../src/server/workers/hiring.js';
import { FLOOR_PALETTES, MAX_FLOORS, OPERATIONS, OPERATIONS_PALETTE, floorPalette, isOperationsFloor } from '../src/shared/floors.js';
import type { WorkerInfo } from '../src/shared/protocol.js';
import { ROLE_META, isRoleChoice, isWorkerRole, roleFor, roleList } from '../src/shared/roles.js';

/** Lets anyone change any task: these tests are about the queue, not who may (see queue-auth.test.ts). */
const anyone = () => undefined;

function temp(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-operations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** An office's folder with Operations as the first version left it: in the data, with a worker in a worktree and a key manager. */
async function firstVersion(t: TestContext, dir = temp(t)) {
  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const data = path.join(dir, '.agent-office');
  const old = path.join(data, 'operations');
  const ops = operationsHome(data);
  const tree = path.join('.agent-office', 'worktrees', 'byte');
  mkdirSync(old, { recursive: true });
  git(old, 'init', '-q', '-b', 'main');
  git(old, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'The Operations floor');
  git(old, 'worktree', 'add', '-q', '-b', 'office/byte', path.join(old, tree));
  const saved = JSON.stringify([{ id: 'b', role: 'devops', pty: { id: 'p' }, worktree: { path: tree, branch: 'office/byte' } }, { id: 'k', role: 'keys' }]);
  writeFileSync(path.join(old, '.agent-office', 'workers.json'), saved);
  const workers = (at: string) => readFileSync(path.join(at, '.agent-office', 'workers.json'), 'utf8');
  return { dir, data, old, ops, tree, saved, workers, errors, said: () => errors.mock.calls.map((c) => String(c.arguments[0])).join('\n') };
}

/** The same office after its second version, which had moved it beside the data: marked, with a key manager hired since. */
async function secondVersion(t: TestContext) {
  const f = await firstVersion(t);
  const beside = path.join(f.dir, BESIDE_DATA);
  renameSync(f.old, beside);
  git(beside, 'worktree', 'repair', path.join(beside, f.tree));
  writeFileSync(path.join(beside, '.git', 'agent-office-operations'), 'ready\n');
  return { ...f, beside };
}

test("its folder is made once, with the user's state and not in the project the office was started in", async (t) => {
  const dir = temp(t);
  // The project has a folder by the name the office once used there.
  mkdirSync(path.join(dir, BESIDE_DATA));
  writeFileSync(path.join(dir, BESIDE_DATA, 'README.md'), 'the project\'s');
  const data = path.join(dir, '.agent-office');
  mkdirSync(data);
  const ops = operationsHome(data);
  assert.ok(ops.startsWith(path.join(process.env.XDG_STATE_HOME!, 'agent-office') + path.sep));
  mkdirSync(ops, { recursive: true }); // empty is as good as not there
  const first = await ensureOperations(data);
  assert.ok(first && isOperationsFloor(first));
  assert.equal(first.dir, ops);
  assert.equal(git(ops, 'status', '--porcelain', '--branch'), '## main');
  assert.deepEqual(await ensureOperations(data), first);
  assert.equal(git(ops, 'rev-list', '--count', 'HEAD'), '1');
  assert.deepEqual(readdirSync(path.dirname(ops)), ['operations'], 'nothing left from making it');
  assert.deepEqual([readdirSync(dir).sort(), readdirSync(path.join(dir, BESIDE_DATA))], [['.agent-office', BESIDE_DATA], ['README.md']]);
  assert.notEqual(operationsHome(path.join(dir, 'other', '.agent-office')), ops, 'each office has its own');
});

test('it stays where it was when the environment changes, and goes where --operations says', async (t) => {
  const f = await firstVersion(t);
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  const state = process.env.XDG_STATE_HOME;
  t.after(() => void (process.env.XDG_STATE_HOME = state));
  process.env.XDG_STATE_HOME = path.join(f.dir, 'state');
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  const wanted = path.join(f.dir, 'picked', 'ops');
  assert.equal((await ensureOperations(f.data, wanted))?.dir, wanted);
  assert.ok(!existsSync(f.ops));
  assert.equal(git(path.join(wanted, f.tree), 'status', '--short', '--branch'), '## office/byte');
  assert.equal((await ensureOperations(f.data))?.dir, wanted);

  // A copy of the office doesn't run on the folder of the one it was copied from. One that moved keeps its own.
  writeFileSync(path.join(f.data, 'config.json'), '{}');
  const copy = path.join(f.dir, 'copy', '.agent-office');
  cpSync(f.data, copy, { recursive: true });
  assert.equal((await ensureOperations(copy))?.dir, operationsHome(copy));
  assert.equal(await ensureOperations(copy, wanted), undefined);
  assert.match(f.said(), /Operations folder of another office/);
  const moved = path.join(f.dir, 'moved', '.agent-office');
  mkdirSync(path.dirname(moved));
  renameSync(f.data, moved);
  assert.equal((await ensureOperations(moved))?.dir, wanted);
});

test("something else in its place isn't opened or touched, and nor is what would have moved there", async (t) => {
  const f = await firstVersion(t);
  mkdirSync(path.join(f.ops, '.agent-office'), { recursive: true });
  git(f.ops, 'init', '-q', '-b', 'main');
  git(f.ops, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  writeFileSync(path.join(f.ops, '.agent-office', 'workers.json'), '[]');
  const before = [readdirSync(f.ops, { recursive: true }), readdirSync(f.old, { recursive: true })];
  assert.equal(await ensureOperations(f.data), undefined);
  assert.match(f.said(), /something else is there already.*--operations/);
  assert.deepEqual([readdirSync(f.ops, { recursive: true }), readdirSync(f.old, { recursive: true })], before);
  assert.equal(f.workers(f.old), f.saved);
  // A file in the way is no different.
  rmSync(f.ops, { recursive: true });
  writeFileSync(f.ops, 'mine');
  assert.equal(await ensureOperations(f.data), undefined);
  assert.equal(readFileSync(f.ops, 'utf8'), 'mine');
});

test("--operations can't put it in the office's data folder, by its path or through a symlink to it", async (t) => {
  const f = await firstVersion(t);
  const link = path.join(f.dir, 'to-data');
  symlinkSync(f.data, link);
  for (const wanted of [f.data, f.old, path.join(f.data, 'ops'), path.join(link, 'ops')]) {
    assert.equal(await ensureOperations(f.data, wanted), undefined, wanted);
    assert.match(f.said(), /in the office's data folder/);
  }
  assert.equal(f.workers(f.old), f.saved, 'what was there is left as it was');
  assert.ok(!existsSync(path.join(f.data, 'ops')));
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
});

test('a symlink is never opened, and never moved', async (t) => {
  const f = await secondVersion(t);
  // Where it goes: the folder, then a part of it.
  const real = path.join(f.dir, 'real');
  mkdirSync(real);
  mkdirSync(path.dirname(f.ops), { recursive: true });
  symlinkSync(real, f.ops);
  assert.equal(await ensureOperations(f.data), undefined);
  assert.match(f.said(), /is a symlink/);
  assert.deepEqual([readdirSync(real), f.workers(f.beside)], [[], f.saved]);
  rmSync(f.ops);

  // Where it was: left there, and the floor starts empty.
  renameSync(f.beside, path.join(real, 'ops'));
  symlinkSync(path.join(real, 'ops'), f.beside);
  symlinkSync(path.join(real, 'ops'), f.old);
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.ok(!existsSync(path.join(f.ops, '.agent-office')));
  assert.equal(f.workers(path.join(real, 'ops')), f.saved);

  // Its own folder, swapped for a symlink since: not opened, and not quietly replaced by a new one either.
  for (const part of ['.git', '.agent-office', '']) {
    mkdirSync(path.join(f.ops, part), { recursive: true });
    renameSync(path.join(f.ops, part), path.join(f.dir, 'swapped'));
    symlinkSync(path.join(f.dir, 'swapped'), path.join(f.ops, part));
    assert.equal(await ensureOperations(f.data), undefined, part);
    rmSync(path.join(f.ops, part));
    renameSync(path.join(f.dir, 'swapped'), path.join(f.ops, part));
  }
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  // The same for one --operations put somewhere else, at a start without it.
  const picked = path.join(f.dir, 'picked');
  assert.equal((await ensureOperations(f.data, picked))?.dir, picked);
  renameSync(picked, path.join(f.dir, 'swapped'));
  symlinkSync(real, picked); // to anything, the office's or not
  assert.equal(await ensureOperations(f.data), undefined);
  assert.ok(!existsSync(f.ops));
});

test('a folder from beside the data is moved too, and before one from inside it', async (t) => {
  const f = await secondVersion(t);
  mkdirSync(path.join(f.old, '.git'), { recursive: true });
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.ok(!existsSync(f.beside));
  assert.ok(existsSync(f.old));
  assert.match(f.said(), /isn't used/);
  assert.deepEqual(JSON.parse(f.workers(f.ops)).map((w: { id: string }) => w.id), ['b']);
  assert.equal(git(path.join(f.ops, f.tree), 'status', '--short', '--branch'), '## office/byte');
});

const shm = '/dev/shm';
const otherDisk = existsSync(shm) && statSync(shm).dev !== statSync(tmpdir()).dev;
test('to another disk it is copied, and one stopped before the old one was deleted is finished', { skip: !otherDisk && 'no second disk here' }, async (t) => {
  for (const stopped of [false, true]) {
    const f = await secondVersion(t);
    const far = mkdtempSync(path.join(shm, 'office-operations-'));
    t.after(() => rmSync(far, { recursive: true, force: true }));
    const wanted = path.join(far, 'ops');
    writeFileSync(path.join(f.beside, f.tree, 'notes.txt'), 'not committed');
    writeFileSync(path.join(f.beside, f.tree, 'run.sh'), '');
    chmodSync(path.join(f.beside, f.tree, 'run.sh'), 0o755);
    symlinkSync('notes.txt', path.join(f.beside, f.tree, 'link'));
    if (stopped) {
      writeFileSync(path.join(f.beside, '.git', 'agent-office-operations'), `moved\n${f.data}\n`);
      cpSync(f.beside, wanted, { recursive: true, verbatimSymlinks: true });
    }
    assert.equal((await ensureOperations(f.data, wanted))?.dir, wanted, f.said());
    assert.ok(!existsSync(f.beside));
    assert.deepEqual(readdirSync(far), ['ops']);
    const tree = path.join(wanted, f.tree);
    assert.equal(readlinkSync(path.join(tree, 'link')), 'notes.txt');
    assert.equal(statSync(path.join(tree, 'run.sh')).mode & 0o777, 0o755);
    assert.equal(git(tree, 'status', '--short', '--branch'), '## office/byte\n?? link\n?? notes.txt\n?? run.sh');
    assert.deepEqual(JSON.parse(f.workers(wanted)).map((w: { id: string }) => w.id), ['b']);
  }
});

test("a folder from inside the office's data is moved out once, with its workers but not its key manager", async (t) => {
  const f = await firstVersion(t);
  const head = git(f.old, 'rev-parse', 'HEAD');
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.ok(!existsSync(f.old));
  assert.equal(git(f.ops, 'rev-parse', 'HEAD'), head, 'the same repository');
  assert.deepEqual(JSON.parse(f.workers(f.ops)), [{ id: 'b', role: 'devops', worktree: { path: f.tree, branch: 'office/byte' } }]);
  assert.equal(git(path.join(f.ops, f.tree), 'status', '--short', '--branch'), '## office/byte', 'its worktree still works');

  // Moved once: a key manager hired since stays, and an old folder that turns up again is left alone.
  writeFileSync(path.join(f.ops, '.agent-office', 'workers.json'), JSON.stringify([{ id: 'k2', role: 'keys', pty: { id: 'p2' } }]));
  mkdirSync(path.join(f.old, '.git'), { recursive: true });
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.deepEqual(JSON.parse(f.workers(f.ops)), [{ id: 'k2', role: 'keys', pty: { id: 'p2' } }]);
  assert.ok(existsSync(f.old));
  assert.match(f.said(), /isn't used/);
});

test('a move that fails leaves the old folder as it was, and one cut short is finished at the next start', { skip: process.getuid?.() === 0 && 'root writes anywhere' }, async (t) => {
  const f = await firstVersion(t);
  // Nothing can be put where it goes.
  mkdirSync(path.dirname(f.ops), { recursive: true });
  chmodSync(path.dirname(f.ops), 0o500);
  const opened = await ensureOperations(f.data);
  chmodSync(path.dirname(f.ops), 0o700);
  assert.equal(opened, undefined);
  assert.match(f.said(), /couldn't be moved to/);
  assert.equal(f.workers(f.old), f.saved, 'its key manager and its terminals are still down');
  assert.equal(git(path.join(f.old, f.tree), 'status', '--short', '--branch'), '## office/byte');

  // Stopped right after the folder moved.
  renameSync(f.old, f.ops);
  // Its worktree can't be repaired this time.
  const gitdir = path.join(f.ops, '.git', 'worktrees', 'byte');
  renameSync(gitdir, `${gitdir}.gone`);
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.match(f.said(), /tries again when it next starts/);
  assert.deepEqual(JSON.parse(f.workers(f.ops)).map((w: { id: string }) => w.id), ['b']);
  // Meanwhile the floor was in use: only the worktrees are left to do.
  const since = JSON.stringify([{ id: 'b', role: 'devops', pty: { id: 'new' } }, { id: 'k2', role: 'keys' }]);
  writeFileSync(path.join(f.ops, '.agent-office', 'workers.json'), since);
  renameSync(`${gitdir}.gone`, gitdir);
  assert.equal((await ensureOperations(f.data))?.dir, f.ops);
  assert.equal(git(path.join(f.ops, f.tree), 'status', '--short', '--branch'), '## office/byte');
  assert.equal(f.workers(f.ops), since);
});

test('terminals still running from the old folder end before it moves, however long its path', async (t) => {
  for (const deep of [false, true]) {
    const root = temp(t);
    // Too long for a socket in the folder: it's in the temp folder, named after where the data was.
    const dir = deep ? path.join(root, 'a-checkout-with-quite-a-long-name', 'and-another-folder-in-it') : root;
    const f = await firstVersion(t, dir);
    const data = path.join(f.old, '.agent-office');
    const host = new PtyHost(data, () => {});
    t.after(() => host.stop());
    assert.ok(await host.connect());
    assert.equal(existsSync(path.join(data, 'pty.sock')), !deep);
    const term = host.spawn({ file: '/bin/sh', args: ['-c', `${deep ? '' : "trap '' HUP; "}while :; do sleep 0.2; done`], cols: 80, rows: 24, cwd: f.old, env: process.env as Record<string, string> });
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
      return ok();
    };
    const alive = () => {
      try {
        process.kill(term.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.ok(await until(() => term.pid > 0 && alive()));
    host.detach(); // the office goes down for an upgrade
    assert.equal((await ensureOperations(f.data))?.dir, f.ops);
    assert.ok(!alive(), deep ? 'deep' : 'short, and it ignores being hung up on');
  }
});

test('a floor takes back one key manager at most: on Operations, hired by a person, for an admin', (t) => {
  t.mock.method(console, 'error', () => {});
  const admins = new Set(['ada']);
  const operations = { admin: (id: string) => admins.has(id), staffed: () => false };
  const left = (rule: Pick<HireRule, 'operations'>) => {
    const list = [
      { id: 'not-by-a-person', role: 'keys' },
      { id: 'bobs', role: 'keys', byPerson: true, createdAt: 1 },
      { id: 'second', role: 'keys', byPerson: true, createdAt: 3 },
      { id: 'first', role: 'keys', byPerson: true, createdAt: 2 },
      { id: 'other', role: 'qa', byPerson: true },
    ].map((w) => ({ kind: 'agent', name: w.id, ...w })) as WorkerInfo[];
    checkKeyManagers({ list: () => list, ownerOf: (id) => (id === 'bobs' ? 'bob' : id === 'first' ? 'ada' : undefined) }, rule);
    return list.filter((w) => w.role === 'keys').map((w) => w.id);
  };
  assert.deepEqual(left({ operations }), ['first'], "Bob isn't an admin");
  admins.add('bob');
  assert.deepEqual(left({ operations }), ['bobs']);
  assert.deepEqual(left({}), [], "a project's floor");
});

test('of several that may answer key requests, the earliest hired does, whatever order they were saved in', () => {
  const admin = () => true;
  const hired = (list: Partial<WorkerInfo>[]) =>
    keyManagers({ list: () => list.map((w) => ({ kind: 'agent', role: 'keys', byPerson: true, name: w.id, ...w })) as WorkerInfo[], ownerOf: () => undefined }, admin).map((w) => w.id);
  const workers = [
    { id: 'c', createdAt: 3 },
    { id: 'b', createdAt: 2 },
    { id: 'z', createdAt: 2 },
    { id: 'broken', createdAt: 'yesterday' as unknown as number },
    { id: 'a', createdAt: 2 },
  ];
  const order = ['a', 'b', 'z', 'c', 'broken'];
  assert.deepEqual(hired(workers), order);
  assert.deepEqual(hired([...workers].reverse()), order);
});

test("no project's floor gets its id or its look, and it takes none of their places", async (t) => {
  const dir = temp(t);
  const b = new Building(dir, path.join(dir, 'projects'));
  await ensureOperations(path.join(dir, '.agent-office'));
  const ids = Array.from({ length: MAX_FLOORS }, (_, i) => b.place('@operations', path.join(dir, `p${i}`), 'test', {}));
  assert.equal(b.list().length, MAX_FLOORS);
  assert.ok(ids.every((d) => !isOperationsFloor(d) && d.palette !== OPERATIONS_PALETTE));
  assert.ok(!FLOOR_PALETTES.includes(floorPalette(OPERATIONS_PALETTE)));
  assert.equal(typeof b.remove(OPERATIONS), 'string');
});

test('who hires there: admins, whoever else asks', () => {
  let staffed = false;
  const rule: HireRule = { account: (id) => id !== 'gone', guestIn: () => true, noAccounts: () => false };
  const ops: HireRule = { ...rule, operations: { admin: (id) => id === 'ada', staffed: () => staffed } };
  assert.equal(cantHire(ops, 'claude', 'ada'), undefined);
  assert.equal(cantHire(ops, 'claude', undefined, 'guest'), undefined);
  assert.match(cantHire(ops, 'claude', 'bob') ?? '', /Only admins/);
  assert.match(cantHire(ops, 'claude', undefined) ?? '', /Only admins/, "a worker of the office's can't hire there either");
  assert.equal(cantHire(rule, 'claude', 'bob'), undefined, "a project's floor is as it was");
  assert.match(cantHire(rule, 'claude', 'ada', undefined, 'keys', true) ?? '', /works on the Operations floor/);
  assert.equal(cantHire(ops, 'claude', 'ada', undefined, 'keys', true), undefined);
  // Everything that isn't a person in the browser: a worker of an admin's, a dispatch, a hand-off rule.
  for (const [owner, office] of [['ada', undefined], [undefined, 'guest'], [undefined, 'rule']] as const) assert.equal(cantHire(ops, 'claude', owner, office, 'keys'), PEOPLE_HIRE_KEYS);
  staffed = true;
  assert.match(cantHire(ops, 'claude', 'ada', undefined, 'keys', true) ?? '', /already/);
  assert.equal(cantHire(ops, 'claude', 'ada', undefined, 'backend'), undefined);
});

test('no task is matched or sent to a key manager, and it keeps its job when the office restarts', () => {
  assert.ok(isWorkerRole('keys'), 'workers.json keeps it');
  assert.equal(isRoleChoice('keys'), false);
  assert.equal(ROLE_META.keys.calls, undefined, 'no words call for it');
  assert.equal(roleFor('Ask the key manager for a key, and approve the keys'), undefined);
  assert.equal(parseMatch(JSON.stringify({ structured_output: { role: 'keys' } })), null);
  assert.ok(!roleList().includes('- keys:'));
  assert.match(String(readHireRequest({ prompt: 'x', role: 'keys' }, ['claude'])), /Only a person hires a key manager/);
});

test('the key manager is told the commands it has, and what never to touch', () => {
  const brief = roleBrief('keys');
  for (const c of ['office-keys pending', 'office-keys approve <id>', 'office-keys deny <id> --reason', 'office-keys revoke']) assert.ok(brief.includes(c), c);
  assert.match(brief, /Never ask for, hold, look for or print the value of a key/);
  assert.doesNotMatch(brief, /\{\{|pull request/);
});

test("work queued on a project's floor can't be moved there", () => {
  const floor = (id: string, name: string) => ({ id, queue: { state: () => ({ tasks: [], maxWorkers: 1 }), adopt: () => undefined, remove: () => undefined }, project: { name, agentProviders: ['claude'] } }) as TransferFloor;
  const app = floor('app', 'app');
  const ops = floor(OPERATIONS, 'Operations');
  // A project that happens to have its name is still found by it.
  const named = floor('operations', 'operations');
  assert.equal(findFloor([app, named, ops], 'operations'), named);
  assert.equal(findFloor([app, named, ops], 'Operations'), named);
  assert.match(String(findFloor([app, ops], OPERATIONS)), /No floor goes by/);
  assert.deepEqual(otherFloors([app, named, ops], app).map((f) => f.id), ['operations']);
  assert.match(String(transferTask(app, ops, 't', anyone)), /office's own floor/);
});
