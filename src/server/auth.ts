import { createHash, createHmac, timingSafeEqual, randomBytes, scrypt } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Account, Accounts } from './accounts.js';

export const COOKIE_NAME = 'ao_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;

/**
 * The sign-in throttle's budgets, each per five minutes (see "Security notes" in docs/how-it-works.md):
 * every try from one address, right or wrong; wrong guesses from one address; and wrong guesses at
 * one password (an account's, or the shared one) from anywhere. Only that password's own right
 * answer clears its count: signing in as yourself never buys more guesses at someone else's.
 */
const MAX_ATTEMPTS = 60;
const MAX_SOURCE_FAILURES = 10;
const MAX_SUBJECT_FAILURES = 30;
const WINDOW_MS = 5 * 60_000;
/** Sign-in links not used yet; making one more forgets the oldest. */
const MAX_LINKS = 8;

/** A signed-in browser: with its own account, or (no account) with the shared office password. */
export interface Session {
  account?: Account;
}

/** A count that starts over once its window has passed. */
type Budget = Map<string, { count: number; resetAt: number }>;

export class Auth {
  /** Every sign-in try, by address. Never cleared by a right answer. */
  private attempts: Budget = new Map();
  /** Wrong (or still unanswered) guesses, by address. */
  private sourceFailures: Budget = new Map();
  /** Wrong (or still unanswered) guesses, by the password they were at. */
  private subjectFailures: Budget = new Map();
  /** Hashes of the one-time sign-in links' keys that haven't been used yet. */
  private links = new Set<string>();
  /** Signs shared-password sessions. Derived from the password too, so changing it logs those out. */
  private key: Buffer;
  /** Signs account sessions, which outlive a change of the shared password. */
  private accountKey: Buffer;

  constructor(
    private verifier: Buffer,
    private salt: Buffer,
    secret: string,
    private accounts: Accounts,
  ) {
    this.key = createHmac('sha256', secret).update('session:').update(verifier).digest();
    this.accountKey = createHmac('sha256', secret).update('account-session:').digest();
  }

  /** scrypt runs on the libuv pool, so guessing can't stall the event loop. */
  checkPassword(candidate: string): Promise<boolean> {
    return new Promise((resolve) => {
      scrypt(candidate, this.salt, 32, (err, derived) => resolve(!err && timingSafeEqual(derived, this.verifier)));
    });
  }

  checkToken(candidate: string, expected: string): boolean {
    const a = createHmac('sha256', this.key).update(candidate).digest();
    const b = createHmac('sha256', this.key).update(expected).digest();
    return timingSafeEqual(a, b);
  }

  /**
   * Counts a sign-in try against its address; false once the address has used up its window. Made
   * before the body is read, so parallel tries can't all slip under the limit.
   */
  allowAttempt(ip: string): boolean {
    return spend(this.attempts, ip, MAX_ATTEMPTS);
  }

  /**
   * Books a guess as wrong until it's shown to be right (see `recordSuccess`, `refund`): against its
   * address and, when it's at a password, against that password. Synchronous, so parallel guesses
   * can't all pass before any of them has been checked. False, booking nothing, once either budget
   * is used up.
   */
  reserveGuess(ip: string, subject?: string): boolean {
    const now = Date.now();
    if (spent(this.sourceFailures, ip, MAX_SOURCE_FAILURES, now)) return false;
    if (subject && spent(this.subjectFailures, subject, MAX_SUBJECT_FAILURES, now)) return false;
    spend(this.sourceFailures, ip, Infinity, now);
    if (subject) spend(this.subjectFailures, subject, Infinity, now);
    return true;
  }

  /** A booked guess that wasn't wrong after all (a look at an invite, say): gives it back, clearing nothing else. */
  refund(ip: string, subject?: string) {
    unspend(this.sourceFailures, ip);
    if (subject) unspend(this.subjectFailures, subject);
  }

  /**
   * A right answer: gives its booked guess back and clears the wrong guesses at that one password.
   * The address's other wrong guesses, at anyone else's password, stay counted.
   */
  recordSuccess(ip: string, subject?: string) {
    unspend(this.sourceFailures, ip);
    if (subject) this.subjectFailures.delete(subject);
  }

  /**
   * The key of a sign-in link that works once, for whoever started the office in a terminal: it
   * signs in like the shared password. Only its hash is kept, in memory, so a restart forgets it.
   */
  linkKey(): string {
    const key = randomBytes(24).toString('base64url');
    if (this.links.size >= MAX_LINKS) this.links.delete(this.links.values().next().value!);
    this.links.add(linkHash(key));
    return key;
  }

  /** Uses up a sign-in link: true the first time its key is given, never again. */
  useLinkKey(key: string): boolean {
    return !!key && this.links.delete(linkHash(key));
  }

  /** A session cookie's value: for that account, or for the shared password when there's none. */
  issue(accountId?: string): string {
    const body = { exp: Date.now() + SESSION_TTL_MS, n: randomBytes(8).toString('hex'), ...(accountId ? { u: accountId } : {}) };
    const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
    return `${payload}.${this.sign(payload, !!accountId)}`;
  }

  /**
   * Who a cookie signs in, if anyone. A revoked account, or the shared password once it's switched
   * off, stops working at once, whatever the cookie's expiry says.
   */
  verify(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const dot = token.indexOf('.');
    if (dot < 1) return undefined;
    const payload = token.slice(0, dot);
    let body: { exp?: unknown; u?: unknown };
    try {
      body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return undefined;
    }
    const accountId = typeof body?.u === 'string' ? body.u : undefined;
    const sig = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.sign(payload, !!accountId));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return undefined;
    if (typeof body.exp !== 'number' || body.exp <= Date.now()) return undefined;
    if (!accountId) return this.accounts.sharedPassword ? {} : undefined;
    const account = this.accounts.get(accountId);
    return account ? { account } : undefined;
  }

  fromRequest(req: IncomingMessage): Session | undefined {
    return this.verify(parseCookies(req.headers.cookie)[cookieName(req)]);
  }

  /**
   * Signed in to this office on any port of this host. A service tunnel (localhost:5173) carries
   * the cookie you got on the office's own tunnel (localhost:4600), since cookies ignore ports.
   */
  fromAnyCookie(req: IncomingMessage): boolean {
    for (const [name, value] of Object.entries(parseCookies(req.headers.cookie))) {
      if (OFFICE_COOKIE.test(name) && this.verify(value)) return true;
    }
    return false;
  }

  cookie(req: IncomingMessage, token: string, secure: boolean): string {
    return `${cookieName(req)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
  }

  clearCookie(req: IncomingMessage): string {
    return `${cookieName(req)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  private sign(payload: string, account: boolean): string {
    return createHmac('sha256', account ? this.accountKey : this.key).update(payload).digest('base64url');
  }
}

/** What's counted against `key` in its current window: 0 once the window has passed. */
function countOf(budget: Budget, key: string, now: number): number {
  const rec = budget.get(key);
  return rec && rec.resetAt >= now ? rec.count : 0;
}

/** Whether `key` has used up `max` in its current window. */
function spent(budget: Budget, key: string, max: number, now: number): boolean {
  return countOf(budget, key, now) >= max;
}

/** Counts one against `key`; false when that takes it past `max`. */
function spend(budget: Budget, key: string, max: number, now = Date.now()): boolean {
  // Keys can be names anyone types: finished windows are swept out now and then.
  if (budget.size > 10_000) {
    for (const [k, v] of budget) if (v.resetAt < now) budget.delete(k);
  }
  const rec = budget.get(key);
  if (!rec || rec.resetAt < now) {
    budget.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return 1 <= max;
  }
  rec.count++;
  return rec.count <= max;
}

/** Takes one back off `key`'s count. */
function unspend(budget: Budget, key: string) {
  const rec = budget.get(key);
  if (rec && rec.count > 0) rec.count--;
}

const linkHash = (key: string) => createHash('sha256').update(key).digest('hex');

/** Cookies ignore ports, so offices sharing a host (e.g. SSH tunnels on localhost:4600 and :4601) each get their own. */
function cookieName(req: IncomingMessage): string {
  const port = /:(\d+)$/.exec(req.headers.host ?? '')?.[1];
  return port ? `${COOKIE_NAME}_${port}` : COOKIE_NAME;
}

const OFFICE_COOKIE = new RegExp(`^${COOKIE_NAME}(?:_\\d+)?$`);

/** The Cookie header without the office's session cookies, for passing on to someone else's server. */
export function withoutOfficeCookies(header: string | undefined): string | undefined {
  if (!header) return header;
  const kept = header
    .split(';')
    .filter((part) => !OFFICE_COOKIE.test(part.split('=', 1)[0].trim()))
    .join(';')
    .trim();
  return kept || undefined;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const raw = part.slice(i + 1).trim();
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(raw);
    } catch {
      out[part.slice(0, i).trim()] = raw; // someone else's malformed cookie must not take us down
    }
  }
  return out;
}
