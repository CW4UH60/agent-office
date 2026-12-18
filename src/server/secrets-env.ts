// How what ☰ → Secrets grants a worker (see secrets.ts) goes into the environment it starts with.
import type { Stored } from './secrets-rules.js';

/** Adds a setting to the git config a process gets from its environment (git 2.31 and later). */
function addGitConfig(env: Record<string, string>, key: string, value: string) {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  const i = Number.isInteger(n) && n >= 0 ? n : 0;
  env[`GIT_CONFIG_KEY_${i}`] = key;
  env[`GIT_CONFIG_VALUE_${i}`] = value;
  env.GIT_CONFIG_COUNT = String(i + 1);
}

/** The variable a GitLab's token is in, for git's credential helper: GITLAB_TOKEN_GITLAB_EXAMPLE_COM. */
export const gitlabTokenVar = (host: string) => `GITLAB_TOKEN_${host.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/**
 * Puts `mine` (already picked for this worker, most pointed first) in `env`. `valueOf` opens a value;
 * `writeFile` puts a File secret where the worker finds it. Returns what went in, by id and by name.
 */
export function fillEnv(
  mine: Stored[],
  env: Record<string, string>,
  valueOf: (s: Stored) => string | undefined,
  writeFile: (name: string, value: string) => string | undefined,
): { items: Record<string, number>; given: string[] } {
  const given: string[] = [];
  const items: Record<string, number> = {};
  let identity = false;
  // Identities first, so a plain variable granted by name (a GITLAB_TOKEN of its own, say) has the last word.
  for (const s of mine.filter((x) => x.kind === 'gitlab')) {
    const token = valueOf(s);
    if (token === undefined || !s.gitlab) continue;
    const { host, username, name, email } = s.gitlab;
    const tokenVar = gitlabTokenVar(host);
    env[tokenVar] = token;
    if (!identity) {
      // The most pointed one is who the worker is: glab's sign-in, and the name on its commits.
      identity = true;
      env.GITLAB_TOKEN = token;
      env.GITLAB_HOST = `https://${host}`; // the form glab's own docs give for a self-managed GitLab
      env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = name;
      env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = email;
      // In git's settings too, so a worker that asks `git config user.name` before committing finds who it is.
      addGitConfig(env, 'user.name', name);
      addGitConfig(env, 'user.email', email);
    }
    // git push and fetch over https sign in with it too. The empty helper first drops whatever
    // helpers the machine has for this host, so a login saved there isn't used in its place.
    addGitConfig(env, `credential.https://${host}.helper`, '');
    addGitConfig(env, `credential.https://${host}.helper`, `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' '${username.replace(/[^A-Za-z0-9_.-]/g, '')}' "$${tokenVar}"; }; f`);
    items[s.id] = s.version;
    given.push(`${username}@${host}`);
  }
  for (const s of mine.filter((x) => x.kind !== 'gitlab')) {
    const value = valueOf(s);
    if (value === undefined) continue;
    if (s.kind === 'file') {
      const file = writeFile(s.name, value);
      if (!file) continue;
      env[s.name] = file;
    } else env[s.name] = value;
    items[s.id] = s.version;
    given.push(s.name);
  }
  return { items, given };
}
