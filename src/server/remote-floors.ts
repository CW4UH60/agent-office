// Floors for projects that aren't on GitHub: a project on a GitLab the office has an identity for
// (☰ → Secrets). The office asks that GitLab about the project and clones it as one of those
// identities, then the floor is a floor like any other. The issue and PR boards read GitHub only, so
// on such a floor they say so; the workers have `glab`, signed in as themselves (docs/gitlab.md).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { FLOOR_PALETTES, MAX_FLOORS, normalizeRepo } from '../shared/floors.js';
import type { CloneProgress, RepoChoice } from '../shared/protocol.js';
import { normalizeRemote, sameRemote, type Remote } from '../shared/remotes.js';
import type { Building, FloorDef } from './building.js';
import { CloneRun, dropLog, type CloneCommand, type CloneRunOptions } from './clone.js';

/** A GitLab identity the office keeps: who it is there, and its token. */
export interface RemoteLogin {
  host: string;
  username: string;
  token: string;
}

/** The identities kept for a host (every host's, with none named). */
export type RemoteLogins = (host?: string) => RemoteLogin[];

/** A project a GitLab says one of the office's identities can see. */
export interface FoundProject {
  /** As that GitLab spells it. */
  remote: Remote;
  name: string;
  /** It has no commits yet, so there's nothing to check out. */
  empty: boolean;
  /** The identity that can see it: the office clones and fetches as this one. */
  login: RemoteLogin;
}

type Fetch = typeof fetch;

const API_TIMEOUT_MS = 15_000;
const REPOS_TTL_MS = 5 * 60_000;
/** The variable the office's own git finds the token in. Never in a worker's environment. */
const TOKEN_VAR = 'AGENT_OFFICE_GIT_TOKEN';

const ask = (login: RemoteLogin, what: string, fetchFn: Fetch) =>
  // A redirect could carry the token to another host: it isn't followed.
  fetchFn(`https://${login.host}/api/v4/${what}`, { headers: { 'PRIVATE-TOKEN': login.token, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(API_TIMEOUT_MS) });

/**
 * Asks the project's GitLab about it, as each of the office's identities there until one can see it.
 * Resolves to why there's nothing to clone, in terms of what to do about it.
 */
export async function findProject(wanted: Remote, logins: RemoteLogin[], fetchFn: Fetch = fetch): Promise<FoundProject | string> {
  if (!logins.length) return `The office has no GitLab identity for ${wanted.host}. An admin adds one in ☰ → 🗝️ Secrets, and then its projects can be floors`;
  let refused = 0;
  for (const login of logins) {
    let res: Response;
    try {
      res = await ask(login, `projects/${encodeURIComponent(wanted.path)}`, fetchFn);
    } catch (err) {
      return `Couldn't reach ${wanted.host}: ${(err as Error).message}`;
    }
    if (res.status === 401) refused++;
    if (res.status !== 200) continue;
    const p = (await res.json().catch(() => undefined)) as { path_with_namespace?: unknown; path?: unknown; empty_repo?: unknown } | undefined;
    const remote = typeof p?.path_with_namespace === 'string' ? normalizeRemote(`${wanted.host}/${p.path_with_namespace}`) : undefined;
    if (!remote) continue;
    return { remote, name: typeof p?.path === 'string' && p.path ? p.path.slice(0, 100) : path.posix.basename(remote.path), empty: p?.empty_repo === true, login };
  }
  const names = logins.map((l) => l.username).join(', ');
  if (refused === logins.length) return `${wanted.host} turned down the office's GitLab ${logins.length === 1 ? 'token' : 'tokens'} (${names}). Put a new value in ☰ → 🗝️ Secrets`;
  return `None of the office's GitLab identities for ${wanted.host} (${names}) can see ${wanted.path}. Check the spelling, or add one of them to the project as a member`;
}

/** The projects the office's identities are members of, the most recently active first. Rejects when no GitLab answered. */
export async function listProjects(logins: RemoteLogin[], fetchFn: Fetch = fetch): Promise<RepoChoice[]> {
  const repos = new Map<string, RepoChoice>();
  let failed: string | undefined;
  let answered = 0;
  await Promise.all(
    logins.map(async (login) => {
      try {
        const res = await ask(login, 'projects?membership=true&archived=false&order_by=last_activity_at&per_page=100', fetchFn);
        if (res.status !== 200) throw new Error(res.status === 401 ? `${login.host} turned down ${login.username}'s token` : `${login.host} answered ${res.status}`);
        const list = (await res.json()) as { path_with_namespace?: unknown; description?: unknown; visibility?: unknown; last_activity_at?: unknown }[];
        answered++;
        for (const p of Array.isArray(list) ? list : []) {
          const remote = typeof p.path_with_namespace === 'string' ? normalizeRemote(`${login.host}/${p.path_with_namespace}`) : undefined;
          if (!remote || repos.has(remote.key.toLowerCase())) continue;
          repos.set(remote.key.toLowerCase(), {
            name: remote.key,
            description: typeof p.description === 'string' && p.description ? p.description.slice(0, 200) : undefined,
            private: p.visibility !== 'public',
            pushedAt: typeof p.last_activity_at === 'string' ? p.last_activity_at : undefined,
          });
        }
      } catch (err) {
        failed ??= (err as Error).message;
      }
    }),
  );
  if (failed && !answered) throw new Error(failed);
  return [...repos.values()].sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
}

/**
 * What the office's own git needs to sign in to a GitLab as `login`: the token in a variable, and
 * a credential helper that hands it over for that host only. Added to whatever git settings the
 * office's environment already carries.
 */
export function gitEnvFor(login: RemoteLogin, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const n = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10);
  const i = Number.isInteger(n) && n >= 0 ? n : 0;
  const key = `credential.https://${login.host}.helper`;
  const user = login.username.replace(/[^A-Za-z0-9_.-]/g, '');
  return {
    [TOKEN_VAR]: login.token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(i + 2),
    // The empty one first drops whatever helpers the machine has for this host.
    [`GIT_CONFIG_KEY_${i}`]: key,
    [`GIT_CONFIG_VALUE_${i}`]: '',
    [`GIT_CONFIG_KEY_${i + 1}`]: key,
    [`GIT_CONFIG_VALUE_${i + 1}`]: `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' '${user}' "$${TOKEN_VAR}"; }; f`,
  };
}

/** The sign-in the office's own git uses in a floor's checkout (fetching for a new worktree): nothing on a GitHub floor. */
export function officeGitEnv(def: { remote?: string; remoteAs?: string }, logins: RemoteLogins | undefined): Record<string, string> {
  const remote = normalizeRemote(def.remote);
  if (!remote || !logins) return {};
  const all = logins(remote.host);
  const login = all.find((l) => l.username === def.remoteAs) ?? all[0];
  return login ? gitEnvFor(login) : {};
}

/** What the boards say on a floor whose project isn't on GitHub. */
export function notOnGitHub(remote: string): string {
  const host = normalizeRemote(remote)?.host ?? 'another host';
  return `This project is on ${host}. The boards here read GitHub only: ask a worker to list, open or comment on its issues and merge requests with glab, which signs in as that worker`;
}

/** The project a checkout's origin points at, when it isn't GitHub. */
export function originRemote(dir: string): Remote | undefined {
  try {
    // As the checkout has it written down (`remote get-url` would apply the machine's url rewrites).
    return normalizeRemote(execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim());
  } catch {
    return undefined;
  }
}

/** What's at `dest`: nothing yet ('none'), a checkout of `remote` ('ok'), or why it's in the way. */
export function checkoutOf(dest: string, remote: Remote, empty: boolean): 'none' | 'ok' | string {
  if (!existsSync(dest)) return 'none';
  if (!statSync(dest).isDirectory()) return `${dest} is already there and isn't a folder`;
  if (!readdirSync(dest).length) return 'none';
  if (!sameRemote(originRemote(dest)?.url, remote.url)) return `${dest} already exists and isn't a checkout of ${remote.key} — move it out of the way first`;
  if (!empty && !hasCommit(dest)) return `${dest} is a clone of ${remote.key} that didn't finish — delete that folder and add the floor again`;
  return 'ok';
}

function hasCommit(dir: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: dir, stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Why a clone failed, from what git said, in terms of what to do about it. */
export function whyRemoteCloneFailed(output: string, found: FoundProject): string {
  const said = output
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Cloning into /.test(l) && !/^(?:remote: )?[A-Z][a-z]+ [a-z]+:\s+\d/.test(l));
  const all = said.join('\n');
  const { host } = found.remote;
  const who = found.login.username;
  if (/Authentication failed|HTTP Basic: Access denied|terminal prompts disabled|could not read (Username|Password)/i.test(all)) return `${host} didn't let ${who} sign in over https. Its token needs the read_repository scope (write_repository to push): put a new value in ☰ → 🗝️ Secrets`;
  if (/not found|don't have permission|could not be found/i.test(all)) return `${who} can see the project but can't read its code. Give it the Reporter role or higher on the project`;
  if (/Could not resolve host|Failed to connect|Connection (?:timed out|refused)|SSL|certificate/i.test(all)) return `the office's machine couldn't reach ${host}: ${said.slice(-1)[0]}`;
  return said.slice(-2).join(' ') || 'git failed';
}

/** A floor on its way. */
interface Held {
  def: FloorDef;
  run?: CloneRun;
  /** The account that added it. */
  owner?: string;
}

/**
 * Adds floors for projects that aren't on GitHub, beside the Building (which keeps every floor,
 * and adds the GitHub ones). Only from hosts the office has an identity for: an address typed in
 * the elevator never sends the office, or a token, anywhere else.
 */
export class RemoteFloors {
  private cloning = new Map<string, Held>();
  private cache?: { at: number; repos: Promise<RepoChoice[]> };
  private seq = 0;
  /** How a project is asked about and the projects listed: tests answer for GitLab. */
  find = findProject;
  list = listProjects;

  constructor(
    private building: Building,
    private logins: RemoteLogins,
    /** Where clones write their progress. */
    private logsDir: string,
    /** Hears when a clone gets further along. */
    private changed: () => void = () => {},
    private opts: Pick<CloneRunOptions, 'stallMs' | 'tickMs'> = {},
  ) {}

  /** What was typed or picked is a project somewhere other than GitHub: this adds it, not the Building. */
  handles(input: string): boolean {
    return !normalizeRepo(input) && !!normalizeRemote(input);
  }

  /** Floors on their way: shown in the elevator, but nobody can ride there yet. */
  pending(): FloorDef[] {
    return [...this.cloning.values()].map((h) => h.def);
  }

  progress(id: string): CloneProgress | undefined {
    return this.held(id)?.run?.progress;
  }

  /** Stops a floor's clone before it's there, if `may` lets whoever's asking stop one `owner` added. Returns why it can't, if it can't. */
  cancel(id: string, why: string, may: (owner: string | undefined) => boolean): string | undefined {
    const h = this.held(id);
    if (!h) return 'No such floor';
    if (!may(h.owner)) return 'Only admins, or whoever added it, can stop a floor on its way';
    if (!h.run) return "There's no clone to stop yet — try again in a moment";
    h.run.stop(why);
    return undefined;
  }

  /** The office is closing: its clones stop. They aren't picked up by the next office, so the floor is added again. */
  shutdown() {
    for (const h of this.cloning.values()) h.run?.stop('The office closed before the clone finished');
  }

  /** The projects the office's GitLab identities are members of. */
  repos(refresh = false): Promise<RepoChoice[]> {
    const cached = this.cache;
    if (cached && !refresh && Date.now() - cached.at < REPOS_TTL_MS) return cached.repos;
    const logins = this.logins();
    const repos = logins.length ? this.list(logins) : Promise.resolve([]);
    this.cache = { at: Date.now(), repos };
    // A failure is worth asking again next time, not keeping for five minutes.
    repos.catch(() => {
      if (this.cache?.repos === repos) this.cache = undefined;
    });
    return repos;
  }

  /**
   * Clones a project into <projects>/<host>/<group>/<project> and adds it as a floor. `started` hears
   * about the floor as soon as the clone begins; resolves to the finished floor, or to why there's
   * none. A checkout that's already where the clone would go is used as it is.
   */
  async add(input: string, by: string, started: (def: FloorDef) => void, account?: string): Promise<FloorDef | string> {
    const wanted = normalizeRemote(input);
    if (!wanted) return 'Pick a project, or type its address';
    const taken = (r: Remote) => (this.building.list().some((d) => sameRemote(d.remote, r.url)) ? `${r.key} already has a floor` : this.cloning.has(r.key.toLowerCase()) ? `${r.key} is already being cloned` : undefined);
    const early = taken(wanted);
    if (early) return early;
    if (this.building.list().length + this.building.pending().length + this.cloning.size >= MAX_FLOORS) return `The building is full (${MAX_FLOORS} floors)`;
    const found = await this.find(wanted, this.logins(wanted.host));
    if (typeof found === 'string') return found;
    const { remote } = found;
    const late = taken(remote);
    if (late) return late;
    const dest = path.join(this.building.projectsDir, remote.host.replace(':', '_'), ...remote.path.split('/'));
    if (this.building.list().some((d) => path.resolve(d.dir) === dest)) return `${dest} is already a floor`;
    const key = remote.key.toLowerCase();
    // Its own id and colors come when it's a floor; this one is only for the elevator while it clones.
    const held: Held = {
      def: { id: `cloning-${++this.seq}`, name: found.name, remote: remote.url, remoteAs: found.login.username, dir: dest, palette: (this.building.list().length + this.cloning.size) % FLOOR_PALETTES.length, addedBy: by, addedAt: Date.now() },
      owner: account,
    };
    this.cloning.set(key, held);
    started(held.def);
    try {
      const err = await this.clone(held, found);
      if (err) return err;
    } finally {
      this.cloning.delete(key);
    }
    return this.building.place(found.name, dest, by, { remote: remote.url, remoteAs: found.login.username });
  }

  private held(id: string): Held | undefined {
    return [...this.cloning.values()].find((h) => h.def.id === id);
  }

  /** Clones a floor on its way, or checks that what's already there is its project. Resolves to an error, if any. */
  private async clone(h: Held, found: FoundProject): Promise<string | undefined> {
    const { remote, login, empty } = found;
    const dest = h.def.dir;
    const there = checkoutOf(dest, remote, empty);
    // Cloned before (a floor that was taken off the building, or by hand): move back in.
    if (there === 'ok') return undefined;
    if (there !== 'none') return there;
    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      return `Couldn't make a folder for ${remote.key}: ${(err as Error).message}`;
    }
    const cmd: CloneCommand = { file: 'git', args: ['clone', '--progress', `${remote.url}.git`, dest], env: gitEnvFor(login), site: remote.host };
    const run = await CloneRun.start(remote.key, dest, path.join(this.logsDir, `${h.def.id}-${process.pid}.log`), { ...this.opts, changed: () => this.changed(), command: cmd });
    if (typeof run === 'string') return run;
    h.run = run;
    this.changed();
    const end = await run.done;
    dropLog(run.log);
    if (end.stopped) return end.stopped;
    if (checkoutOf(dest, remote, empty) === 'ok') return undefined;
    return `Couldn't clone ${remote.key}: ${whyRemoteCloneFailed(end.output, found)}`;
  }
}
