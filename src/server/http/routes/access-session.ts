// How long someone's Cloudflare Access sign-in has left, so the page can say when it's run out
// (src/client/shared/access-session.ts). Behind Access, Cloudflare decides who reaches the office at
// all: once a browser's Access session ends, Cloudflare answers every request itself with a redirect
// to its sign-in page, and the office never sees them. The page can't tell that from being offline
// unless it asks something that only the office answers, and that's GET /api/access-session:
//  - Answered by the office: the session is good, until `expiresAt` (the token's exp, which is when
//    Cloudflare's session for this office ends), so the page can warn before then.
//  - Answered by a redirect (or Cloudflare's own 401/403): the session is over. Sign in again.
// Both are public: they say nothing about anyone but the caller, and Cloudflare guards them like any
// other path. GET /access/signed-in is where the page's "Sign in again" window lands once Cloudflare
// has signed them in, and tells the page that opened it so the office reconnects without a reload.
import type { Route } from '../router.js';
import { signedInPage } from '../access-pages.js';
import { send } from '../util.js';
import { accessOf } from './cf-access.js';
import type { AccessSessionState } from '../../../shared/access-session.js';

const answer = (res: Parameters<typeof send>[0], state: AccessSessionState) => send(res, 200, state);

export const accessSessionRoutes = {
  state: {
    method: 'GET',
    path: '/api/access-session',
    auth: 'public',
    async handle(ctx, { req, res }) {
      const login = accessOf(ctx);
      if (!login) return answer(res, { on: false });
      const who = await login.identify(req);
      // No good token reached us: off Cloudflare (the LAN), so there's no Access session to watch.
      if (!who) return answer(res, { on: true, token: false });
      return answer(res, { on: true, token: true, expiresAt: who.expiresAt });
    },
  },
  signedIn: {
    method: 'GET',
    path: '/access/signed-in',
    auth: 'public',
    handle(_ctx, { res }) {
      signedInPage(res);
    },
  },
} satisfies Record<string, Route>;
