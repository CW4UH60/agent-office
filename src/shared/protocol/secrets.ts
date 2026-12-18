// ☰ → Secrets: tokens and keys the office keeps and hands to workers (see server/secrets.ts):
// office-wide ones an admin keeps, and personal ones anyone with an account keeps for their own workers.

/**
 * How a secret reaches a worker:
 * - env: an environment variable with its value.
 * - file: a private file with its value, and an environment variable with the file's path.
 * - gitlab: a GitLab token as an identity: glab and git push sign in with it, and commits carry its user's name.
 */
export type SecretKind = 'env' | 'file' | 'gitlab';

/**
 * Who gets a secret. Every part that's set has to match (a Claude worker *and* on this floor); a
 * part left out matches anything. A secret with several rules goes to whoever matches any of them.
 */
export interface SecretRule {
  /** An agent provider's id ('claude', 'codex', 'opencode', ...) or 'shell'. */
  agent?: string;
  /** A floor's id. */
  floor?: string;
  /** One worker's id. */
  worker?: string;
}

/**
 * A worker a secret is granted to or still held by, and how its copy stands:
 * current (has this value), old (started before the value changed), missing (granted since it
 * started), revoked (no longer granted, but holds the value until it restarts).
 */
export interface SecretHolder {
  workerId: string;
  name: string;
  floor: string;
  status: 'current' | 'old' | 'missing' | 'revoked';
}

/** A secret as whoever may see it sees it: never its value. */
export interface SecretInfo {
  id: string;
  kind: SecretKind;
  /** The environment variable (env, file). For a GitLab identity, GITLAB_TOKEN. */
  name: string;
  note?: string;
  /** The last characters of the value, to tell one token from another. */
  hint: string;
  /** When the token itself runs out (ms), as the admin noted it. */
  expiresAt?: number;
  rules: SecretRule[];
  /** Goes up with every new value. */
  version: number;
  createdBy: string;
  createdAt: number;
  rotatedBy?: string;
  rotatedAt?: number;
  /** A GitLab identity: where, and who the token signs in as. */
  gitlab?: { host: string; username: string; name: string; email: string };
  /**
   * Office-wide: people's actions on the boards of this GitLab's floors act as this identity (one per
   * host). Personal: its owner's board actions there act as it (one per host for each person).
   */
  boards?: true;
  /** Yours alone: only your own workers get it, and only you see it. Missing: office-wide. */
  personal?: true;
  /** The stored value can't be read back (the office's key changed): paste it again. */
  unreadable?: boolean;
  holders: SecretHolder[];
}

/** What a rule can name: this office's agents, floors and the workers in it now. */
export interface SecretTargets {
  agents: { id: string; label: string }[];
  floors: { id: string; name: string }[];
  workers: { id: string; name: string; floor: string; agent: string; mine?: true }[];
}

export interface SecretAudit {
  at: number;
  by: string;
  what: string;
  /** About a personal secret: the account it belongs to. */
  owner?: string;
}

export interface SecretsState {
  secrets: SecretInfo[];
  targets: SecretTargets;
  /** The latest of who did what, newest first. Names only, never values. */
  audit: SecretAudit[];
  /** Where the key that encrypts the stored values comes from: the office's environment, or a file beside them. */
  keyFrom: 'env' | 'file';
  /** For admins: how many personal secrets other people keep (never what they are). */
  othersPersonal?: number;
}

/** What someone fills in to add a secret or change one. */
export interface SecretDraft {
  /** Missing: a new secret. */
  id?: string;
  kind: SecretKind;
  /** The environment variable (env, file). */
  name?: string;
  /** A GitLab identity's host, like gitlab.example.com. */
  host?: string;
  /** The new value. Missing or empty on an existing secret: keep the one it has. */
  value?: string;
  note?: string;
  expiresAt?: number;
  rules: SecretRule[];
  /** A GitLab identity: board actions on its host's floors act as it (everyone's, or a personal one's owner's). */
  boards?: boolean;
  /** A new secret of your own. Admins add office-wide ones without it; anyone else only ever adds their own. */
  personal?: boolean;
}

/** Admins manage the office-wide secrets; anyone with an account manages their own. */
export type SecretsClientMsg =
  | { t: 'secrets.get' }
  | { t: 'secrets.save'; draft: SecretDraft }
  | { t: 'secrets.delete'; id: string }
  /** Restart the workers that don't hold a secret's current value (every secret's, without `id`). */
  | { t: 'secrets.restart'; id?: string };

export type SecretsServerMsg =
  /** Sent to admins and anyone with an account (each sees their own part), when asked and whenever secrets change. */
  | { t: 'secrets'; state: SecretsState }
  /** Sent to whoever saved. */
  | { t: 'secrets.saved'; id?: string; error?: string };
