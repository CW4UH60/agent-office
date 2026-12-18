// The office talks about GitHub's pull requests. On a floor whose project is on a GitLab they're
// merge requests, numbered !12 rather than #12: this puts GitLab's words in what the office says
// there (toasts, desk hints, badges, the windows' titles and buttons).

/** `text` in GitLab's words: "PR #12" → "MR !12", "pull request" → "merge request", "PR board" → "MR board", "on GitHub" → "on GitLab". */
export function mrWords(text: string): string {
  return text
    .replace(/\bPRs\b/g, 'MRs')
    .replace(/\bPR #(\d+|\{\{\w+\}\})/g, 'MR !$1')
    .replace(/\bPR\b/g, 'MR')
    .replace(/\bPull Requests\b/g, 'Merge Requests')
    .replace(/\bPull Request\b/g, 'Merge Request')
    .replace(/\b([Pp])ull requests\b/g, (_m, p: string) => `${p === 'P' ? 'M' : 'm'}erge requests`)
    .replace(/\b([Pp])ull request\b/g, (_m, p: string) => `${p === 'P' ? 'M' : 'm'}erge request`)
    .replace(/\b([Mm])erge request #(\d+|\{\{\w+\}\})/g, '$1erge request !$2')
    .replace(/\ba MR\b/g, 'an MR')
    .replace(/\b(on|from) GitHub\b/g, '$1 GitLab');
}

/** What a board window says, on a GitLab floor: GitLab's words, and GitLab wherever it names GitHub. */
export function gitlabWords(text: string): string {
  return mrWords(text).replace(/\bGitHub\b/g, 'GitLab');
}

/**
 * A prompt for a worker on a GitLab floor: GitLab's words, and glab (which the office signs in as
 * the worker there) where it says gh.
 */
export function glabText(text: string): string {
  return mrWords(
    text
      // glab mr view --comments shows the comments on lines of code too.
      .replace(/, and the comments on lines of code with `gh api repos\/\S+?\/pulls\/\S+?\/comments`/g, ' (it shows the comments on lines of code too)')
      .replace(/`?gh api repos\/\S+?\/pulls\/(\S+?)\/comments`?/g, '`glab mr view $1 --comments`')
      .replace(/\bgh pr checks \S+ --watch\b/g, 'glab ci status --live')
      .replace(/\bgh pr checks\b/g, 'glab ci status')
      .replace(/\bgh pr merge (\S+) --squash/g, 'glab mr merge $1 --yes --squash')
      .replace(/\bgh pr merge (\S+) --rebase/g, 'glab mr merge $1 --yes --rebase')
      .replace(/\bgh pr merge (\S+) --merge/g, 'glab mr merge $1 --yes')
      .replace(/\bgh pr (view|diff|checkout|merge|create|list|comment|close|edit|reopen)\b/g, 'glab mr $1')
      .replace(/\bgh issue (view|list|comment|close|create|edit|reopen)\b/g, 'glab issue $1')
      .replace(/(glab mr merge \S+[^\n`]*?) --delete-branch/g, '$1 --remove-source-branch')
      .replace(/(glab mr merge \S+[^\n`]*?) --repo [^\s`]+/g, '$1')
      .replace(/\bthe gh CLI\b/g, 'the glab CLI')
      .replace(/\bGitHub\b/g, 'GitLab'),
  );
}

/** Whether a project's origin is a GitLab rather than GitHub: any https or ssh remote whose host isn't github.com. */
export function onGitLab(remote: string | undefined | null): boolean {
  const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)/i.exec(String(remote ?? '').trim())?.[1]?.toLowerCase();
  return !!host && host.includes('.') && !/(^|\.)github\.com$/.test(host);
}
