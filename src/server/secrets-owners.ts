// Personal secrets (see secrets.ts): who may see, add and change which, and what a person's rules may
// name. Office-wide secrets (no owner) are admins' alone, as they always were. A personal one belongs
// to one account: only it sees and changes it, and only its workers get it (secrets-rules.ts).
import type { Me, SecretRule } from '../shared/protocol.js';
import type { Stored } from './secrets-rules.js';

/** At most this many personal secrets per account. */
export const MAX_PERSONAL = 30;

/** Who's asking. On the shared password there's no account, and everyone is an admin. */
export interface SecretViewer {
  account?: string;
  admin: boolean;
}

/** The office itself (and the tests' admin): sees and changes the office-wide secrets. */
export const OFFICE: SecretViewer = { admin: true };

/** Who `me` is to Secrets, or undefined when they may not use it at all (an account that's gone). */
export function viewerOf(me: Me, accountId: string | undefined): SecretViewer | undefined {
  if (me.admin) return { account: me.account ? accountId : undefined, admin: true };
  return me.account && accountId ? { account: accountId, admin: false } : undefined;
}

/** Whether `who` sees `s` (never its value: that never leaves the office). */
export const sees = (who: SecretViewer, s: Stored) => (s.owner !== undefined ? s.owner === who.account : who.admin);

/** What stops `who` changing or deleting `s`, if anything. */
export function mayChange(who: SecretViewer, s: Stored): string | undefined {
  if (s.owner !== undefined) return s.owner === who.account ? undefined : 'That secret is gone';
  return who.admin ? undefined : 'Only admins can change the office-wide secrets';
}

/**
 * Whose a new secret is. Admins add office-wide ones unless they ask for a personal one; anyone else
 * only ever adds their own. Returns the owner (undefined: office-wide), or why it can't be added.
 */
export function ownerOfNew(who: SecretViewer, personal: unknown, all: Stored[]): { owner?: string } | string {
  if (personal === true || !who.admin) {
    if (!who.account) return 'Sign in with an account of your own to keep secrets of your own';
    if (personal === false) return 'Only admins can add office-wide secrets';
    if (all.filter((s) => s.owner === who.account).length >= MAX_PERSONAL) return `You can keep at most ${MAX_PERSONAL} secrets of your own`;
    return { owner: who.account };
  }
  return {};
}

/**
 * What's wrong with a personal secret's rules, if anything: one that names a worker may name only
 * the owner's own. A worker that has left since (no longer in `workers`) may stay on a rule that
 * already named it, so editing an older secret still works; delivery checks the owner again anyway.
 */
export function badRules(rules: SecretRule[], owner: string, workers: { id: string; owner?: string }[], before: SecretRule[] = []): string | undefined {
  for (const r of rules) {
    if (!r.worker) continue;
    const w = workers.find((x) => x.id === r.worker);
    if (w ? w.owner !== owner : !before.some((b) => b.worker === r.worker)) return 'Your secrets can only go to workers you hired';
  }
  return undefined;
}
