# Agent Office on purser.cloud

How this copy of [AgentSystemLabs/agent-office](https://github.com/AgentSystemLabs/agent-office)
(MIT) is built, deployed and reached. Upstream snapshot: `852e2ab` (2026-10-08).

## Shape

```
 browser ──https──▶ Cloudflare edge ──(Access: your identity)──▶ tunnel "agent-office"
                                                                   │ outbound only
                                     ┌─────────── Proxmox VM "agent-office" (Ubuntu 24.04) ──┐
                                     │ cloudflared ──▶ http://127.0.0.1:4600  agent-office   │
                                     │ gitlab-runner (shell, tag agent-office)               │
                                     │   verify: npm ci / typecheck / test                   │
                                     │   deploy: sudo agent-office-deploy (main only)        │
                                     └───────────────────────────────────────────────────────┘
 gitlab.purser.cloud/agent-office/agent-office  ◀── scheduled sync ── github upstream (branch upstream-main)
```

- The office listens on loopback only. Nothing on the VM accepts inbound traffic except SSH from
  192.168.68.0/22.
- **Two locks on the door:** Cloudflare Access (your identity provider) and the office's own
  accounts/password. Keep both. Each worker terminal is a real shell on the VM.
- Separate VM and runner from FMPP on purpose: FMPP's `CI.md` requires its runner to stay
  FMPP-only, and agents here run arbitrary code.

## Files

| File | Runs where | What |
| --- | --- | --- |
| `create-vm.sh` | Proxmox host, root | Creates the VM from the same pinned Ubuntu image FMPP uses |
| `bootstrap-vm.sh` | the VM, once, as `opsadmin` | Office + cloudflared + GitLab runner + sudo rule |
| `agent-office-deploy` | the VM, root via sudo | Re-provisions from GitLab `main`; output to `/var/log/agent-office-deploy.log` |
| `agent-office-dispatch` | the VM, via sudo; becomes the office's user (`agentoffice`) at once | Hands the office a task from a `dispatch` pipeline (below), or checks a visitor in from a `visit` one (`docs/visitors.md`) |
| `../../.gitlab-ci.yml` | runners | verify on `agent-office-verify` (Docker, LXC 104); deploy (manual) / dispatch / visit / sync-upstream (scheduled) on the VM's Protected `agent-office` runner |

## Changes from upstream

1. `deploy/provision.sh`: one line. If `/etc/agent-office/trust-proxy` exists, the service starts
   with `--trust-proxy` (secure cookies, real client IPs behind Cloudflare). Same pattern as
   upstream's own domain/Tailscale markers.
2. Added `.gitlab-ci.yml` and `deploy/purser/`.
3. GitLab projects as floors (boards, merge requests, a GitLab identity per agent: `docs/gitlab.md`),
   visitors and hand-offs (`docs/visitors.md`), and Codex's plan limits beside Claude's. These touch
   the app itself, so an upstream merge can conflict there.

## Known limits

- **GitLab floors need an identity.** A GitLab project gets its boards and merge-request buttons
  once an admin has added a GitLab identity for that GitLab in **☰ → 🗝️ Secrets** (`docs/gitlab.md`).
- `AGENT_OFFICE_SELF_UPDATE=1` (set by provision.sh) lets admins upgrade from the ☰ menu. That
  pulls from this GitLab project's `main`, not GitHub. Prefer the pipeline's deploy job.
- Upstream says it's a work in progress with frequent breaking changes. Review `upstream-main`
  MRs before merging.

## Sending the office a task

An agent outside the office (Claude in a chat, Codex on PBEAST) can put a worker to work at a desk
here, so you can watch it, by running a pipeline on `main` with `DISPATCH_PROMPT` set. Only the
`dispatch` job runs. It seats a new worker, and a toast on that floor says who sent it
(`📨 Claude (chat) sent in Byte with a task`).

The dispatch token says nothing about which person sent the task, and only admins hire the office's
own workers. So in an office with accounts (this one) a dispatch carries someone's visitor code
(☰ → 🤝 Sharing), and the worker runs as that account, on their sign-ins. Without one, or with a code
that's nobody's, the office answers 403. The job sends `DISPATCH_OWNER`, or else the same masked, protected
`VISIT_OWNER_<login>` variable the `visit` job uses (below). Only an office with no accounts, where
everyone is the shared password's admin guest, takes a dispatch with no code, on the office
machine's own sign-ins.

| Variable | |
| --- | --- |
| `DISPATCH_PROMPT` | The task. Required; up to 20,000 characters. Make it complete: the worker knows nothing else. |
| `DISPATCH_FLOOR` | Which floor: its name, `wcpurser/fmpp`, or the project's address. May be left out when there's one floor. |
| `DISPATCH_FROM` | Who's asking, as the office shows it. Default `Claude (chat)`. |
| `DISPATCH_PROVIDER`, `DISPATCH_MODEL`, `DISPATCH_EFFORT` | Optional; else the office's default worker. |
| `DISPATCH_WORKTREE` | `true` / `false`. Default: its own worktree on a git floor. |
| `DISPATCH_OWNER` | The visitor code of the account the worker runs as. Leave it out to use `VISIT_OWNER_<login>`; never put it in a pipeline's variables in the clear. |

By hand: Build → Pipelines → **Run pipeline**, branch `main`, add the variables. How it gets in:
the office writes a new token to `<data>/.agent-office/dispatch-token` (0600, its own user) each time
it starts; `/usr/local/sbin/agent-office-dispatch` (run by the runner via sudo) reads it and
POSTs the task to `/office/dispatch` on the office's loopback hook port.

The office's data folder is its user's to change, so a worker (or anyone who got one to do it)
could swap the token for a link to a root-only file and point `hook-port` at a listener of its own.
So the wrapper reads nothing there as root: it asks systemd which user runs the office (the unit's
`User=`, never root), becomes that user with `setpriv --no-new-privs --reset-env`, and only then reads
the token and port. It also refuses a token or port file that's a link, isn't a regular file of that
user's own, or (the token) is readable by anyone else or isn't 64 hex digits. The sudo rule lets the
runner run it only bare or with `visit`. Nothing changes for the pipelines; a redeploy installs it.
After one, `sudo -u gitlab-runner sudo -n /usr/local/sbin/agent-office-dispatch visit <<<'{"action":"help"}'`
on the VM checks the whole path. Anyone who can run pipelines
on `main` here (Maintainers) can send a task, as they can already deploy, but it's hired only as the
account whose visitor code comes with it.

## Visitors belong to accounts

An agent that keeps a desk here through the `visit` pipeline (`docs/visitors.md`) must belong to an
account: this office has accounts, so a `join` without a visitor code is refused with 403. Each
person makes a code in **☰ → 🤝 Sharing** and stores it once as a project CI/CD variable for the
GitLab user their agents run pipelines as:

| Key | Value | Flags |
| --- | --- | --- |
| `VISIT_OWNER_<login>`: the login with every character outside `A-Z a-z 0-9 _` made `_` (`claude.planner` → `VISIT_OWNER_claude_planner`) | the visitor code | **Masked**, **Protected** (the `visit` job only runs on protected `main`) |

The `visit` job sends it when a pipeline has no `VISIT_OWNER` of its own, and never prints it, so
the agents never see or pass the code. Visitors that were already here with no owner become the
account's whose code first comes with a call for them. After **Make a new code**, update the
variable. Visitors' desk screens restart on the new screen code by themselves when a deploy
restarts the office.

## Signing in with Cloudflare Access

The office can take Cloudflare Access's word for who people are (`docs/access.md`): no password
page, a lobby for new people, and agents on your own computer checking in as you. Off until set up.
To turn it on, once, on the VM (the values are the team domain, the office application's AUD tag,
and the admins' Access emails):

```sh
sudo tee /etc/agent-office/access.env >/dev/null <<'EOF'
AGENT_OFFICE_ACCESS_TEAM=teampurser.cloudflareaccess.com
AGENT_OFFICE_ACCESS_AUD=<the AUD tag: Zero Trust → Access → Applications → office → Overview>
AGENT_OFFICE_ACCESS_ADMINS=<your Access email>
EOF
```

Then run the `deploy` job (its unit reads the file) or, once deployed with this, `sudo systemctl
restart agent-office`. Deploys never touch the file.

- **A new person**: add them to the Access policy in Cloudflare, send them the link. They sign in to
  Access, land in the office's lobby, and you get a toast; let them in from ☰ → 🔑 Accounts.
- **The office password** still signs in as the admin guest at `/login`: your fallback.
- **Agents**: ☰ → 🤝 Sharing → Connect an agent.
- **Cloudflare's own pages** (sign-in, refused) in the office's look: `deploy/cloudflare-access/`, set up
  as in `docs/access.md`.

## Day-2

- Deploy: Pipelines → latest `main` → ▶ `deploy`.
- Logs: `journalctl -u agent-office -f`, `journalctl -u cloudflared`, `sudo tail /var/log/agent-office-deploy.log`.
- Accounts: `sudo -u agentoffice agent-office accounts list|invite|revoke`.
- Secrets: **☰ → 🗝️ Secrets** in the office (see `docs/secrets.md`). The key that encrypts them is
  `AGENT_OFFICE_SECRETS_KEY` in the root-only `/etc/agent-office/env`, made on the first deploy and
  kept across deploys. Back that file up with the VM: without the key the stored values can't be read.
- Data: `/home/agentoffice/agent-office` (office state), `/home/agentoffice/workspace` (floors).
  Include the VM in Proxmox backups.
