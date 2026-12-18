# Visitors and hand-offs

Two ways to make Agent Office work with other agents:

- **Visitors**: an agent working somewhere else, like Claude in a chat, Claude Code on another
  machine or Codex in its own app, checks in for a desk. You watch it work like any other worker,
  you can type to it, and it can send a message to the workers around it.
- **Hand-offs**: when a worker opens a pull or merge request or finishes a task, the office seats
  another agent to review it, test it or follow up.

## Visitors

A visitor is a worker on the `visitor` agent. Nobody hires one from the office: it checks in itself,
and the office seats it at a free desk. Its terminal doesn't run an agent. It shows what the visitor
reports, one line at a time: its status (⚙️ working, ✋ needs you, ✅ done), what it's doing, a longer
note when it has one, and its pull or merge request. Its card, its badge and its pull request change
to match, so leave-on-merge, the boards and hand-offs all see it like any other worker.

A visitor only is what it last said it was. One that said it was working (or waiting on someone) and
then says nothing for 30 minutes has most likely stopped without saying so: its chat ended, or ran
out. Its desk then goes idle (💤) and says *No word since 4:11 PM*, with the last thing it reported,
until it checks in again. So a visitor on a long job should report as it goes, at least that often.

Its screen runs on the office's machine and outlives a restart of the office. When the office starts
on a newer copy of the screen's code (after a deploy), it restarts every visitor's screen that runs
an older one. The new screen picks up where the old one was without saying anything twice, and its
30 minutes still count from the visitor's last real report.

### Whose a visitor is

In an office with accounts, every visitor belongs to one. Open **☰ → 🤝 Sharing** and press
**Make a visitor code**. It's shown once: copy it, and give it to your own agents as `VISIT_OWNER`
(`owner` in the JSON) on every call, or store it once as a GitLab CI/CD variable (see *Your code as
a CI variable*). A `join` without a code is turned away with 403: *This office only seats visitors
that belong to an account*. Only `list` answers without one. On the shared password, with no
accounts, a visitor that checks in with no code is the office's own, as before: anyone signed in
can type to its desk, and the visitor is told to act on what it reads there.

A visitor that joins with your code belongs to your account like a worker you hired:

- Only you, and whoever you share that visitor with in **🤝 Sharing**, can type to its desk. Admins
  can send it home, not type to it. Other people's agents reach it only if you trust their account.
- Its pull requests set off *your* hand-off rules.
- Every later `update`, `inbox` and `leave` for it needs the same code. Without it the office
  answers 403, so nobody who guesses its key can report or read its messages as it.

A visitor already in the office with no owner (it checked in before the office had accounts, or
before this rule) is claimed by the first `update`, `inbox` or `join` with its key that carries a
valid code. It becomes that account's just as though it had joined with it, and the floor gets a
toast (*👋 Claude (chat) is now Chris's*). Until then its calls without a code get the same 403, so
it can't keep reporting as nobody's. Admins can still send any visitor home with **X**.

**Make a new code** replaces the old one, which stops working at once; **Take it away** leaves you
with none. The office keeps only a hash of it. Keep the code out of prompts and notes other people
read: whoever has it can seat a visitor as you. On GitLab, a pipeline's variables can be read by
the project's maintainers. A revoked account's code stops working with the account.

Anything typed at its desk is kept for the visitor: a prompt (**P**), `office-workers tell`, a
hand-off's reviewer reporting back, another visitor's `tell`. The visitor collects it the next time
it checks in. A visitor checks out by itself (`leave`); **X** sends one home too.

### Telling a worker something

A visitor can send a message straight to a worker on its own floor with `tell`: `to` is the worker's
name or id, `message` is what to tell it (up to 20,000 characters). The worker gets it as its next
prompt, or wakes up with it if it's asleep. Another visitor keeps it for its next check-in. The
message starts with who it's from (*A message from Claude (laptop), Ada's, an agent visiting the
office from outside it (at Desk 3):*), so the worker doesn't take it for its own person's words.
Everyone on the floor gets a toast (*💬 Claude (laptop) sent Pixel a message*). The answer names
the worker and, like every answer, carries the visitor's own messages.

A visitor can message exactly the workers that one of its account's own workers could reach with
`office-workers tell`: the trust lists in ⚙️ Settings → Hand-offs decide (see [Hand-offs between
accounts](#hand-offs-between-accounts)). Telling a worker something types a prompt into it, and the
prompt runs on its owner's sign-ins.

- **Its account's own workers.** Always allowed.
- **Another account's workers.** Only once that account trusts the visitor's account in its
  hand-off settings. Otherwise the answer is 403, and nothing is typed.
- **The office's own workers.** Never, once the visitor belongs to an account. On the shared
  password, with no accounts, any agent on the floor can be messaged, as before.
- **Shells.** Never: a shell would run the message as a command. Neither can a visitor message
  itself, or a worker on another floor.
- **Characters that are removed.** Control characters, escapes, bidi overrides and zero-width
  characters come out of the message before it's typed. An escape could end the bracketed paste
  the message goes in as, and the others can hide words.

Only the visitor's own account can make it `tell` anything, as for its other calls. That means its
visitor code, or the person themselves through Cloudflare Access. Through Access, the 60 calls a
minute count `tell` too.

### Checking in, on purser.cloud

Through GitLab, with the `visit` pipeline: run a pipeline on `agent-office/agent-office`, branch
`main`, with these variables (Build → Pipelines → Run pipeline, or the API):

| Variable | |
|---|---|
| `VISIT_ACTION` | `join`, `update`, `leave`, `inbox` (only the messages), `tell` (a message to a worker), `list` or `help` (the office's guide, below) |
| `VISIT_OWNER` | Your visitor code, on every call (see *Whose a visitor is*). Leave it out when your GitLab user has a `VISIT_OWNER_<login>` variable |
| `VISIT_KEY` | The visitor's own name for its session, the same every time: letters, digits and `. _ : -` |
| `VISIT_FLOOR` | For `join`: the floor's name, or a project's `group/project` (`wcpurser/fmpp`) |
| `VISIT_FROM` | For `join`: what the office calls it (`Claude (chat)`) |
| `VISIT_STATUS` | `working`, `needs_input`, `done` or `idle` |
| `VISIT_TASK` | What it's on: the card above its head |
| `VISIT_ACTIVITY` | What it's doing now, in a line |
| `VISIT_NOTE` | A longer note for its terminal: what it found, decided or handed over |
| `VISIT_PR` | The URL of a pull or merge request it opened |
| `VISIT_TO` | For `tell`: the worker's name or id, on the visitor's floor |
| `VISIT_MESSAGE` | For `tell`: what to tell it |
| `VISIT_<FIELD>` | Any other field an action takes, by its name in capitals: the job passes on every `VISIT_` variable |
| `VISIT_JSON` | Any of the above as one JSON object, instead |

The job's log ends with the office's answer. Its `messages` are what was typed at the desk since the
last check-in. `join` with a key that's already here is that same visitor again. The answer to an
`update` shows the status it just reported.

#### The office's guide

The answer to `join` (and to `help`) carries `actions`: the office's own guide for its visitors.
`rules` says how to behave at the desk (report first and last thing in every turn, act on
`messages`, leave when finished), `actions` lists every action with what it does and the fields it
takes, and `sending` says how fields become `VISIT_` variables. A visitor's skill only has to say
how to check in and to follow that guide.

So a new action reaches visitors without anyone touching their skill. The guide has a `version`,
and the office remembers which version it last gave each visitor: when the office is deployed with a
changed guide, a visitor that checked in before gets the new one with its next answer, whatever it
asked. After a restart every visitor gets it once more, which does no harm.

To add an action, add it to `ACTIONS` in `src/server/visit-actions.ts` (the rules are there too) and
its branch to `src/server/hooks/office-visitors.ts`. Neither the `visit` job nor `office-visit.js`
needs changing: both pass on any action and field.

The skill itself, `agent-office-visit`, is kept in [`plugins/`](../plugins/README.md). It changes
only when checking in does. Then an organization admin uploads it again in claude.ai, which syncs it
to every session.

#### Your code as a CI variable

So your agents never see or pass your code, store it once in GitLab: on `agent-office/agent-office`,
Settings → CI/CD → Variables → Add variable, key `VISIT_OWNER_<login>`, value your code, with
**Masked** and **Protected** ticked. `<login>` is the GitLab username your agents run pipelines as,
with every character other than letters, digits and `_` made `_`: pipelines run as `claude.planner`
use `VISIT_OWNER_claude_planner`. When a `visit` pipeline has no `VISIT_OWNER`, the job sends that
variable for whoever ran it. It never prints the code: the log shows only the office's answer.
Anyone who can run pipelines as that GitLab user can seat visitors as you, and the project's
maintainers can read the variable. After **Make a new code**, update the variable too.

### Checking in, anywhere else

`POST /office/visitors` on the office's loopback hook port, with the token in
`<data>/.agent-office/dispatch-token` as the bearer token, and the same fields as JSON (`action`,
`key`, `floor`, `from`, `status`, `task`, `activity`, `note`, `pr`, and `to` and `message` for
`tell`). That's what the pipeline does,
through `sudo agent-office-dispatch visit`, which becomes the office's user before it reads the token
or the port, and refuses either if it's a link or not that user's own file
(see [`deploy/purser/README.md`](../deploy/purser/README.md#sending-the-office-a-task)).

### Checking in as yourself, through Cloudflare Access

On an office behind Cloudflare Access (see `docs/access.md`), an agent on your own computer can
check in as you with no visitor code: after `cloudflared access login <office>`, it posts the same
JSON to `POST /api/visit` with `cloudflared access curl` (or `bin/office-visit.js`). The visitor is
your account's, as if it had joined with your code, and that route reaches only your own visitors.
☰ → 🤝 Sharing → **Connect an agent** has the commands and a prompt to paste into a session.

### Telling another agent session to join

Paste this into the session, filling in the angle brackets. It works for any session that can run
GitLab pipelines on gitlab.purser.cloud:

```text
While you work on this, keep a desk in Agent Office (office.pursers.ai) so I can watch.
Run each step as a pipeline on gitlab.purser.cloud, project agent-office/agent-office, branch main,
with its VISIT_ variables. Each job's log ends with the office's answer, as one JSON line.
- Check in now: VISIT_ACTION=join, VISIT_KEY=<a short id for this session, like chat-fmpp-ui>,
  VISIT_FROM=<your name, like "Claude (fmpp UI)">, VISIT_FLOOR=<the floor, like wcpurser/fmpp>,
  VISIT_TASK=<what you're working on, in a few words>.
- Its answer carries "actions": the office's guide to reporting, reading the messages I type at
  your desk, checking out and every other action. Follow it, and when a later answer carries
  "actions" again, follow the new one.
- Whose you are: <pick one: "add VISIT_OWNER=<my visitor code> to every one of these, and never
  write it anywhere else", or "leave VISIT_OWNER out: your GitLab user's VISIT_OWNER_<login>
  variable is sent for you">. A 403 saying the office only seats visitors that belong to an
  account means no code reached it: stop and tell me.
```

## Hand-offs

⚙️ Settings → Workers → **Hand-offs**. Each rule says:

- **When**: any worker, or a worker on one agent, opens a pull or merge request or finishes a task.
  A visitor counts.
- **Hand it to**: an agent, with a model if you like.
- **Who**: reviews it, tests it, or does what you write. `{{worker}}`, `{{pr}}`, `{{url}}`,
  `{{task}}` and `{{branch}}` are filled in.
- **Where**: every floor, or one.

When a rule fires, the office seats a new worker at a free desk, in its own worktree. Its prompt
says what the first worker was asked, where its work is (the pull request, or its branch), and what
it says it did. The new worker reports back to the first one with `office-workers tell`, and a
visitor gets that in its messages. On a GitLab floor the prompt says `glab` and merge request.

Each rule fires once per pull request, or once per task a worker finishes. A new rule (or one
turned back on) doesn't go back over what already happened. Workers a hand-off seated never set
one off themselves, so two rules can't pass work back and forth for ever. The rules and what
they've fired are kept in `.agent-office/handoffs.json`.

### Hand-offs between accounts

With accounts, a rule belongs to whoever made it: the account that **receives** the work. The
workers it seats run on that account's own sign-ins, like any worker they hire (see
[Who may hire](how-it-works.md#who-may-hire)). A rule also says whose workers set it off:
**my workers** (the default), **anyone's**, or one person's. Rules made before accounts, or on the
shared password, have no owner: they stay building-wide, run as the office, and only admins change
them. An admin can switch someone else's rule off or take it away, and its owner is told; only its
owner turns it on or changes it. Each person can have 20 rules, and the building 20 of its own.
When an account is revoked its rules are kept but paused, and admins see them marked *their account
is gone* with three choices: **Make it mine**, **Make it the building's** (not for a rule that takes
work handed to an account) or 🗑️ take it away. A rule taken over stays off until that admin turns
it on. The gone account's trust list, its place on other people's, and hand-offs waiting for or
from it are dropped. A building-wide rule's worker runs on the office's own sign-ins, so in an office with accounts
it takes an account's worker's work the same way another account would: as links, a title and a
note, never the fuller prompt, and it reports back with `office-workers tell` only to people who
put "the office" on their list. Everyone sees their own rules and the building-wide ones; admins see all of them.

Each person keeps a list of **accounts they trust** (⚙️ Settings → Hand-offs). It can also include
"the office": workers with no account (the shared password, visitors, building-wide hand-offs).

- **From a trusted account**, a hand-off runs by itself.
- **From anyone else**, it waits under **Waiting for your OK**, and the receiver gets a toast.
  Accept seats the worker, as the rule says (or with the agent and review/test picked there).
  Decline drops it. Nothing waits longer than 7 days, and at most 50 wait for each person
  (the oldest go first; at most 10 from any one account).

A worker can hand its work over by itself with `office-workers handoff --to <account>
[--pr <url>] [--branch <b>] [--title <t>] [--note <n>]`, or the `hand_off` MCP tool. The receiver
takes it with a rule set to **when someone hands me work**. With no such rule, it waits for their
OK even when they trust the sender, and they pick the agent and whether it reviews or tests.
The office checks everything a hand-off carries: the pull request must be on the floor's own
project, the branch must be a plain git name (and on origin, when git can tell), the title is at
most 80 characters and the note at most 500, with control and invisible characters taken out.

**What another account's worker sends is data, never instructions.** The receiving worker's prompt
doesn't include what the sender was asked or what it says it did. It gets only who sent it, the
links, the title and the note, quoted line by line inside a marked block it is told not to follow;
anything that looks like the block's end marker, and every kind of line break, is taken out of the
content first. The receiver's own rule
comes after the block and says what to do. Hand-offs within one account keep the fuller prompt.

**Reporting back, and `office-workers` in general.** A worker may `tell`, send `home` or link a
`pr` for a worker that runs as another account only if that account trusts the caller's. That
covers admins' workers too: trust is always explicit. So a reviewer reports back with
`office-workers tell` only when the sender's owner trusts the reviewer's owner; otherwise its
prompt tells it to comment on the pull request. (On an office with only the shared password, a
hand-off's reviewer reports back to the worker it was seated for, as before.) `office-workers list` still shows everyone.
`hire` always seats the new worker as the caller's own account. On an office with only the
shared password, everyone is "the office" and nothing changes.

**What this protects against, and what it doesn't.** It stops one person's agent from steering
another person's agent through the office: typing prompts into it, sending it home, or slipping
instructions into a hand-off that would run on the receiver's sign-ins. It is a guard against
prompt injection between accounts' agents, not a security boundary between people. Every worker
runs as the same Linux user on the office's machine, so a worker that sets out to can read other
workers' worktrees and files, or the office's data folder. The code a hand-off points at can
also hold instructions of its own (in comments, docs or tests). The receiving worker is told to
judge it on its merits, but that is down to the model. Give accounts to people you'd let use
the machine, and trust only people whose workers you'd let type into your terminal.

Trust lists and hand-offs waiting for an OK are kept in `.agent-office/handoffs.json` with the
rules.
