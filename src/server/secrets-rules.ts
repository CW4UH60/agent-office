// What ☰ → Secrets (see secrets.ts) keeps for each secret, and how its rules say which workers get it.
import type { SecretKind, SecretRule, SecretTargets } from '../shared/protocol.js';
import type { Sealed } from './secrets-seal.js';

/** A worker as the rules see it. */
export interface SecretTarget {
  id: string;
  name: string;
  /** Its agent provider's id, or 'shell'. */
  agent: string;
  floor: string;
  /** The account that hired it (WorkerManager.ownerOf). None: the office's own. Only its owner's personal secrets reach it. */
  owner?: string;
}

/** The office right now: what a rule can name, and which of the workers have a process running and whose they are. */
export interface SecretScene extends SecretTargets {
  workers: (SecretTargets['workers'][number] & { running: boolean; owner?: string })[];
}

export interface GitLabIdentity {
  username: string;
  name: string;
  email: string;
}

/** Who a GitLab token signs in as, or why that can't be said. */
export type GitLabLookup = (host: string, token: string) => Promise<GitLabIdentity | string>;

export interface Stored {
  id: string;
  kind: SecretKind;
  name: string;
  note?: string;
  expiresAt?: number;
  rules: SecretRule[];
  version: number;
  enc: Sealed;
  hint: string;
  createdBy: string;
  createdAt: number;
  rotatedBy?: string;
  rotatedAt?: number;
  gitlab?: { host: string } & GitLabIdentity;
  boards?: true;
  /** A personal secret: the account it belongs to. Only that account sees it, and only its workers get it. */
  owner?: string;
}

/** What a worker was started with: each secret's id and the version of its value. */
export interface Delivery {
  name: string;
  floor: string;
  at: number;
  items: Record<string, number>;
}

/** A value no secret has any more (rotated or deleted) that a running worker still holds: kept to hide it on screens. */
export interface Retired {
  id: string;
  version: number;
  enc: Sealed;
}

export interface Saved {
  v: 1;
  secrets: Stored[];
  delivered: Record<string, Delivery>;
  retired: Retired[];
}

export const MAX_VALUE = 64 * 1024;
/** Office-wide secrets; each account's personal ones count against MAX_PERSONAL (secrets-owners.ts) instead. */
export const MAX_SECRETS = 200;
const MAX_RULES = 20;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
/** Variables a worker can't do without, or that would change what it runs: never a secret's name. */
const RESERVED = new Set(['PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'PWD', 'TERM', 'COLORTERM', 'IFS', 'ENV', 'BASH_ENV', 'NODE_OPTIONS', 'GIT_CONFIG_COUNT']);
const RESERVED_PREFIXES = ['AGENT_OFFICE_', 'LD_', 'DYLD_', 'GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_'];

/** Where each person's sign-ins are, and the credentials the agents read: a person's own secret can't point their workers at the office's. */
const SIGN_IN = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'CODEX_HOME']);

/** What's wrong with `name` as a secret's environment variable, if anything. `personal`: it's a person's own. */
export function badEnvName(name: string, personal = false): string | undefined {
  if (!ENV_NAME.test(name)) return 'Name it like an environment variable: letters, digits and _, not starting with a digit';
  if (RESERVED.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) return `${name} is one the office or the system sets itself`;
  if (personal && SIGN_IN.has(name)) return `${name} is where your sign-ins come from: change those in ☰ → Your sign-ins`;
  return undefined;
}

/** Asks a GitLab who a token signs in as. */
export const gitlabUser: GitLabLookup = async (host, token) => {
  try {
    const res = await fetch(`https://${host}/api/v4/user`, { headers: { 'PRIVATE-TOKEN': token }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (res.status === 401) return `${host} turned that token down`;
    if (res.status === 403) return `${host} won't say who that token is: it needs the api or read_user scope`;
    if (!res.ok) return `${host} answered ${res.status}`;
    const u = (await res.json()) as { id?: number; username?: string; name?: string; commit_email?: string; email?: string; public_email?: string };
    if (typeof u.username !== 'string' || !u.username) return `${host} didn't say who that token is`;
    const email = u.commit_email || u.email || u.public_email || `${u.id ?? 0}-${u.username}@users.noreply.${host.replace(/:\d+$/, '')}`;
    return { username: u.username, name: typeof u.name === 'string' && u.name ? u.name : u.username, email };
  } catch (err) {
    return `Couldn't reach ${host}: ${(err as Error).message}`;
  }
};

export const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function cleanRules(raw: unknown): SecretRule[] {
  const out: SecretRule[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(raw) ? raw.slice(0, MAX_RULES) : []) {
    if (!r || typeof r !== 'object') continue;
    const rule: SecretRule = {};
    const agent = clean((r as SecretRule).agent, 32);
    const floor = clean((r as SecretRule).floor, 64);
    const worker = clean((r as SecretRule).worker, 32);
    if (agent) rule.agent = agent;
    if (floor) rule.floor = floor;
    if (worker) rule.worker = worker;
    const key = `${agent}|${floor}|${worker}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rule);
  }
  return out;
}

const matches = (r: SecretRule, t: SecretTarget) => (!r.agent || r.agent === t.agent) && (!r.floor || r.floor === t.floor) && (!r.worker || r.worker === t.id);
/** How pointed a rule is: one worker beats a floor, a floor beats an agent, and more parts beat fewer. */
const weight = (r: SecretRule) => (r.worker ? 4 : 0) + (r.floor ? 2 : 0) + (r.agent ? 1 : 0);

/** Two secrets with the same slot would land in the same place in a worker: the more pointed grant wins. */
const slot = (s: Stored) => (s.kind === 'gitlab' ? `gitlab:${s.gitlab?.host ?? ''}` : `env:${s.name}`);

/**
 * The secrets a worker gets: of those granted to it, one per slot. A personal secret goes only to
 * its owner's workers, and there it beats an office-wide one in the same slot, so a person's own
 * token is what their workers use. Then the most pointed grant wins, then the newest value.
 */
export function grantedTo(all: Stored[], t: SecretTarget): Stored[] {
  const best = new Map<string, { s: Stored; rank: number[] }>();
  for (const s of all) {
    // Never another account's: this is the line between people's secrets.
    if (s.owner !== undefined && s.owner !== t.owner) continue;
    let w = -1;
    for (const r of s.rules) if (matches(r, t)) w = Math.max(w, weight(r));
    if (w < 0) continue;
    const rank = [s.owner ? 1 : 0, w, s.rotatedAt ?? s.createdAt];
    const k = slot(s);
    const had = best.get(k);
    if (!had || ahead(rank, had.rank)) best.set(k, { s, rank });
  }
  // Personal first, then the most pointed; otherwise in the order they were added.
  return [...best.values()].sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1]).map((b) => b.s);
}

const ahead = (a: number[], b: number[]) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

export function hintOf(kind: SecretKind, value: string): string {
  if (kind === 'file') return `${Buffer.byteLength(value).toLocaleString('en-US')} bytes`;
  return value.length >= 12 ? `…${value.slice(-4)}` : '';
}

export function label(s: Stored): string {
  return s.kind === 'gitlab' ? `the GitLab identity ${s.gitlab?.username ?? '?'}@${s.gitlab?.host ?? '?'}` : `${s.name}${s.kind === 'file' ? ' (file)' : ''}`;
}
