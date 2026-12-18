// A visitor that said it was working and then says nothing: its desk stops saying so (bin/visitor-screen.js).
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'visitor-screen.js');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ao-quiet-'));
const children: ChildProcess[] = [];
const servers: http.Server[] = [];

after(() => {
  for (const c of children) c.kill('SIGKILL');
  for (const s of servers) s.close();
  rmSync(tmp, { recursive: true, force: true });
});

type Report = { at?: number; name?: string; status?: string; activity?: string };

/** A screen on `feed`, and what it passes on to the office. */
async function screen(feed: string, quietMs: number) {
  const got: Report[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      // Anything else is the machine looking at who's listening.
      if (req.method === 'POST' && body) got.push(JSON.parse(body) as Report);
      res.end('{}');
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, AGENT_OFFICE_HOOK_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, AGENT_OFFICE_WORKER_ID: 'w1', AGENT_OFFICE_HOOK_TOKEN: 't', AGENT_OFFICE_VISITOR_QUIET_MS: String(quietMs) };
  children.push(spawn(process.execPath, [script, feed], { env, stdio: ['pipe', 'ignore', 'ignore'] }));
  return got;
}

async function until(ok: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a visitor that went quiet while working shows idle, and working again when it reports', async () => {
  const feed = path.join(tmp, 'quiet.jsonl');
  // What a restarted office (or screen) finds: it said it was working, hours ago.
  const said = Date.now() - 3 * 3600_000;
  writeFileSync(feed, `${JSON.stringify({ at: said, name: 'Claude (chat)', status: 'working', activity: 'Coordinating 3 sub-agents' })}\n`);
  const got = await screen(feed, 60_000);
  await until(() => got.length >= 2, 'the quiet report');
  // Its card, as of when it said so and without the "working" (the two may arrive either way round),
  // then idle: never working again in between.
  const card = got.find((r) => r.status !== 'idle');
  const idle = got.find((r) => r.status === 'idle');
  assert.deepEqual(card, { at: said, name: 'Claude (chat)' });
  assert.match(idle?.activity ?? '', /^No word since .*last said "Coordinating 3 sub-agents"$/);

  // Said once, not every second.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(got.length, 2);

  // Word from it again, with no status: it's back at work.
  appendFileSync(feed, `${JSON.stringify({ at: Date.now(), activity: 'Writing tests' })}\n`);
  await until(() => got.length >= 3, 'the next report');
  assert.deepEqual([got[2].status, got[2].activity], ['working', 'Writing tests']);
});

test('a visitor that is done, or was heard from lately, is left as it is', async () => {
  const done = path.join(tmp, 'done.jsonl');
  writeFileSync(done, `${JSON.stringify({ at: Date.now() - 3 * 3600_000, status: 'done', activity: 'Opened the MR' })}\n`);
  const lately = path.join(tmp, 'lately.jsonl');
  writeFileSync(lately, `${JSON.stringify({ at: Date.now() - 1000, status: 'working', activity: 'Reading' })}\n`);
  const [a, b] = [await screen(done, 60_000), await screen(lately, 60_000)];
  await until(() => a.length >= 1 && b.length >= 1, 'the first reports');
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual([a.map((r) => r.status), b.map((r) => r.status)], [['done'], ['working']]);
});

test('a screen started again on what it already passed on says where the visitor is at, as of then, once', async () => {
  const feed = path.join(tmp, 'again.jsonl');
  const t = Date.now() - 5 * 60_000;
  const lines = [
    { at: t - 2000, name: 'Claude (chat)', status: 'working', activity: 'Reading', task: { name: 'Fix it' } },
    { at: t - 1000, status: 'needs_input', activity: 'Which branch?', note: 'Asked in chat' },
    { at: t, activity: 'Still asking' },
  ];
  writeFileSync(feed, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  const got = await screen(feed, 60 * 60_000);
  await until(() => got.length >= 1, 'the card');
  await new Promise((r) => setTimeout(r, 1500));
  // One report, not three, and dated by its last real report: not now, so its quiet timeout
  // still runs from then. The note was said once already and stays said.
  assert.deepEqual(got, [{ at: t, name: 'Claude (chat)', status: 'needs_input', activity: 'Still asking', task: { name: 'Fix it' } }]);
});
