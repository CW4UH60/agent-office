// Checking the token Cloudflare Access puts on every request it lets through to the office (see
// docs/access.md). Access signs it with keys it rotates, published at the team's certs address; we
// check the signature against those, then that it was made for this office (aud), by this team
// (iss), and that it hasn't expired. Nothing else about a request says who someone is: the plain
// Cf-Access-Authenticated-User-Email header is just a header, and anyone on the LAN can send one.
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

/** Who a good token says the caller is: a person (email), or a service token (its client id). */
export interface AccessIdentity {
  email?: string;
  /** A service token's client id, from its `common_name` claim. */
  serviceToken?: string;
  /** When the token stops being good (its `exp`, in ms): for a person, when their Access session ends. */
  expiresAt: number;
}

/** The keys document Access publishes. */
export interface Jwks {
  keys: (JsonWebKey & { kid?: string })[];
}

export interface AccessVerifierOptions {
  /** The team's domain: teampurser.cloudflareaccess.com (or just teampurser). */
  team: string;
  /** The application's AUD tag. */
  aud: string;
  /** Fetches the keys; tests hand in their own. */
  fetchJwks?: (url: string) => Promise<Jwks>;
  now?: () => number;
}

/** How far apart Cloudflare's clock and ours may be. */
const SKEW_S = 60;
/** Keys are fetched again this often anyway, so a rotated-out key stops working within the hour. */
const KEYS_TTL_MS = 60 * 60_000;
/** A token with a kid we don't know fetches the keys again, but not more often than this, so junk tokens can't make us hammer Cloudflare. */
const REFETCH_GAP_MS = 30_000;
/** A real Access token is a couple of KB; anything far bigger isn't one. */
const MAX_TOKEN = 16 * 1024;

/** teampurser, teampurser.cloudflareaccess.com or https://teampurser.cloudflareaccess.com/ → teampurser.cloudflareaccess.com */
export function teamDomain(team: string): string {
  const t = team
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  return !t || t.includes('.') ? t : `${t}.cloudflareaccess.com`;
}

const b64json = (part: string): Record<string, unknown> | undefined => {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

async function fetchJson(url: string): Promise<Jwks> {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as Jwks;
}

export class AccessVerifier {
  readonly issuer: string;
  readonly certsUrl: string;
  private aud: string;
  private fetchJwks: (url: string) => Promise<Jwks>;
  private now: () => number;
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private loading: Promise<void> | undefined;

  constructor(opts: AccessVerifierOptions) {
    const domain = teamDomain(opts.team);
    this.issuer = `https://${domain}`;
    this.certsUrl = `${this.issuer}/cdn-cgi/access/certs`;
    this.aud = opts.aud.trim();
    this.fetchJwks = opts.fetchJwks ?? fetchJson;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Who a token says the caller is, when it is a good one; undefined for anything else (and we never
   * say why to the caller, or log the token). Checked from scratch every time: nothing is cached but the keys.
   */
  async verify(token: string | undefined): Promise<AccessIdentity | undefined> {
    if (!token || token.length > MAX_TOKEN) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[\w-]*$/.test(p))) return undefined;
    const header = b64json(parts[0]);
    const claims = b64json(parts[1]);
    // RS256 only: never "none", and never an HMAC that would take the public key as its secret.
    if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string') return undefined;
    const key = await this.key(header.kid);
    if (!key) return undefined;
    let good = false;
    try {
      good = verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    } catch {
      good = false;
    }
    if (!good || !this.claimsOk(claims)) return undefined;
    const email = typeof claims.email === 'string' && claims.email.includes('@') ? claims.email.trim().toLowerCase() : undefined;
    // claimsOk made sure exp is a number.
    const expiresAt = (claims.exp as number) * 1000;
    if (email) return { email, expiresAt };
    const cn = typeof claims.common_name === 'string' ? claims.common_name.trim() : '';
    return cn ? { serviceToken: cn, expiresAt } : undefined;
  }

  /** Whether it has any keys from Cloudflare: without them no token can be checked, good or bad. */
  get hasKeys(): boolean {
    return this.keys.size > 0;
  }

  private claimsOk(c: Record<string, unknown>): boolean {
    const now = this.now() / 1000;
    if (c.iss !== this.issuer) return false;
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!this.aud || !aud.includes(this.aud)) return false;
    if (typeof c.exp !== 'number' || c.exp + SKEW_S < now) return false;
    if (c.nbf !== undefined && (typeof c.nbf !== 'number' || c.nbf - SKEW_S > now)) return false;
    if (c.iat !== undefined && (typeof c.iat !== 'number' || c.iat - SKEW_S > now)) return false;
    return true;
  }

  /** The key for `kid`: from the keys we have, or from fetching them again when it's new (they rotate). */
  private async key(kid: string): Promise<KeyObject | undefined> {
    const now = this.now();
    if (now - this.fetchedAt > KEYS_TTL_MS || (!this.keys.has(kid) && now - this.fetchedAt > REFETCH_GAP_MS)) await this.load();
    return this.keys.get(kid);
  }

  private load(): Promise<void> {
    // Everyone who arrives while the keys are on their way waits for the same fetch.
    this.loading ??= this.fetchKeys().finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async fetchKeys() {
    try {
      const jwks = await this.fetchJwks(this.certsUrl);
      const keys = new Map<string, KeyObject>();
      for (const jwk of Array.isArray(jwks?.keys) ? jwks.keys : []) {
        if (!jwk || typeof jwk.kid !== 'string' || jwk.kty !== 'RSA') continue;
        try {
          keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // one bad key doesn't spoil the rest
        }
      }
      if (keys.size) this.keys = keys;
    } catch (err) {
      // Keep the keys we had: a blip at Cloudflare shouldn't sign everyone out.
      console.error(`agent-office: couldn't fetch the Cloudflare Access keys: ${(err as Error).message}`);
    } finally {
      this.fetchedAt = this.now();
    }
  }
}
