// One office per data folder: a second one is turned away, and a lock left by a dead one isn't in the way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LOCK_FILE, officeRunning, takeOfficeLock } from '../src/server/office-lock.js';

function dataDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-office-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('an office takes its folder, and gives it back when it closes', async (t) => {
  const dir = dataDir(t);
  const unlock = await takeOfficeLock(dir, 0);
  assert.equal(typeof unlock, 'function');
  assert.equal(JSON.parse(readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
  // The same process again (a test starting two offices) is no one else.
  assert.equal(typeof (await takeOfficeLock(dir, 0)), 'function');
  (unlock as () => void)();
  assert.ok(!existsSync(path.join(dir, LOCK_FILE)));
});

test('a second office in the same folder is turned away while the first runs', async (t) => {
  const dir = dataDir(t);
  writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 4242, at: Date.now() }));
  const refused = await takeOfficeLock(dir, 0, () => true);
  assert.match(refused as string, /another office \(pid 4242\) is already running/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, 4242, 'its lock is left alone');
});

test('an office on its way out is waited for', async (t) => {
  const dir = dataDir(t);
  writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 4242, at: Date.now() }));
  let asked = 0;
  const unlock = await takeOfficeLock(dir, 5000, () => ++asked < 3);
  assert.equal(typeof unlock, 'function');
  assert.equal(asked, 3);
  assert.equal(JSON.parse(readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
});

test('a lock left behind is not in the way: a dead pid, a pid that is something else now, or a file that is not one', async (t) => {
  const dir = dataDir(t);
  const file = path.join(dir, LOCK_FILE);
  writeFileSync(file, 'not json');
  assert.equal(typeof (await takeOfficeLock(dir, 0)), 'function');
  writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, at: 1 }));
  assert.equal(typeof (await takeOfficeLock(dir, 0)), 'function');

  assert.equal(officeRunning(process.pid, () => '/usr/bin/postgres -D /var/lib/postgres'), false);
  assert.equal(officeRunning(process.pid, () => 'node /opt/agent-office/bin/agent-office.js --port 4600'), true);
  assert.equal(officeRunning(process.pid, () => 'node --import tsx src/server/cli.ts'), true);
  // Where the command can't be read, a live pid is believed.
  assert.equal(officeRunning(process.pid, () => undefined), true);
});
