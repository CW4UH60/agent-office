// Where keys come from: one adapter for each provider (see KeyProvider). The vault decides who gets
// what; an adapter only makes a key and takes it back.
import type { KeyProvider, KeyScope, KeyScopeOption } from '../../shared/protocol.js';
import type { Fetch } from '../cf-api.js';
import { cloudflareKeys } from './cloudflare.js';
import { staticKeys } from './static.js';

/** A root credential, opened for a call to its provider. */
export interface Root {
  account: string;
  value: string;
}

export interface KeyAdapter {
  /** Its keys can be taken back at the provider. When not, a credential that was lent needs a new value. */
  revocable: boolean;
  /** The provider account as it's kept, or what's wrong with it. */
  readAccount(raw: string): { account: string } | string;
  /** Checks that a root credential works for its account. Throws what's wrong, in words to show. */
  check(root: Root): Promise<void>;
  /** The scopes there are, with the ones its keys are never given marked `unavailable`. */
  scopes(root: Root): Promise<KeyScopeOption[]>;
  /** Why a scope is never given out, for one a policy has from before that was so. */
  never?(scope: KeyScope): string | undefined;
  /** Makes a key with exactly these scopes (ids), that stops working at `expiresAt`. */
  mint(root: Root, key: { name: string; scopes: string[]; expiresAt: number }): Promise<{ value: string; tokenId?: string }>;
  /** The keys the root credential's account has now, under the names they were made with. */
  made?(root: Root): Promise<{ tokenId: string; name: string }[]>;
  /** Takes a key back. One that's gone already is as good as revoked. */
  revoke(root: Root, tokenId: string | undefined): Promise<void>;
}

export const keyAdapters = (fetchFn?: Fetch): Record<KeyProvider, KeyAdapter> => ({
  cloudflare: cloudflareKeys(fetchFn),
  static: staticKeys,
});
