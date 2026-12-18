// Machine keys (see server/machine-keys.ts, server/cf-api.ts and http/routes/machine-keys.ts):
// Cloudflare Access service tokens the office makes for people's agents, and the one Service Auth
// policy it keeps in step with them. Cloudflare is a stand-in for fetch that answers in the API's
// own shapes and keeps what it was told, so each test can check what Cloudflare ended up with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CF_API, type Fetch } from '../src/server/cf-api.js';
import { cleanLabel, MachineKeys, MAX_KEYS, POLICY_NAME, type Sealer } from '../src/server/machine-keys.js';
import { seal, unseal } from '../src/server/secrets-seal.js';
import { authHeaders, main as officeVisit } from '../bin/office-visit.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'cf-api-token-THIS-MUST-NEVER-LEAK-1234';
const AUD = 'a'.repeat(64);
const APP = '11111111-2222-3333-4444-555555555555';

interface Rule {
  service_token: { token_id: string };
}
interface Policy {
  id: string;
  name: string;
  decision: string;
  include: Rule[];
  precedence?: number;
}

/** Cloudflare, as far as the office uses it. `fail` makes the next matching call answer an error. */
function fakeCloudflare(opts: { goodToken?: string; accountToken?: boolean; apps?: { id: string; name: string; aud: string; domain?: string }[] } = {}) {
  const good = opts.goodToken ?? TOKEN;
  const apps = opts.apps ?? [
    { id: 'other-app', name: 'Something else', aud: 'b'.repeat(64) },
    { id: APP, name: 'Agent Office', aud: AUD, domain: 'office.example.com' },
  ];
  const tokens = new Map<string, { id: string; client_id: string; name: string }>();
  // The application's own policies, which the office must never change.
  const policies = new Map<string, Policy>([
    ['p-allow', { id: 'p-allow', name: 'Chris', decision: 'allow', include: [], precedence: 1 }],
    ['p-team', { id: 'p-team', name: 'Team', decision: 'allow', include: [], precedence: 2 }],
  ]);
  const calls: string[] = [];
  const fail: { match: RegExp; status: number }[] = [];
  let n = 0;
  const answer = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const err = (status: number, message: string) => answer(status, { success: false, errors: [{ code: 1000, message }], messages: [], result: null });
  const ok = (result: unknown, extra: Record<string, unknown> = {}) => answer(200, { success: true, errors: [], messages: [], result, ...extra });

  const fetchFn: Fetch = async (url, init) => {
    assert.ok(url.startsWith(CF_API), url);
    assert.ok(!url.includes(good), 'the API token is never in a URL');
    const p = url.slice(CF_API.length);
    const call = `${init.method} ${p.replace(/\?.*/, '')}`;
    calls.push(call);
    const f = fail.findIndex((x) => x.match.test(call));
    if (f >= 0) return err(fail.splice(f, 1)[0].status, 'Simulated failure');
    if (init.headers.authorization !== `Bearer ${good}`) return err(p.startsWith('/user/') ? 401 : 403, 'Invalid API Token');
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const acct = `/accounts/${ACCOUNT}`;
    let m: RegExpMatchArray | null;
    if (p === `${acct}/tokens/verify`) return opts.accountToken === false ? err(401, 'Invalid API Token') : ok({ id: 'tok', status: 'active' });
    if (p === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
    if ((m = p.match(/^\/accounts\/(\w+)\/access\/apps\?page=(\d+)&per_page=(\d+)$/))) {
      if (m[1] !== ACCOUNT) return err(403, 'Authentication error');
      // One app a page, to prove the office reads every page.
      const page = Number(m[2]);
      return ok(apps.slice(page - 1, page), { result_info: { page, per_page: 1, total_pages: apps.length, count: 1, total_count: apps.length } });
    }
    if (p === `${acct}/access/service_tokens` && init.method === 'POST') {
      const id = `tok-${++n}`;
      const t = { id, client_id: `${id}.access`, name: String(body.name) };
      tokens.set(id, t);
      assert.match(String(body.duration), /^\d+h$/);
      return ok({ ...t, client_secret: `secret-of-${id}`, duration: body.duration, created_at: new Date().toISOString() });
    }
    if ((m = p.match(/^\/accounts\/\w+\/access\/service_tokens\/([\w-]+)$/)) && init.method === 'DELETE') {
      if (!tokens.delete(m[1])) return err(404, 'Not found');
      return ok({ id: m[1] });
    }
    if (p === `${acct}/access/apps/${APP}/policies` && init.method === 'GET') return ok([...policies.values()]);
    if (p === `${acct}/access/apps/${APP}/policies` && init.method === 'POST') {
      const include = body.include as Rule[];
      if (!include?.length) return err(400, 'include must not be empty');
      const prec = body.precedence as number;
      if ([...policies.values()].some((x) => x.precedence === prec)) return err(400, 'precedence must be unique');
      const pol = { id: `pol-${++n}`, name: String(body.name), decision: String(body.decision), include, precedence: prec };
      policies.set(pol.id, pol);
      return ok(pol);
    }
    if ((m = p.match(/^\/accounts\/\w+\/access\/apps\/[\w-]+\/policies\/([\w-]+)$/))) {
      const had = policies.get(m[1]);
      if (!had) return err(404, 'Not found');
      if (init.method === 'DELETE') {
        policies.delete(m[1]);
        return ok({ id: m[1] });
      }
      const include = body.include as Rule[];
      if (!include?.length) return err(400, 'include must not be empty');
      const pol = { ...had, name: String(body.name), decision: String(body.decision), include };
      policies.set(m[1], pol);
      return ok(pol);
    }
    return err(404, `No route ${call}`);
  };
  const ours = () => [...policies.values()].find((x) => x.name === POLICY_NAME);
  return { fetchFn, tokens, policies, calls, fail, ours };
}

function setup(cf = fakeCloudflare(), opts: { now?: () => number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-keys-'));
  const key = randomBytes(32);
  const sealer: Sealer = { seal: (t) => seal(key, t), unseal: (e) => unseal([key], e) };
  const links = new Map<string, string>();
  const make = () =>
    new MachineKeys({
      dataDir: dir,
      aud: () => AUD,
      sealer,
      fetch: cf.fetchFn,
      now: opts.now,
      link: (clientId, accountId) => (accountId ? links.set(clientId, accountId) : links.delete(clientId)),
    });
  const keys = make();
  const done = () => rmSync(dir, { recursive: true, force: true });
  return { cf, keys, links, dir, make, done };
}

const ada = { id: 'ada', email: 'ada@example.com', name: 'Ada' };
const bob = { id: 'bob', email: 'bob@example.com', name: 'Bob' };

test('settings: a good token finds the application by its AUD tag, across pages, and is kept sealed', async () => {
  const { keys, dir, done } = setup();
  const r = await keys.configure('Chris', ACCOUNT.toUpperCase(), TOKEN);
  assert.ok(typeof r !== 'string', String(r));
  assert.equal(r.set, true);
  assert.equal(r.app?.name, 'Agent Office');
  assert.equal(r.tokenHint, '…1234');
  assert.ok(!JSON.stringify(r).includes(TOKEN), 'the view never carries the token');
  const disk = readFileSync(path.join(dir, 'machine-keys.json'), 'utf8');
  assert.ok(!disk.includes(TOKEN), 'the token is sealed on disk');
  // Checking again keeps the saved token.
  const again = await keys.configure('Chris', ACCOUNT, '');
  assert.ok(typeof again !== 'string', String(again));
  done();
});

test('settings: a user token is checked on /user/tokens/verify', async () => {
  const cf = fakeCloudflare({ accountToken: false });
  const { keys, done } = setup(cf);
  const r = await keys.configure('Chris', ACCOUNT, TOKEN);
  assert.ok(typeof r !== 'string', String(r));
  assert.ok(cf.calls.includes('GET /user/tokens/verify'));
  done();
});

test('settings: a bad token, a bad account id, or no application with the AUD tag are clear errors', async () => {
  const { keys, done } = setup();
  const bad = await keys.configure('Chris', ACCOUNT, 'not-the-right-token-at-all-0000');
  assert.equal(typeof bad, 'string');
  assert.match(bad as string, /didn’t work/);
  assert.ok(!(bad as string).includes('not-the-right-token'), 'errors never repeat the token');
  assert.match((await keys.configure('Chris', 'nope', TOKEN)) as string, /32 letters/);
  assert.equal(keys.view().set, false);
  done();
  const other = setup(fakeCloudflare({ apps: [{ id: 'x', name: 'Other', aud: 'c'.repeat(64) }] }));
  assert.match((await other.keys.configure('Chris', ACCOUNT, TOKEN)) as string, /no Access application/);
  other.done();
});

test('keys: the first makes the policy after the others, the second updates it; the secret is only in the answer', async () => {
  const { cf, keys, links, dir, done } = setup();
  assert.match((await keys.make(ada, 'build server', '1y')) as string, /isn’t connected/);
  await keys.configure('Chris', ACCOUNT, TOKEN);
  const a = await keys.make(ada, 'build server', '90d');
  assert.ok(typeof a !== 'string', String(a));
  assert.equal(a.clientSecret, 'secret-of-tok-1');
  assert.equal(cf.tokens.get('tok-1')?.name, 'agent-office: ada@example.com · build server');
  const pol = cf.ours()!;
  assert.equal(pol.decision, 'non_identity');
  assert.equal(pol.precedence, 3, 'after the application’s own policies');
  assert.deepEqual(pol.include, [{ service_token: { token_id: 'tok-1' } }]);
  assert.equal(links.get('tok-1.access'), 'ada');
  const days = (a.key.expiresAt - a.key.createdAt) / 86_400_000;
  assert.equal(Math.round(days), 90);

  const b = await keys.make(bob, 'cron', '30d');
  assert.ok(typeof b !== 'string', String(b));
  assert.equal(cf.policies.size, 3, 'still one policy of ours');
  assert.deepEqual(cf.ours()!.include.map((r) => r.service_token.token_id), ['tok-1', 'tok-3']);
  assert.equal(cf.policies.get('p-allow')!.precedence, 1, 'the others are untouched');

  const disk = readFileSync(path.join(dir, 'machine-keys.json'), 'utf8');
  assert.ok(!disk.includes('secret-of-'), 'no client secret is kept');
  assert.ok(!JSON.stringify(keys.list({ admin: true })).includes('secret-of-'));
  done();
});

test('keys: revoking updates the policy, and the last one removes it', async () => {
  const { cf, keys, links, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  const a = (await keys.make(ada, 'one', '1y')) as Exclude<Awaited<ReturnType<MachineKeys['make']>>, string>;
  const b = (await keys.make(bob, 'two', '1y')) as typeof a;
  assert.match((await keys.revoke({ accountId: 'bob', admin: false }, a.key.tokenId)) as string, /no such/, 'not someone else’s');
  assert.equal(await keys.revoke({ accountId: 'ada', admin: false }, a.key.tokenId), undefined);
  assert.ok(!cf.tokens.has(a.key.tokenId));
  assert.deepEqual(cf.ours()!.include.map((r) => r.service_token.token_id), [b.key.tokenId]);
  assert.ok(!links.has(a.key.clientId));
  // An admin may revoke anyone's.
  assert.equal(await keys.revoke({ accountId: 'chris', admin: true }, b.key.tokenId), undefined);
  assert.equal(cf.ours(), undefined, 'no policy with an empty include: it is deleted');
  assert.equal(cf.policies.size, 2);
  assert.equal(keys.list({ admin: true }).length, 0);
  done();
});

test('keys: when the policy change fails, the new token is deleted again and nothing is recorded', async () => {
  const { cf, keys, links, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  cf.fail.push({ match: /^POST .*\/policies$/, status: 500 });
  const r = await keys.make(ada, 'build', '1y');
  assert.equal(typeof r, 'string');
  assert.match(r as string, /deleted again/);
  assert.equal(cf.tokens.size, 0);
  assert.equal(keys.list({ admin: true }).length, 0);
  assert.equal(links.size, 0);
  // And when Cloudflare won't make the token, nothing happens at all.
  cf.fail.push({ match: /^POST .*\/service_tokens$/, status: 403 });
  assert.match((await keys.make(bob, 'build', '1y')) as string, /didn’t make/);
  assert.equal(cf.ours(), undefined);
  done();
});

test('keys: a revoke Cloudflare refuses changes nothing', async () => {
  const { cf, keys, links, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  const a = (await keys.make(ada, 'one', '1y')) as Exclude<Awaited<ReturnType<MachineKeys['make']>>, string>;
  cf.fail.push({ match: /^DELETE .*service_tokens/, status: 500 });
  assert.match((await keys.revoke({ accountId: 'ada', admin: false }, a.key.tokenId)) as string, /still works/);
  assert.ok(cf.tokens.has(a.key.tokenId));
  assert.deepEqual(cf.ours()?.include.map((r) => r.service_token.token_id), [a.key.tokenId], 'back in the policy');
  assert.equal(links.get(a.key.clientId), 'ada');
  assert.equal(keys.list({ admin: true }).length, 1);
  done();
});

test('keys: at most five each, a label is needed, and making them is rate limited', async () => {
  let now = Date.now();
  const { keys, done } = setup(fakeCloudflare(), { now: () => now });
  await keys.configure('Chris', ACCOUNT, TOKEN);
  assert.match((await keys.make(ada, '   ', '1y')) as string, /label/);
  assert.ok(typeof (await keys.make(ada, 'k0', '1y')) !== 'string');
  assert.match((await keys.make(ada, 'k1', '1y')) as string, /too fast/);
  for (let i = 1; i < MAX_KEYS; i++) {
    now += 11 * 60_000;
    assert.ok(typeof (await keys.make(ada, `k${i}`, '1y')) !== 'string');
  }
  now += 11 * 60_000;
  assert.match((await keys.make(ada, 'one too many', '1y')) as string, /5 machine keys/);
  assert.ok(typeof (await keys.make(bob, 'bob’s', '1y')) !== 'string', 'the limit is per person');
  done();
});

test('keys: people see only their own; admins see everyone’s', async () => {
  const { keys, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  await keys.make(ada, 'a', '1y');
  await keys.make(bob, 'b', '1y');
  assert.deepEqual(keys.list({ accountId: 'ada', admin: false }).map((k) => k.label), ['a']);
  assert.deepEqual(keys.list({ accountId: undefined, admin: false }), [], 'the password guest has none');
  assert.equal(keys.list({ accountId: 'chris', admin: true }).length, 2);
  done();
});

test('keys: revoking an account revokes its keys, and the sweep catches ones revoked while the office was off', async () => {
  const { cf, keys, links, make, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  await keys.make(ada, 'a', '1y');
  await keys.make(bob, 'b', '1y');
  assert.deepEqual(await keys.accountGone('ada'), []);
  assert.deepEqual([...links.values()], ['bob']);
  assert.equal(cf.tokens.size, 1);
  // Bob is revoked from the command line; the next office to start sweeps his keys away.
  const later = make();
  await later.sweep((id) => id !== 'bob', true);
  assert.equal(cf.tokens.size, 0);
  assert.equal(cf.ours(), undefined);
  assert.equal(later.list({ admin: true }).length, 0);
  done();
});

test('keys: an expired key is shown as expired, unlinked, and leaves the policy', async () => {
  let now = Date.now();
  const { cf, keys, links, done } = setup(fakeCloudflare(), { now: () => now });
  await keys.configure('Chris', ACCOUNT, TOKEN);
  const a = (await keys.make(ada, 'short', '30d')) as Exclude<Awaited<ReturnType<MachineKeys['make']>>, string>;
  now += 11_000;
  await keys.make(ada, 'long', '1y');
  now += 31 * 86_400_000;
  await keys.sweep(() => true, true);
  const listed = keys.list({ accountId: 'ada', admin: false });
  assert.equal(listed.find((k) => k.label === 'short')?.expired, true);
  assert.ok(!links.has(a.key.clientId));
  assert.equal(cf.ours()!.include.length, 1);
  // Removing it deletes it in Cloudflare too.
  assert.equal(await keys.revoke({ accountId: 'ada', admin: false }, a.key.tokenId), undefined);
  assert.ok(!cf.tokens.has(a.key.tokenId));
  done();
});

test('settings: can’t be forgotten while keys are left', async () => {
  const { keys, done } = setup();
  await keys.configure('Chris', ACCOUNT, TOKEN);
  const a = (await keys.make(ada, 'a', '1y')) as Exclude<Awaited<ReturnType<MachineKeys['make']>>, string>;
  assert.match((await keys.forget()) as string, /Revoke/);
  await keys.revoke({ admin: true }, a.key.tokenId);
  assert.equal(await keys.forget(), undefined);
  assert.equal(keys.view().set, false);
  done();
});

test('labels are one short line', () => {
  assert.equal(cleanLabel('  build\nserver\u0000 '), 'build server');
  assert.equal(cleanLabel('x'.repeat(99)).length, 40);
  assert.equal(cleanLabel(42), '');
});

test('office-visit.js sends a machine key’s headers when OFFICE_CF_CLIENT_ID and _SECRET are set', async () => {
  const noCloudflared = () => assert.fail('cloudflared is not asked');
  assert.deepEqual(authHeaders('https://o.example', { OFFICE_CF_CLIENT_ID: 'id.access', OFFICE_CF_CLIENT_SECRET: 's3' }, noCloudflared), { 'cf-access-client-id': 'id.access', 'cf-access-client-secret': 's3' });
  assert.throws(() => authHeaders('https://o.example', { OFFICE_CF_CLIENT_ID: 'id.access' }, noCloudflared), /both/);
  assert.deepEqual(authHeaders('https://o.example', {}, () => 'a.b.c'), { 'cf-access-token': 'a.b.c' });
  let sent: Record<string, string> = {};
  const code = await officeVisit(['update', '--key', 'k1', '--status', 'working'], {
    env: { AGENT_OFFICE_URL: 'https://o.example', OFFICE_CF_CLIENT_ID: 'id.access', OFFICE_CF_CLIENT_SECRET: 's3' },
    token: noCloudflared,
    fetch: (async (_url: string, init: { headers: Record<string, string> }) => {
      sent = init.headers;
      return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
    }) as unknown as typeof fetch,
    out: () => undefined,
    err: () => undefined,
  });
  assert.equal(code, 0);
  assert.equal(sent['cf-access-client-id'], 'id.access');
  assert.equal(sent['cf-access-client-secret'], 's3');
  assert.equal(sent['cf-access-token'], undefined);
});

test('routes: the API token never goes back to a browser; people see their own keys; the password guest makes none', async () => {
  const { Readable } = await import('node:stream');
  const { Accounts } = await import('../src/server/accounts.js');
  const { machineKeyRoutes } = await import('../src/server/http/routes/machine-keys.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-keyroutes-'));
  const env = { team: process.env.AGENT_OFFICE_ACCESS_TEAM, aud: process.env.AGENT_OFFICE_ACCESS_AUD };
  process.env.AGENT_OFFICE_ACCESS_TEAM = 'teamtest';
  process.env.AGENT_OFFICE_ACCESS_AUD = AUD;
  const cf = fakeCloudflare();
  const realFetch = globalThis.fetch;
  globalThis.fetch = cf.fetchFn as unknown as typeof fetch;
  try {
    const accounts = new Accounts(dir);
    const chris = accounts.createFor('chris@example.com', 'admin', 'test');
    const amy = accounts.createFor('amy@example.com', 'member', 'test');
    const ben = accounts.createFor('ben@example.com', 'member', 'test');
    const key = randomBytes(32);
    const ctx = {
      cfg: { dataDir: dir, trustProxy: false },
      accounts,
      meOf: (id: string | undefined) => ({ admin: accounts.get(id)?.role === 'admin' || id === undefined }),
      secrets: { sealText: (t: string) => seal(key, t), unsealText: (e: Parameters<typeof unseal>[1]) => unseal([key], e) },
    } as never;
    const call = async (route: { handle: (ctx: never, r: never) => unknown }, who: { id: string } | undefined, opts: { body?: unknown; query?: string; origin?: string | null } = {}) => {
      const req = Object.assign(Readable.from(opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]), {
        method: opts.body === undefined ? 'GET' : 'POST',
        headers: { host: 'office.example.com', 'content-type': 'application/json', ...(opts.origin === null ? {} : { origin: opts.origin ?? 'https://office.example.com' }) },
      });
      let status = 0;
      let text = '';
      const res = {
        writeHead(s: number) {
          status = s;
          return res;
        },
        end(t: string) {
          text = t;
        },
      };
      const url = new URL(`http://x/api/access/keys${opts.query ?? ''}`);
      await route.handle(ctx, { req, res, url, path: url.pathname, session: { account: who } } as never);
      return { status, text, json: JSON.parse(text) as Record<string, unknown> };
    };

    const saved = await call(machineKeyRoutes.cloudflare, chris, { body: { do: 'save', accountId: ACCOUNT, token: TOKEN } });
    assert.equal(saved.status, 200, saved.text);
    assert.ok(!saved.text.includes(TOKEN));
    assert.equal((await call(machineKeyRoutes.cloudflare, amy, { body: { do: 'save', accountId: ACCOUNT, token: TOKEN } })).status, 403, 'admins only');
    assert.equal((await call(machineKeyRoutes.cloudflare, chris, { body: { do: 'save', accountId: ACCOUNT, token: TOKEN }, origin: null })).status, 403, 'only from the office’s own page');

    const made = await call(machineKeyRoutes.change, amy, { body: { do: 'make', label: 'build server', duration: '90d' } });
    assert.equal(made.status, 200, made.text);
    assert.equal(made.json.clientSecret, 'secret-of-tok-1');
    assert.equal((await call(machineKeyRoutes.change, undefined, { body: { do: 'make', label: 'x' } })).status, 403, 'the password guest has no keys');

    const asBen = await call(machineKeyRoutes.list, ben);
    assert.deepEqual(asBen.json.keys, []);
    assert.equal(asBen.json.cloudflare, undefined, 'members don’t see the settings');
    const asAdmin = await call(machineKeyRoutes.list, chris);
    assert.equal((asAdmin.json.keys as unknown[]).length, 1);
    assert.ok(!asAdmin.text.includes(TOKEN) && !asAdmin.text.includes('secret-of-'), 'neither the API token nor a client secret');
    assert.deepEqual((await call(machineKeyRoutes.list, chris, { query: '?mine=1' })).json.keys, []);
    const tokenId = (made.json.key as { tokenId: string }).tokenId;
    assert.equal((await call(machineKeyRoutes.change, ben, { body: { do: 'revoke', tokenId } })).status, 400, 'not Ben’s to revoke');
    assert.equal((await call(machineKeyRoutes.change, amy, { body: { do: 'revoke', tokenId } })).status, 200);
    assert.equal(cf.tokens.size, 0);
    assert.ok(!readFileSync(path.join(dir, 'machine-keys.json'), 'utf8').includes(TOKEN));
  } finally {
    globalThis.fetch = realFetch;
    if (env.team === undefined) delete process.env.AGENT_OFFICE_ACCESS_TEAM;
    else process.env.AGENT_OFFICE_ACCESS_TEAM = env.team;
    if (env.aud === undefined) delete process.env.AGENT_OFFICE_ACCESS_AUD;
    else process.env.AGENT_OFFICE_ACCESS_AUD = env.aud;
    rmSync(dir, { recursive: true, force: true });
  }
});
