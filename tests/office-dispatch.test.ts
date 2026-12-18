import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DISPATCH_TOKEN_FILE, dispatcherName, findFloor, tokenMatches, writeDispatchToken } from '../src/server/hooks/office-dispatch.js';

const floor = (id: string, name: string, more: { repo?: string; remote?: string } = {}) => ({ def: { id, name, ...more } });
const office = floor('f1', 'agent-office', { remote: 'https://gitlab.purser.cloud/agent-office/agent-office' });
const fmpp = floor('f2', 'fmpp', { remote: 'https://gitlab.purser.cloud/wcpurser/fmpp' });
const hub = floor('f3', 'web', { repo: 'acme/web' });
const all = [office, fmpp, hub];

test('a floor is found by its id, name, GitHub repository, GitLab address or GitLab path', () => {
  assert.equal(findFloor(all, 'f2'), fmpp);
  assert.equal(findFloor(all, 'FMPP'), fmpp);
  assert.equal(findFloor(all, 'acme/web'), hub);
  assert.equal(findFloor(all, 'https://github.com/acme/web'), hub);
  assert.equal(findFloor(all, 'https://gitlab.purser.cloud/wcpurser/fmpp'), fmpp);
  assert.equal(findFloor(all, 'gitlab.purser.cloud/wcpurser/fmpp.git'), fmpp);
  assert.equal(findFloor(all, 'git@gitlab.purser.cloud:wcpurser/fmpp.git'), fmpp);
  assert.equal(findFloor(all, 'wcpurser/fmpp'), fmpp);
  assert.equal(findFloor(all, '  agent-office/agent-office '), office);
});

test("a floor that isn't there, or no floor named in a building of several, says which there are", () => {
  assert.match(findFloor(all, 'nope') as string, /No floor is nope \(there's gitlab\.purser\.cloud\/agent-office\/agent-office, gitlab\.purser\.cloud\/wcpurser\/fmpp, acme\/web\)/);
  assert.match(findFloor(all, '') as string, /Say which floor/);
  assert.match(findFloor([], 'x') as string, /no floors yet/);
  assert.equal(findFloor([fmpp], ''), fmpp, 'the only floor needs no name');
  assert.match(findFloor([fmpp, floor('f9', 'fmpp')], 'fmpp') as string, /More than one floor is fmpp: use its id \(f2, f9\)/);
});

test('the token is new on each start, for the office user only, and compared in full', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, DISPATCH_TOKEN_FILE);
  writeFileSync(file, 'old\n', { mode: 0o644 });
  const a = writeDispatchToken(dir);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(file, 'utf8'), `${a}\n`);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const b = writeDispatchToken(dir);
  assert.notEqual(a, b);
  assert.ok(tokenMatches(b, b));
  assert.ok(!tokenMatches(b, a));
  assert.ok(!tokenMatches(b, b.slice(0, 63)));
  assert.ok(!tokenMatches(b, ''));
  assert.ok(!tokenMatches('', ''), 'no token, no way in');
});

test('who sent a task is a short line of text, else Claude (chat)', () => {
  assert.equal(dispatcherName(undefined), 'Claude (chat)');
  assert.equal(dispatcherName('   '), 'Claude (chat)');
  assert.equal(dispatcherName(42), 'Claude (chat)');
  assert.equal(dispatcherName('Codex\n(PBEAST)\u0007'), 'Codex (PBEAST)');
  assert.equal(dispatcherName('x'.repeat(100)).length, 48);
});
