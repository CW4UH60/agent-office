# Keys

**Keys** are short-lived credentials the office makes for the workers that ask for them. An admin
keeps a *root credential* here once (a Cloudflare API token that can make other tokens, say) and
writes down who may have what from it. A worker that needs access asks, gets a key of its own with just
those permissions and an end time, and the office revokes it at the provider when it's done.

[Secrets](secrets.md) are for what a worker should always have. Keys are for what it should have for an
hour.

Only admins see or change any of this: an admin account, or anyone on the shared office password.

## How a key is given out

1. A worker asks: from which root credential, with which scopes, for how long, and why.
2. The office checks the **key policies**. Outside them the answer is no, at once. With no policy,
   nobody gets anything.
3. Inside them, the request is approved by itself or waits for the **key manager**, whichever the
   policy says. An admin can answer it too. A key manager can't answer its own request. The policies
   are checked again at this point, for the worker that *asked*, not the one that approves.
4. The office makes the key at the provider, and the worker that asked collects it, **once**. Nobody
   else can, the key manager included.
5. The key is revoked (a [static](#root-credentials) one can only be flagged) when the worker says it's done, when its time is up, when the worker leaves the
   office or its account is revoked, when an admin revokes it, or when its policy or root credential is
   deleted. A change to a policy revokes the keys it no longer allows.

The server does all of this. The key manager is an agent, and it only ever says yes or no: it never
sees a root credential or a key.

A key nobody collects within 15 minutes is revoked, and a request nobody answers within a day runs
out. A worker has at most 10 keys and requests at once.

## Root credentials

| Provider | What a worker gets | When it's over |
| --- | --- | --- |
| **cloudflare** | An API token of its own, in the one Cloudflare account the credential is for, with the scopes it asked for and an expiry Cloudflare keeps too. | Deleted at Cloudflare. |
| **static** | The stored value itself, for a password or a token with no API to make others. | Nothing can take it back. The credential is flagged as needing a new value. |

A root credential keeps its provider and account for good, since the policies go by them. For another
account, add another credential. Its value is write-only: it can be replaced, and only its last four
characters are shown.

Deleting one revokes every key made with it first, which takes the credential. If the provider
doesn't answer, it stays, marked as being deleted and giving out nothing, until they're all revoked.

### Setting up Cloudflare

1. In the Cloudflare dashboard, pick the account, then **Manage account → Account API tokens → Create
   token**. It takes a Super Administrator, or a member allowed to make API tokens.
2. Give it one permission, on the entire account: **Account API Tokens → Edit** (the API calls it
   *Account API Tokens Write*). That is what Cloudflare asks for to make
   tokens. If the scopes it offers in the office are missing one you need (not one marked *not given out*), Cloudflare doesn't let this
   token give that one out: check the role of whoever made it, and which permissions the token has.
   Consider limiting it to the office's IP address under **Client IP address filtering**.
3. Copy the **Account ID**: on the account's overview page, or the 32 characters after
   `dash.cloudflare.com/` in the address bar.
4. Add a root credential in the office with the provider **cloudflare**, the account ID and the token.
   The office checks that the token works and can list that account's permissions before it keeps it.
   That it can also *make* tokens only shows with the first key.

**Treat this token as the keys to the account**: it can make others with nearly any permission. Don't
use it anywhere else.

A scope is one of Cloudflare's [permission groups](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
by its API name, which says *Write* where the dashboard says *Edit*:

- `DNS Write` is every zone in the account. `Workers Scripts Write` is the account.
- `DNS Write@<zone id>` is that one zone.

Permissions for a single R2 bucket or a user's own settings can't be given out.

**Only some permissions are given out**: the ones that, going by Cloudflare's API schema, neither make nor show a
credential that lasts, say who may sign in, or send mail or logs somewhere else. A key with one of those could leave
something behind that goes on after it's revoked. The scope list shows the rest as *not given out*, and why. A policy with
one isn't saved, and one that's in a policy from before is left out of what workers may ask for until you take it out.

| Given out | |
| --- | --- |
| Zones | DNS, zone settings, caching, rules and redirects, load balancing, waiting rooms, purging the cache |
| Firewalls | WAF, rulesets, access rules, bots, DDoS |
| Workers and storage | Reading scripts and Pages, routes, KV, R2, D1, Queues, Vectorize, Workers AI, Browser Run |
| Looking only | Analytics, billing, email routing, observability, Page Shield's findings |

Not given out, among others:

| Permission | Why |
| --- | --- |
| *Account API Tokens* | It makes other tokens. |
| *Account Settings*, *SCIM Provisioning*, *SSO Connector*, *OAuth Client* | People, how they sign in, and clients with secrets. *Account Settings Read* shows Turnstile's and webhooks' secrets. |
| Everything under *Access:*, and *Zero Trust* | Who gets in, service tokens, and identity providers with their secrets. |
| *Cloudflare Tunnel*, *Cloudflare One Connectors*, *Magic WAN*, *Magic Transit* | A way into the network, with a token that doesn't run out or a key of its own. |
| *SSL and Certificates* | It makes client certificates. |
| *Workers Scripts Write* | A Worker it deploys keeps running after the key is revoked, and can use the secrets bound to it. |
| *Pages Write* | A deployment it makes keeps running after the key is revoked, and can use the secrets bound to it. |
| *Workers Tail Read* | It opens tail sessions, which stream a Worker's logs on after the key is revoked. |
| *Logs Read* | It opens [Instant Logs](https://developers.cloudflare.com/logs/instant-logs/) sessions, which stream for up to an hour after the key is revoked. |
| *Images*, *Stream*, *Realtime*, *MoQ*, *Turnstile*, *Secrets Store*, *AI Search*, *Workers CI* | They make keys or secrets for that product, or keep them. Reading *Images* and *Stream* shows some. |

The list is in `src/server/keys/cloudflare-groups.ts`, from Cloudflare's
[permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) and
[API schema](https://github.com/cloudflare/api-schemas) in December 2026. One that Cloudflare adds or renames isn't given
out until it's put there. For work that needs another one, make the token yourself.

**What is given out isn't harmless.** *DNS Write* can point a name somewhere else. *DNS Read* and *DNS Write* both list
the zones' DNSSEC keys, with the private one only encrypted under a key Cloudflare keeps (`kek`), so not usable as it comes.
*Workers R2 Storage Write* can be used to make
[temporary credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/) for a bucket. Have the key
manager approve keys like those, for one zone where you can.

## Key policies

A policy has:

- **Who**: rules like the ones for [Secrets](secrets.md#who-gets-it), naming any mix of the **account**
  that hired the worker (or the office's own workers), an **agent**, a **floor** and a **worker**. Every
  part a rule names has to match, and a worker that matches any of the rules is in. A rule has to name
  something: there's no rule for everybody.
- **The root credential** the keys come from, and so which provider account.
- **Scopes**: all a key may be given. A worker asks for the ones it needs. A scope for every zone also
  allows just one of them.
- **The longest** a key may last, from a minute to 30 days.
- **Approval**: by itself, or by the key manager.

One policy has to cover the whole request. Two policies that each allow half of it don't add up.

## For agents: asking for a key

Every worker has the `office-keys` command on its `PATH`. Claude Code, Codex and OpenCode workers also
have it as an MCP server, `office-keys`.

```bash
office-keys list                # what you may ask for: credentials, scopes, the longest, who approves
office-keys request --credential "Cloudflare production" --scope "DNS Write" --duration 30m \
  --reason "Point docs.example.com at the new host" -- ./update-dns.sh
```

Ask for the fewest scopes and the shortest time that do the job, and say what it's for: the key manager
decides on that.

With a command after `--`, it runs with the key in its environment, as `CLOUDFLARE_API_TOKEN` for a
Cloudflare key and `OFFICE_KEY` for any other, or the name `--env` gives. The key never shows up on a screen
or in a conversation, and the exit code is the command's. Without a command, `request` says the key is ready
and the line to use it with: `office-keys run <id> -- <command>`. Either way a key is handed over **once**, so
give it everything there is to do (`-- sh -c '…'`). It's **revoked as soon as the command ends**, or if it can't
be started. Telling `office-keys` to stop (Ctrl+C, `SIGINT`, `SIGTERM` or `SIGHUP`) stops the command and then
revokes the key. In a terminal, Ctrl+C reaches the command by itself, so a `SIGINT` sent to `office-keys` alone
there isn't passed on: send `SIGTERM`. `--keep` leaves the key working, for a command that leaves something
running in the background: then revoke it yourself. If `office-keys` is killed outright (`SIGKILL`), the key
lasts until its time is up or the worker leaves.

**When the answer to collecting is lost.** Each time `office-keys` collects a key it gives the try a random name,
and the office notes which try got the key. If the answer doesn't come back, comes back as a server error (5xx), or
comes back without a key in it, `office-keys` can't tell whether it has the key, so it asks the office to give back
the key *that try* got, and only that one:

- the try got the key, and nobody has it now: it's revoked, and the command says so;
- the try never reached the office: a key that's ready stays ready (run `office-keys run <id> -- …` again within
  15 minutes), and a request that's waiting goes on waiting;
- another command collected it already (a second `office-keys run` for the same id whose *already collected* was
  lost): that command's key is left alone.

When the office says no outright (a 4xx, such as *already collected* or *revoked*) nothing was handed over and nothing
is given back. What a failed answer holds is never repeated, since it may hold the key: only its HTTP status, or the
office's own words when it refused. A key is said to be revoked only when the office answers that it is, for that key.
If giving back doesn't get through, or the office's answer doesn't say, the command says that the key may have been
handed over and lost: look with `office-keys status <id>`, and if it says *active* and no command of yours has the key,
revoke it with `office-keys revoke <id>` and ask again. `collect_key` and `request_key` over MCP do the same with
`print: true`.

**This needs the office to be as new as the command.** `office-keys` is the office's own, but an office that was updated
on disk and not restarted runs the old server, which would take a give-back for *any* key of that id: another command's,
or one that's still ready. So after an answer it isn't sure of, `office-keys` gives back nothing unless the office says it
goes by attempts (`"attempts": true` on `GET /office/keys`), and otherwise says to check and revoke by hand as above. Restart
the office after updating it. A key that was handed over and whose command has ended is given back on any office, as
before: it was that command's.

**A static credential can't be revoked.** Giving one back ends the worker's turn with it in the office and flags
it for an admin, but the value works until someone changes it at its provider. The command says so.

`--print`, on `request` and `collect`, prints the key instead, alone on stdout, for when a command won't do. It
stays in the terminal's scrollback and in the agent's transcripts, which the command warns about. Over MCP it's
the same: `request_key` and `collect_key` answer with the `office-keys run` line, and with the value only for
`print: true`.

`request` waits 90 seconds for an answer (`--wait` changes that). When there's none by then it says the
request's id and exits with 3. `office-keys status <id>` says how it stands, and the office types the worker a
message, once it's at rest, when its key is ready, when the request is denied or the key can't be made, and when
someone else revokes it. A key that isn't collected within 15 minutes is revoked.

**The key manager** has three more: `office-keys pending`, `office-keys approve <id>` and
`office-keys deny <id> --reason "…"`. They answer only to a worker that an admin hired as the key manager,
on the Operations floor. It has to be hired from the office's page: one that another worker, the queue or a
dispatch seated doesn't count. Neither does one hired before the office kept note of that: send it home and
hire it again. The office types it a message when requests come in, once it's at rest and one for all that are
waiting. The message leaves out the reasons: agents wrote those, so it reads them in `pending`. With no key
manager, requests wait for an admin.

The command and the MCP server call `/office/keys` on the office's loopback hook port, with the worker's own
`AGENT_OFFICE_WORKER_ID` and `AGENT_OFFICE_HOOK_TOKEN`.

## What it protects, and what it doesn't

- Root credentials are encrypted on disk with a key made from the office's secrets key, as Secrets are (see
  [Secrets](secrets.md#what-it-protects-and-what-it-doesnt) for where that key comes from). The server
  opens one only to call its provider. It never goes to a browser, into the history or into any
  worker's environment.
- A key's value is never written to disk by the office. It keeps the provider's id for it, its last four
  characters, who has it, its scopes and its times.
- Root credentials, and keys while they last, are blanked out (`••••`) on workers' terminals, with
  the same limits as Secrets. **A restart of the office ends that for the keys handed out before it**:
  their values weren't kept, so the office no longer recognises them.
- **Workers are not walled off from each other.** They all run as the office's own user, so a worker
  that goes looking can read a key another one holds, or pass as it by reading its office token from its
  environment. The same goes for the key manager's token, and for the environment of a command run with
  `office-keys run`. **So the key manager's approval is a check against mistakes, not a wall**: a worker set on it
  can approve its own request. What really limits a key is its policy, the scopes and the longest it allows, so
  write each policy as if every request inside it were approved. For a static credential neither of them limits
  the value itself, so the only limit is who may ask for it.
- Workers can also read the office's data folder, so keep the secrets key out of it: set
  `AGENT_OFFICE_SECRETS_KEY`. Even then a process of the same user that sets out to read the office
  server's own can find the root credentials. What keys give you is that what's there to find is narrow, says whose it
  is, and soon stops working.
- What's in the office's files is signed, so a policy that's written into them isn't used. See
  [Signed policies](#signed-policies) for what that does and doesn't stop.
- A key made at a provider that ends it by itself (Cloudflare) lasts as long as it was asked for, at most. A
  worker can copy it anywhere in that time, so keep the longest short.
- If Cloudflare can't be reached to delete a key, the office keeps asking. The key shows as *revoking*
  until then, and it may still work. Its own expiry at Cloudflare ends it whatever happens.
- A **static** credential is as good as given away once it has been collected: it works after it's given back
  and after its time is up, until it's changed at its provider. Use it for what has no better way, and give it a new value when the office says so.

### Signed policies

**The data folder must not be writable by workers for the policies to be a real wall**, and it must not be
readable by them while the secrets key is in it. By default they can do both, since they run as the office's own
user. Until they run as another one, or in a sandbox that keeps them out of `<office>/.agent-office/`, take the
signatures for a lock that makes tampering hard and shows it, not one that makes it impossible.

The office signs `keys.json` each time it saves it, with a key made from its secrets key. Next to it,
`keys-generation.json` (signed too) says which save was the last and which file the office wrote it as: its device, inode
and change time to the nanosecond, taken from the file the office itself opened, which it writes under a random name and
never through a link. When the office starts it goes by `keys.json` only if it's that very file, untouched since: a copy
isn't, however soon it's put back. A `keys.json` that's a link, or anything but a plain file, isn't read at all, and the
office gives out nothing until it's fixed. From any other file, **nothing is used until an admin has confirmed it**, and
the office never signs one by itself:

- **Root credentials** show as *unconfirmed* and make no keys. Check the account and the last four characters, then
  **Confirm**. The office asks Cloudflare whether the token is one for that account. A *static* one that isn't sealed as
  that very credential can't be confirmed, since it could be a copy of one of your Secrets: give it its value again with
  **New value**.
- **Policies** show as *unconfirmed*, or as *tampered* when their signature is wrong, each one by its scopes' ids, with no
  note and no name for who made it: even one the office signed once may be one you've since narrowed or deleted. **Check and
  confirm** opens one with the scopes under Cloudflare's names for them. Confirm each one, or delete it.
- **Requests** that were waiting are denied, and **keys** that were out are revoked once their credential is confirmed.

**Keys that are out are revoked even when their records are gone.** Beside `keys.json` the office keeps `keys-open.json`
(signed), with what it takes to revoke each key that's out: the token's id and the root credential it was made with. A key
listed there that no trusted record holds any more is revoked at the next sweep, before any admin confirms anything, and the
history says so. It's only ever used to revoke. If `keys.json` is deleted while that file, the counter or the history shows
there were keys, the office says so in the history and at the top of ☰ → Keys until an admin adds or confirms a credential;
it never starts fresh without a word.

At each start, and when a credential is confirmed, the office also asks Cloudflare which of the tokens there it made itself
(their names have a mark only this office can make) and revokes those it has no record of being out. So deleting a key's
record, or marking it as over, doesn't keep the key going. This doesn't reach keys made before the office put that mark in
their names, or *static* credentials.

**You have to confirm everything once:**

- **After updating** an office that had keys already, from before there were signatures or from when only each policy had
  one. No worker gets a key until then. Check that each policy is one of yours.
- **After restoring a backup** of the data folder or moving it to another disk, and after anything that changes the owner or
  the mode of `keys.json` or makes a hard link to it, as some backup tools do: to the office that's a file put there by someone else.
- **After a change of secrets key**, or a move from `secrets.key` to `AGENT_OFFICE_SECRETS_KEY`. Revoke the keys that are out
  first: the new key's mark isn't the one in their names.
- **After a crash** right between the two files being saved, which is rare.

Going back to a version of the office from before the signatures means pasting each root credential again.

It **doesn't stop**:

- **A worker that can read the secrets key**, which can sign whatever it likes. Without `AGENT_OFFICE_SECRETS_KEY` the key is
  `secrets.key`, in the same folder, and the signatures are worth very little. With it, a process of the same user can still go
  looking in the server's own environment and memory.
- **Breaking things**: a worker that writes in the files can make the office ask you to confirm everything again, or
  delete `keys-open.json` and `keys.json` together, so that keys out at the time run until they expire. The office still
  says the file is gone.
- **Changes to the history**, which isn't signed, or to credentials' labels in a file you then confirm: go by the account.
- **The whole data folder put back.** Renaming a folder doesn't change when the files in it changed, so a worker that moves
  `<office>/.agent-office/` aside, leaves a copy in its place for the office to go on saving in, and moves the old one back
  before a restart, has the office go by the older `keys.json`. Only something the workers can't write to could stop that.
- **Someone with root**, or on a disk where a file's change time can be set. On Windows any program can set it, so there
  the office can't tell an older `keys.json` from its own.

## Where it lives

In the office's data folder (`<office>/.agent-office/`), readable by the office's user only:

- `keys.json`: the sealed root credentials, the policies, the requests and keys there are now, and the
  last few hundred that are over. If it can't be read, the office gives out nothing and doesn't write
  over it.
- `keys-generation.json`: which save of `keys.json` was the last ([why](#signed-policies)).
- `keys-open.json`: what it takes to revoke each key that's out, even if `keys.json` loses its record of it
  ([why](#signed-policies)).
- `keys-audit.jsonl`: the history, a line for each thing that happened (asked, refused, approved, made,
  collected, revoked, and every change to a credential or policy). It has no values in it. Each line says whose doing it
  was, and each kind is kept on its own, so that no worker can push out the rest: everything an admin did (to policies,
  credentials and keys alike), and of the rest the latest 500 lines that say something is wrong (tampering found at a
  start, a key revoked that the office had no record of, a provider that won't revoke), 1,000 of the key manager's
  answers, 1,000 of a policy's own approvals, 1,000 of what the office did by itself, 1,000 of what workers did, 250
  refused requests, and 1,000 lines from before lines said whose doing they were. It cuts the file down once there are
  1,000 lines too many.

## Using the Keys window

**☰ → 🗝️ Keys** opens it, for admins. Others don't have it in their menu. It has no key of its own.
From top to bottom:

- **Waiting for an answer**: who is asking (with their floor, agent and account), for what, for how
  long and why. **Approve** has the office make the key for that worker. **Deny…** lets you say why, and
  the worker reads it. The reason is the worker's own words, so check them against the scopes.
- **Active keys**: who has each one, its last four characters, its scopes and the time it has left.
  **Revoke** ends it. One that's *being revoked* stays here until the provider confirms.
- **Past keys and requests**: the ones that are over, and how they ended. Click it to open it.
- **Root credentials**: **+ Add a credential** takes a label, a provider, an account and a value. The
  office can take some seconds to check the value with the provider. **New value** replaces the value,
  **Confirm** shows when the keys file [isn't the one the office saved](#signed-policies), and **Edit** changes the label. **Delete** revokes every key made with it and deletes its policies.
- **Who may have keys from it**, under each credential: its policies, with **+ Add a policy**. Each line
  under *Who may have keys* has to name an account, an agent, a floor or a worker, and a worker that
  fits any of the lines is in. Tick the scopes in the list (the box above it filters). One marked *not given out* can't be
  [ticked](#setting-up-cloudflare). One that says
  *zones* covers every zone, unless you type a zone's id beside it. **+ zone** adds the same scope for
  another zone. A new policy has the key manager approve each key unless you pick *Automatic*. One marked
  *unconfirmed* or *tampered* gives nothing until you've [checked and confirmed it](#signed-policies).
- **History**: who did what.

**✕** or Esc closes the window and puts you back in the office.
