// The sign-in and sign-out routes against cross-site requests and throttle bypasses, each on an
// office of its own (a real Auth and Accounts behind the real route handlers), so the guesses one
// test makes never use up another's budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { Auth } from '../src/server/auth.js';
import { Accounts } from '../src/server/accounts.js';
import { authRoutes } from '../src/server/http/routes/auth.js';
import type { Ctx } from '../src/server/office/context.js';

const PASSWORD = 'office-password';

interface Office {
  base: string;
  accounts: Accounts;
  /** Makes an account through an invite, as /join does. */
  person(name: string, password: string): Promise<void>;
  post(p: string, body: string | object, headers?: Record<string, string>): Promise<{ status: number; cookie?: string; json: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function office(cfg: { tls?: boolean; trustProxy?: boolean } = {}): Promise<Office> {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-office-auth-routes-'));
  const accounts = new Accounts(dir);
  const salt = randomBytes(16);
  const auth = new Auth(scryptSync(PASSWORD, salt, 32), salt, 'secret', accounts);
  const ctx = {
    auth,
    accounts,
    cfg: { trustProxy: !!cfg.trustProxy, tls: cfg.tls ? { cert: '', key: '' } : undefined, claimed: true },
    officeName: 'test',
    accountsChanged() {},
  } as unknown as Ctx;
  const routes = Object.values(authRoutes);
  const server = http.createServer((req, res) => {
    const route = routes.find((r) => (('method' in r && r.method) || 'GET') === req.method && r.path === req.url);
    if (!route) return void res.writeHead(404).end();
    void (route.handle as (c: Ctx, a: { req: http.IncomingMessage; res: http.ServerResponse }) => unknown)(ctx, { req, res });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  // http.request, not fetch: fetch keeps Origin and Sec-Fetch-* for itself.
  const post: Office['post'] = (p, body, headers = { 'content-type': 'application/json' }) =>
    new Promise((resolve, reject) => {
      const data = typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request(base + p, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(data) } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, cookie: res.headers['set-cookie']?.[0], json: text ? JSON.parse(text) : {} }));
      });
      req.on('error', reject);
      req.end(data);
    });
  return {
    base,
    accounts,
    async person(name, password) {
      const invite = accounts.invite('admin', 'member', name);
      assert.ok(typeof invite !== 'string');
      assert.ok(typeof (await accounts.join(invite.token, name, password)) !== 'string');
    },
    post,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        rmSync(dir, { recursive: true, force: true });
      }),
  };
}

test("another site's text/plain form can't sign a visitor in as someone else", async () => {
  const o = await office();
  try {
    await o.person('Mallory', 'mallory-password');
    const body = JSON.stringify({ name: 'Mallory', password: 'mallory-password' });
    // What an auto-submitting <form enctype="text/plain"> on evil.example sends.
    const form = await o.post('/api/login', body, { 'content-type': 'text/plain', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    assert.equal(form.status, 403);
    assert.equal(form.cookie, undefined);
    // An older browser that sends neither Origin nor Fetch Metadata: the media type still stops it.
    const old = await o.post('/api/login', body, { 'content-type': 'text/plain' });
    assert.equal(old.status, 415);
    assert.equal(old.cookie, undefined);
    // JSON with the attacker's Origin, or Fetch Metadata saying cross-site, or a sibling subdomain.
    for (const headers of <Record<string, string>[]>[
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site', origin: new URL(o.base).origin.replace('127.0.0.1', 'other.127.0.0.1') },
    ]) {
      const r = await o.post('/api/login', body, { 'content-type': 'application/json', ...headers });
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.equal(r.cookie, undefined);
    }
    // The office's own page, and a tool like `agent-office tunnel` with no Origin, still sign in.
    const own = await o.post('/api/login', body, { 'content-type': 'application/json', origin: o.base, 'sec-fetch-site': 'same-origin' });
    assert.equal(own.status, 200);
    assert.match(own.cookie ?? '', /^ao_session_\d+=/);
    assert.equal((await o.post('/api/login', body, { 'content-type': 'application/json; charset=utf-8' })).status, 200);
  } finally {
    await o.close();
  }
});

test("another site can't sign a visitor out", async () => {
  const o = await office();
  try {
    const form = await o.post('/api/logout', '', { 'content-type': 'text/plain', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    assert.equal(form.status, 403);
    assert.equal(form.cookie, undefined);
    const bare = await o.post('/api/logout', '', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(bare.status, 415);
    assert.equal(bare.cookie, undefined);
    // A form with no enctype body, from another site or with no Origin, is refused too.
    assert.equal((await o.post('/api/logout', '', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await o.post('/api/logout', '', {})).status, 415);
    // A tab still on the page from before sign-out sent JSON posts no body, from the office's own Origin.
    const stale = await o.post('/api/logout', '', { origin: o.base, 'sec-fetch-site': 'same-origin' });
    assert.equal(stale.status, 200);
    assert.match(stale.cookie ?? '', /Max-Age=0/);
    const own = await o.post('/api/logout', '{}', { 'content-type': 'application/json', origin: o.base, 'sec-fetch-site': 'same-origin' });
    assert.equal(own.status, 200);
    assert.match(own.cookie ?? '', /Max-Age=0/);
  } finally {
    await o.close();
  }
});

test('invite, claim and sign-in links refuse other sites too', async () => {
  const o = await office();
  try {
    for (const p of ['/api/join', '/api/claim', '/api/link']) {
      const r = await o.post(p, { token: 'x', key: 'x' }, { 'content-type': 'text/plain', origin: 'https://evil.example' });
      assert.equal(r.status, 403, p);
      assert.equal((await o.post(p, { token: 'x', key: 'x' }, { 'content-type': 'text/plain' })).status, 415, p);
    }
  } finally {
    await o.close();
  }
});

test("the whole Origin counts: a page on the office's host but over http can't sign in to an https office", async () => {
  const o = await office({ tls: true });
  try {
    const host = new URL(o.base).host;
    const down = await o.post('/api/login', { password: PASSWORD }, { 'content-type': 'application/json', origin: `http://${host}` });
    assert.equal(down.status, 403);
    for (const origin of [`https://${host}/`, `https://user@${host}`, `ftp://${host}`, `https://${host}.evil.example`]) {
      assert.equal((await o.post('/api/login', { password: PASSWORD }, { 'content-type': 'application/json', origin })).status, 403, origin);
    }
    assert.equal((await o.post('/api/login', { password: PASSWORD }, { 'content-type': 'application/json', origin: `https://${host}` })).status, 200);
  } finally {
    await o.close();
  }
});

test("a refused cross-site request doesn't use up the visitor's tries", async () => {
  const o = await office();
  try {
    for (let i = 0; i < 100; i++) await o.post('/api/login', { password: 'nope' }, { 'content-type': 'text/plain', origin: 'https://evil.example' });
    assert.equal((await o.post('/api/login', { password: PASSWORD })).status, 200);
  } finally {
    await o.close();
  }
});

test("signing in as yourself between guesses doesn't buy more guesses at someone else's password", async () => {
  const o = await office();
  try {
    await o.person('Alice', 'alice-password');
    await o.person('Mallory', 'mallory-password');
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) {
      statuses.push((await o.post('/api/login', { name: 'alice', password: `guess-${i}` })).status);
      // The attacker's own right password, every time: before, this wiped the address's count.
      const own = await o.post('/api/login', { name: 'Mallory', password: 'mallory-password' });
      assert.ok(own.status === 200 || own.status === 429);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.deepEqual(statuses.slice(10), Array(5).fill(429));
    // The address is out of wrong guesses, at every password.
    assert.equal((await o.post('/api/login', { password: 'nope' })).status, 429);
  } finally {
    await o.close();
  }
});

test("a right answer clears only that password's wrong guesses", async () => {
  const o = await office();
  try {
    await o.person('Alice', 'alice-password');
    for (let i = 0; i < 9; i++) assert.equal((await o.post('/api/login', { name: 'Alice', password: 'typo' })).status, 401);
    // Alice gets it right: her own count clears, and the right guess wasn't counted against the address.
    assert.equal((await o.post('/api/login', { name: 'ALICE', password: 'alice-password' })).status, 200);
    assert.equal((await o.post('/api/login', { name: 'Alice', password: 'typo' })).status, 401);
    assert.equal((await o.post('/api/login', { name: 'Alice', password: 'typo' })).status, 429, 'the address has had its ten wrong guesses');
  } finally {
    await o.close();
  }
});

test('guesses at one password from many addresses run out too', async () => {
  const o = await office({ trustProxy: true });
  try {
    const from = (n: number) => ({ 'content-type': 'application/json', 'x-forwarded-for': `10.0.${n >> 8}.${n & 255}` });
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) statuses.push((await o.post('/api/login', { password: `guess-${i}` }, from(i))).status);
    assert.deepEqual(statuses.slice(0, 30), Array(30).fill(401));
    assert.deepEqual(statuses.slice(30), Array(5).fill(429));
    // Someone else's password, from yet another address, isn't held up by it.
    assert.equal((await o.post('/api/login', { name: 'Nobody', password: 'x' }, from(99))).status, 401);
  } finally {
    await o.close();
  }
});

test('parallel guesses are booked before any is checked', async () => {
  const o = await office();
  try {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => o.post('/api/login', { password: `guess-${i}` })));
    assert.equal(all.filter((r) => r.status === 401).length, 10);
    assert.equal(all.filter((r) => r.status === 429).length, 10);
  } finally {
    await o.close();
  }
});

test('an invite clears nothing until the account is made', async () => {
  const o = await office();
  try {
    for (let i = 0; i < 9; i++) assert.equal((await o.post('/api/login', { password: 'nope' })).status, 401);
    const invite = o.accounts.invite('admin', 'member');
    assert.ok(typeof invite !== 'string');
    // A look at it, and a password it turns down, neither clear the count nor add to it.
    for (let i = 0; i < 3; i++) assert.equal((await o.post('/api/join', { token: invite.token, peek: true })).status, 200);
    assert.equal((await o.post('/api/join', { token: invite.token, name: 'Gus', password: 'short' })).status, 400);
    assert.equal((await o.post('/api/login', { password: 'nope' })).status, 401, 'the tenth wrong guess');
    assert.equal((await o.post('/api/login', { password: 'nope' })).status, 429);
    // With the address out of guesses, even a right token waits for the window to pass.
    assert.equal((await o.post('/api/join', { token: invite.token, name: 'Gus', password: 'a long enough password' })).status, 429);
  } finally {
    await o.close();
  }
});
