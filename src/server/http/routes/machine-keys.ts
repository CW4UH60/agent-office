// Machine keys over HTTP (see ../../machine-keys.ts and docs/access.md): each person making, listing
// and revoking their own in ☰ → 🤝 Sharing, and admins giving the office its Cloudflare API token in
// ☰ → 🔑 Accounts. Only for an office that signs in through Cloudflare Access.
//
// Changes come only from the office's own page (an Origin that is the office, as for /api/access),
// and the API token only ever comes in: no answer here carries it, only its last four characters.
// A key's client secret is in the one answer that made it, and nowhere else.
import type http from 'node:http';
import type { Session } from '../../auth.js';
import { accessSettings, crossSite } from '../../access-login.js';
import { DURATIONS, MachineKeys, MAX_KEYS } from '../../machine-keys.js';
import type { Ctx } from '../../office/context.js';
import { readBody, send } from '../util.js';
import type { Route } from '../router.js';
import { accessOf } from './cf-access.js';

const stores = new WeakMap<Ctx, MachineKeys>();

/** This office's machine keys. */
export function machineKeysOf(ctx: Ctx): MachineKeys {
  let m = stores.get(ctx);
  if (!m) {
    const keys = new MachineKeys({
      dataDir: ctx.cfg.dataDir,
      aud: () => accessSettings()?.aud,
      sealer: { seal: (text) => ctx.secrets.sealText(text), unseal: (enc) => ctx.secrets.unsealText(enc) },
      // The same client id → account link an admin can make by hand in ☰ → 🔑 Accounts.
      link: (clientId, accountId) => void accessOf(ctx)?.setServiceToken(clientId, accountId),
    });
    // Now and then, keys that ran out leave the policy, and keys of revoked accounts go.
    setInterval(() => void keys.sweep((id) => !!ctx.accounts.get(id)), 3_600_000).unref();
    stores.set(ctx, (m = keys));
  }
  return m;
}

const hostOf = (ctx: Ctx, req: http.IncomingMessage) => (ctx.cfg.trustProxy && (req.headers['x-forwarded-host'] as string)) || req.headers.host;

/** A short JSON body from the office's own page; undefined once it has answered. */
async function body(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse): Promise<Record<string, unknown> | undefined> {
  if (crossSite(req, hostOf(ctx, req)) || !req.headers.origin) return void send(res, 403, { error: 'Only from the office itself' });
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) return void send(res, 415, { error: 'Send the body as JSON' });
  try {
    const b = JSON.parse((await readBody(req, 16 * 1024)) || '{}') as unknown;
    if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {
    // answered below
  }
  send(res, 400, { error: 'Send a JSON object' });
}

/** Who's asking: an account of their own (not the office password's guest), and whether they're an admin. */
function viewerOf(ctx: Ctx, session: Session) {
  const account = ctx.accounts.get(session.account?.id);
  return { account, accountId: account?.id, admin: ctx.meOf(session.account?.id).admin };
}

/** GET /api/access/keys: your keys (everyone's for an admin), and, for admins, the Cloudflare settings. */
async function listKeys(ctx: Ctx, url: URL, res: http.ServerResponse, session: Session) {
  if (!accessOf(ctx)) return send(res, 200, { on: false });
  const keys = machineKeysOf(ctx);
  const v = viewerOf(ctx, session);
  await keys.sweep((id) => !!ctx.accounts.get(id));
  const view = keys.view();
  return send(res, 200, {
    on: true,
    ready: view.set,
    mine: !!v.account,
    max: MAX_KEYS,
    durations: Object.keys(DURATIONS),
    // ?mine=1 (☰ → 🤝 Sharing): only your own, even for an admin.
    keys: keys.list(url.searchParams.get('mine') === '1' ? { accountId: v.accountId, admin: false } : v, (id) => ctx.accounts.get(id)?.name),
    ...(v.admin ? { cloudflare: view } : {}),
  });
}

/** POST /api/access/keys: make or revoke one of your keys (an admin may revoke anyone's). */
async function changeKeys(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, session: Session) {
  if (!accessOf(ctx)) return send(res, 404, { error: "This office doesn't sign in through Cloudflare Access" });
  const b = await body(ctx, req, res);
  if (!b) return;
  const v = viewerOf(ctx, session);
  const keys = machineKeysOf(ctx);
  if (b.do === 'make') {
    // The office password's guest is nobody in particular: a key has to act for someone.
    if (!v.account) return send(res, 403, { error: 'Machine keys are for people with an account here' });
    const r = await keys.make({ id: v.account.id, email: v.account.email, name: v.account.name }, b.label, b.duration);
    if (typeof r === 'string') return send(res, 400, { error: r });
    return send(res, 200, { key: r.key, clientId: r.key.clientId, clientSecret: r.clientSecret });
  }
  if (b.do === 'revoke') {
    const err = await keys.revoke(v, b.tokenId);
    if (err) return send(res, 400, { error: err });
    return send(res, 200, { keys: keys.list(v, (id) => ctx.accounts.get(id)?.name) });
  }
  return send(res, 400, { error: 'do is make or revoke' });
}

/** POST /api/access/cloudflare: an admin saving, checking or forgetting the account id and API token. */
async function cloudflare(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, session: Session) {
  if (!accessOf(ctx)) return send(res, 404, { error: "This office doesn't sign in through Cloudflare Access" });
  const b = await body(ctx, req, res);
  if (!b) return;
  if (!ctx.meOf(session.account?.id).admin) return send(res, 403, { error: 'Only admins connect the office to Cloudflare' });
  const keys = machineKeysOf(ctx);
  const by = session.account?.name ?? 'an admin';
  if (b.do === 'forget') {
    const err = await keys.forget();
    if (err) return send(res, 400, { error: err });
    console.log(`  ${by} disconnected the office from the Cloudflare API`);
    return send(res, 200, keys.view());
  }
  if (b.do !== 'save') return send(res, 400, { error: 'do is save or forget' });
  const r = await keys.configure(by, b.accountId, b.token);
  if (typeof r === 'string') return send(res, 400, { error: r });
  console.log(`  ${by} connected the office to the Cloudflare API (application ${r.app?.name})`);
  return send(res, 200, r);
}

export const machineKeyRoutes = {
  list: { method: 'GET', path: '/api/access/keys', auth: 'session', handle: (ctx, { url, res, session }) => listKeys(ctx, url, res, session) },
  change: { method: 'POST', path: '/api/access/keys', auth: 'session', handle: (ctx, { req, res, session }) => changeKeys(ctx, req, res, session) },
  cloudflare: { method: 'POST', path: '/api/access/cloudflare', auth: 'session', handle: (ctx, { req, res, session }) => cloudflare(ctx, req, res, session) },
} satisfies Record<string, Route>;
