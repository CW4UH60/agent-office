// The running office's look at a worker's ports never reaches a test's stand-in server (tests/support/no-probe.mjs).
import './support/no-probe.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

test("the office's port probe is answered before a test's server hears it; anything else gets through", async (t) => {
  const heard: string[] = [];
  const server = http.createServer((req, res) => {
    heard.push(`${req.method} ${req.url}`);
    res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // As probe() in src/server/services.ts sends it.
  const probe = await fetch(`${at}/`, { headers: { accept: 'text/html,*/*', 'user-agent': 'agent-office' } });
  assert.equal(probe.status, 404);
  assert.equal((await fetch(`${at}/`)).status, 200);
  assert.equal((await fetch(`${at}/hooks/x`, { method: 'POST', body: '{}', headers: { 'user-agent': 'agent-office' } })).status, 200);
  assert.deepEqual(heard, ['GET /', 'POST /hooks/x']);
});
