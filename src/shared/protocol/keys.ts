// ☰ → Keys: short-lived keys the office makes for workers that ask (see server/keys/ and
// docs/keys.md). Admins keep the root credentials and say who may have which keys; everything here
// is for them alone. Times and durations are in ms. No value is ever in any of it: a root credential's
// comes in with 'keys.credential.save', and nothing here carries one back out.
import type { SecretRule, SecretTargets } from './secrets.js';

/**
 * Where keys come from:
 * - cloudflare: an API token made for each request, scoped, with an expiry, deleted when it's done with.
 * - static: one stored password or token, lent out and tracked. Nothing can take it back, so a
 *   credential that was lent is flagged for rotation when it's returned.
 */
export type KeyProvider = 'cloudflare' | 'static';

/** `account` in a rule, for the workers no account hired: the office's own. */
export const KEY_OFFICE_ACCOUNT = 'office';

/** The one scope a static credential has: all of it, since nothing can narrow it. */
export const KEY_STATIC_SCOPE = 'full';

/** The shortest and the longest a key can be asked for, in ms. */
export const KEY_MIN_MS = 60_000;
export const KEY_MAX_MS = 30 * 86_400_000;

/**
 * Something a key may do. The id is what counts, the name is for people:
 * - cloudflare: a permission group's id, on the whole account and all its zones; with `@<zone id>`
 *   after it, on that zone alone. A policy that allows the first allows the second too.
 * - static: always KEY_STATIC_SCOPE.
 */
export interface KeyScope {
  id: string;
  name: string;
}

/** A scope a credential has to give, for the picker. */
export interface KeyScopeOption extends KeyScope {
  /** It's about zones, so `@<zone id>` may follow its id. */
  zones?: true;
  /** The office doesn't give it out, and why not. A policy with it isn't saved. */
  unavailable?: string;
}

/** A root credential, as admins see it. */
export interface KeyCredentialInfo {
  id: string;
  label: string;
  provider: KeyProvider;
  /** The account at the provider its keys are for (Cloudflare: the account id). Fixed once it's added. */
  account: string;
  /** Its value's last four characters; empty for a short one. */
  last4: string;
  addedBy: string;
  addedAt: number;
  rotatedBy?: string;
  rotatedAt?: number;
  /** static: it was lent out and has come back, so give it a new value. Since when, and the last worker to have it. */
  needsRotation?: { since: number; holder: string };
  /**
   * The office's keys file wasn't the one it saved last (it was changed or put back, or is from before it
   * was signed), so it makes no keys until an admin confirms it or gives it a new value.
   */
  unconfirmed?: true;
  /** The stored value can't be read back (the office's key changed): paste it again. */
  unreadable?: true;
  /** It's being deleted, and goes once the keys made with it are revoked. It makes no more. */
  deleting?: true;
}

/**
 * Who a key policy is for: a Secrets rule, and the office account that hired the worker (an account's
 * id, or KEY_OFFICE_ACCOUNT). Every part that's set has to match. One with no parts isn't accepted.
 */
export interface KeyWho extends SecretRule {
  account?: string;
}

/** auto: a request inside the policy gets its key at once. manager: the key manager (or an admin) approves each one. */
export type KeyApproval = 'auto' | 'manager';

/** Who may have which keys. A worker that no policy covers gets none. */
export interface KeyPolicyInfo {
  id: string;
  credentialId: string;
  /** It's for whoever matches any of these. Empty: nobody. */
  who: KeyWho[];
  /** All a key may be given. A request asks for some of them. */
  scopes: KeyScope[];
  maxMs: number;
  approval: KeyApproval;
  note?: string;
  createdBy: string;
  createdAt: number;
  changedBy?: string;
  changedAt?: number;
  /**
   * It isn't as the office signed it, so it gives nothing. What's in it may be anyone's, so its scopes
   * go by their ids here. An admin's save makes it good.
   */
  tampered?: true;
  /** It isn't signed, or may be an older one put back: it gives nothing until an admin has looked at it and saved it. */
  unconfirmed?: true;
}

/**
 * Where a request is. It keeps its id all the way through, as a request and then as a lease:
 * - pending: waiting for the key manager.
 * - minting: approved, being made at the provider.
 * - ready: made, waiting for the worker that asked to collect it (once).
 * - active: collected.
 * - revoking: no longer the holder's to use; the provider hasn't confirmed yet, and is asked again until it has.
 * And then one of these for good:
 * - denied, cancelled (given up on before it was made), failed (the provider wouldn't make it),
 * - revoked, expired.
 */
export type KeyStatus = 'pending' | 'minting' | 'ready' | 'active' | 'revoking' | 'denied' | 'cancelled' | 'failed' | 'revoked' | 'expired';

/** A request for a key, and the lease it becomes. Who asked is as it was when they did. */
export interface KeyRequestInfo {
  id: string;
  status: KeyStatus;
  credentialId: string;
  /** The credential's label, provider and account, kept for when it's gone. */
  credential: string;
  provider: KeyProvider;
  account: string;
  scopes: KeyScope[];
  durationMs: number;
  /** Why, in the worker's words: text from an agent, so show it as text. */
  reason: string;
  worker: { id: string; name: string; floor: string; agent: string; account?: string };
  policyId?: string;
  requestedAt: number;
  /** Who approved or denied it; 'policy' when the policy did by itself. */
  decidedBy?: string;
  decidedAt?: number;
  /** When the key was made, when it runs out, and when it was collected. */
  createdAt?: number;
  expiresAt?: number;
  collectedAt?: number;
  /** The key's last four characters, and its id at the provider. */
  last4?: string;
  tokenId?: string;
  endedAt?: number;
  endedBy?: string;
  /** Why it was denied, ended or failed, or why the provider hasn't revoked it yet. */
  why?: string;
}

export type KeyAuditEvent =
  | 'credential.added'
  | 'credential.changed'
  | 'credential.rotated'
  | 'credential.deleted'
  | 'policy.added'
  | 'policy.changed'
  | 'policy.deleted'
  | 'policy.confirmed'
  | 'credential.confirmed'
  /** For a while the office signed the ones it found unsigned by itself. It doesn't any more. */
  | 'policy.signed'
  /** What the office found when it started: not as it signed it, or for an admin to confirm. Neither is used. */
  | 'policy.tampered'
  | 'policy.unconfirmed'
  /** Requests and keys it ended for that. */
  | 'key.tampered'
  | 'key.requested'
  | 'key.refused'
  | 'key.approved'
  | 'key.denied'
  | 'key.cancelled'
  | 'key.minted'
  | 'key.failed'
  | 'key.collected'
  | 'key.revoked'
  | 'key.expired'
  | 'key.revoke-failed'
  /** A key the office made, revoked because it had no record of it being out. */
  | 'key.stray-revoked';

/** One line of the history: who did what, with no values. */
export interface KeyAudit {
  at: number;
  event: KeyAuditEvent;
  by: string;
  what: string;
  /** The request, credential or policy it's about. */
  id?: string;
  /**
   * Whose doing it was, which decides how long it's kept: an admin's, the office's own (or the key
   * manager's answer), or a worker's. Lines from before this was kept have none.
   */
  from?: KeyAuditFrom;
}

export type KeyAuditFrom = 'admin' | 'office' | 'manager' | 'worker';

/** What a policy can name: this office's accounts, agents, floors and the workers in it now. */
export interface KeyTargets extends SecretTargets {
  accounts: { id: string; name: string }[];
}

export interface KeysState {
  credentials: KeyCredentialInfo[];
  policies: KeyPolicyInfo[];
  /** Waiting for an answer, oldest first. */
  pending: KeyRequestInfo[];
  /** The keys there are now (minting, ready, active, revoking), newest first. */
  leases: KeyRequestInfo[];
  /** The latest that are over, newest first. */
  past: KeyRequestInfo[];
  targets: KeyTargets;
  /** The latest of the history, newest first. */
  audit: KeyAudit[];
  /** The office's keys file can't be read: no keys are given out, and nothing is saved, until it's fixed. */
  unreadable?: true;
  /** Something an admin has to know, such as the keys file having been deleted: shown until one adds or confirms a credential. */
  alarm?: string;
}

/** What an admin fills in to add a root credential, or change one's label or value. */
export interface KeyCredentialDraft {
  /** Missing: a new one. */
  id?: string;
  label: string;
  /** New ones only: neither changes afterwards. */
  provider?: KeyProvider;
  account?: string;
  /** Write-only. Missing or empty on an existing one: keep what it has. */
  value?: string;
}

export interface KeyPolicyDraft {
  /** Missing: a new one. */
  id?: string;
  credentialId: string;
  who: KeyWho[];
  /** Scope ids (see KeyScope); the office looks their names up. */
  scopes: string[];
  maxMs: number;
  approval: KeyApproval;
  note?: string;
}

/** Admins only. */
export type KeysClientMsg =
  | { t: 'keys.get' }
  | { t: 'keys.credential.save'; draft: KeyCredentialDraft }
  /** Says that one that's `unconfirmed` is right, as it is. Its policies are confirmed one by one, by saving them. */
  | { t: 'keys.credential.confirm'; id: string }
  /** Revokes every key made with it and drops its policies too. */
  | { t: 'keys.credential.delete'; id: string }
  /** What a credential's keys could be allowed to do, asked of its provider. */
  | { t: 'keys.scopes'; credentialId: string }
  | { t: 'keys.policy.save'; draft: KeyPolicyDraft }
  /** Revokes the keys given under it too. */
  | { t: 'keys.policy.delete'; id: string }
  | { t: 'keys.approve'; id: string }
  | { t: 'keys.deny'; id: string; why?: string }
  /** Revokes a lease. */
  | { t: 'keys.revoke'; id: string };

export type KeysServerMsg =
  /** Sent to admins, when asked and whenever anything here changes. */
  | { t: 'keys'; state: KeysState }
  /** Sent to whoever saved. */
  | { t: 'keys.saved'; what: 'credential' | 'policy'; id?: string; error?: string }
  /** The answer to 'keys.scopes'. */
  | { t: 'keys.scopes'; credentialId: string; scopes?: KeyScopeOption[]; error?: string };
