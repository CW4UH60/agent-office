// Cloudflare Access sign-in (see ../../access-login.ts and docs/access.md): who a request's Access
// token makes a session for, the lobby page for people waiting to be let in, admins letting them in
// (☰ → Accounts), and POST /api/visit, where an agent on someone's own computer checks in as them.
//
// Why /api/visit can't be driven by another website (CSRF). A browser that has been to the office
// holds Cloudflare's CF_Authorization cookie and sends it along, even on a request another site's
// page makes; Cloudflare then puts the token in the Cf-Access-Jwt-Assertion header for us, so the
// header alone doesn't prove the request was meant. What does:
//  - We read the token only from that header, never from the cookie: off Cloudflare (the LAN) a
//    cookie a browser holds counts for nothing here.
//  - The body must be sent as application/json. A page on another site can only send that with a
//    CORS preflight first, and we answer no preflight, so the browser never sends the real request.
//  - A request a browser says is cross-site (Sec-Fetch-Site, or an Origin that isn't the office) is
//    refused outright, in case a browser ever gets the first two wrong.
// Signed-in sessions made from the token (accessSession) get the same Origin check on anything but
// GET, so the token can't stand in for a SameSite cookie the browser would have held back.
import type http from 'node:http';
import type { Session } from '../../auth.js';
import { ACCESS_HEADER, AccessLogin, accessSettings, crossSite, type Admission } from '../../access-login.js';
import type { Ctx } from '../../office/context.js';
import { visitorAction } from '../../hooks/office-visitors.js';
import { readBody, send } from '../util.js';
import { deniedPage, lobbyPage, signInFailedPage, turnedAwayPage, type Way } from '../access-pages.js';
import type { Route, RouteRequest } from '../router.js';

const logins = new WeakMap<Ctx, { said: string; login?: AccessLogin }>();

/** This office's Access sign-in, as the environment asks for it; undefined when it's off. */
export function accessOf(ctx: Ctx): AccessLogin | undefined {
  const settings = accessSettings();
  // Made again only if the settings change (they don't, outside tests): the keys stay fetched.
  const said = JSON.stringify(settings ?? null);
  let l = logins.get(ctx);
  if (l?.said !== said) logins.set(ctx, (l = { said, login: settings ? new AccessLogin(settings, ctx.accounts, ctx.cfg.dataDir) : undefined }));
  return l.login;
}

/** The host the office is reached on, as http/util's sameOrigin sees it. */
const hostOf = (ctx: Ctx, req: http.IncomingMessage) => (ctx.cfg.trustProxy && (req.headers['x-forwarded-host'] as string)) || req.headers.host;

const safe = (req: http.IncomingMessage) => req.method === 'GET' || req.method === 'HEAD';

/** Tells the admins who are in that someone is waiting in the lobby. */
function knock(ctx: Ctx, email: string) {
  console.log(`  ${email} is waiting in the lobby`);
  for (const c of ctx.clients.values()) {
    if (!c.out && ctx.meOf(c.accountId).admin) ctx.sendTo(c, { t: 'toast', text: `🚪 ${email} is waiting in the lobby: let them in from ☰ → 🔑 Accounts`, level: 'warn' });
  }
}

/**
 * The session a request's Access token makes, or the lobby it puts them in; undefined when Access
 * sign-in is off or there's no good token (the LAN, or a request from another site).
 */
export async function accessSession(ctx: Ctx, req: http.IncomingMessage): Promise<{ session: Session } | { lobby: Exclude<Admission, { kind: 'in' }> } | undefined> {
  const login = accessOf(ctx);
  if (!login || (!safe(req) && crossSite(req, hostOf(ctx, req)))) return undefined;
  const who = await login.identify(req);
  if (!who?.email) return undefined;
  const a = login.admit(who.email);
  if (a.kind === 'in') {
    if (a.created) {
      console.log(`  ${a.account.email} signed in through Cloudflare Access as ${a.account.name} (${a.account.role})`);
      ctx.accountsChanged();
    }
    return { session: { account: a.account } };
  }
  if (a.kind === 'waiting' && a.arrived) knock(ctx, a.email);
  return { lobby: a };
}

/** Where the pages' links should go, for someone who asked for `p`. */
const wayOf = (ctx: Ctx, req: http.IncomingMessage, p: string): Way => ({ host: hostOf(ctx, req), lite: p === '/lite' });

/** Someone not let in yet: the lobby page for a browser, a 403 for anything else. */
export function lobby(ctx: Ctx, { req, res, path: p }: RouteRequest, a: Exclude<Admission, { kind: 'in' }>) {
  const refused = a.kind === 'refused';
  if (p.startsWith('/api/')) return send(res, 403, { error: refused ? 'An admin turned this email away' : "You're in the lobby: an admin will let you in", lobby: a.kind });
  return (refused ? turnedAwayPage : lobbyPage)(res, a.email, wayOf(ctx, req, p));
}

/**
 * Opening a page with a token from Cloudflare that signed nobody in: says so, rather than asking for
 * a password nobody gave them. False when there's no token (the LAN), or it isn't a page they want.
 */
export function signInFailed(ctx: Ctx, { req, res, path: p }: RouteRequest): boolean {
  const login = accessOf(ctx);
  if (!login || !req.headers[ACCESS_HEADER] || !safe(req) || p.startsWith('/api/')) return false;
  signInFailedPage(res, !login.verifier.hasKeys, wayOf(ctx, req, p));
  return true;
}

/** Who Cloudflare says is at the sign-in page, so it can offer to go on as them. Knocks on no door: they may not mean to. */
export async function cloudflareAt(ctx: Ctx, req: http.IncomingMessage): Promise<{ cloudflare?: { email: string } }> {
  const email = (await accessOf(ctx)?.identify(req))?.email;
  return email ? { cloudflare: { email } } : {};
}

/** Answers that only need a short JSON body; undefined once it has answered. */
async function jsonBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<Record<string, unknown> | undefined> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) return void send(res, 415, { error: 'Send the body as JSON, with content-type: application/json' });
  try {
    const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}') as unknown;
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // answered below
  }
  send(res, 400, { error: 'Send a JSON object' });
}

/** POST /api/visit: a visitor action (as for /office/visitors), as whoever the Access token says. */
async function visit(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse) {
  const login = accessOf(ctx);
  if (!login) return send(res, 404, { error: "This office doesn't sign in through Cloudflare Access" });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST to /api/visit' }, { allow: 'POST' });
  if (crossSite(req, hostOf(ctx, req))) return send(res, 403, { error: 'Not from another site' });
  const who = await login.identify(req);
  if (!who) return send(res, 401, { error: 'No Cloudflare Access token: run `cloudflared access login` for this office, then call it with `cloudflared access curl`' });
  let account;
  if (who.email) {
    const a = login.admit(who.email);
    if (a.kind === 'waiting' && a.arrived) knock(ctx, a.email);
    if (a.kind !== 'in') return send(res, 403, { error: a.kind === 'refused' ? 'An admin turned this email away' : "You're in the lobby: an admin has to let you in first" });
    account = a.account;
  } else {
    account = login.serviceAccount(who.serviceToken!);
    if (!account) return send(res, 403, { error: "This service token isn't linked to an account: an admin links it in ☰ → 🔑 Accounts" });
  }
  if (!login.allow(account.id)) return send(res, 429, { error: 'Too many check-ins: slow down a little' });
  const body = await jsonBody(req, res);
  if (!body) return;
  return visitorAction(ctx, body, res, account.id);
}

/** POST /api/access: an admin letting someone in, turning them away, or linking an email or service token. */
async function adminDo(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, session: Session) {
  const login = accessOf(ctx);
  if (!login) return send(res, 404, { error: "This office doesn't sign in through Cloudflare Access" });
  // A session cookie is SameSite=Lax, but the office password's isn't the only way in here: same page only.
  if (crossSite(req, hostOf(ctx, req)) || !req.headers.origin) return send(res, 403, { error: 'Only from the office itself' });
  if (!ctx.meOf(session.account?.id).admin) return send(res, 403, { error: 'Only admins can let people in' });
  const body = await jsonBody(req, res);
  if (!body) return;
  const by = session.account?.name ?? 'an admin';
  const s = (v: unknown, max = 320) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const email = s(body.email);
  let err: string | undefined;
  switch (body.do) {
    case 'letIn': {
      const r = login.letIn(email, body.role === 'admin' ? 'admin' : 'member', by);
      if (typeof r === 'string') err = r;
      else ctx.toastAll(`🚪 ${by} let ${r.name} in`);
      break;
    }
    case 'turnAway':
      err = login.turnAway(email, by);
      break;
    case 'unblock':
      login.unblock(email);
      break;
    case 'email': {
      const r = ctx.accounts.setEmail(s(body.accountId, 32), email || undefined);
      if (typeof r === 'string') err = r;
      break;
    }
    case 'serviceToken':
      err = login.setServiceToken(s(body.clientId, 128), s(body.accountId, 32) || undefined);
      break;
    default:
      err = 'do is letIn, turnAway, unblock, email or serviceToken';
  }
  if (err) return send(res, 400, { error: err });
  ctx.accountsChanged();
  return send(res, 200, login.view());
}

export const accessRoutes = {
  visit: { path: '/api/visit', auth: 'public', handle: (ctx, { req, res }) => visit(ctx, req, res) },
  // The lobby page asking whether they're in yet.
  lobby: {
    method: 'GET',
    path: '/api/lobby',
    auth: 'public',
    async handle(ctx, { req, res }) {
      const r = await accessSession(ctx, req);
      if (!r) return send(res, 401, { in: false });
      return send(res, 200, 'session' in r ? { in: true } : { in: false, lobby: r.lobby.kind });
    },
  },
  // Where Cloudflare's block page can send people it refused. Cloudflare has to let anyone reach this
  // one path (docs/access.md), so it says nothing about the office and reads nothing from the address.
  denied: {
    method: 'GET',
    path: '/access/denied',
    auth: 'public',
    handle(ctx, { req, res, path: p }) {
      if (accessOf(ctx)) return deniedPage(res, wayOf(ctx, req, p));
      res.writeHead(302, { location: '/login' }).end();
    },
  },
  // Whether this office signs in through Access, for ☰ → 🤝 Sharing, and the lobby for admins.
  state: {
    method: 'GET',
    path: '/api/access',
    auth: 'session',
    handle(ctx, { res, session }) {
      const login = accessOf(ctx);
      if (!login) return send(res, 200, { on: false });
      const admin = ctx.meOf(session.account?.id).admin;
      return send(res, 200, { ...(admin ? login.view() : { on: true }), email: session.account?.email });
    },
  },
  admin: { method: 'POST', path: '/api/access', auth: 'session', handle: (ctx, { req, res, session }) => adminDo(ctx, req, res, session) },
} satisfies Record<string, Route>;
