// Signing in through Cloudflare Access (see server/access-jwt.ts, server/access-login.ts and
// http/routes/cf-access.ts): checking Access's tokens against its keys, who an email signs in as,
// the lobby, and agents checking in as their person at POST /api/visit. The last part boots the real
// office, as visitors.test.ts does, with Cloudflare's keys served by a stand-in for fetch.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccessVerifier, teamDomain, type Jwks } from '../src/server/access-jwt.js';
import { AccessLogin, accessSettings, crossSite } from '../src/server/access-login.js';
import { Accounts } from '../src/server/accounts.js';
import { loadConfig } from '../src/server/config.js';
import { startServer } from '../src/server/server.js';
import { main as officeVisit, parseArgs as visitArgs } from '../bin/office-visit.js';

const TEAM = 'teamtest.cloudflareaccess.com';
const ISS = `https://${TEAM}`;
const AUD = 'a'.repeat(64);
const CERTS = `${ISS}/cdn-cgi/access/certs`;

const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const k1 = keyPair();
const k2 = keyPair();
const jwk = (k: KeyObject, kid: string) => ({ ...(k.export({ format: 'jwk' }) as JsonWebKey), kid, alg: 'RS256', use: 'sig' });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A token signed with `key`, claims made good unless overridden. */
function token(claims: Record<string, unknown>, opts: { key?: KeyObject; kid?: string; alg?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' });
  const body = b64({ aud: [AUD], iss: ISS, iat: now, nbf: now, exp: now + 600, type: 'app', ...claims });
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), opts.key ?? k1.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

function tmpDir(prefix: string) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test('the team domain is read however it is written', () => {
  assert.equal(teamDomain('teampurser'), 'teampurser.cloudflareaccess.com');
  assert.equal(teamDomain('https://teampurser.cloudflareaccess.com/'), 'teampurser.cloudflareaccess.com');
  assert.equal(new AccessVerifier({ team: 'teampurser', aud: AUD }).certsUrl, 'https://teampurser.cloudflareaccess.com/cdn-cgi/access/certs');
});

test("Access tokens are checked against Cloudflare's keys, audience, issuer and clock", async () => {
  let fetches = 0;
  let jwks: Jwks = { keys: [jwk(k1.publicKey, 'k1')] };
  let now = Date.now();
  const v = new AccessVerifier({
    team: 'teamtest',
    aud: AUD,
    now: () => now,
    fetchJwks: async (url) => {
      assert.equal(url, CERTS);
      fetches++;
      return jwks;
    },
  });
  const exp = Math.floor(now / 1000) + 600;
  // When the token stops being good comes with who it is: for a person, when their Access session ends.
  assert.deepEqual(await v.verify(token({ email: 'Ada@Example.com', exp })), { email: 'ada@example.com', expiresAt: exp * 1000 });
  assert.deepEqual(await v.verify(token({ common_name: 'abc123.access', email: '', exp })), { serviceToken: 'abc123.access', expiresAt: exp * 1000 });
  assert.equal(fetches, 1, 'the keys are kept');

  const refused = {
    'wrong aud': token({ email: 'a@b.c', aud: ['nope'] }),
    'wrong iss': token({ email: 'a@b.c', iss: 'https://evil.cloudflareaccess.com' }),
    expired: token({ email: 'a@b.c', exp: Math.floor(now / 1000) - 3600 }),
    'not yet': token({ email: 'a@b.c', nbf: Math.floor(now / 1000) + 3600 }),
    'bad signature': token({ email: 'a@b.c' }, { key: k2.privateKey }),
    'alg none': `${b64({ alg: 'none', kid: 'k1' })}.${b64({ aud: AUD, iss: ISS, exp: 9e9, email: 'a@b.c' })}.`,
    'HS256': token({ email: 'a@b.c' }, { alg: 'HS256' }),
    'tampered claims': (() => {
      const [h, , s] = token({ email: 'a@b.c' }).split('.');
      return `${h}.${b64({ aud: AUD, iss: ISS, exp: 9e9, email: 'admin@b.c' })}.${s}`;
    })(),
    'no identity': token({}),
    junk: 'not.a.token',
  };
  for (const [why, t] of Object.entries(refused)) assert.equal(await v.verify(t), undefined, why);
  assert.equal(await v.verify(undefined), undefined);
  // A little clock skew is fine.
  assert.ok(await v.verify(token({ email: 'a@b.c', exp: Math.floor(now / 1000) - 30 })));

  // Cloudflare rotates its keys: an unknown kid fetches them again, once...
  const before = fetches;
  jwks = { keys: [jwk(k1.publicKey, 'k1'), jwk(k2.publicKey, 'k2')] };
  now += 60_000;
  assert.equal((await v.verify(token({ email: 'b@b.c' }, { key: k2.privateKey, kid: 'k2' })))?.email, 'b@b.c');
  assert.equal(fetches, before + 1);
  // ...but junk kids can't make it fetch over and over.
  assert.equal(await v.verify(token({ email: 'c@b.c' }, { kid: 'k9' })), undefined);
  assert.equal(await v.verify(token({ email: 'c@b.c' }, { kid: 'k8' })), undefined);
  assert.equal(fetches, before + 1);
});

test('Access sign-in is off unless the team and AUD tag are both set', () => {
  assert.equal(accessSettings({}), undefined);
  assert.equal(accessSettings({ AGENT_OFFICE_ACCESS_TEAM: 'teamtest' }), undefined);
  assert.deepEqual(accessSettings({ AGENT_OFFICE_ACCESS_TEAM: 'teamtest', AGENT_OFFICE_ACCESS_AUD: AUD, AGENT_OFFICE_ACCESS_ADMINS: ' Chris@Example.com, , bob@example.com;nope' }), {
    team: 'teamtest',
    aud: AUD,
    admins: ['chris@example.com', 'bob@example.com'],
  });
});

test('a browser on another site is told apart from the office itself and from tools', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as never;
  assert.equal(crossSite(req({}), 'office.test'), false, 'curl');
  assert.equal(crossSite(req({ origin: 'https://office.test', 'sec-fetch-site': 'same-origin' }), 'office.test'), false);
  assert.equal(crossSite(req({ origin: 'https://evil.test' }), 'office.test'), true);
  assert.equal(crossSite(req({ 'sec-fetch-site': 'cross-site' }), 'office.test'), true);
  assert.equal(crossSite(req({ origin: 'null' }), 'office.test'), true);
});

test('an email signs in as its account; a new one waits in the lobby until let in or turned away', async () => {
  const dir = tmpDir('ao-access-');
  try {
    const accounts = new Accounts(dir);
    // The office's first admin, from before Access, with a password and no email.
    const invite = accounts.invite('test', 'admin', 'Chris');
    assert.ok(typeof invite === 'object');
    const chris = await accounts.join(invite.token, 'Chris', 'a long enough password');
    assert.ok(typeof chris === 'object');
    const login = new AccessLogin({ team: 'teamtest', aud: AUD, admins: ['chris@example.com', 'bill@example.com'] }, accounts, dir);

    // The admin list: the one admin with no email is linked, the next admin email gets an account.
    const c = login.admit('Chris@example.com');
    assert.equal(c.kind === 'in' && c.account.id, chris.id);
    assert.equal(accounts.get(chris.id)?.email, 'chris@example.com');
    const b = login.admit('bill@example.com');
    assert.ok(b.kind === 'in' && b.created && b.account.role === 'admin' && b.account.id !== chris.id);
    assert.equal(b.kind === 'in' && b.account.name, 'Bill');
    // The password still signs Chris in; an account Access made has none, and nothing signs in as it.
    assert.equal((await accounts.check('Chris', 'a long enough password'))?.id, chris.id);
    assert.equal(await accounts.check('Bill', ''), undefined);

    // Someone new waits; the admins hear once.
    assert.deepEqual(login.admit('ada@example.com'), { kind: 'waiting', email: 'ada@example.com', arrived: true });
    assert.deepEqual(login.admit('ada@example.com'), { kind: 'waiting', email: 'ada@example.com', arrived: false });
    assert.deepEqual(login.view().waiting.map((w) => w.email), ['ada@example.com']);
    const ada = login.letIn('ada@example.com', 'member', 'Chris');
    assert.ok(typeof ada === 'object' && ada.role === 'member' && ada.name === 'Ada');
    assert.equal(login.admit('ada@example.com').kind, 'in');
    assert.deepEqual(login.view().waiting, []);
    assert.equal(login.view().emails[ada.id], 'ada@example.com');

    // Turned away stays turned away, across a restart, until the block is removed.
    login.admit('mallory@example.com');
    assert.equal(login.turnAway('mallory@example.com', 'Chris'), undefined);
    assert.equal(login.admit('mallory@example.com').kind, 'refused');
    assert.equal(new AccessLogin({ team: 'teamtest', aud: AUD, admins: [] }, accounts, dir).admit('mallory@example.com').kind, 'refused');
    assert.match(login.turnAway('chris@example.com', 'Bill') ?? '', /admin/);
    assert.equal(login.unblock('mallory@example.com'), true);
    assert.equal(login.admit('mallory@example.com').kind, 'waiting');

    // A member on the admin list becomes an admin.
    const promoted = new AccessLogin({ team: 'teamtest', aud: AUD, admins: ['ada@example.com'] }, accounts, dir).admit('ada@example.com');
    assert.equal(promoted.kind === 'in' && promoted.account.role, 'admin');

    // Linking an email to an account, and service tokens.
    assert.match(String(accounts.setEmail(chris.id, 'ada@example.com')), /already has/);
    assert.equal(login.setServiceToken('svc1.access', ada.id), undefined);
    assert.equal(login.serviceAccount('svc1.access')?.id, ada.id);
    assert.equal(login.serviceAccount('other.access'), undefined);
    assert.match(login.setServiceToken('svc1.access', 'nobody') ?? '', /no such account/);
    assert.match(login.setServiceToken('bad id!', ada.id) ?? '', /client id/);
    login.setServiceToken('svc1.access', undefined);
    assert.equal(login.serviceAccount('svc1.access'), undefined);

    // Each identity has its own budget of check-ins a minute.
    let n = 0;
    while (login.allow('ada', 1000)) n++;
    assert.equal(n, 60);
    assert.equal(login.allow('bill', 1000), true);
    assert.equal(login.allow('ada', 62_000), true, 'a minute later');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('office-visit asks cloudflared for the token and posts the visit as JSON', async () => {
  assert.deepEqual(visitArgs(['join', '--key', 'k1', '--floor', 'g/p', '--from=Claude']), { action: 'join', office: undefined, body: { action: 'join', key: 'k1', floor: 'g/p', from: 'Claude' } });
  assert.throws(() => visitArgs(['update']), /--key/);
  assert.throws(() => visitArgs(['join', '--key', 'k']), /--floor/);
  assert.deepEqual(visitArgs(['tell', '--key', 'k1', '--to', 'Pixel', '--message=Rebase onto main']), { action: 'tell', office: undefined, body: { action: 'tell', key: 'k1', to: 'Pixel', message: 'Rebase onto main' } });
  let sent: { url: string; init: RequestInit } | undefined;
  const out: string[] = [];
  const code = await officeVisit(['update', '--key', 'k1', '--status', 'done'], {
    env: { AGENT_OFFICE_URL: 'https://office.test/' },
    token: (office) => (assert.equal(office, 'https://office.test'), 'a.b.c'),
    fetch: (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
    }) as typeof fetch,
    out: (s) => out.push(s),
    err: (s) => out.push(s),
  });
  assert.equal(code, 0, out.join('\n'));
  assert.equal(sent?.url, 'https://office.test/api/visit');
  assert.deepEqual((sent?.init.headers as Record<string, string>)['cf-access-token'], 'a.b.c');
  assert.deepEqual(JSON.parse(String(sent?.init.body)), { action: 'update', key: 'k1', status: 'done' });
});

// --- The real office, behind a pretend Cloudflare ------------------------------------------------

type Office = Awaited<ReturnType<typeof startServer>>;
let tmp = '';
let office: Office;
let base = '';
const realFetch = globalThis.fetch;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** A request to the office, with an Access token for `email` (or a service token) in Cloudflare's header. */
async function call(p: string, opts: { email?: string; service?: string; jwt?: string; method?: string; body?: unknown; headers?: Record<string, string>; cookie?: string } = {}) {
  const headers: Record<string, string> = { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
  const jwt = opts.jwt ?? (opts.email ? token({ email: opts.email }) : opts.service ? token({ common_name: opts.service }) : undefined);
  if (jwt) headers['cf-access-jwt-assertion'] = jwt;
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await realFetch(`${base}${p}`, { method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'), headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

const ACCESS_ENV = { AGENT_OFFICE_ACCESS_TEAM: 'teamtest', AGENT_OFFICE_ACCESS_AUD: AUD, AGENT_OFFICE_ACCESS_ADMINS: 'chris@example.com' };
const accessOn = (on: boolean) => {
  for (const [k, v] of Object.entries(ACCESS_ENV)) {
    if (on) process.env[k] = v;
    else delete process.env[k];
  }
};

before(async () => {
  tmp = tmpDir('agent-office-access-');
  const home = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  const publicDir = path.join(tmp, 'public');
  const bin = path.join(tmp, 'bin');
  for (const d of [home, project, publicDir, path.join(publicDir, 'assets'), bin, path.join(tmp, 'projects')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(project, 'README.md'), '# access\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'], ['remote', 'add', 'origin', 'https://gitlab.test/group/app.git']]) execFileSync('git', args, { cwd: project });
  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(publicDir, `${page}.html`), `<!doctype html><title>${page}</title>`);
  const claude = path.join(bin, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 0\n');
  chmodSync(claude, 0o755);
  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];
  // Cloudflare's keys, from a stand-in: everything else goes out as usual.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    String(input) === CERTS ? new Response(JSON.stringify({ keys: [jwk(k1.publicKey, 'k1')] }), { status: 200 }) : realFetch(input, init)) as typeof fetch;
  const port = await freePort();
  const cfg = loadConfig([project, '--home', home, '--projects', path.join(tmp, 'projects'), '--port', String(port), '--password', 'access-pw', '--no-open', '--weather', 'clear', '--agent', claude]);
  office = await startServer(cfg, { publicDir });
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  globalThis.fetch = realFetch;
  accessOn(false);
  office?.shutdown();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('with Access sign-in off, a token signs nobody in and /api/visit is not there', async () => {
  accessOn(false);
  assert.equal((await call('/api/whoami', { email: 'chris@example.com' })).status, 401);
  assert.equal((await call('/api/visit', { email: 'chris@example.com', body: { action: 'list' } })).status, 404);
  assert.equal((await call('/', { email: 'chris@example.com' })).status, 302);
});

test('behind Access: admins come in, new people wait in the lobby, the password still works', async () => {
  accessOn(true);
  // No token (the LAN): not signed in, as before.
  assert.equal((await call('/api/whoami')).status, 401);
  assert.equal((await call('/api/whoami', { jwt: token({ email: 'chris@example.com' }, { key: k2.privateKey }) })).status, 401, 'a forged token');
  // The plain email header Cloudflare also sends counts for nothing.
  assert.equal((await call('/api/whoami', { headers: { 'cf-access-authenticated-user-email': 'chris@example.com' } })).status, 401);

  const chris = await call('/api/whoami', { email: 'chris@example.com' });
  assert.equal(chris.status, 200, chris.text);
  assert.equal(chris.json.me.admin, true);
  assert.equal(office.accounts.byEmail('chris@example.com')?.role, 'admin');

  // Someone new: the lobby page, and no way into the office's API or its socket.
  const page = await call('/', { email: 'ada@example.com' });
  assert.equal(page.status, 200);
  assert.match(page.text, /lobby/);
  assert.match(page.text, /ada@example\.com/);
  assert.equal((await call('/api/whoami', { email: 'ada@example.com' })).status, 403);
  assert.deepEqual((await call('/api/lobby', { email: 'ada@example.com' })).json, { in: false, lobby: 'waiting' });

  // The office password, the admin's fallback, still signs in as the admin guest.
  const pw = await call('/api/login', { body: { password: 'access-pw' } });
  assert.equal(pw.status, 200);
  const guest = await call('/api/whoami', { cookie: pw.cookie });
  assert.equal(guest.json.me.admin, true);

  // An admin lets Ada in (from the office's own page only).
  const letIn = { do: 'letIn', email: 'ada@example.com', role: 'member' };
  assert.equal((await call('/api/access', { email: 'chris@example.com', body: letIn })).status, 403, 'no Origin: not from the office page');
  assert.equal((await call('/api/access', { email: 'chris@example.com', body: letIn, headers: { origin: 'https://evil.test' } })).status, 401, 'from another site the token signs nobody in');
  assert.equal((await call('/api/access', { email: 'ada@example.com', body: letIn, headers: { origin: base } })).status, 403, 'not while waiting herself');
  const done = await call('/api/access', { email: 'chris@example.com', body: letIn, headers: { origin: base } });
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.json.waiting, []);
  assert.deepEqual((await call('/api/lobby', { email: 'ada@example.com' })).json, { in: true });
  const ada = await call('/api/whoami', { email: 'ada@example.com' });
  assert.equal(ada.status, 200);
  assert.equal(ada.json.me.admin, false);

  // Turned away: refused until the block is removed.
  await call('/api/whoami', { email: 'mallory@example.com' });
  assert.equal((await call('/api/access', { email: 'chris@example.com', body: { do: 'turnAway', email: 'mallory@example.com' }, headers: { origin: base } })).status, 200);
  const away = await call('/', { email: 'mallory@example.com' });
  assert.equal(away.status, 403);
  assert.match(away.text, /turned/);
  assert.ok(away.text.includes(`returnTo=${encodeURIComponent(base.replace('http:', 'https:') + '/')}`), 'another account comes back to the office');
  assert.deepEqual((await call('/api/lobby', { email: 'mallory@example.com' })).json, { in: false, lobby: 'refused' });
});

test('the sign-in page offers to go on as who Cloudflare says you are, and a bad token says so', async () => {
  accessOn(true);
  const before = office.accounts.all().length;
  assert.deepEqual((await call('/api/login', { email: 'new@example.com' })).json.cloudflare, { email: 'new@example.com' });
  assert.equal((await call('/api/login')).json.cloudflare, undefined, 'the LAN');
  const forged = token({ email: 'chris@example.com' }, { key: k2.privateKey });
  assert.equal((await call('/api/login', { jwt: forged })).json.cloudflare, undefined);
  const view = await call('/api/access', { email: 'chris@example.com' });
  assert.ok(!view.json.waiting.some((w: { email: string }) => w.email === 'new@example.com'), 'looking at the sign-in page is not knocking');
  assert.equal(office.accounts.all().length, before);

  const odd = await call('/lite', { email: '"><img/src=x>@example.com' });
  assert.doesNotMatch(odd.text, /<img/, 'an email is never markup');
  assert.match(odd.text, /next=\/lite/, 'the 2D view is where they were headed');

  // A token that doesn't check out gets the page that says so; no token at all, the password as ever.
  const failed = await call('/', { jwt: forged });
  assert.equal(failed.status, 401);
  assert.match(failed.text, /didn’t work/);
  assert.doesNotMatch(failed.text, /chris@example\.com/, 'nothing from a token nobody vouched for');
  assert.equal((await call('/')).status, 302);

  // Where Cloudflare's block page sends people: anyone may see it, but only on an office behind Access.
  assert.equal((await call('/access/denied')).status, 403);
  accessOn(false);
  assert.equal((await call('/access/denied')).status, 302);
  assert.equal((await call('/api/login', { email: 'new@example.com' })).json.cloudflare, undefined);
  assert.equal((await call('/', { jwt: forged })).status, 302);
});

test('an agent signed in through Access checks in as its person at /api/visit', async () => {
  accessOn(true);
  const floor = office.floors()[0];
  const join = { action: 'join', key: 'laptop-1', from: 'Claude (laptop)', floor: floor.def.name };
  assert.equal((await call('/api/visit', { body: join })).status, 401, 'no token');
  assert.equal((await call('/api/visit', { email: 'chris@example.com', method: 'POST', headers: { 'content-type': 'text/plain' }, body: undefined })).status, 415);
  assert.equal((await call('/api/visit', { email: 'chris@example.com', body: join, headers: { origin: 'https://evil.test' } })).status, 403, 'from another site');
  assert.equal((await call('/api/visit', { email: 'mallory@example.com', body: join })).status, 403, 'turned away');
  assert.equal((await call('/api/visit', { email: 'zed@example.com', body: join })).status, 403, 'in the lobby');
  assert.equal((await call('/api/visit', { email: 'chris@example.com', method: 'GET' })).status, 405);

  const chrisId = office.accounts.byEmail('chris@example.com')!.id;
  const adaId = office.accounts.byEmail('ada@example.com')!.id;
  const joined = await call('/api/visit', { email: 'chris@example.com', body: join });
  assert.equal(joined.status, 200, joined.text);
  const id = joined.json.visitor.id as string;
  assert.equal(floor.workers.ownerOf(id), chrisId);

  // Ada's agent may use the same key: it's another visitor, and Chris's isn't hers to touch.
  const hers = await call('/api/visit', { email: 'ada@example.com', body: join });
  assert.equal(hers.status, 200, hers.text);
  assert.notEqual(hers.json.visitor.id, id);
  assert.equal((await call('/api/visit', { email: 'ada@example.com', body: { action: 'leave', id } })).status, 403);
  assert.deepEqual((await call('/api/visit', { email: 'ada@example.com', body: { action: 'list' } })).json.visitors.map((v: { key: string }) => v.key), ['laptop-1']);
  assert.equal((await call('/api/visit', { email: 'chris@example.com', body: { key: 'laptop-1', status: 'done', activity: 'Finished' } })).status, 200);

  // A service token acts for the account an admin linked it to.
  assert.equal((await call('/api/visit', { service: 'svc1.access', body: { action: 'list' } })).status, 403);
  assert.equal((await call('/api/access', { email: 'chris@example.com', body: { do: 'serviceToken', clientId: 'svc1.access', accountId: adaId }, headers: { origin: base } })).status, 200);
  const svc = await call('/api/visit', { service: 'svc1.access', body: { action: 'inbox', key: 'laptop-1' } });
  assert.equal(svc.status, 200, svc.text);
  assert.equal(svc.json.visitor.id, hers.json.visitor.id);
  // A service token never signs anyone in to the office itself.
  assert.equal((await call('/api/whoami', { service: 'svc1.access' })).status, 401);

  for (const who of ['chris@example.com', 'ada@example.com']) assert.equal((await call('/api/visit', { email: who, body: { action: 'leave', key: 'laptop-1' } })).status, 200);
});

test("the page can ask when its Cloudflare sign-in runs out, and is told when it's signed in again", async () => {
  accessOn(false);
  assert.deepEqual((await call('/api/access-session', { email: 'chris@example.com' })).json, { on: false });
  accessOn(true);
  const exp = Math.floor(Date.now() / 1000) + 900;
  // Through Cloudflare: when the token (so the session) runs out. Asked by anyone Cloudflare let through,
  // signed in to the office or not: it says nothing about anyone else.
  assert.deepEqual((await call('/api/access-session', { jwt: token({ email: 'chris@example.com', exp }) })).json, { on: true, token: true, expiresAt: exp * 1000 });
  assert.deepEqual((await call('/api/access-session', { jwt: token({ email: 'someone-new@example.com', exp }) })).json, { on: true, token: true, expiresAt: exp * 1000 });
  // No token (the LAN), or a forged one: nothing to watch.
  assert.deepEqual((await call('/api/access-session')).json, { on: true, token: false });
  assert.deepEqual((await call('/api/access-session', { jwt: token({ email: 'chris@example.com' }, { key: k2.privateKey }) })).json, { on: true, token: false });
  // Where "Sign in again" lands: it tells the page that opened it, on this origin only.
  const landed = await call('/access/signed-in', { email: 'chris@example.com' });
  assert.equal(landed.status, 200);
  assert.match(landed.text, /postMessage\("agent-office:access-signed-in",location\.origin\)/);
});
