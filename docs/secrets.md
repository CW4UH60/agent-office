# Secrets

**☰ → 🗝️ Secrets** is where the tokens and keys the office's workers need are kept, with which
workers get them. Add a token once, grant it, and rotate it from the same window when it runs out.
Nothing has to be pasted into a terminal, a repository or a chat.

For access a worker should only have for an hour, see [Keys](keys.md).

There are two sorts:

- **Office-wide** secrets, which only admins see and manage: an admin account, or anyone on the
  shared office password. Their rules can grant them to any worker.
- **Personal** secrets, which anyone with an account keeps for their own workers (see below).

On the shared password there are no accounts, so there are only office-wide secrets, as before.

## Personal secrets

With an account of your own, admin or not, **☰ → 🗝️ Secrets** shows **Your secrets** (admins see
two lists: **Office-wide** and **Yours**). Add a Variable, a File or a GitLab identity there the same
way. A personal secret:

- is seen, changed and deleted only by you. Admins see how many personal secrets other people keep,
  never which or what;
- reaches **only workers you hired**, further narrowed by its rules. A rule can name your own
  workers, any agent and any floor; the office refuses a rule naming someone else's worker;
- **beats an office-wide secret** of the same name for your workers, whatever the rules say. A
  personal GitLab identity beats the office-wide one for that GitLab, so your workers commit, push
  and open merge requests as you;
- can be a GitLab identity with **Board actions act as me** ticked: then what you do on the boards
  of that GitLab's floors shows as you (see [GitLab projects](gitlab.md)).

Each account keeps at most 30. The history shows you your own part; admins see the office-wide part
and their own, never what someone else added or which worker started with it. When an account is
revoked, from the office or from the terminal (within a minute while the office runs, or the next
time it starts), its personal secrets are deleted with it. Workers of that account already running
keep what they were started with until they are restarted or sent home.

A personal secret can't be named for where your sign-ins come from (`CLAUDE_CONFIG_DIR`,
`ANTHROPIC_API_KEY`, `GH_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`, `CODEX_HOME` and the like): change those
in **☰ → 🔐 Your sign-ins**. And a personal value shorter than 12 characters isn't blanked out on
screens, so nobody can make an ordinary word disappear from everyone's terminals: keep real tokens
in secrets, not short words.
The office's own look at GitLab projects (cloning a floor, reading its boards) never uses a
personal token.

## Adding one

**+ Add a secret**, then pick its kind:

| Kind | What a worker gets |
| --- | --- |
| **Variable** | An environment variable with the value, named as you name it (`DEPLOY_TOKEN`). |
| **File** | A private file holding the value, for keys with several lines. The variable you name holds the file's path. |
| **GitLab identity** | A GitLab access token as *who the worker is*. `glab` and `git push` over https sign in with it, and commits carry the token's user as author. The office asks your GitLab who the token belongs to, so give the token the `api` and `write_repository` scopes. |

A value is write-only. Once saved it is never shown again, only its last four characters, so you
can tell one token from another. **New value** pastes a new one over it.

**Runs out on** is a note to yourself: a week before that day the office starts reminding the
admins who are in (for a personal secret, its owner), once a day.

## Who gets it

A secret goes to nobody until it has a rule. A rule names any mix of:

- an **agent**: Claude Code, Codex, OpenCode (which is how Gemini workers run), … or Shells
- a **floor**: one project
- a **worker**: one worker, for as long as it's in the office

Every part a rule names has to match: *Codex* and *FMPP* means Codex workers on the FMPP floor. A
secret with several rules goes to whoever matches any of them.

Two secrets can share a name. When both match a worker, a personal one wins; otherwise the more
pointed rule wins: one worker beats a floor, a floor beats an agent. That is how each agent gets a
token of its own:

| Secret | Rule |
| --- | --- |
| GitLab identity `claude.office` | every Claude Code worker |
| GitLab identity `codex.office` | every Codex worker |
| GitLab identity `gemini.office` | every OpenCode worker |

Merge requests and commits then show which agent did the work.

## New values and running workers

A worker gets its secrets when it starts. After a new value, a new rule or a deletion, the window
shows which running workers are behind and offers **Restart them**: each stops and starts again on
the same conversation, and one in the middle of a turn is told to carry on. A worker that's asleep
needs nothing: it gets today's secrets when it wakes.

## What it protects, and what it doesn't

- Values are encrypted on disk (AES-256-GCM) in the office's data folder. The key comes from
  `AGENT_OFFICE_SECRETS_KEY` in the office's environment. `deploy/provision.sh` makes one and keeps
  it in the root-only `/etc/agent-office/env`. Without that variable the office makes a key file
  beside the secrets, which keeps them out of backups of a single file but not from anyone who can
  read the folder. **Back the key up with the office's data**: without it the stored values can't be
  read, and have to be pasted again.
- A value never goes back to a browser, and never into the history: that lists who added, rotated,
  granted or deleted what, and which worker started with which secrets, by name.
- What a worker's terminal prints is checked on its way to the screen, the scrollback and anyone
  watching, and a secret's value is blanked out (`••••`). Values shorter than six characters are
  left alone, and a program that prints a value in pieces or encoded will get it through.
- **Workers are not walled off from each other.** They all run as the office's own user, so a
  worker that goes looking can read another worker's environment, someone else's included: a
  personal secret is never *handed* to another person's worker, but it isn't locked away from one.
  Secrets keeps tokens tidy, rotatable and out of sight. Give each token the least it needs (a
  GitLab user with the Developer role, not Maintainer) so that a worker holding another's token
  can't do more than its own could.
- **Other people can't drive your workers.** A worker that holds your secrets takes prompts and
  typing only from you and from the people you shared it with in **☰ → 🤝 Sharing**, so nobody
  else can simply ask it for your token or open a merge request as you. That stops people in the
  office; it doesn't change the point above about what a worker itself can read.

## Notes for particular agents

- **Codex**, depending on its version and settings, can keep variables whose names contain `KEY`,
  `SECRET` or `TOKEN` from the commands it runs. If `glab` or `git push` isn't signed in inside a
  Codex worker, add this to `~/.codex/config.toml` for the office's user and restart the worker:

  ```toml
  [shell_environment_policy]
  ignore_default_excludes = true
  ```

- **Codex** also runs commands in a sandbox with no network unless told otherwise, so `glab` and
  `git push` fail there with *Could not resolve host*. To let its commands reach your GitLab, add
  this to the same file (`sandbox_mode` goes at the very top, above any `[section]`) and start a
  new Codex worker:

  ```toml
  sandbox_mode = "workspace-write"

  [sandbox_workspace_write]
  network_access = true
  ```

A GitLab identity is also what lets a project on that GitLab be a floor: see
[GitLab projects](gitlab.md).

- **GitHub**: a Variable named `GH_TOKEN` signs `gh` in for the workers that get it, in place of
  the office's own sign-in.
- **DeepSeek Harness** workers get their secrets, but their output isn't masked.

## Where it lives

In the office's data folder (`<office>/.agent-office/`): `secrets.json` (encrypted values, rules,
and what each running worker was started with), `secrets-audit.jsonl` (the history) and
`secret-files/` (File secrets, one folder per worker, removed when the worker leaves).
