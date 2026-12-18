// Signing in and out: the office password, an account's own, an invite link, a claim link, and a
// sign-in link printed in the office's terminal.
import type http from 'node:http';
import { crossSite } from '../../access-login.js';
import type { Ctx } from '../../office/context.js';
import { str } from '../../office/input.js';
import { clientIp, isSecure, readBody, send } from '../util.js';
import type { Route } from '../router.js';
import { cloudflareAt } from './cf-access.js';

const TOO_MANY_ATTEMPTS = 'Too many attempts. Try again in a few minutes.';

const hostOf = (ctx: Ctx, req: http.IncomingMessage) => (ctx.cfg.trustProxy && (req.headers['x-forwarded-host'] as string)) || req.headers.host;

/**
 * Whether a request that signs someone in or out may: from the office's own page, or from a tool
 * like the `agent-office tunnel` command that isn't a browser at all, and with a JSON body either way.
 * Otherwise another site's form or script could sign a visitor's browser in as someone else, or out.
 * Answers, and returns false, when it may not.
 *
 * - A browser says where a request comes from: Sec-Fetch-Site must not be another site, and Origin
 *   must be this office's whole origin. An http:// page can't sign in on an office that's on https.
 * - A form can only send text/plain, urlencoded or multipart; asking for application/json means a
 *   page on another site would have to ask first (CORS), which the office never allows.
 */
export function fromOffice(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, opts: { bodyless?: boolean } = {}): boolean {
  const origin = req.headers.origin;
  const browser = origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
  if (crossSite(req, hostOf(ctx, req)) || (browser && !ownOrigin(ctx, req, origin))) {
    send(res, 403, { error: 'Only from the office itself' });
    return false;
  }
  // `bodyless`: a request with no body at all passes when its Origin is the office's own, which
  // already proves it's from the office's page (an open tab from before sign-out sent JSON).
  if (opts.bodyless && origin && req.headers['content-type'] === undefined) return true;
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
    send(res, 415, { error: 'Send the body as JSON' });
    return false;
  }
  return true;
}

/** An Origin that is exactly an http(s) origin on this office's host, and not http when the office is on https. */
function ownOrigin(ctx: Ctx, req: http.IncomingMessage, origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.origin !== origin || (u.protocol !== 'https:' && u.protocol !== 'http:')) return false;
    return u.host === hostOf(ctx, req) && !(u.protocol === 'http:' && isSecure(req, ctx.cfg));
  } catch {
    return false;
  }
}

/**
 * A password, claim-token or invite guess from the office's own page or a tool: counts it against
 * the IP, then reads the small JSON body. Undefined once it has already answered (refused, rate
 * limited, or a bad body).
 */
async function readGuess(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse): Promise<{ ip: string; body: Record<string, unknown> } | undefined> {
  // Refused before it's counted, so another site can't use up a visitor's address's tries either.
  if (!fromOffice(ctx, req, res)) return;
  const ip = clientIp(req, ctx.cfg.trustProxy);
  // Counted before the body is read, so parallel guesses can't all slip under the limit.
  if (!ctx.auth.allowAttempt(ip)) return void send(res, 429, { error: TOO_MANY_ATTEMPTS });
  try {
    const body = JSON.parse(await readBody(req, 4096));
    if (body && typeof body === 'object' && !Array.isArray(body)) return { ip, body };
  } catch {
    // answered below
  }
  send(res, 400, { error: 'Bad request' });
}

/**
 * Books a guess as wrong until it turns out right (see Auth.reserveGuess): against the address, and
 * against `subject`, the password it's at. Answers 429, and returns false, once either is used up.
 */
function reserve(ctx: Ctx, res: http.ServerResponse, ip: string, subject?: string): boolean {
  if (ctx.auth.reserveGuess(ip, subject)) return true;
  send(res, 429, { error: TOO_MANY_ATTEMPTS });
  return false;
}

/** Which password a sign-in is a guess at: the account's (by id, however the name is typed), or one for a name nobody has. */
function subjectOf(ctx: Ctx, name: string): string {
  const account = ctx.accounts.byName(name);
  return account ? `account:${account.id}` : `name:${name.toLocaleLowerCase()}`;
}

const signedIn = (ctx: Ctx, req: http.IncomingMessage, accountId?: string) => ({ 'set-cookie': ctx.auth.cookie(req, ctx.auth.issue(accountId), isSecure(req, ctx.cfg)) });

/** The shared office password, as a throttle subject. */
const SHARED = 'shared';

/** With a name, that person's own account; without one, the shared office password (while it's on). */
export async function login(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse) {
  const { accounts, auth } = ctx;
  const guess = await readGuess(ctx, req, res);
  if (!guess) return;
  const name = str(guess.body.name, 64).trim();
  const password = str(guess.body.password, 512);
  if (name) {
    const subject = subjectOf(ctx, name);
    if (!reserve(ctx, res, guess.ip, subject)) return;
    const account = await accounts.check(name, password);
    if (!account) return send(res, 401, { error: 'Wrong name or password' });
    // Clears the wrong guesses at this account only: not at anyone else's from the same address.
    auth.recordSuccess(guess.ip, subject);
    return send(res, 200, { ok: true }, signedIn(ctx, req, account.id));
  }
  if (!accounts.sharedPassword) return send(res, 401, { error: 'Sign in with your name and your own password' });
  if (!reserve(ctx, res, guess.ip, SHARED)) return;
  if (!(await auth.checkPassword(password))) {
    return send(res, 401, { error: accounts.any ? 'Wrong password. With an account of your own, type your name too.' : 'Wrong password' });
  }
  auth.recordSuccess(guess.ip, SHARED);
  return send(res, 200, { ok: true }, signedIn(ctx, req));
}
/** Which fields the sign-in forms ask for. */
export const loginOptions = (ctx: Ctx) => ({ accounts: ctx.accounts.any, shared: ctx.accounts.sharedPassword });

/**
 * An invite link: `peek` says who it's for; otherwise it makes the account and signs it in.
 * Counted like a password guess, since the token is one.
 */
async function join(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse) {
  const { accounts, auth } = ctx;
  const guess = await readGuess(ctx, req, res);
  if (!guess) return;
  // An invite token is too long to guess, so it's counted against the address only: a budget for
  // all invites at once would let anyone lock everyone else out of joining.
  if (!reserve(ctx, res, guess.ip)) return;
  const token = str(guess.body.token, 128);
  const invite = accounts.findInvite(token);
  if (!invite) return send(res, 410, { error: 'This invite link has expired or was already used. Ask whoever sent it for a new one.' });
  // A right token isn't a wrong guess, but a look at the invite, or a name or password it turns
  // down, isn't a sign-in either: nothing is cleared until the account is made.
  if (guess.body.peek === true) {
    auth.refund(guess.ip);
    return send(res, 200, { name: invite.name, role: invite.role, by: invite.createdBy, project: ctx.officeName });
  }
  const r = await accounts.join(token, str(guess.body.name, 64), str(guess.body.password, 1024));
  if (typeof r === 'string') {
    auth.refund(guess.ip);
    return send(res, 400, { error: r });
  }
  auth.recordSuccess(guess.ip);
  console.log(`  ${r.name} joined the office with an invite from ${r.createdBy}`);
  ctx.accountsChanged();
  return send(res, 200, { ok: true, name: r.name }, signedIn(ctx, req, r.id));
}

// One-time reveal of the generated password. After this the plaintext is gone for good.
const claimable = ({ cfg }: Ctx) => !!cfg.claimToken && !cfg.claimed && !!cfg.password;

export const authRoutes = {
  login: { method: 'POST', path: '/api/login', auth: 'public', handle: (ctx, { req, res }) => login(ctx, req, res) },
  loginOptions: { method: 'GET', path: '/api/login', auth: 'public', handle: async (ctx, { req, res }) => send(res, 200, { ...loginOptions(ctx), ...(await cloudflareAt(ctx, req)) }) },
  join: { method: 'POST', path: '/api/join', auth: 'public', handle: (ctx, { req, res }) => join(ctx, req, res) },
  claimable: { method: 'GET', path: '/api/claim', auth: 'public', handle: (ctx, { res }) => send(res, 200, { claimable: claimable(ctx) }) },
  claim: {
    method: 'POST',
    path: '/api/claim',
    auth: 'public',
    async handle(ctx, { req, res }) {
      const { cfg, auth } = ctx;
      const guess = await readGuess(ctx, req, res);
      if (!guess) return;
      if (!reserve(ctx, res, guess.ip)) return;
      if (!claimable(ctx)) return send(res, 410, { error: 'This office has already been claimed. Sign in with the password you saved.' });
      if (!auth.checkToken(str(guess.body.token, 256), cfg.claimToken!)) return send(res, 403, { error: 'That claim link is not valid.' });
      const password = cfg.password!;
      cfg.markClaimed();
      auth.recordSuccess(guess.ip);
      console.log('  the office password was claimed — it will not be shown again');
      return send(res, 200, { password }, signedIn(ctx, req));
    },
  },
  // A sign-in link the office printed in its terminal (/login#key=…), traded for a session once.
  link: {
    method: 'POST',
    path: '/api/link',
    auth: 'public',
    async handle(ctx, { req, res }) {
      const guess = await readGuess(ctx, req, res);
      if (!guess) return;
      if (!reserve(ctx, res, guess.ip)) return;
      if (!ctx.accounts.sharedPassword || !ctx.auth.useLinkKey(str(guess.body.key, 128))) {
        return send(res, 410, { error: 'That sign-in link was already used. Sign in with the office password.' });
      }
      ctx.auth.recordSuccess(guess.ip);
      return send(res, 200, { ok: true }, signedIn(ctx, req));
    },
  },
  // Signing out changes the session too: only from the office's own page (or a tool), with a JSON body.
  logout: {
    method: 'POST',
    path: '/api/logout',
    auth: 'public',
    handle: (ctx, { req, res }) => (fromOffice(ctx, req, res, { bodyless: true }) ? send(res, 200, { ok: true }, { 'set-cookie': ctx.auth.clearCookie(req) }) : undefined),
  },
  whoami: { path: '/api/whoami', auth: 'session', handle: (ctx, { res, session }) => send(res, 200, { ok: true, me: ctx.meOf(session.account?.id) }) },
} satisfies Record<string, Route>;
