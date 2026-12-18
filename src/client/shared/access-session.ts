// Watching this browser's Cloudflare Access sign-in, for the 3D office and the 2D view alike (see
// src/server/http/routes/access-session.ts). When the session ends, Cloudflare answers everything
// with a redirect to its sign-in page, which the socket and fetch can only see as "offline": left
// alone, the page says "Reconnecting…" for ever. So this asks GET /api/access-session (never
// following a redirect) when the socket drops, when the tab comes back, now and then, and when the
// session is due to end, and puts up a banner:
//  - a few minutes before the session ends: when, with "Sign in again";
//  - once it has ended: that it has, with "Sign in again".
// "Sign in again" opens a small window on /access/signed-in: Cloudflare signs them in on the way,
// the page there tells this one, and the socket reconnects at once, with nothing reloaded. With
// popups blocked it reloads the page instead, which goes through Cloudflare's sign-in the same way.
import { h } from '../ui/dom';
import type { Net } from '../net';
import { bannerText, readAnswer, SIGNED_IN_MESSAGE, WARN_MS, type Seen } from '../../shared/access-session';
import './access-session.css';

/** How often to ask while all is well (a session can also be ended from Cloudflare's side). */
const CHECK_MS = 5 * 60_000;
/** How often to ask once it has ended, in case they signed in again in another tab. */
const EXPIRED_CHECK_MS = 30_000;

async function ask(): Promise<Seen> {
  try {
    const res = await fetch('/api/access-session', { cache: 'no-store', redirect: 'manual', credentials: 'same-origin' });
    let body: unknown;
    if (res.type !== 'opaqueredirect' && (res.headers.get('content-type') ?? '').includes('application/json')) body = await res.json().catch(() => undefined);
    return readAnswer(res.type, res.status, body);
  } catch {
    // Offline, or Cloudflare's answer was one the browser wouldn't hand over: no news.
    return { kind: 'unknown' };
  }
}

/** Starts watching; does nothing more once the office turns out not to be behind Access. */
export function watchAccessSession(net: Net) {
  let seen: Seen = { kind: 'unknown' };
  let timer: number | undefined;
  let tick: number | undefined;
  let off = false;

  const text = h('span.access-banner-text');
  const button = h('button.access-banner-signin', { type: 'button', onclick: () => signInAgain() }, 'Sign in again');
  const banner = h('div.access-banner.hidden', { role: 'status', 'aria-live': 'polite' }, '🔒 ', text, ' ', button);
  document.body.append(banner);

  const show = () => {
    const say = bannerText(seen, Date.now());
    banner.classList.toggle('hidden', !say);
    if (say) text.textContent = say;
    // The banner says why: "Reconnecting…" under it would only say less.
    document.documentElement.classList.toggle('access-expired', seen.kind === 'expired');
    // Counting down: say the minutes as they go.
    clearInterval(tick);
    tick = say && seen.kind === 'good' ? window.setInterval(show, 30_000) : undefined;
  };

  const check = async () => {
    if (off) return;
    const was: Seen['kind'] = seen.kind;
    const now = await ask();
    if (now.kind === 'unknown') return schedule(CHECK_MS);
    seen = now;
    if (now.kind === 'off') {
      off = true;
      clearTimeout(timer);
      clearInterval(tick);
      banner.remove();
      return;
    }
    show();
    // Signed in again (here or in another tab): don't sit out the socket's back-off.
    if (was === 'expired' && now.kind === 'good') net.retryNow();
    if (now.kind === 'expired') return schedule(EXPIRED_CHECK_MS);
    const left = now.expiresAt !== undefined ? now.expiresAt - Date.now() : Infinity;
    // Next: when the warning starts, when it runs out, or the usual wait, whichever is first.
    const until = left > WARN_MS ? left - WARN_MS : left > 0 ? left + 2000 : EXPIRED_CHECK_MS;
    schedule(Math.min(CHECK_MS, Math.max(1000, until)));
  };

  function schedule(ms: number) {
    clearTimeout(timer);
    timer = window.setTimeout(() => void check(), ms);
  }

  function signInAgain() {
    const w = window.open('/access/signed-in', 'agent-office-sign-in', 'popup,width=520,height=680');
    if (!w) location.reload();
  }

  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data === SIGNED_IN_MESSAGE) void check();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void check();
  });
  net.onStatus((up) => {
    // Once it has run out, the socket's every retry fails the same way: the 30-second asks will do.
    if (!up && seen.kind !== 'expired') void check();
  });
  void check();
}
