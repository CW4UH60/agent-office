// What the key vault signs, as text: the same for the same content, and never the same for two kinds
// of thing, so a signature for one is none for another.
import type { KeyPolicyInfo } from '../../shared/protocol.js';
import type { FileId } from './file.js';
import { MAX_SCOPES, MAX_WHO, readWho } from './policy.js';
import type { Saved, Signed, StoredCredential, StoredRequest } from './types.js';

/** keys-generation.json: which save of keys.json was the last, and which file the office wrote it as (see file.ts). */
export interface Counter {
  gen: number;
  file: FileId;
  mac?: string;
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

export function unsign<T extends object>(signed: Signed<T>): T {
  const { mac: _mac, ...rest } = signed;
  return rest as T;
}

/** What a credential's value is sealed for: it opens for nothing else, so it can't be passed off as another's, or as one of another kind. */
export const sealedFor = (c: Pick<StoredCredential, 'id' | 'provider' | 'account'>) => canonical([c.id, c.provider, c.account]);
export const requestText = (r: StoredRequest) => canonical(['request', r]);
export const openText = (open: unknown[]) => canonical(['open', open]);
export const counterText = (c: Counter) => canonical(['generation', c.gen, c.file]);
export const fileText = (f: Partial<Saved>) => canonical(['file', unsign(f as Signed<Saved>)]);

/** All of a policy, and what its credential is, so that can't be changed under it either. Not whether it's confirmed: the file's signature has that. */
export function policyText(p: Signed<KeyPolicyInfo>, c: StoredCredential | undefined): string {
  const { unconfirmed: _unconfirmed, ...rest } = unsign(p);
  return canonical(['policy', rest, c?.provider, c?.account]);
}

/**
 * A policy that may hold anything, as something that can be shown. Its words aren't: a scope goes by its
 * id, since the name beside it may be a harmless one's, and who it says wrote it isn't repeated.
 */
export function readablePolicy(p: KeyPolicyInfo): KeyPolicyInfo {
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const who = p.who.slice(0, MAX_WHO).flatMap((r) => {
    const read = readWho([r]);
    return typeof read === 'string' ? [] : read;
  });
  return {
    id: p.id,
    credentialId: text(p.credentialId, 32),
    who,
    scopes: p.scopes.slice(0, MAX_SCOPES).flatMap((s) => (s && typeof s.id === 'string' ? [{ id: s.id.slice(0, 120), name: s.id.slice(0, 120) }] : [])),
    maxMs: p.maxMs,
    approval: p.approval === 'auto' ? 'auto' : 'manager',
    createdBy: 'someone',
    createdAt: typeof p.createdAt === 'number' && Math.abs(p.createdAt) < 8.64e15 ? p.createdAt : 0,
  };
}
