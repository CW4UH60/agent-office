// The pages people meet on their way in through Cloudflare Access (see docs/access.md): the lobby,
// turned away, a sign-in the office couldn't check, and the one Cloudflare can send people it
// refused to. Each is whole in itself, with no stylesheet, font or script to load: what it would
// load may be behind the very sign-in that went wrong.
//
// The look is login.css's card. The templates Cloudflare hosts (deploy/cloudflare-access/) carry the
// same ACCESS_STYLE; tests/access-pages.test.ts checks they still match.
import type http from 'node:http';
import { SIGNED_IN_MESSAGE } from '../../shared/access-session.js';

/** Plain colors rather than variables, and no "}}", which the Liquid in Cloudflare's templates could trip on. */
export const ACCESS_STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;color:#2b2d42;background:radial-gradient(circle at 20% 20%,#ffd6a5 0,transparent 40%),radial-gradient(circle at 80% 70%,#caffbf 0,transparent 45%),#ffe8cc;font:16px/1.5 Nunito,ui-rounded,'SF Pro Rounded',system-ui,sans-serif}
main{width:100%;max-width:420px;min-width:0;padding:28px;text-align:center;background:#fffaf3;border:3px solid #2b2d42;border-radius:22px;box-shadow:0 8px 0 #2b2d42}
h1{margin:8px 0;font-size:26px;line-height:1.2}
p{margin:0 0 14px;overflow-wrap:anywhere}
a{color:#2b2d42;font-weight:800}
a:focus-visible{outline:3px solid #2b2d42;outline-offset:3px}
.btn{display:block;margin:20px 0 18px;padding:12px;font-weight:800;text-decoration:none;background:#ff8a5b;border:3px solid #2b2d42;border-radius:12px;box-shadow:0 4px 0 #2b2d42}
.btn:active{transform:translateY(3px);box-shadow:0 1px 0 #2b2d42}
.note{padding:10px 12px;font-size:14px;text-align:left;background:#fff3c4;border:3px solid #2b2d42;border-radius:12px}
.small{margin:0;font-size:14px;color:#6b6157}
.small + .small{margin-top:8px}
`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The office's little desk, its screen lit for how it's going. */
const logo = (screen: string) =>
  `<svg viewBox="0 0 64 64" width="72" height="72" aria-hidden="true"><rect x="6" y="30" width="52" height="8" rx="3" fill="#e0a96d"/><rect x="18" y="14" width="28" height="18" rx="3" fill="#2b2d42"/><rect x="21" y="17" width="22" height="12" rx="1" fill="${screen}"/><circle cx="32" cy="50" r="9" fill="#ff8a5b"/><circle cx="29" cy="48" r="1.8" fill="#222"/><circle cx="35" cy="48" r="1.8" fill="#222"/></svg>`;
const WAIT = '#ffd166';
const NO = '#ef476f';
const YES = '#7cf29a';

function page(res: http.ServerResponse, status: number, screen: string, title: string, body: string, script = '') {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Office · ${esc(title)}</title><link rel="icon" href="/favicon.svg"><style>${ACCESS_STYLE}</style></head><body><main>${logo(screen)}<h1>${esc(title)}</h1>${body}</main>${script ? `<script>${script}</script>` : ''}</body></html>`,
  );
}

/** Signs out of Cloudflare Access, then back to the office's front door, which asks who you are again. */
function logoutUrl(host: string | undefined): string {
  const back = host && /^[\w.-]+(:\d+)?$/.test(host) ? `?returnTo=${encodeURIComponent(`https://${host}/`)}` : '';
  return `/cdn-cgi/access/logout${back}`;
}
const otherAccount = (host: string | undefined) => `<a href="${esc(logoutUrl(host))}">Use a different account</a>`;

/** Where a page's links go: the host the office is reached on, and the 2D view if that's where they were headed. */
export interface Way {
  host?: string;
  lite?: boolean;
}
const passwordUrl = (way: Way) => `/login?password=1${way.lite ? '&amp;next=/lite' : ''}`;

// Asks every few seconds whether they've been let in. Any other news (let in, turned away, or their
// Cloudflare sign-in ran out, which answers with a redirect) is for the page they get next to say.
const POLL = `(()=>{const say=document.getElementById('say'),first=say.textContent;
const set=(t)=>{if(say.textContent!==t)say.textContent=t};
const ask=async()=>{try{const r=await fetch('/api/lobby',{cache:'no-store',redirect:'manual'});
if(r.type==='opaqueredirect'||r.status===401)return location.reload();
const s=await r.json();
if(s.in){set('You’re in! Opening the office…');return location.reload()}
if(s.lobby==='refused')return location.reload();
set(first)}catch{set('Can’t reach the office right now. Still trying…')}
setTimeout(ask,5000)};
setTimeout(ask,5000)})()`;

/** Signed in to Cloudflare, waiting for an admin of the office to let them in. */
export function lobbyPage(res: http.ServerResponse, email: string, way: Way) {
  page(
    res,
    200,
    WAIT,
    'You’re in the lobby',
    `<p>You’re signed in as <b>${esc(email)}</b>. An admin has to let you in the first time.</p>
<p class="note" id="say" role="status">Waiting for an admin. Keep this page open: the office opens by itself.</p>
<noscript><p>Reload this page to see whether you’ve been let in.</p></noscript>
<p class="small">Not you? ${otherAccount(way.host)}</p><p class="small"><a href="${passwordUrl(way)}">Sign in with an office password</a></p>`,
    POLL,
  );
}

/** An admin of the office turned this email away. */
export function turnedAwayPage(res: http.ServerResponse, email: string, way: Way) {
  page(
    res,
    403,
    NO,
    'Sorry, not today',
    `<p>An admin of this office turned <b>${esc(email)}</b> away.</p><p>If that’s a mistake, ask them to remove the block, then open the office again.</p>
<a class="btn" href="${esc(logoutUrl(way.host))}">Use a different account</a>`,
  );
}

/**
 * Cloudflare sent a token, but the office couldn't take it. `unchecked`: the office has no keys from
 * Cloudflare to check any token with, so nothing is wrong with theirs. Otherwise why isn't said.
 */
export function signInFailedPage(res: http.ServerResponse, unchecked: boolean, way: Way) {
  page(
    res,
    unchecked ? 503 : 401,
    NO,
    'That sign-in didn’t work',
    `${
      unchecked
        ? '<p>The office can’t reach Cloudflare to check who you are. Nothing is wrong with your account: try again in a minute.</p>'
        : '<p>Cloudflare let you through, but the office couldn’t confirm who you are. Your sign-in may have run out.</p><p>If it keeps happening, tell an admin of the office.</p>'
    }
<a class="btn" href="${way.lite ? '/lite' : '/'}">Try again</a>
<p class="small"><a href="${esc(logoutUrl(way.host))}">Sign out of Cloudflare and start over</a></p><p class="small"><a href="${passwordUrl(way)}">Sign in with an office password</a></p>`,
  );
}

/** Cloudflare itself refused them, and its block page is set to send them here (docs/access.md). */
export function deniedPage(res: http.ServerResponse, way: Way) {
  page(
    res,
    403,
    NO,
    'You’re not on the list',
    `<p>Cloudflare Access didn’t let you in to this office with that account.</p><p>Signed in with the wrong email? Try another. Otherwise ask whoever runs the office to add yours.</p>
<a class="btn" href="${esc(logoutUrl(way.host))}">Use a different account</a>`,
  );
}

/** Where the "Sign in again" window lands (client/shared/access-session.ts): tells the page that opened it, and closes. */
export function signedInPage(res: http.ServerResponse) {
  page(
    res,
    200,
    YES,
    'You’re signed in again',
    '<p>You can close this window.</p>',
    `if(window.opener){try{window.opener.postMessage(${JSON.stringify(SIGNED_IN_MESSAGE)},location.origin)}catch(e){}window.close()}else{location.replace('/')}`,
  );
}
