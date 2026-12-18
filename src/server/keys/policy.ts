// Who may have which keys: the whole decision, with nothing else in it. No policy, no key; a rule that
// names nothing matches nobody; and one policy has to cover all of a request, never two between them.
import { KEY_MAX_MS, KEY_MIN_MS, KEY_OFFICE_ACCOUNT, type KeyPolicyInfo, type KeyScope, type KeyWho } from '../../shared/protocol.js';
import type { KeyWorker } from './types.js';

const PARTS = ['account', 'agent', 'floor', 'worker'] as const;
export const MAX_WHO = 20;
export const MAX_SCOPES = 50;

/** Whether a rule is for this worker: every part it names matches, and it names at least one. */
export function whoMatches(r: KeyWho, w: KeyWorker): boolean {
  if (!PARTS.some((p) => r[p] !== undefined)) return false;
  return (
    (r.account === undefined || r.account === (w.owner ?? KEY_OFFICE_ACCOUNT)) &&
    (r.agent === undefined || r.agent === w.agent) &&
    (r.floor === undefined || r.floor === w.floor) &&
    (r.worker === undefined || r.worker === w.id)
  );
}

/** An admin's rules, checked; or what's wrong. Anything not understood is refused: dropping it would widen the rule. */
export function readWho(raw: unknown): KeyWho[] | string {
  if (!Array.isArray(raw)) return 'Say who it’s for';
  if (raw.length > MAX_WHO) return `A policy has at most ${MAX_WHO} rules`;
  const out: KeyWho[] = [];
  for (const r of raw as unknown[]) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return 'That rule can’t be read';
    const rule: KeyWho = {};
    for (const [k, v] of Object.entries(r)) {
      const part = PARTS.find((p) => p === k);
      if (!part) return `A rule has no “${k.slice(0, 40)}”`;
      if (v === undefined || v === '') continue;
      if (typeof v !== 'string' || v.length > 64) return `That rule’s ${part} can’t be read`;
      rule[part] = v;
    }
    if (!Object.keys(rule).length) return 'A rule has to name an account, an agent, a floor or a worker';
    if (!out.some((o) => PARTS.every((p) => o[p] === rule[p]))) out.push(rule);
  }
  return out;
}

/** A scope's id or name, and the one zone it's narrowed to, if it is. */
export function splitScope(text: string): { base: string; zone?: string } {
  const m = /^(.*)@([0-9a-f]{32})$/is.exec(text);
  return m ? { base: m[1].trim(), zone: m[2].toLowerCase() } : { base: text.trim() };
}

/** What one asked-for scope (an id or a name) is among the allowed ones; empty when it isn't in them. */
function resolve(asked: string, allowed: KeyScope[]): KeyScope[] {
  const q = splitScope(asked);
  const base = q.base.toLowerCase();
  return allowed.flatMap((a) => {
    const id = splitScope(a.id);
    const name = splitScope(a.name).base;
    if (base !== id.base.toLowerCase() && base !== name.toLowerCase()) return [];
    // One zone out of all of them is fine; all of them, or another, when only one is allowed, isn't.
    if (id.zone !== undefined && id.zone !== q.zone) return [];
    const at = q.zone ? `@${q.zone}` : '';
    return [{ id: id.base + at, name: name + at }];
  });
}

export interface Wanted {
  credentialId: string;
  scopes: string[];
  durationMs: number;
}

/** The scopes `p` gives `w` for all of what's `wanted`, or why it doesn't. */
export function covered(p: KeyPolicyInfo, w: KeyWorker, wanted: Wanted): KeyScope[] | string {
  if (p.credentialId !== wanted.credentialId || !p.who.some((r) => whoMatches(r, w))) return 'No key policy lets you have a key from there';
  const { durationMs } = wanted;
  if (!Number.isInteger(durationMs) || durationMs < KEY_MIN_MS || durationMs > KEY_MAX_MS) return `Ask for between ${span(KEY_MIN_MS)} and ${span(KEY_MAX_MS)}`;
  if (durationMs > p.maxMs) return `The longest a key from there may last for you is ${span(p.maxMs)}`;
  if (!wanted.scopes.length) return 'Say which scopes the key needs';
  const out = new Map<string, KeyScope>();
  for (const asked of wanted.scopes) {
    const got = resolve(asked, p.scopes);
    if (!got.length) return `“${asked.slice(0, 120)}” isn’t among the scopes you may have: ${p.scopes.map((s) => s.name).join(', ') || 'none'}`;
    for (const s of got) out.set(s.id, s);
  }
  return [...out.values()];
}

/** The policy a request goes by, one that approves by itself before one that needs the key manager; or why there's none. */
export function decide(policies: KeyPolicyInfo[], w: KeyWorker, wanted: Wanted): { policy: KeyPolicyInfo; scopes: KeyScope[] } | string {
  let best: { policy: KeyPolicyInfo; scopes: KeyScope[] } | undefined;
  let why = 'No key policy lets you have a key from there';
  for (const policy of policies) {
    const scopes = covered(policy, w, wanted);
    // The reason that says the most: one from a policy that is for this worker.
    if (typeof scopes === 'string') {
      if (policy.credentialId === wanted.credentialId && policy.who.some((r) => whoMatches(r, w))) why = scopes;
    } else if (!best || (best.policy.approval !== 'auto' && policy.approval === 'auto')) best = { policy, scopes };
  }
  return best ?? why;
}

/** A duration in words: 45 minutes, 8 hours, 30 days. */
export function span(ms: number): string {
  const [n, unit] = ms % 86_400_000 === 0 ? [ms / 86_400_000, 'day'] : ms % 3_600_000 === 0 ? [ms / 3_600_000, 'hour'] : [Math.round(ms / 6_000) / 10, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
