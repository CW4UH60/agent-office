// The sign-out button only leaves for the sign-in page once the office said the session is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signOut, SIGN_OUT_FAILED, type SignOutDeps } from '../src/client/sign-out.js';

function run(answer: () => Promise<{ ok: boolean }>) {
  const seen = { left: 0, failed: [] as string[], asked: [] as [string, RequestInit][] };
  const deps: SignOutDeps = {
    fetch: (url, init) => {
      seen.asked.push([url, init]);
      return answer();
    },
    leave: () => void seen.left++,
    fail: (text) => void seen.failed.push(text),
  };
  return { seen, done: signOut(deps) };
}

test('a sign-out the office answered with success leaves for the sign-in page', async () => {
  const { seen, done } = run(async () => ({ ok: true }));
  assert.equal(await done, true);
  assert.equal(seen.left, 1);
  assert.deepEqual(seen.failed, []);
  const [[url, init]] = seen.asked;
  assert.equal(url, '/api/logout');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'content-type': 'application/json' });
  assert.equal(init.body, '{}');
});

for (const [why, answer] of [
  ['refused (403)', async () => ({ ok: false, status: 403 })],
  ['415', async () => ({ ok: false, status: 415 })],
  ['a server error', async () => ({ ok: false, status: 500 })],
  ['no answer (the network failed)', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['an undefined answer', async () => undefined as unknown as { ok: boolean }],
  ['an answer without ok', async () => ({}) as { ok: boolean }],
] as const) {
  test(`a sign-out that got ${why} stays put and says it didn't work`, async () => {
    const { seen, done } = run(answer);
    assert.equal(await done, false);
    assert.equal(seen.left, 0, 'never goes to the signed-out page');
    assert.deepEqual(seen.failed, [SIGN_OUT_FAILED]);
  });
}
