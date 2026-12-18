// Signing in through Cloudflare Access (see docs/access.md). When the office sits behind Access,
// everyone who reaches it has already proved who they are to Cloudflare, which says so in a signed
// token on each request (access-jwt.ts). An email that has an account here is that account; an
// email in AGENT_OFFICE_ACCESS_ADMINS is an admin; any other email waits in the lobby until an admin
// lets them in or turns them away. Service tokens (agents with no person behind the browser) act
// for the account an admin linked them to, and only for visitor check-ins (POST /api/visit).
//
// Off unless AGENT_OFFICE_ACCESS_TEAM and AGENT_OFFICE_ACCESS_AUD are both set: then nothing here
// runs, and the office signs people in exactly as it always has.
import { renameSync, readFileSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { Account, Accounts } from './accounts.js';
import { AccessVerifier, type AccessIdentity, type Jwks } from './access-jwt.js';

/** The header Cloudflare sets on every request it lets through. The only place a token is read from (see crossSite). */
export const ACCESS_HEADER = 'cf-access-jwt-assertion';

export interface AccessSettings {
  team: string;
  aud: string;
  /** Emails that are admins, lower case. */
  admins: string[];
}

/** What the environment asks for: undefined (Access sign-in off) unless the team and AUD tag are both there. */
export function accessSettings(env: NodeJS.ProcessEnv = process.env): AccessSettings | undefined {
  const team = env.AGENT_OFFICE_ACCESS_TEAM?.trim();
  const aud = env.AGENT_OFFICE_ACCESS_AUD?.trim();
  if (!team || !aud) return undefined;
  const admins = (env.AGENT_OFFICE_ACCESS_ADMINS ?? '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes('@'));
  return { team, aud, admins };
}

export interface Waiting {
  email: string;
  since: number;
  lastAt: number;
}

export interface TurnedAway {
  email: string;
  at: number;
  by: string;
}

interface Saved {
  waiting: Waiting[];
  turnedAway: TurnedAway[];
  /** A service token's client id → the account it acts for. */
  serviceTokens: Record<string, string>;
}

/** What an email gets: in (as this account), or the lobby: waiting for an admin, or turned away. */
export type Admission = { kind: 'in'; account: Account; created?: boolean } | { kind: 'waiting'; email: string; arrived: boolean } | { kind: 'refused'; email: string };

/** What admins see in ☰ → Accounts. */
export interface AccessAdminView {
  on: true;
  waiting: Waiting[];
  turnedAway: TurnedAway[];
  serviceTokens: { clientId: string; accountId: string; name?: string }[];
  emails: Record<string, string>;
  admins: string[];
}

const MAX_WAITING = 200;
/** How many /api/visit calls one identity may make a minute. An agent reporting a milestone a minute is far under it. */
const VISITS_PER_MINUTE = 60;
const CLIENT_ID_RE = /^[\w.-]{1,128}$/;

export class AccessLogin {
  readonly verifier: AccessVerifier;
  readonly admins: ReadonlySet<string>;
  private file: string;
  private data: Saved = { waiting: [], turnedAway: [], serviceTokens: {} };
  private calls = new Map<string, { count: number; resetAt: number }>();

  constructor(
    settings: AccessSettings,
    private accounts: Accounts,
    dataDir: string,
    opts: { fetchJwks?: (url: string) => Promise<Jwks>; now?: () => number } = {},
  ) {
    this.verifier = new AccessVerifier({ team: settings.team, aud: settings.aud, ...opts });
    this.admins = new Set(settings.admins);
    this.file = path.join(dataDir, 'access-login.json');
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>;
      this.data = {
        waiting: Array.isArray(saved.waiting) ? saved.waiting.filter((w) => w && typeof w.email === 'string') : [],
        turnedAway: Array.isArray(saved.turnedAway) ? saved.turnedAway.filter((w) => w && typeof w.email === 'string') : [],
        serviceTokens: saved.serviceTokens && typeof saved.serviceTokens === 'object' ? { ...saved.serviceTokens } : {},
      };
    } catch {
      // nobody has knocked yet
    }
  }

  /** Who a request's Access token says it is. Read from the header only, never the CF_Authorization cookie. */
  identify(req: http.IncomingMessage): Promise<AccessIdentity | undefined> {
    const token = req.headers[ACCESS_HEADER];
    return this.verifier.verify(typeof token === 'string' ? token : undefined);
  }

  /**
   * What `email` gets. Admin emails are admins: their account, else the one admin account with no
   * email yet (the office's first admin, made before Access), else a new admin account.
   */
  admit(email: string, now = Date.now()): Admission {
    const e = email.trim().toLowerCase();
    if (this.admins.has(e)) {
      const a = this.accounts.byEmail(e);
      if (a) {
        if (a.role !== 'admin') this.accounts.setRole(a.id, 'admin');
        return { kind: 'in', account: a };
      }
      const unlinked = this.accounts.all().filter((x) => x.role === 'admin' && !x.email);
      if (unlinked.length === 1) {
        const linked = this.accounts.setEmail(unlinked[0].id, e);
        if (typeof linked !== 'string') return { kind: 'in', account: linked, created: true };
      }
      this.drop(e);
      return { kind: 'in', account: this.accounts.createFor(e, 'admin', 'Cloudflare Access'), created: true };
    }
    const a = this.accounts.byEmail(e);
    if (a) return { kind: 'in', account: a };
    if (this.data.turnedAway.some((t) => t.email === e)) return { kind: 'refused', email: e };
    const w = this.data.waiting.find((x) => x.email === e);
    if (w) {
      // Saved now and then, not on every request they make while they wait.
      if (now - w.lastAt > 60_000) {
        w.lastAt = now;
        this.save();
      }
      return { kind: 'waiting', email: e, arrived: false };
    }
    this.data.waiting.push({ email: e, since: now, lastAt: now });
    if (this.data.waiting.length > MAX_WAITING) this.data.waiting.sort((x, y) => y.lastAt - x.lastAt).length = MAX_WAITING;
    this.save();
    return { kind: 'waiting', email: e, arrived: true };
  }

  /** The account a service token acts for, when an admin linked one. */
  serviceAccount(clientId: string): Account | undefined {
    const id = Object.hasOwn(this.data.serviceTokens, clientId) ? this.data.serviceTokens[clientId] : undefined;
    return this.accounts.get(id);
  }

  /** Lets a waiting (or turned-away) email in, as a member or an admin. */
  letIn(email: string, role: 'admin' | 'member', by: string): Account | string {
    const e = email.trim().toLowerCase();
    if (!e.includes('@')) return 'That isn’t an email address';
    const had = this.accounts.byEmail(e);
    if (had) {
      this.drop(e);
      return had;
    }
    const a = this.accounts.createFor(e, role, by);
    this.drop(e);
    return a;
  }

  /** Turns someone away: they stay refused, whatever they try, until an admin removes the block. */
  turnAway(email: string, by: string): string | undefined {
    const e = email.trim().toLowerCase();
    if (!e.includes('@')) return 'That isn’t an email address';
    if (this.admins.has(e)) return `${e} is an admin (AGENT_OFFICE_ACCESS_ADMINS)`;
    if (this.accounts.byEmail(e)) return `${e} has an account: revoke it instead`;
    this.data.waiting = this.data.waiting.filter((w) => w.email !== e);
    if (!this.data.turnedAway.some((t) => t.email === e)) this.data.turnedAway.push({ email: e, at: Date.now(), by });
    this.save();
    return undefined;
  }

  /** Removes a block: next time they come, they wait in the lobby again. */
  unblock(email: string): boolean {
    const e = email.trim().toLowerCase();
    const before = this.data.turnedAway.length;
    this.data.turnedAway = this.data.turnedAway.filter((t) => t.email !== e);
    if (before === this.data.turnedAway.length) return false;
    this.save();
    return true;
  }

  /** Links a service token's client id to an account, or unlinks it (no account). */
  setServiceToken(clientId: string, accountId: string | undefined): string | undefined {
    const id = clientId.trim();
    if (!CLIENT_ID_RE.test(id)) return 'A client id is letters, digits, . _ and - (like 1a2b3c….access)';
    if (accountId) {
      if (!this.accounts.get(accountId)) return 'There’s no such account';
      this.data.serviceTokens[id] = accountId;
    } else if (Object.hasOwn(this.data.serviceTokens, id)) delete this.data.serviceTokens[id];
    else return undefined;
    this.save();
    return undefined;
  }

  /** Counts one /api/visit call by `who`; false once they've made too many this minute. */
  allow(who: string, now = Date.now()): boolean {
    if (this.calls.size > 10_000) for (const [k, v] of this.calls) if (v.resetAt < now) this.calls.delete(k);
    const rec = this.calls.get(who);
    if (!rec || rec.resetAt < now) {
      this.calls.set(who, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    return ++rec.count <= VISITS_PER_MINUTE;
  }

  view(): AccessAdminView {
    const emails: Record<string, string> = {};
    for (const a of this.accounts.all()) if (a.email) emails[a.id] = a.email;
    // A token whose account was revoked acts for nobody, so it isn't listed.
    const serviceTokens = Object.entries(this.data.serviceTokens).flatMap(([clientId, accountId]) => {
      const a = this.accounts.get(accountId);
      return a ? [{ clientId, accountId, name: a.name }] : [];
    });
    return { on: true, waiting: [...this.data.waiting].sort((x, y) => x.since - y.since), turnedAway: this.data.turnedAway, serviceTokens, emails, admins: [...this.admins] };
  }

  private drop(email: string) {
    const n = this.data.waiting.length + this.data.turnedAway.length;
    this.data.waiting = this.data.waiting.filter((w) => w.email !== email);
    this.data.turnedAway = this.data.turnedAway.filter((t) => t.email !== email);
    if (n !== this.data.waiting.length + this.data.turnedAway.length) this.save();
  }

  private save() {
    // Written whole and renamed into place, so a crash never leaves half a file.
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      console.error(`agent-office: couldn't save ${this.file}: ${(err as Error).message}`);
    }
  }
}

/**
 * Whether a request comes from a page on another site. Browsers say so in Sec-Fetch-Site, and in
 * Origin on anything but a plain GET; tools like curl send neither.
 */
export function crossSite(req: http.IncomingMessage, host: string | undefined): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    return origin === 'null' || new URL(origin).host !== host;
  } catch {
    return true;
  }
}
