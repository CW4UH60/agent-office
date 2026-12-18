# GitLab projects

A project on your own GitLab (or gitlab.com) can be a floor of the building, beside the GitHub
ones. The workers on it sign in to that GitLab as themselves, so their commits, merge requests and
comments carry their own names.

## Before the first one

The office needs a **GitLab identity** for that GitLab: an admin adds one in **☰ → 🗝️ Secrets**
(see [Secrets](secrets.md)). One per agent is the usual setup, so Claude Code, Codex and OpenCode
workers each have a GitLab user of their own.

Each of those users needs to be a **member of the project**, with the Developer role to push
branches and open merge requests. Their tokens need the `api` and `write_repository` scopes.

## Adding the floor

Walk into the elevator and press **E**, then **➕ Add a project**. The projects the office's GitLab
identities are members of are in the list with your GitHub repositories, named by where they are:
`gitlab.example.com/group/project`. Pick one, or paste a project's address into the box:

- `https://gitlab.example.com/group/project`
- `gitlab.example.com/group/subgroup/project`
- `git@gitlab.example.com:group/project.git`

The office asks that GitLab about the project, clones it over https into
`<workspace>/<host>/<group>/<project>`, and opens the floor. It clones as one of its identities for
that host, the first that can see the project, and fetches as the same one later, so new worktrees
start from the latest there.

It only ever talks to a host it has an identity for. An address on any other host is refused
before anything is sent, so typing one can't send the office, or a token, somewhere else.

## What works on the floor

- Workers, their terminals, shells, their own worktrees and branches, the task queue with tasks you
  type, meetings, the bookshelf, the whiteboard and the changes view all work as on any floor.
- A worker has `glab` and `git` signed in as its own GitLab user. Ask it in words: *"open a merge
  request for this branch"*, *"list the open issues"*, *"comment on issue 12 that it's fixed"*.
- Commits carry the worker's GitLab name and email.

## The boards

On a GitLab floor the boards read that GitLab, as the identity the floor was cloned as
(`src/server/gitlab-gh.ts` answers the `gh` commands the boards run from GitLab's API):

- The **issues board**: open issues and the latest closed ones, with labels, assignees and how
  many comments each has. Click one for its description and comments.
- The **PR board** is the **Merge Requests** board there: the sign over it, its window, the hint when you look at it, **Merge requests** in the **☰** menu and the *MR board* in the command palette all say so (a map that gives the board a name of its own, like the castle's, keeps it). It shows merge requests: open, merged and closed, drafts, each open one's latest
  pipeline and whether it's approved (the *Approved* column), and the issues its description closes
  (`Closes #12`). Click one for its conversation, approvals, the pipeline's jobs, comments on lines
  of its diff, and the diff.
- The **merge gong** rings when a merge request merges, however it merged, and *Workers whose pull
  request merged* sends their workers home by themselves.

Without a GitLab identity for the host, or with one whose token GitLab turns down, the boards say
so and what to do in Secrets.

## Doing things from the boards

Open an issue (**➕ New issue** on the issues board), make a label in the project (**🏷️ New
label**), comment, change labels, close, **Merge…** (squashed or not, deleting the branch, or once the
pipeline passes), and **Hand to a worker** or **Add to queue** from an issue (the issue is assigned
to you on GitLab, as it would be on GitHub). The review panel's review is posted as a comment on the
merge request.

These act as a person, never as a worker. Which person's GitLab account:

1. **Your own**, if you keep one. Anyone with an account can: in **☰ → 🗝️ Secrets**, under
   **Yours**, add your GitLab token as a GitLab identity (the `api` scope) and tick **Board actions
   act as me**. Then what you do on the boards of that GitLab's floors shows as you.
2. Otherwise **the one an admin picked for everyone**: an office-wide GitLab identity with **Board
   actions act as this identity** ticked. One office-wide identity per GitLab can have it; ticking
   another moves it there.
3. With neither, the boards say how to pick one and change nothing. They never fall back to the
   floor's own identity, so nobody acts as a token an admin added for another purpose.

On a GitLab floor no GitHub sign-in is needed for any of this. Reading the boards still goes as the
floor's own identity.

GitLab has no "why" for closing an issue, so *completed* and *not planned* close it the same way.

## A worker's merge request

**O** at a worker's desk, and **🔀 Open MR…** in its Changes window, push its branch and open a
merge request on that GitLab as the worker's own GitLab identity: the one Secrets grants it (its
owner's personal identity first, then an office-wide one, else the floor's), so the merge request
carries the same name as its commits. A second press finds the
one its branch already has. A worker that opens one itself with `glab mr create` has it linked to
its desk too, and `office-workers pr <its URL>` links one by hand.

## GitLab's words

On a GitLab floor the office says *merge request* and **MR !12**: toasts, desk hints, badges, the
Changes, merge, close and label windows, and the task queue. The prompts it writes for workers,
board agents and meetings there tell them to use `glab` (signed in as each of them) where they'd
say `gh`, and to open merge requests.

## What doesn't, yet

- A worker across repositories whose projects are on GitHub *and* a GitLab gets its PRs and MRs
  opened, but the list linking them in each description only works within one host.
- A few lesser screens (help, the command palette) still say PR.

For those, use GitLab itself, or ask a worker: it has `glab` signed in as itself.

## When it goes wrong

| The elevator says | What to do |
|---|---|
| *The office has no GitLab identity for …* | Add one for that host in **☰ → 🗝️ Secrets**. |
| *None of the office's GitLab identities … can see …* | Check the address, or add one of those users to the project as a member. |
| *… turned down the office's GitLab token* | The token expired or was revoked. Give the identity a new value in Secrets. |
| *… can see the project but can't read its code* | The user is a Guest. Give it Reporter or higher (Developer to push). |
| *… didn't let … sign in over https* | The token is missing `read_repository` or `write_repository`. |

A clone that's interrupted by the office restarting is stopped, not picked up again: add the floor
once more.

## Taking it off

The **🗑** beside the floor in the elevator takes it off the building, as for any floor. Nothing is
deleted: the checkout stays, and adding the project again moves back into it.
