// Whether someone may use a worker: prompt it, type in its terminal, wake it, commit or open a pull
// request from its desk. A worker that runs as an account is that person's: it works on their
// sign-ins and holds their secrets, so nobody else uses it unless its owner said so, for that worker.
// The office's own workers (the shared password, visitors, building-wide hand-offs) are everyone's
// here; once the office has accounts, the server lets only admins use them (cantUse in
// server/office/access.ts).

import { EVERYONE, type Usage, type WorkerAccess, type WorkerGrant } from './protocol.js';

export type UseOf =
  | { ok: true; /** The leave they use it on, when it isn't their own. */ grant?: WorkerGrant }
  | { ok: false; why: 'theirs' | 'spent'; grant?: WorkerGrant };

/** `viewer` is an account's id; undefined on the shared password. Their own leave counts before everyone's. */
export function useOf(access: WorkerAccess | undefined, viewer: string | undefined): UseOf {
  if (!access || access.owner === viewer) return { ok: true };
  const grant = (viewer ? access.grants.find((g) => g.who === viewer) : undefined) ?? access.grants.find((g) => g.who === EVERYONE);
  if (!grant) return { ok: false, why: 'theirs' };
  if (grant.limit !== undefined && grant.used >= grant.limit) return { ok: false, why: 'spent', grant };
  return { ok: true, grant };
}

/** What a limit counts: tokens in, out and written to the cache. Cache reads, which repeat the same context every call, aren't. */
export const spentTokens = (u: Usage | undefined): number => (u ? u.input + u.output + u.cacheWrite : 0);

/** 1500 as "1.5k", 2000000 as "2M". */
export function tokenCount(n: number): string {
  const short = (v: number, unit: string) => `${Number(v.toFixed(v < 10 ? 1 : 0))}${unit}`;
  return n >= 1_000_000 ? short(n / 1_000_000, 'M') : n >= 1000 ? short(n / 1000, 'k') : String(Math.round(n));
}

/** Why `viewer` can't use `worker`, in words for them. */
export function refusal(worker: string, access: WorkerAccess, use: Extract<UseOf, { ok: false }>): string {
  if (use.why === 'spent') return `You've used the ${tokenCount(use.grant?.limit ?? 0)} tokens ${access.ownerName} lets you spend on ${worker}: ask them for more`;
  return `${worker} is ${access.ownerName}'s: ask them to share it with you (☰ → 🤝 Sharing)`;
}
