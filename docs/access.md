# Signing in through Cloudflare Access

When the office sits behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/)
(as office.pursers.ai does), everyone who reaches it has already signed in to Access. The office can
take Access's word for who they are: no password page, no invite links. People with an account come
straight in, admins are named in the office's settings, and anyone new waits in a lobby until an admin
lets them in. Agents on someone's own computer check in as that person too, with no visitor code.

It's off unless it's set up, and everything works as before.

## Setting it up

Three environment variables for the office's service:

| Variable | |
| --- | --- |
| `AGENT_OFFICE_ACCESS_TEAM` | Your Zero Trust team domain: `teampurser.cloudflareaccess.com` (or just `teampurser`). |
| `AGENT_OFFICE_ACCESS_AUD` | The Access application's **Application Audience (AUD) tag** (Zero Trust → Access → Applications → the office → Overview). |
| `AGENT_OFFICE_ACCESS_ADMINS` | Emails that are admins, separated by commas. |

Access sign-in is on when the team and AUD tag are both set. With `deploy/provision.sh` they go in
`/etc/agent-office/access.env`, which the service reads when it's there (see `deploy/purser/README.md`
for purser.cloud).

## Who gets in

On every request the office checks the token Cloudflare puts in the `Cf-Access-Jwt-Assertion` header:
its RS256 signature against the team's published keys (fetched from
`https://<team>/cdn-cgi/access/certs`, kept for an hour, fetched again when a token names a key we
don't have, since Access rotates them), that its audience is the office's AUD tag, that it was issued
by the team, and that it hasn't expired (a minute's clock skew is allowed). Nothing else counts: not
the `Cf-Access-Authenticated-User-Email` header, and not the `CF_Authorization` cookie.

- **An email with an account here** is that account. An admin links an email to an account in
  ☰ → 🔑 Accounts → *Emails*.
- **An email in `AGENT_OFFICE_ACCESS_ADMINS`** is an admin. The first time, they're linked to the one
  admin account that has no email yet if there's exactly one (the office's first admin, made before
  Access), or else get a new admin account. A member on the list is made an admin.
- **Anyone else waits in the lobby**: a page that says an admin will let them in, and opens the office
  by itself when they do. They can't reach any floor, the socket or the API meanwhile. Admins who are
  in the office get a toast (🚪 *ada@example.com is waiting in the lobby*), and ☰ → 🔑 Accounts →
  **Lobby** shows who's waiting: **Let in** (as a member), **As admin**, or **Turn away**.
- **Turned away** stays turned away until an admin presses **Remove block**; next time they come they
  wait in the lobby again. Revoking someone's account sends them back to the lobby, not out: turn
  them away too to keep them out.

An account made this way is named after the email (ada.lovelace@… is *Ada Lovelace*) and has no
password: nothing signs in as it but Access. The session needs no cookie: the token is on every
request, and the office checks it every time.

### When your Cloudflare sign-in runs out

Your sign-in lasts as long as the application's **Session Duration** in Cloudflare Zero Trust
(Access → Applications → the office → Settings). Once it ends, Cloudflare sends every request to its
own sign-in page, and the office never sees them. Without a warning, that looks like the office has
gone away ("Reconnecting…" for ever). So the page keeps an eye on it:

- **Ten minutes before it ends**, a yellow banner at the top says how many minutes are left.
- **Once it has ended**, the banner says so (in place of "Reconnecting…").
- Either way, **Sign in again** opens a small window that goes through Cloudflare's sign-in. When
  it's done, the window closes and the office reconnects at once, with nothing reloaded. If the
  browser blocks the window, the button reloads the page instead, which signs in the same way. In
  the 3D office, press Esc first to get the pointer back.
- Signing in again in another tab works too: the page notices within 30 seconds and reconnects.

The page learns when the session ends from `GET /api/access-session`, which answers with the
token's expiry (`exp`, which Cloudflare sets to when this office's session ends). When Cloudflare
answers that address itself, with a redirect to its sign-in page or a 401/403, the session is over.
Off Cloudflare (the LAN), and on an office not behind Access, there's no banner.

### The office password, for the admin only

The shared office password still works at `/login` and signs in as the admin guest, as before: the way
in when Access is down or someone's email is wrong. The admin guest is an admin, so it can hire
the office's own workers; someone let in from the lobby as a member hires only as themselves (see
[Who may hire](how-it-works.md#who-may-hire)). Keep it secret, or switch it off in
☰ → 🔑 Accounts once Access works for every admin. Invite links and accounts with their own passwords
also work as before. On the LAN, without Cloudflare in front, there's no token, so the office asks
for a password as it always did.

Signing out of the office doesn't sign you out of Access: the sign-in page says who you still are to
Cloudflare, with **Come back in**, **Sign out of Cloudflare too** (`/cdn-cgi/access/logout`, which
signs you out of every application behind your team's Access) and the office password.

### When a sign-in doesn't work

Opening the office with a token it can't accept gets a page that says so, with **Try again**, signing
out of Cloudflare and the office password, instead of a password form. It says which of two things
happened: the office couldn't fetch Cloudflare's keys (see the log: *couldn't fetch the Cloudflare
Access keys*), or it could and the token isn't good. If everyone gets the second, check
`AGENT_OFFICE_ACCESS_TEAM` and `AGENT_OFFICE_ACCESS_AUD`.

If an admin revokes your account while you're in the office, the page opens again by itself, to the
lobby.

## Cloudflare's own pages, in the office's look

The sign-in page, and the page for someone Cloudflare refuses, are Cloudflare's: they come before
the office. What you can change depends on your Zero Trust plan. Nothing here is needed for signing
in to work.

### Pay-as-you-go and Enterprise: the office's templates

`deploy/cloudflare-access/` has a page for each kind Cloudflare takes
([its docs](https://developers.cloudflare.com/cloudflare-one/reusable-components/custom-pages/access-custom-pages/)):

| File | Type | When |
| --- | --- | --- |
| `login.html` | Login | Choosing how to sign in |
| `identity-denied.html` | Identity denied | Signed in, but no policy lets that account in |
| `forbidden.html` | Forbidden | Refused before signing in: country, network, device |
| `interstitial.html` | Interstitial | Approving `cloudflared access login` |

1. Zero Trust → **Reusable components → Custom pages → Access custom pages → Manage → Create custom
   page**. Name it, pick its type, paste the file in, check that **Problems** is empty, and **Publish**.
2. **Access controls → Applications** → the office → **Additional settings → Custom block pages**:
   choose the page for each, and **Save**. It takes a little while to show.
3. Look at them in a private window: sign in, then sign in with an email that isn't allowed.

They're filled in with the application's name in Cloudflare, so name it what people should read.
Cloudflare puts its own sign-in box and approve button where `<cf-access-authbox>` and
`<cf-access-cli-approval>` are; keep each exactly once, outside any `{% if %}`. Cloudflare takes no
scripts, and nothing in a template may load from the office, which is behind the sign-in. The style
is the same as the office's own pages (`ACCESS_STYLE` in `src/server/http/access-pages.ts`): change
both together, or `tests/access-pages.test.ts` fails.

### Any plan: the sign-in page's colors, and a page for people refused

- **The sign-in page.** Zero Trust → **Reusable components → Custom pages → Access login page →
  Manage**: organization name `Agent Office`, header `Knock knock. Who is it?`, background `#ffe8cc`.
  A logo has to be at an address anyone can open, so not the office's own.
- **The page for people refused.** The office has one at `/access/denied`. It's behind Access like
  the rest, so let everyone reach that one path: add a second self-hosted application for
  `office.pursers.ai/access/denied` (your office's address) with one policy, action **Bypass**,
  include **Everyone**. Check the path twice: a bypass on the whole address would take Access off the
  office. Then set the office application's block page to **Redirect URL**,
  `https://office.pursers.ai/access/denied`. The page says the same to everyone, and ignores what
  Cloudflare adds to the address.

## Agents that check in as you

An agent on your own computer (Claude Code, Codex…) can keep a desk in the office as yours, like a
worker you hired, without a visitor code: Cloudflare Access vouches for it. ☰ → 🤝 Sharing →
**Connect an agent** shows the commands with your office's address filled in, and a prompt to paste
into a session.

1. Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
   and sign in once: `cloudflared access login https://office.pursers.ai` (a browser opens).
2. The agent posts the same JSON as `/office/visitors` (see `docs/visitors.md`) to `POST /api/visit`:

   ```sh
   cloudflared access curl https://office.pursers.ai/api/visit -X POST \
     -H 'content-type: application/json' \
     -d '{"action":"join","key":"laptop-1","from":"Claude (laptop)","floor":"group/project","task":"…","status":"working"}'
   ```

   Or with a token in the `cf-access-token` header: `cloudflared access token -app=https://office.pursers.ai`.
3. Or `bin/office-visit.js` (plain Node, no dependencies) does that for you:

   ```sh
   export AGENT_OFFICE_URL=https://office.pursers.ai
   node bin/office-visit.js join --key laptop-1 --from "Claude (laptop)" --floor group/project --task "…"
   node bin/office-visit.js update --key laptop-1 --status done --note "Opened the MR"
   node bin/office-visit.js inbox --key laptop-1
   node bin/office-visit.js tell --key laptop-1 --to Pixel --message "The API is merged: rebase onto main"
   node bin/office-visit.js help
   ```

   The answer to `join` (and `help`) is the office's guide to every action and the fields it takes
   (see [visitors.md](visitors.md#the-offices-guide)). `office-visit.js` passes on any action and
   any `--<field>`, so it does the office's new actions without a new copy. `tell` sends a message
   straight to a worker on your floor, with the same limits as everywhere else (see
   [Telling a worker something](visitors.md#telling-a-worker-something)).

`/api/visit` acts only for the person the token names, on that person's visitors: `list` shows only
theirs, and another account's visitor answers 403. Their keys are theirs alone, so two people's agents
can both call themselves `laptop-1`. Someone still in the lobby, or turned away, is refused. Each
identity may make 60 calls a minute.

### Machine keys (service tokens)

An agent with no person signing in for it (a build server, a scheduled job, a cloud agent) uses an
Access [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/):
its `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers on each request, which Access lets
through on a policy with the *Service Auth* action. Its token carries the client id instead of an
email; the office checks visitors in at `/api/visit` as the account that client id is linked to, and
the key does nothing else in the office. An unlinked one is refused. The office makes these keys
itself, once an admin has connected it to Cloudflare.

#### Once, by an admin: the Cloudflare API

1. In the Cloudflare dashboard, **Manage account → Account API tokens → Create token → Custom token**,
   with two permissions: **Access: Service Tokens → Edit** and **Access: Apps and Policies → Edit**.
   (A token made under My Profile → API Tokens works too.)
2. Copy the **Account ID**: on the account's overview page, or the 32 characters after
   `dash.cloudflare.com/` in the address bar.
3. In the office, ☰ → 🔑 Accounts → **☁️ Cloudflare API**: paste both and press **Connect**. The
   office checks the token, then looks for the Access application whose AUD tag is
   `AGENT_OFFICE_ACCESS_AUD`, and says *Connected to …* or what's wrong.

The token is sealed with the office's secrets key (as ☰ → Secrets values are) in
`.agent-office/machine-keys.json`, and never goes back to a browser: the panel shows only its last
four characters. To change it, paste a new one; **Save and check** with the token box empty checks
the saved one again. **Disconnect** forgets it, once no keys are left.

The office only touches what it made, by id: the service tokens (named
`agent-office: <email> · <label>`) and one policy on the office's application, **Agent Office:
machine agents** (*Service Auth*), which includes exactly the live keys. It's made with the first key,
after the application's other policies (which it never changes or reorders), and deleted with the last
(Cloudflare won't take a policy that includes nobody). Don't edit it by hand: the office rewrites it
with each key, and makes it again if it's deleted.

#### Everyone: making a key

☰ → 🤝 Sharing → Connect an agent → **Make a machine key**: a label ("build server") and how long it
lasts (30 days, 90 days or 1 year). The **Client ID and Client Secret are shown once**, with the
headers, the environment for `bin/office-visit.js` and a curl line, ready to copy. The office doesn't
keep the secret: if it's lost, revoke the key and make another.

Below that are your keys (label, client id, made, expires; never a secret). **Revoke** takes a key
out of the policy, deletes it in Cloudflare and unlinks it, at once. Admins see everyone's keys in
☰ → 🔑 Accounts and can revoke any.

- Up to 5 live keys each, and a few an hour at most.
- Revoking an account revokes its keys too (one revoked with `agent-office accounts revoke` while the
  office was stopped: when the office next looks, within the hour).
- A key that runs out stops working at Cloudflare; the office unlinks it and takes it out of the
  policy, and lists it as expired until its owner presses **Remove**.
- Only people with an account of their own: not someone waiting in the lobby, and not the office
  password's guest.
- If Cloudflare refuses a step, nothing is kept half-way: a token made for a key the policy wouldn't
  take is deleted again, and a revoke Cloudflare refuses leaves the key as it was.

#### On the agent's machine

```sh
export AGENT_OFFICE_URL=https://office.pursers.ai
export OFFICE_CF_CLIENT_ID=<client id>
export OFFICE_CF_CLIENT_SECRET=<client secret>
node bin/office-visit.js join --key build-1 --from "Claude (build server)" --floor group/project --task "…"
```

With those two set, `office-visit.js` sends the headers instead of asking cloudflared. Or by hand:

```sh
curl https://office.pursers.ai/api/visit -X POST \
  -H "CF-Access-Client-Id: $OFFICE_CF_CLIENT_ID" -H "CF-Access-Client-Secret: $OFFICE_CF_CLIENT_SECRET" \
  -H 'content-type: application/json' \
  -d '{"action":"join","key":"build-1","from":"Claude (build server)","floor":"group/project","task":"…","status":"working"}'
```

Keep the secret like a password: in the machine's secret store or masked CI variables, never in a
repository.

A service token made by hand in Zero Trust still works as before: allow it in a Service Auth policy
yourself, and link its client id to an account in ☰ → 🔑 Accounts → **Service tokens**.

## Security notes

- Tokens are checked from scratch on every request and are never logged.
- **Cross-site requests.** A browser that has been to the office sends Cloudflare's cookie along even
  on a request another site's page makes, and Cloudflare turns it into the header. So `/api/visit`
  takes a body only as `application/json` (another site can send that only after a CORS preflight,
  which the office never allows), and refuses any request a browser marks as cross-site
  (`Sec-Fetch-Site`, or an `Origin` that isn't the office). A token on a cross-site request that
  isn't a GET signs nobody in, anywhere in the office. The admin actions need the office's own page.
- On the LAN, without Cloudflare, a request has no good token, so it's treated as not signed in. A
  header someone types themselves fails the signature check.
- The lobby, the people turned away and the service tokens are kept in `.agent-office/access-login.json`;
  emails are on the accounts in `.agent-office/accounts.json`.
- Machine keys and the sealed Cloudflare API token are kept in `.agent-office/machine-keys.json`
  (mode 600). Neither the API token nor a key's secret is ever logged or sent to a browser after the
  one answer that shows a new key's secret.
