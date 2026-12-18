// What the Keys window says, as plain functions: durations, countdowns, who a policy is for, scopes.
import { KEY_MAX_MS, KEY_MIN_MS, KEY_OFFICE_ACCOUNT, type KeyAudit, type KeyAuditEvent, type KeyRequestInfo, type KeyScope, type KeyStatus, type KeyTargets, type KeyWho } from '../../../shared/protocol';
import { ruleText } from '../secrets';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type DurationUnit = 'minutes' | 'hours' | 'days';
export const UNIT_MS: Record<DurationUnit, number> = { minutes: MINUTE, hours: HOUR, days: DAY };

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** How long a key is for, in words: "8 hours", "1 day 12 hours". */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / SECOND));
  const parts: [number, string][] = [
    [Math.floor(s / 86400), 'day'],
    [Math.floor((s % 86400) / 3600), 'hour'],
    [Math.floor((s % 3600) / 60), 'minute'],
    [s % 60, 'second'],
  ];
  return parts.filter(([n]) => n).map(([n, noun]) => count(n, noun)).join(' ') || '0 seconds';
}

/** What's left until a key runs out, down to the second once it's under an hour. */
export function countdown(ms: number): string {
  if (ms <= 0) return 'time’s up';
  const s = Math.ceil(ms / SECOND);
  const two = (n: number) => String(n).padStart(2, '0');
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${two(Math.floor((s % 86400) / 3600))}h left`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m left`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${two(s % 60)}s left`;
  return `${s}s left`;
}

/** A duration as the form's number and unit: the biggest unit it's a whole number of. */
export function splitDuration(ms: number): { n: number; unit: DurationUnit } {
  for (const unit of ['days', 'hours'] as const) if (ms >= UNIT_MS[unit] && ms % UNIT_MS[unit] === 0) return { n: ms / UNIT_MS[unit], unit };
  return { n: Math.round((ms / MINUTE) * 100) / 100, unit: 'minutes' };
}

/** Why a policy can't have this as its longest, if it can't. */
export function durationProblem(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return 'Say the longest a key may last';
  if (ms < KEY_MIN_MS) return `A key lasts at least ${durationText(KEY_MIN_MS)}`;
  if (ms > KEY_MAX_MS) return `A key lasts at most ${durationText(KEY_MAX_MS)}`;
  return undefined;
}

/** Whether any part of it is set: the office takes none without. */
export const namesSomeone = (w: KeyWho) => !!(w.account || w.agent || w.floor || w.worker);

/** Who one part of a policy is for, in words. */
export function whoText(w: KeyWho, t: KeyTargets): string {
  if (!namesSomeone(w)) return 'nobody yet: pick at least one';
  const { account, ...rule } = w;
  if (!account) return ruleText(rule, t);
  const own = account === KEY_OFFICE_ACCOUNT;
  const name = t.accounts.find((a) => a.id === account)?.name ?? 'an account that’s gone';
  if (!namesSomeone(rule)) return own ? 'every worker of the office’s own' : `every worker ${name} hired`;
  return `${ruleText(rule, t)}, if ${own ? 'it’s the office’s own' : `${name} hired it`}`;
}

/** A scope's id as the permission group and the one zone it's on, if it's on just one. */
export function splitScope(id: string): { group: string; zone: string } {
  const at = id.indexOf('@');
  return at < 0 ? { group: id, zone: '' } : { group: id.slice(0, at), zone: id.slice(at + 1) };
}

export const joinScope = (group: string, zone: string) => (zone ? `${group}@${zone}` : group);

/** A scope's name without its zone, which the office puts at the end ("DNS Write@<zone id>"). */
export function groupName(s: KeyScope): string {
  const { zone } = splitScope(s.id);
  return zone && s.name.endsWith(`@${zone}`) ? s.name.slice(0, -zone.length - 1) : s.name;
}

/** A scope in words, always with its zone when it has one: it's what an admin goes by to approve it. */
export function scopeText(s: KeyScope): string {
  const { zone } = splitScope(s.id);
  return zone ? `${groupName(s)} · zone ${zone}` : s.name;
}

/** What's wrong with a zone id as typed, if anything. Cloudflare's are 32 hex digits. */
export const zoneProblem = (zone: string) => (!zone || /^[0-9a-f]{32}$/.test(zone) ? undefined : 'A zone id is 32 letters and digits (0-9, a-f): it’s on the zone’s overview page at Cloudflare');

/** A request's or key's status as a tag. */
export const STATUS: Record<KeyStatus, { text: string; tone: '' | 'good' | 'warn' | 'bad' | 'off' }> = {
  pending: { text: 'waiting for an answer', tone: 'warn' },
  minting: { text: 'being made', tone: '' },
  ready: { text: 'ready to collect', tone: '' },
  active: { text: 'in use', tone: 'good' },
  revoking: { text: 'being revoked', tone: 'warn' },
  denied: { text: 'denied', tone: 'off' },
  cancelled: { text: 'cancelled', tone: 'off' },
  failed: { text: 'failed', tone: 'bad' },
  revoked: { text: 'revoked', tone: 'off' },
  expired: { text: 'expired', tone: 'off' },
};

/** What was done, for a line of the history: the office's own words for it only say to what. */
const DID: Record<KeyAuditEvent, string> = {
  'credential.added': 'added a credential:',
  'credential.changed': 'renamed a credential:',
  'credential.rotated': 'saved',
  'credential.deleted': 'deleted a credential:',
  'policy.added': 'added a policy:',
  'policy.changed': 'changed a policy:',
  'policy.deleted': 'deleted a policy:',
  'policy.signed': 'signed',
  'policy.confirmed': 'confirmed a policy:',
  'credential.confirmed': 'confirmed a credential:',
  'policy.tampered': 'found tampering:',
  'policy.unconfirmed': 'stopped giving out keys:',
  'key.tampered': 'ended keys:',
  'key.stray-revoked': 'revoked',
  'key.requested': 'asked for',
  'key.refused': 'was turned down, no policy covering it:',
  'key.approved': 'approved',
  'key.denied': 'denied',
  'key.cancelled': 'cancelled',
  'key.minted': 'made a key',
  'key.failed': 'couldn’t make a key:',
  'key.collected': 'collected a key:',
  'key.revoked': 'revoked',
  'key.expired': 'ended, out of time:',
  'key.revoke-failed': 'couldn’t revoke, yet:',
};
export const auditText = (a: KeyAudit) => `${DID[a.event] ?? a.event} ${a.what}`;

/** Where whoever asked sits, what they run on and who hired them. */
export function holderText(w: KeyRequestInfo['worker'], t: KeyTargets): string {
  const floor = t.floors.find((f) => f.id === w.floor)?.name ?? w.floor;
  const agent = t.agents.find((a) => a.id === w.agent)?.label ?? w.agent;
  const own = !w.account || w.account === KEY_OFFICE_ACCOUNT;
  const account = own ? 'the office’s own' : `hired by ${t.accounts.find((a) => a.id === w.account)?.name ?? w.account}`;
  return [floor, agent, account].filter(Boolean).join(' · ');
}
