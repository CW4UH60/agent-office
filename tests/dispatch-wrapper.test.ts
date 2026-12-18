// deploy/purser/agent-office-dispatch, the wrapper the GitLab runner may run via sudo. Its data
// folder belongs to the office's user, so whoever has that user (a member who got a worker to do it,
// say) can swap the token for a link to a root-only file and point the hook port at a listener of
// their own. These run the real script against a real loopback listener, with `systemctl` stubbed
// to describe a unit run by the user running the tests, and check that a planted link, a token
// that isn't one, a loose mode or the wrong user means nothing reaches the listener at all.
//
// The tests can't be root. Where bubblewrap can make a user namespace, the root half runs for real
// as uid 0 there, with the installed path and systemctl bound in: it resolves the office's user, refuses
// root or none, ignores the caller's PATH and gets as far as setpriv. Only one uid can be mapped
// without newuidmap, so setpriv can't actually become the office's user there and fails, closed: what
// those tests show is that root reads and sends nothing on the way. The switch itself is checked on
// the VM (deploy/purser/README.md). Everywhere, the source is also read: nothing before its
// `exec setpriv` touches the office's files.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const script = path.join(root, 'deploy/purser/agent-office-dispatch');
const linux = process.platform === 'linux' && spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
const me = linux ? userInfo().username : '';
const isRoot = linux && process.getuid?.() === 0;
const skip = !linux || isRoot;
/** Whether bubblewrap can make a user namespace where we're uid 0 (not in most containers). */
const fakeRoot =
  !skip && spawnSync('bwrap', ['--unshare-user', '--uid', '0', '--gid', '0', '--ro-bind', '/', '/', '--', 'id', '-u'], { encoding: 'utf8' }).stdout?.trim() === '0';

const TOKEN = 'a'.repeat(64);
/** What a root-only file would hold: shaped like a token, so only the link check can stop it. */
const SECRET = 'b'.repeat(64);

let tmp = '';
let bin = '';
let home = '';
let data = '';
let server: http.Server;
let port = 0;
let got: { url: string; auth: string; body: string }[] = [];
let unitUser = '';

before(async () => {
  if (skip) return;
  tmp = mkdtempSync(path.join(tmpdir(), 'ao-dispatch-wrapper-'));
  bin = path.join(tmp, 'bin');
  mkdirSync(bin);
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', body });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
});

after(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  if (skip) return;
  got = [];
  unitUser = me;
  home = path.join(tmp, `home-${Math.random().toString(36).slice(2)}`);
  data = path.join(home, '.agent-office');
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(data, 'dispatch-token'), `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(path.join(data, 'hook-port'), String(port));
});

/** Runs the wrapper as the office's user, with a stub systemctl describing the unit. */
function run(arg?: string): Promise<{ code: number | null; stderr: string; stdout: string }> {
  writeFileSync(
    path.join(bin, 'systemctl'),
    `#!/bin/sh\ncase "$*" in *User*) echo '${unitUser}' ;; *Environment*) echo 'HOME=/x AGENT_OFFICE_HOME=${home}' ;; esac\n`,
    { mode: 0o755 },
  );
  return new Promise((resolve) => {
    const p = spawn('bash', [script, ...(arg ? [arg] : [])], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (c) => (stdout += c));
    p.stderr.on('data', (c) => (stderr += c));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    p.stdin.end('{"floor":"x","prompt":"hi"}');
  });
}

/** A file only "root" could read, as far as the office's user is concerned. */
function secretFile(): string {
  const f = path.join(tmp, `secret-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, `${SECRET}\n`, { mode: 0o600 });
  return f;
}

test('dispatch and visit still reach the office with its token', { skip }, async () => {
  const a = await run();
  assert.equal(a.code, 0, a.stderr);
  const b = await run('visit');
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(
    got.map((g) => [g.url, g.auth, g.body]),
    [
      ['/office/dispatch', `Bearer ${TOKEN}`, '{"floor":"x","prompt":"hi"}'],
      ['/office/visitors', `Bearer ${TOKEN}`, '{"floor":"x","prompt":"hi"}'],
    ],
  );
});

test('a token swapped for a link to another file sends nothing to the listener', { skip }, async () => {
  rmSync(path.join(data, 'dispatch-token'));
  symlinkSync(secretFile(), path.join(data, 'dispatch-token'));
  const r = await run();
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /isn't a plain file/);
  assert.deepEqual(got, []);
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
});

test('a hook port swapped for a link sends nothing', { skip }, async () => {
  const f = path.join(tmp, `port-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, String(port));
  rmSync(path.join(data, 'hook-port'));
  symlinkSync(f, path.join(data, 'hook-port'));
  const r = await run();
  assert.notEqual(r.code, 0);
  assert.deepEqual(got, []);
});

test("a token file that doesn't hold a token, or that others can read, is never sent", { skip }, async () => {
  writeFileSync(path.join(data, 'dispatch-token'), 'root:$6$salt$hash:19000:0:99999:7:::\n');
  let r = await run();
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /doesn't hold a dispatch token/);
  writeFileSync(path.join(data, 'dispatch-token'), `${TOKEN}\n`);
  chmodSync(path.join(data, 'dispatch-token'), 0o644);
  r = await run();
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /readable by others/);
  assert.deepEqual(got, []);
});

test("it won't run as anyone but the office's user, and never for an office run as root", { skip }, async () => {
  unitUser = 'nobody';
  let r = await run();
  assert.notEqual(r.code, 0);
  unitUser = 'root';
  r = await run();
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /runs as root/);
  unitUser = '';
  r = await run();
  assert.notEqual(r.code, 0);
  assert.deepEqual(got, []);
});

test("as root, the wrapper becomes the office's user before it reads any of the office's files", () => {
  const src = readFileSync(script, 'utf8');
  const code = src
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const drop = code.indexOf('exec setpriv');
  assert.ok(drop > 0, 'the root half drops to the office user with setpriv');
  const rootHalf = code.slice(code.indexOf('if (( EUID == 0 ))'), drop);
  for (const word of ['dispatch-token', 'hook-port', 'AGENT_OFFICE_HOME', 'find ', 'cat ', 'curl', '$dir', 'read_own', '<"'])
    assert.ok(!rootHalf.includes(word) && !code.slice(0, drop).includes(word), `nothing before the drop uses ${word}`);
  // The drop re-runs the installed copy, with a fixed PATH, no inherited environment, and no way back up.
  assert.match(rootHalf, /PATH=\/usr\/local\/sbin:/);
  assert.match(code, /exec setpriv --reuid="\$user" --regid="\$\(id -g "\$user"\)" --init-groups --no-new-privs --reset-env\s*\\\s*\n\s*-- \/bin\/bash \/usr\/local\/sbin\/agent-office-dispatch/);
  // And the sudo rule lets the runner give it only the two forms the pipelines use.
  const provision = readFileSync(path.join(root, 'deploy/provision.sh'), 'utf8');
  assert.match(provision, /gitlab-runner ALL=\(root\) NOPASSWD: \/usr\/local\/sbin\/agent-office-dispatch "", \/usr\/local\/sbin\/agent-office-dispatch visit/);
});

/**
 * Runs the wrapper as uid 0 in a user namespace, at its installed path, with systemctl answering for
 * the unit and the caller's PATH holding a setpriv and systemctl that only leave a mark if they're used.
 */
function runAsRoot(user: string): Promise<{ code: number | null; stderr: string; marked: boolean }> {
  const stub = path.join(tmp, 'root-systemctl');
  writeFileSync(stub, `#!/bin/sh\ncase "$*" in *User*) echo '${user}' ;; *Environment*) echo 'AGENT_OFFICE_HOME=${home}' ;; esac\n`, { mode: 0o755 });
  const evil = path.join(tmp, `evil-${Math.random().toString(36).slice(2)}`);
  const mark = path.join(evil, 'used');
  mkdirSync(evil);
  for (const cmd of ['setpriv', 'systemctl', 'getent', 'id']) writeFileSync(path.join(evil, cmd), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  const args = ['--unshare-user', '--uid', '0', '--gid', '0', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', tmp, tmp];
  // A tmpfs over /usr/local/sbin: the host's own copy (if it has one) is never what runs.
  args.push('--tmpfs', '/usr/local/sbin', '--ro-bind', script, '/usr/local/sbin/agent-office-dispatch', '--ro-bind', stub, '/usr/bin/systemctl');
  args.push('--setenv', 'PATH', `${evil}:/usr/bin:/bin`, '--', '/usr/local/sbin/agent-office-dispatch', 'visit');
  return new Promise((resolve) => {
    const p = spawn('bwrap', args);
    let stderr = '';
    p.stderr.on('data', (c) => (stderr += c));
    p.on('close', (code) => resolve({ code, stderr, marked: spawnSync('test', ['-e', mark]).status === 0 }));
    p.stdin.end('{"action":"help"}');
  });
}

test('as uid 0 it goes straight to setpriv for the office user, and fails closed when it cannot switch', { skip: !fakeRoot }, async () => {
  // The worst case: a token linked to a "root-only" file, and the port pointing at someone's listener.
  rmSync(path.join(data, 'dispatch-token'));
  symlinkSync(secretFile(), path.join(data, 'dispatch-token'));
  const r = await runAsRoot(me);
  assert.notEqual(r.code, 0);
  // setpriv itself ran, with options it understood, and refused to carry on as anything but that uid.
  assert.match(r.stderr, /^setpriv: set(res)?[ug]id|^setpriv: setgroups/m, r.stderr);
  assert.doesNotMatch(r.stderr, /unrecognized|invalid option|usage/i);
  assert.equal(r.marked, false, "the caller's PATH was used as root");
  assert.deepEqual(got, []);
  assert.ok(!r.stderr.includes(SECRET));
});

test("as uid 0 it refuses an office run as root, or a unit that names no user", { skip: !fakeRoot }, async () => {
  let r = await runAsRoot('root');
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /the office runs as root: refusing/);
  r = await runAsRoot('');
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /names no user/);
  assert.equal(r.marked, false);
  assert.deepEqual(got, []);
});
