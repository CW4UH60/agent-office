// Keys from Cloudflare: account API tokens, made in the one account the root credential is for, with
// only the permission groups asked for and an expiry Cloudflare keeps itself.
// (https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/)
import type { KeyScopeOption } from '../../shared/protocol.js';
import { ACCOUNT_ID_RE, CfApi, CfError, gone, type CfPermissionGroup, type CfTokenPolicy, type Fetch } from '../cf-api.js';
import type { KeyAdapter, Root } from './adapters.js';
import { neverGiven } from './cloudflare-groups.js';
import { splitScope } from './policy.js';
import { KeyError } from './types.js';

const ACCOUNT = 'com.cloudflare.api.account';
const ZONE = 'com.cloudflare.api.account.zone';
const GROUPS_FOR_MS = 10 * 60_000;

/** Whether a group is one for an account or its zones that this root credential can give. A user's own, or one R2 bucket's, isn't. */
const usable = (g: CfPermissionGroup) => g.selectable && (g.scopes.includes(ACCOUNT) || g.scopes.includes(ZONE));

/** The token policies that give `scopes` (group ids, some on one zone) in `account`, and nothing beyond it. */
export function tokenPolicies(account: string, scopes: string[], groups: CfPermissionGroup[]): CfTokenPolicy[] {
  const on = new Map<string, { resources: CfTokenPolicy['resources']; ids: Set<string> }>();
  const give = (key: string, resources: CfTokenPolicy['resources'], id: string) => {
    const p = on.get(key) ?? { resources, ids: new Set() };
    p.ids.add(id);
    on.set(key, p);
  };
  for (const scope of scopes) {
    const { base, zone } = splitScope(scope);
    const g = groups.find((x) => x.id === base);
    if (!g) throw new KeyError(`Cloudflare has no permission group ${base.slice(0, 40)}`);
    const never = neverGiven(g.name);
    if (never) throw new KeyError(`${g.name} isn’t given out: ${never}`);
    if (!usable(g)) throw new KeyError(`${g.name} can’t be given to a key by this root credential`);
    if (zone) {
      if (!g.scopes.includes(ZONE)) throw new KeyError(`${g.name} is about the account, so it can’t be narrowed to a zone`);
      give(zone, { [`${ZONE}.${zone}`]: '*' }, g.id);
      continue;
    }
    if (g.scopes.includes(ACCOUNT)) give('account', { [`${ACCOUNT}.${account}`]: '*' }, g.id);
    if (g.scopes.includes(ZONE)) give('zones', { [`${ACCOUNT}.${account}`]: { [`${ZONE}.*`]: '*' } }, g.id);
  }
  return [...on.values()].map((p) => ({ effect: 'allow', resources: p.resources, permission_groups: [...p.ids].map((id) => ({ id })) }));
}

export function cloudflareKeys(fetchFn?: Fetch): KeyAdapter {
  const known = new Map<string, { at: number; groups: CfPermissionGroup[] }>();
  const api = (root: Root) => new CfApi(root.account, root.value, fetchFn);
  const groupsOf = async (root: Root, fresh = false) => {
    const had = known.get(root.account);
    if (had && !fresh && Date.now() - had.at < GROUPS_FOR_MS) return had.groups;
    const groups = await api(root).permissionGroups();
    known.set(root.account, { at: Date.now(), groups });
    return groups;
  };
  return {
    revocable: true,
    readAccount: (raw) => (ACCOUNT_ID_RE.test(raw) ? { account: raw.toLowerCase() } : 'The account ID is 32 letters and digits (Cloudflare dashboard → the account → Overview, or the URL)'),
    async check(root) {
      if (!/^[\w.-]{20,256}$/.test(root.value)) throw new KeyError('That doesn’t look like a Cloudflare API token');
      try {
        await api(root).verify();
      } catch (err) {
        throw new KeyError(`The API token didn’t work: ${(err as Error).message}`);
      }
      try {
        // Asked of this account, so a token for another one is found out here.
        await groupsOf(root, true);
      } catch (err) {
        throw new KeyError(`The token works, but not for making tokens in that account (it needs Account API Tokens: Edit): ${(err as Error).message}`);
      }
    },
    async scopes(root) {
      const out = (await groupsOf(root)).filter(usable).map((g): KeyScopeOption => {
        const unavailable = neverGiven(g.name);
        return { id: g.id, name: g.name, ...(g.scopes.includes(ZONE) ? { zones: true as const } : {}), ...(unavailable ? { unavailable } : {}) };
      });
      return out.sort((a, b) => Number(!!a.unavailable) - Number(!!b.unavailable) || a.name.localeCompare(b.name));
    },
    never: (scope) => neverGiven(splitScope(scope.name).base),
    async mint(root, key) {
      const policies = tokenPolicies(root.account, key.scopes, await groupsOf(root));
      if (!policies.length) throw new KeyError('A key needs at least one scope');
      const made = await api(root).createApiToken({ name: key.name, policies, expiresAt: key.expiresAt });
      return { value: made.value, tokenId: made.id };
    },
    made: async (root) => (await api(root).apiTokens()).map((t) => ({ tokenId: t.id, name: t.name })),
    async revoke(root, tokenId) {
      if (!tokenId) throw new CfError('It isn’t known which token it is', 400);
      try {
        await api(root).deleteApiToken(tokenId);
      } catch (err) {
        if (!gone(err)) throw err;
      }
    },
  };
}
