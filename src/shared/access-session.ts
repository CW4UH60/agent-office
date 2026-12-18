// What the office and the page say about someone's Cloudflare Access sign-in (see
// src/server/http/routes/access-session.ts and src/client/shared/access-session.ts).

/** GET /api/access-session: whether Access guards the office, and when this browser's session ends. */
export type AccessSessionState = { on: false } | { on: true; token: false } | { on: true; token: true; expiresAt: number };

/** What the window that signed in again says to the page that opened it. */
export const SIGNED_IN_MESSAGE = 'agent-office:access-signed-in';

/** How long before the session ends the banner starts saying so. */
export const WARN_MS = 10 * 60_000;

/** What an answer to GET /api/access-session says. */
export type Seen = { kind: 'off' } | { kind: 'good'; expiresAt?: number } | { kind: 'expired' } | { kind: 'unknown' };

/**
 * What one answer means. `type` and `status` are the response's; `body` its JSON, if it had any.
 * Only Cloudflare redirects or answers 401/403 on this path: the office answers it 200, always.
 */
export function readAnswer(type: string, status: number, body: unknown): Seen {
  if (type === 'opaqueredirect' || (status >= 300 && status < 400)) return { kind: 'expired' };
  if (status === 401 || status === 403) return { kind: 'expired' };
  const s = body as AccessSessionState | undefined;
  if (status !== 200 || !s || typeof s !== 'object' || typeof s.on !== 'boolean') return { kind: 'unknown' };
  if (!s.on || !s.token) return { kind: 'off' };
  return { kind: 'good', expiresAt: typeof s.expiresAt === 'number' ? s.expiresAt : undefined };
}

/** What the banner says, or undefined for no banner. */
export function bannerText(seen: Seen, now: number): string | undefined {
  if (seen.kind === 'expired') return 'Your Cloudflare sign-in has run out, so the office can’t reach you.';
  if (seen.kind !== 'good' || seen.expiresAt === undefined) return undefined;
  const left = seen.expiresAt - now;
  if (left > WARN_MS) return undefined;
  if (left <= 0) return 'Your Cloudflare sign-in has run out, so the office can’t reach you.';
  const min = Math.max(1, Math.round(left / 60_000));
  return `Your Cloudflare sign-in runs out in ${min} minute${min === 1 ? '' : 's'}.`;
}

