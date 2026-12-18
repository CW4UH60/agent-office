// The office's own workers (no owner) wear 🏢, on their name tags and in the Workers panel, once the office has accounts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ownedName, ownerLine } from '../src/client/shared/ownership.js';
import { store } from '../src/client/state/index.js';

test("a worker of the office's own wears 🏢, and one of an account's says whose it is", () => {
  const ada = { owner: 'ada', ownerName: 'Ada', grants: [] };
  // No accounts: every worker is the office's, so none is tagged.
  store.me = { admin: true };
  store.workerAccess = {};
  assert.equal(ownedName('w1', 'Byte'), 'Byte');
  assert.equal(ownerLine('w1'), undefined);
  // Signed in to an account: the office's own are tagged, and an account's names its owner.
  store.me = { admin: false, account: { name: 'Bob', role: 'member' } };
  store.workerAccess = { w2: ada };
  assert.equal(ownedName('w1', 'Byte'), '🏢 Byte');
  assert.equal(ownerLine('w1'), '🏢 office');
  assert.equal(ownedName('w2', 'Mochi'), 'Mochi');
  assert.equal(ownerLine('w2'), '👤 Ada');
  // On the shared password, a worker that runs as an account shows the office has accounts.
  store.me = { admin: true };
  assert.equal(ownedName('w1', 'Byte'), '🏢 Byte');
  store.workerAccess = {};
});
