# The Operations floor

Back to the [README](../README.md).

Every floor of the building is a project, except one. **🛡️ Operations** is the office's own: a floor
for workers who work for the office itself. The first of them is the **🔐 key manager**.

It's always there. The office makes it when it starts, it comes back after a restart, and nobody can
take it off the building. It's the top button in the elevator, under the roof, and it doesn't count
toward the 16 floors a building has for projects. Nobody arrives there without picking it: an office
with no projects yet still opens in the lobby and asks for the first one.

## What's different about it

- **It has no project.** Its folder is an empty git repository the office makes, so workers there can still
  have worktrees. It has no remote. The office never asks GitHub or a GitLab about it, so the Issues and
  Pull requests boards there say it has none. See [Its folder](#its-folder).
- **Only admins hire there**, whichever way: at a desk, a shell, the queue, a meeting or a hand-off.
  Anyone can walk in and look around. Only admins prompt, type to or send home a worker there,
  and nobody can share one: a worker there works for the office, not for whoever hired it.
- **Projects' work stays out.** A queued task can't be moved there, visitors and dispatched tasks are
  turned away, and it isn't offered as another repository for a worker to work in.

## Its folder

It's with the office user's other state, outside every project and the office's own data:
`~/.local/state/agent-office/<office>/operations`, or under `$XDG_STATE_HOME` if that's set. `<office>`
is made from where the office keeps its data, so each office on a machine has its own. The office's log
says where it is if it can't be used.

To keep it somewhere else, start the office with `--operations <dir>` (or `AGENT_OFFICE_OPERATIONS`). The
folder moves there at the next start, and stays there until you name another. It can't be in the office's data
folder: workers there would start a level below the office's keys and tokens, so the office opens without
the floor and says so.

Earlier versions kept it in the office's data folder, then beside it as `agent-office-operations`. The
office moves either one over when it starts. Workers there start again in the new place, worktrees and
all, but **the key manager has to be hired again**.

The office only opens a folder it made itself. If something else is in its place, or it's a symlink,
the office leaves it alone, opens without the floor and says why in its log. A project that has a
folder called `agent-office-operations` of its own keeps it, and the floor isn't affected.

## The key manager

When an agent needs a credential, the office checks the request against the rules an admin set. The
key manager decides on the requests that need a decision: it approves one when its reason justifies
it and it asks for no more than it needs, and denies it with a reason otherwise. It brings anything
odd to a person, and shows as a worker that needs you.

It never sees a key. The office makes each key and hands it to whoever asked, and root tokens never
go into any worker's environment, the key manager's included.

**To hire it**, go to Operations as an admin and press **🔐 Hire the key manager** on the top bar (or
in the ☰ menu). It sits down at a free desk, in the floor's own folder, on your sign-ins and the
office's default agent. The button is there while the floor has no key manager, and gone once it has
one: a floor has one at a time. The office never hires it by itself.

It's hired only there, and only by a person. The job isn't in the **Job** list, ✨ Match the task
never picks it. A worker can't hire one, with `office-workers`, its tools, the queue or a dispatch: a
key manager answers workers' requests, so one that a worker hired could approve its hirer's.

It has `office-keys pending`, `approve` and `deny`, and can see who works on its floor with
`office-workers list`. The office refuses it the rest of `office-workers` (hire, tell, send home, link
a pull request, hand off): it reads what other agents write as their reasons, and one of them could
try to talk it into using those. Nor can another agent message it with `office-workers tell`, a worker on
its own floor included: only admins prompt it, and the office itself says when a request is waiting.

Only one worker answers key requests: one hired for it by a person, as the office or as an admin. If
whoever hired it stops being an admin it can't answer any more, and the floor offers to hire another.
If they're made an admin again there are two: the one hired first answers, the other can't, and the log
says which is which until you send one home.
After a restart, a worker saved as a key manager that can't be one comes back without that job.

What it's told is a prompt like any job's: ⚙️ Settings → **🤖 Workers** → **📝 Edit the prompts…**, under
**🧑‍🔧 Jobs**.
