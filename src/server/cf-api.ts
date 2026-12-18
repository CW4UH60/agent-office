// The few Cloudflare API calls the office makes. For machine keys (see machine-keys.ts and
// docs/access.md): checking the API token an admin gave it, finding the office's Access application,
// keeping one Service Auth policy on it, and making and deleting service tokens. For the key vault (see
// keys/cloudflare.ts and docs/keys.md): making and deleting short-lived API tokens.
//
// The API token goes in the Authorization header and nowhere else: never in a URL, an error message
// or the log. Errors carry what Cloudflare said (its messages don't echo the token back).

export const CF_API = 'https://api.cloudflare.com/client/v4';

/** fetch, or a stand-in for it in the tests. */
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

/** Something Cloudflare said no to. `status` is the HTTP status (0 when it didn't answer). */
export class CfError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface CfApp {
  id: string;
  name: string;
  aud: string;
  domain?: string;
}

export interface CfPolicy {
  id: string;
  name?: string;
  precedence?: number;
  decision?: string;
}

export interface CfServiceToken {
  id: string;
  client_id: string;
  client_secret?: string;
  name?: string;
  expires_at?: string;
  created_at?: string;
}

/** A permission an API token can have: what it's called, and which kinds of resource it's about. */
export interface CfPermissionGroup {
  id: string;
  name: string;
  scopes: string[];
  /** This API token may give it to one it makes. */
  selectable: boolean;
}

/** Part of what an API token may do: these permission groups, on these resources. */
export interface CfTokenPolicy {
  effect: 'allow';
  resources: Record<string, string | Record<string, string>>;
  permission_groups: { id: string }[];
}

interface Envelope {
  success?: boolean;
  result?: unknown;
  errors?: { code?: number; message?: string }[];
  result_info?: { page?: number; total_pages?: number };
}

/** An account id is 32 hex characters; checked before it goes into a URL. */
export const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;
const ID_RE = /^[\w-]{1,64}$/;

export class CfApi {
  private base: string;

  constructor(
    accountId: string,
    private token: string,
    private fetchFn: Fetch = fetch as unknown as Fetch,
  ) {
    if (!ACCOUNT_ID_RE.test(accountId)) throw new CfError('An account ID is 32 letters and digits (Cloudflare dashboard → the account → Overview)', 400);
    this.base = `${CF_API}/accounts/${accountId.toLowerCase()}`;
  }

  private async call(method: string, url: string, body?: unknown): Promise<Envelope> {
    let res;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new CfError(`Cloudflare didn't answer (${(err as Error).name === 'TimeoutError' ? 'timed out' : 'network error'})`, 0);
    }
    let env: Envelope = {};
    try {
      env = ((await res.json()) ?? {}) as Envelope;
    } catch {
      // not JSON: said below by the status
    }
    if (!res.ok || env.success === false) {
      const said = (env.errors ?? [])
        .map((e) => (typeof e?.message === 'string' ? e.message.slice(0, 200) : ''))
        .filter(Boolean)
        .join('; ');
      throw new CfError(`Cloudflare said ${res.status}${said ? `: ${said}` : ''}`, res.status);
    }
    return env;
  }

  private path(...parts: string[]): string {
    for (const p of parts) if (!ID_RE.test(p)) throw new CfError('That id doesn’t look like a Cloudflare one', 400);
    return parts.join('/');
  }

  /** Whether the token is good: an account token is checked on the account, a user token on the user. */
  async verify(): Promise<void> {
    let r: Envelope;
    try {
      r = await this.call('GET', `${this.base}/tokens/verify`);
    } catch (err) {
      // A token made under My Profile isn't the account's: Cloudflare checks those here.
      if (!(err instanceof CfError) || err.status === 0) throw err;
      r = await this.call('GET', `${CF_API}/user/tokens/verify`);
    }
    const status = (r.result as { status?: string } | undefined)?.status;
    if (status && status !== 'active') throw new CfError(`The API token is ${status}`, 403);
  }

  /** The Access application whose AUD tag is `aud`, looking through every page. */
  async appByAud(aud: string): Promise<CfApp | undefined> {
    for (let page = 1; page <= 50; page++) {
      const r = await this.call('GET', `${this.base}/access/apps?page=${page}&per_page=100`);
      const apps = Array.isArray(r.result) ? (r.result as Partial<CfApp>[]) : [];
      const hit = apps.find((a) => a && a.aud === aud && typeof a.id === 'string');
      if (hit) return { id: hit.id!, name: String(hit.name ?? hit.domain ?? hit.id), aud, domain: typeof hit.domain === 'string' ? hit.domain : undefined };
      const total = r.result_info?.total_pages;
      if (!apps.length || (typeof total === 'number' ? page >= total : apps.length < 100)) return undefined;
    }
    return undefined;
  }

  async appPolicies(appId: string): Promise<CfPolicy[]> {
    const r = await this.call('GET', `${this.base}/access/apps/${this.path(appId)}/policies`);
    return Array.isArray(r.result) ? (r.result as CfPolicy[]) : [];
  }

  /** Makes or replaces (with `policyId`) an app-scoped Service Auth policy letting in exactly `tokenIds`. */
  async putPolicy(appId: string, policy: { id?: string; name: string; precedence?: number; tokenIds: string[] }): Promise<CfPolicy> {
    const body = {
      name: policy.name,
      decision: 'non_identity',
      include: policy.tokenIds.map((token_id) => ({ service_token: { token_id } })),
      ...(policy.precedence === undefined ? {} : { precedence: policy.precedence }),
    };
    const url = `${this.base}/access/apps/${this.path(appId)}/policies`;
    const r = policy.id ? await this.call('PUT', `${url}/${this.path(policy.id)}`, body) : await this.call('POST', url, body);
    const made = r.result as CfPolicy | undefined;
    if (!made || typeof made.id !== 'string') throw new CfError('Cloudflare didn’t say which policy it made', 502);
    return made;
  }

  async deletePolicy(appId: string, policyId: string): Promise<void> {
    await this.call('DELETE', `${this.base}/access/apps/${this.path(appId)}/policies/${this.path(policyId)}`);
  }

  /** A new service token; its client secret is in the answer, and only there. */
  async createToken(name: string, duration: string): Promise<CfServiceToken> {
    const r = await this.call('POST', `${this.base}/access/service_tokens`, { name, duration });
    const t = r.result as CfServiceToken | undefined;
    if (!t || typeof t.id !== 'string' || typeof t.client_id !== 'string' || typeof t.client_secret !== 'string') {
      // A token nobody can use: don't leave it behind.
      if (t && typeof t.id === 'string') await this.deleteToken(t.id).catch(() => undefined);
      throw new CfError('Cloudflare made a token but didn’t send back its client id and secret', 502);
    }
    return t;
  }

  async deleteToken(tokenId: string): Promise<void> {
    await this.call('DELETE', `${this.base}/access/service_tokens/${this.path(tokenId)}`);
  }

  /** The permission groups the account's API tokens can have. */
  async permissionGroups(): Promise<CfPermissionGroup[]> {
    const r = await this.call('GET', `${this.base}/tokens/permission_groups`);
    const all = Array.isArray(r.result) ? (r.result as { id?: unknown; name?: unknown; scopes?: unknown; is_selectable?: unknown }[]) : [];
    return all.flatMap((g) =>
      g && typeof g.id === 'string' && typeof g.name === 'string'
        ? [{ id: g.id, name: g.name, scopes: Array.isArray(g.scopes) ? g.scopes.filter((s): s is string => typeof s === 'string') : [], selectable: g.is_selectable !== false }]
        : [],
    );
  }

  /** A new API token of the account's own, that stops working at `expiresAt`. Its value is in the answer, and only there. */
  async createApiToken(token: { name: string; policies: CfTokenPolicy[]; expiresAt: number }): Promise<{ id: string; value: string }> {
    const r = await this.call('POST', `${this.base}/tokens`, {
      name: token.name.slice(0, 120),
      policies: token.policies,
      expires_on: new Date(token.expiresAt).toISOString().replace(/\.\d+Z$/, 'Z'), // Cloudflare takes whole seconds
    });
    const t = r.result as { id?: unknown; value?: unknown } | undefined;
    if (!t || typeof t.id !== 'string' || typeof t.value !== 'string' || !t.value) {
      // A token nobody can use: don't leave it behind.
      if (t && typeof t.id === 'string') await this.deleteApiToken(t.id).catch(() => undefined);
      throw new CfError('Cloudflare made a token but didn’t send back its value', 502);
    }
    return { id: t.id, value: t.value };
  }

  /** The names and ids of the API tokens that are the account's own. */
  async apiTokens(): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (let page = 1; page <= 200; page++) {
      const r = await this.call('GET', `${this.base}/tokens?page=${page}&per_page=50`);
      const some = Array.isArray(r.result) ? (r.result as { id?: unknown; name?: unknown }[]) : [];
      for (const t of some) if (t && typeof t.id === 'string' && typeof t.name === 'string') out.push({ id: t.id, name: t.name });
      const total = r.result_info?.total_pages;
      if (!some.length || (typeof total === 'number' ? page >= total : some.length < 50)) break;
    }
    return out;
  }

  async deleteApiToken(tokenId: string): Promise<void> {
    await this.call('DELETE', `${this.base}/tokens/${this.path(tokenId)}`);
  }
}

/** Whether a call failed because the thing is gone already, which is as good as deleting it. */
export const gone = (err: unknown) => err instanceof CfError && err.status === 404;
