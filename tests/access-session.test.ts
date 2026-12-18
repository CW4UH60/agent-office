// What the page makes of GET /api/access-session (src/shared/access-session.ts): Cloudflare's redirect
// to its sign-in page means the sign-in ran out; the office's own answer says until when it's good.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bannerText, readAnswer, WARN_MS } from '../src/shared/access-session.js';

test('a redirect or a 401/403 is Cloudflare saying the sign-in has run out', () => {
  assert.deepEqual(readAnswer('opaqueredirect', 0, undefined), { kind: 'expired' });
  assert.deepEqual(readAnswer('basic', 302, undefined), { kind: 'expired' });
  assert.deepEqual(readAnswer('basic', 401, undefined), { kind: 'expired' });
  assert.deepEqual(readAnswer('basic', 403, '<html>Forbidden</html>'), { kind: 'expired' });
});

test("the office's own answer: good until when, or nothing to watch", () => {
  assert.deepEqual(readAnswer('basic', 200, { on: true, token: true, expiresAt: 123 }), { kind: 'good', expiresAt: 123 });
  assert.deepEqual(readAnswer('basic', 200, { on: false }), { kind: 'off' });
  assert.deepEqual(readAnswer('basic', 200, { on: true, token: false }), { kind: 'off' });
  // The office restarting, or some page in between: no news, so no banner either way.
  assert.deepEqual(readAnswer('basic', 502, undefined), { kind: 'unknown' });
  assert.deepEqual(readAnswer('basic', 200, '<html>'), { kind: 'unknown' });
});

test('the banner: nothing until the last minutes, then how many, then that it has run out', () => {
  const now = 1_000_000_000;
  assert.equal(bannerText({ kind: 'good', expiresAt: now + WARN_MS + 60_000 }, now), undefined);
  assert.equal(bannerText({ kind: 'good' }, now), undefined);
  assert.equal(bannerText({ kind: 'off' }, now), undefined);
  assert.equal(bannerText({ kind: 'unknown' }, now), undefined);
  assert.match(bannerText({ kind: 'good', expiresAt: now + 4 * 60_000 }, now) ?? '', /runs out in 4 minutes/);
  assert.match(bannerText({ kind: 'good', expiresAt: now + 20_000 }, now) ?? '', /runs out in 1 minute\./);
  assert.match(bannerText({ kind: 'good', expiresAt: now - 1 }, now) ?? '', /has run out/);
  assert.match(bannerText({ kind: 'expired' }, now) ?? '', /has run out/);
});
