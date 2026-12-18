// What the key vault (see vault.ts) keeps, and what it needs of the office around it.
import type { KeyAuditFrom, KeyCredentialInfo, KeyPolicyInfo, KeyRequestInfo } from '../../shared/protocol.js';
import type { Fetch } from '../cf-api.js';
import type { Sealed, SigningSealer } from '../secrets-seal.js';

/** A worker as the policies see it, looked up by the office itself each time: never what the worker says of itself. */
export interface KeyWorker {
  id: string;
  name: string;
  floor: string;
  /** Its agent provider's id, or 'shell'. */
  agent: string;
  /** The account that hired it. None: the office's own. */
  owner?: string;
}

/** Who answers a request: an admin in the Keys window, or the key manager, by its (authenticated) worker id. */
export type KeyActor = { kind: 'admin'; name: string } | { kind: 'manager'; workerId: string };

/** Who did something, as the history has it: the name shown, and whose doing it was (see KeyAudit). */
export interface KeyBy {
  name: string;
  from: KeyAuditFrom;
}

/** The most policies an office keeps. */
export const MAX_POLICIES = 200;

export const OFFICE: KeyBy = { name: 'office', from: 'office' };
export const byAdmin = (name: string): KeyBy => ({ name, from: 'admin' });

/** Who revokes a key: an admin, or the worker that holds it. */
/**
 * Who revokes a key: an admin, or the worker that holds it. A holder that names an `attempt` (see
 * StoredRequest) only gives back a key that very collection got; anything else it leaves alone.
 */
export type KeyRevoker = { kind: 'admin'; name: string } | { kind: 'holder'; workerId: string; attempt?: string };

/** What a collection attempt is called: made up by the command that collects, random and short. */
export const ATTEMPT_RE = /^[A-Za-z0-9_-]{16,64}$/;

export interface KeyAsk {
  /** The root credential's id, or its label. */
  credential: string;
  /** Scope ids or names, with `@<zone id>` for one zone (see KeyScope). A static credential needs none. */
  scopes?: string[];
  durationMs: number;
  reason?: string;
}

/** What a worker may ask for: one for each policy that covers it. */
export interface KeyOffer {
  credentialId: string;
  credential: string;
  provider: KeyRequestInfo['provider'];
  account: string;
  scopes: KeyPolicyInfo['scopes'];
  maxMs: number;
  approval: KeyPolicyInfo['approval'];
}

/**
 * Something happened to a request, for whoever passes it on to the workers: it's waiting for the key
 * manager (pending), made and waiting to be collected (ready), or over (denied, cancelled, failed,
 * revoked, expired: see its status).
 */
export interface KeyEvent {
  type: 'pending' | 'ready' | 'over';
  request: KeyRequestInfo;
}

export interface StoredCredential extends Omit<KeyCredentialInfo, 'unreadable'> {
  enc: Sealed;
  /** Goes up with every new value. */
  version: number;
}

export interface StoredRequest extends KeyRequestInfo {
  /** Which version of the credential's value its key came from. */
  version?: number;
  /** The collection attempt that got the key, as the command that collected it named it. */
  attempt?: string;
  /** How it ends once the provider has revoked it (or, while it's being made, as soon as it is made). */
  ending?: { status: 'revoked' | 'expired'; by: string; from?: KeyAuditFrom; why?: string };
  /** Asking the provider to revoke it again: how often it has been asked, and when next. */
  tries?: number;
  retryAt?: number;
}

/** What the office signed has its signature beside it on disk (see store.ts). */
export type Signed<T> = T & { mac?: string };

export interface Saved {
  v: 1;
  /** Which save this is (see store.ts). */
  gen?: number;
  mac?: string;
  credentials: StoredCredential[];
  policies: KeyPolicyInfo[];
  requests: StoredRequest[];
  /** Something an admin has to know, shown in the Keys window until one adds or confirms a credential. */
  alarm?: string;
}

export interface KeyVaultOptions {
  dataDir: string;
  /** Seals the root credentials, and signs the policies and the requests, with keys made from the office's secrets key. */
  sealer: SigningSealer;
  /** The worker with this id, as the office knows it now; nothing once it has left. */
  worker(id: string): KeyWorker | undefined;
  /** Whether this worker is a key manager. */
  isManager(id: string): boolean;
  /** Whether the office still has this account; undefined when that can't be said. */
  accountExists(id: string): boolean | undefined;
  /** Hides a value on every terminal, under a name of ours; without one, stops hiding what had that name. */
  hide?(name: string, value?: string): void;
  /** Blanks every value the office knows out of a text. */
  mask?(text: string): string;
  /** Anything admins see has changed. */
  changed?(): void;
  fetch?: Fetch;
  now?: () => number;
}

/**
 * Why something didn't happen, for code to go by:
 * - bad-request: it can't be read. not-covered: no policy allows it. over-limit: too many, or too often.
 * - not-found: there's no such request, or it's another worker's (which of the two isn't said).
 * - gone: the worker, or the account that hired it, isn't in the office any more.
 * - not-manager, own-request: not this one's to answer.
 * - not-ready: still waiting or being made. already-collected. over: denied, revoked, expired...
 * - not-this-attempt: a revoke for one collection attempt, of a key that attempt didn't get: left alone.
 * - provider: the provider wouldn't make it, or hasn't revoked it yet. unavailable: the office can't save or read its keys.
 */
export type KeyErrorCode = 'bad-request' | 'not-covered' | 'over-limit' | 'not-found' | 'gone' | 'not-manager' | 'own-request' | 'not-ready' | 'already-collected' | 'over' | 'not-this-attempt' | 'provider' | 'unavailable';

/** Something that went wrong, in words that may be shown (and hold no value). The vault hands it back; it doesn't throw it. */
export class KeyError extends Error {
  constructor(
    message: string,
    readonly code: KeyErrorCode = 'provider',
  ) {
    super(message);
  }
}
