// Whose GitLab account a worker's merge request goes out as, when it's opened for it from its desk
// (O) or its Changes window: the GitLab identity Secrets grants that worker, picked the way Secrets
// picks it when the worker starts (secrets-rules.ts: its owner's personal one first, then the most
// pointed rule, then the newest), so the merge request carries the same name as the worker's
// commits. Floor.prAs hands it to `git push` and to gh, which on a GitLab floor is gitlab-gh.ts.
import { gitEnvFor, type RemoteLogin } from './remote-floors.js';
import type { GhAs } from './signins.js';

/** What this needs of Secrets (secrets.ts). */
export interface GitLabSecrets {
  loginFor(t: WorkerTarget & { name: string }, host: string): RemoteLogin | undefined;
}

/** A worker as Secrets' rules see it: its id, its agent ('claude', 'codex', … or 'shell'), its floor and the account that hired it. */
export interface WorkerTarget {
  id: string;
  agent: string;
  floor: string;
  owner?: string;
}

/**
 * The GitLab identity on `host` that Secrets grants this worker, if one is: its owner's own before
 * an office-wide one, never anyone else's (see grantedTo in secrets-rules.ts).
 */
export function workerLogin(secrets: GitLabSecrets, w: WorkerTarget, host: string): RemoteLogin | undefined {
  return secrets.loginFor({ ...w, name: w.id }, host);
}

/**
 * `login` as what the office runs `git push` and gh with: the office's own environment, git's
 * credentials for that GitLab, and who gitlab-gh.ts opens the merge request as.
 */
export function asGitLab(login: RemoteLogin): GhAs {
  const base = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  return { key: `gitlab:${login.host}:${login.username}`, env: { ...base, ...gitEnvFor(login), AGENT_OFFICE_GITLAB_USER: login.username, AGENT_OFFICE_GITLAB_TOKEN: login.token } };
}
