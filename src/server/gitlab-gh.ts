// The boards on a floor whose project is on a GitLab (remote-floors.ts). The office's GitHub class
// (github.ts) asks everything it shows through one function that runs `gh`; on a GitLab floor that
// function is this one, which answers the same `gh` commands from GitLab's REST API, in gh's own
// output. So the issue and merge request boards, the PR window, the merge gong and "go home once
// merged" work on a GitLab floor with none of the GitHub code changed.
//
// It talks only to the floor's own GitLab, as one of the office's GitLab identities for it (☰ →
// Secrets): the one the floor was cloned as, else the first for that host. A redirect is never
// followed, so the token can't be carried to another host.

import type { Remote } from '../shared/remotes.js';
import type { RemoteLogin } from './remote-floors.js';
import { GitLabActions, kindOf } from './gitlab-actions.js';

type Fetch = typeof fetch;
/** gh's signature, as github.ts calls it. */
export type GhRunner = (args: string[], cwd: string, timeout?: number, env?: Record<string, string>) => Promise<string>;

const API_TIMEOUT_MS = 20_000;
/** At most this many of a list are read, however many pages GitLab has. */
const MAX_ITEMS = 500;
/** Open merge requests whose pipeline and approvals are read for the board, newest first. */
const DETAILED_OPEN = 40;

/** Who the office asks as: an identity, or why there's none. */
export type LoginFor = () => RemoteLogin | string;

class GitLabError extends Error {}

/** The project's GitLab REST API, as one identity. */
export class GitLabApi {
  constructor(
    readonly remote: Remote,
    private login: LoginFor,
    readonly fetchFn: Fetch = fetch,
  ) {}

  /** The identity asked as, or throws why there's none. */
  who(): RemoteLogin {
    const l = this.login();
    if (typeof l === 'string') throw new GitLabError(l);
    return l;
  }

  private project(rest = ''): string {
    return `projects/${encodeURIComponent(this.remote.path)}${rest}`;
  }

  /** One request; resolves to the parsed body and the response's headers. */
  async call(method: string, path: string, body?: Record<string, unknown>, timeout = API_TIMEOUT_MS): Promise<{ data: any; headers: Headers }> {
    const login = this.who();
    const url = `https://${this.remote.host}/api/v4/${path}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: { 'PRIVATE-TOKEN': login.token, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new GitLabError(`Couldn't reach ${this.remote.host}: ${(err as Error).message}`);
    }
    const text = await res.text().catch(() => '');
    if (res.status >= 200 && res.status < 300) {
      let data: any = text;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        // a diff, or plain text
      }
      return { data, headers: res.headers };
    }
    throw new GitLabError(this.why(res.status, text, login));
  }

  /** What went wrong, in terms of what to do about it. */
  private why(status: number, text: string, login: RemoteLogin): string {
    let said = '';
    try {
      const j = JSON.parse(text);
      said = typeof j.message === 'string' ? j.message : typeof j.error === 'string' ? j.error : j.message ? JSON.stringify(j.message) : '';
    } catch {
      said = text.trim().slice(0, 200);
    }
    const { host, path } = this.remote;
    if (status === 401) return `${host} turned down ${login.username}'s token. Put a new value in ☰ → 🗝️ Secrets`;
    if (status === 403) return `${host} didn't let ${login.username} do that${said ? `: ${said}` : ''}`;
    if (status === 404) return `${host} has no such thing in ${path} that ${login.username} can see${said ? ` (${said})` : ''}`;
    if (status >= 300 && status < 400) return `${host} answered with a redirect, which the office doesn't follow`;
    return `${host} answered ${status}${said ? `: ${said}` : ''}`;
  }

  /** GET within the project. */
  async get(rest: string): Promise<any> {
    return (await this.call('GET', this.project(rest))).data;
  }

  /** A write within the project; resolves to what GitLab answered. */
  async send(method: 'POST' | 'PUT' | 'DELETE', rest: string, body?: Record<string, unknown>): Promise<any> {
    return (await this.call(method, this.project(rest), body)).data;
  }

  /** Every page of a list within the project (or of `path` outside it), up to `max` items. */
  async all(rest: string, max = MAX_ITEMS, outside = false): Promise<any[]> {
    const out: any[] = [];
    const sep = rest.includes('?') ? '&' : '?';
    for (let page = 1; out.length < max; page++) {
      const per = Math.min(100, max - out.length);
      const { data, headers } = await this.call('GET', `${outside ? rest : this.project(rest)}${sep}per_page=${per}&page=${page}`);
      const list = Array.isArray(data) ? data : [];
      out.push(...list);
      const next = headers.get('x-next-page');
      if (!list.length || list.length < per || (headers.has('x-next-page') && !next)) break;
    }
    return out.slice(0, max);
  }
}

// --- gh's shapes, from GitLab's ----------------------------------------------------------------

const login = (u: any) => ({ login: String(u?.username ?? 'ghost') });
const labelOf = (l: any) => (typeof l === 'string' ? { name: l, color: '888888' } : { name: String(l?.name ?? ''), color: String(l?.color ?? '#888888').replace(/^#/, ''), description: l?.description || undefined });
const stateOf = (s: string) => (s === 'merged' ? 'MERGED' : s === 'opened' ? 'OPEN' : 'CLOSED');
const noteUrl = (web: string, id: number) => `${web}#note_${id}`;

/**
 * A GitLab job's or pipeline's status as one entry of gh's statusCheckRollup. A job that may fail
 * without failing the pipeline is neutral when it does, and a manual job nobody ran is skipped.
 */
export function checkOfStatus(name: string, status: string, url?: string, allowFailure = false): Record<string, unknown> {
  const s = String(status ?? '').toLowerCase();
  const done = (conclusion: string) => ({ name, status: 'COMPLETED', conclusion, detailsUrl: url });
  if (s === 'success') return done('SUCCESS');
  if (s === 'failed') return done(allowFailure ? 'NEUTRAL' : 'FAILURE');
  if (s === 'canceled' || s === 'canceling') return done('CANCELLED');
  if (s === 'skipped') return done('SKIPPED');
  if (s === 'manual') return done('NEUTRAL');
  return { name, status: 'IN_PROGRESS', conclusion: '', detailsUrl: url };
}

/** The issues a merge request's description closes, by GitLab's default closing pattern ("Closes #12", "fixes #3, #4"). */
export function closingIssues(description: string): number[] {
  const out = new Set<number>();
  const said = /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)\b:?\s+((?:#\d+(?:\s*,\s*|\s+and\s+|\s*)?)+)/gi;
  for (const m of String(description ?? '').matchAll(said)) for (const n of m[1].matchAll(/#(\d+)/g)) out.add(Number(n[1]));
  return [...out].filter((n) => Number.isSafeInteger(n) && n > 0);
}

/** What GitHub calls a pull request's review decision, from GitLab's approvals. */
function decisionOf(a: any): string {
  if (!a) return '';
  if (a.approved && (a.approved_by ?? []).length) return 'APPROVED';
  if (Number(a.approvals_left ?? 0) > 0) return 'REVIEW_REQUIRED';
  return '';
}

/** GitHub's mergeable and mergeStateStatus, from GitLab's detailed_merge_status. */
export function mergeStateOf(mr: any): { mergeable: string; mergeStateStatus: string } {
  const d = String(mr?.detailed_merge_status ?? mr?.merge_status ?? '').toLowerCase();
  if (mr?.has_conflicts || d === 'conflict' || d === 'cannot_be_merged') return { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  if (d === 'mergeable' || d === 'can_be_merged') return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  if (d === 'need_rebase') return { mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' };
  if (d === 'draft_status') return { mergeable: 'MERGEABLE', mergeStateStatus: 'DRAFT' };
  if (['ci_must_pass', 'not_approved', 'discussions_not_resolved', 'blocked_status', 'jira_association_missing', 'requested_changes', 'merge_request_blocked', 'security_policy_violations'].includes(d)) return { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' };
  return { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
}

/** A comment (a note on an issue or merge request) as gh lists it. */
const commentOf = (n: any, web: string) => ({ id: String(n.id), author: login(n.author), body: String(n.body ?? ''), createdAt: n.created_at ?? '', url: noteUrl(web, n.id) });

/** One file of a merge request's diff, as `git diff` prints it. */
export function unifiedDiff(d: any): string {
  const a = d.old_path ?? d.new_path;
  const b = d.new_path ?? d.old_path;
  const head = [`diff --git a/${a} b/${b}`];
  if (d.new_file) head.push(`new file mode ${d.b_mode ?? '100644'}`);
  if (d.deleted_file) head.push(`deleted file mode ${d.a_mode ?? '100644'}`);
  if (d.renamed_file) head.push(`rename from ${a}`, `rename to ${b}`);
  const body = String(d.diff ?? '');
  if (body) head.push(`--- ${d.new_file ? '/dev/null' : `a/${a}`}`, `+++ ${d.deleted_file ? '/dev/null' : `b/${b}`}`);
  return `${head.join('\n')}\n${body}${body && !body.endsWith('\n') ? '\n' : ''}`;
}

/** The value after a flag (`--state open`), if it's there. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The number in `pr view 12`, `pr view <its URL>` or `issue view 12`: a positive integer, or it throws. */
function numberAt(args: string[], i: number): number {
  const url = /\/(?:merge_requests|pull|issues)\/(\d+)(?:[/?#]|$)/.exec(args[i] ?? '');
  const n = Number(url ? url[1] : args[i]);
  if (!Number.isSafeInteger(n) || n < 1) throw new GitLabError(`Not an issue or merge request number: ${args[i]}`);
  return n;
}

const LIST_STATE: Record<string, string> = { open: 'opened', closed: 'closed', merged: 'merged', all: 'all' };

/**
 * Answers the `gh` commands github.ts runs, from the GitLab API. What github.ts gets back is what gh
 * would print: JSON for --json, a line per item for `api … --jq`, plain text for a diff.
 */
export class GitLabGh {
  /** Merge requests' pipelines and approvals, by iid and the commit they were read at. */
  private detail = new Map<number, { sha: string; at: number; rollup: unknown[]; decision: string }>();

  /** Comments, labels, closing, merging and claiming: as whoever board actions act as (gitlab-actions.ts). */
  readonly actions?: GitLabActions;
  /** The same, as people who act as their own identity (Floor.actingAs), by username. */
  private own = new Map<string, { token: string; actions: GitLabActions }>();

  constructor(
    readonly api: GitLabApi,
    /** As the identity board actions act as, when the office has one. */
    private actor?: GitLabApi,
  ) {
    if (actor) this.actions = new GitLabActions(actor);
  }

  run: GhRunner = async (args, _cwd, _timeout, env) => {
    const [a, b] = args;
    // A worker's merge request, opened from its desk or the Changes window (workers/pr.ts, changes.ts).
    if (a === 'pr' && b === 'create') return this.create(args, env);
    if (a === 'pr' && b === 'edit') return this.edit(numberAt(args, 2), args, env);
    const head = a === 'pr' && b === 'list' ? flag(args, '--head') : undefined;
    if (head) return JSON.stringify(await this.byBranch(head));
    const writes = (a === 'api' && args.includes('--method')) || ((a === 'issue' || a === 'pr') && (b === 'close' || b === 'merge')) || (a === 'issue' && b === 'edit');
    if (writes) {
      const actions = this.actionsFor(env);
      if (!actions) throw new GitLabError(`The office can't do that on a GitLab floor (gh ${args.slice(0, 2).join(' ')})`);
      return actions.run(args);
    }
    if (a === 'issue' && b === 'list') return JSON.stringify(await this.issues(flag(args, '--state') ?? 'open', Number(flag(args, '--limit') ?? 30)));
    if (a === 'pr' && b === 'list') return JSON.stringify(await this.pulls(flag(args, '--state') ?? 'open', Number(flag(args, '--limit') ?? 30)));
    if (a === 'repo' && b === 'view') return JSON.stringify(await this.repo());
    if (a === 'pr' && b === 'view') {
      const p = await this.pull(numberAt(args, 2));
      return flag(args, '--jq') === '.body' ? `${p.body}\n` : JSON.stringify(p);
    }
    if (a === 'pr' && b === 'diff') return this.diff(numberAt(args, 2));
    if (a === 'issue' && b === 'view') return JSON.stringify(await this.issue(numberAt(args, 2)));
    if (a === 'api') return this.read(b ?? '', args, env);
    throw new GitLabError(`The office can't do that on a GitLab floor yet (gh ${args.slice(0, 2).join(' ')})`);
  };

  /** `gh api <path>` reads github.ts makes, answered as its --jq would print them. */
  private async read(path: string, args: string[], env?: Record<string, string>): Promise<string> {
    // Who comments from the office appear as: the person acting as their own identity, else whoever
    // board actions act as, else the floor's identity.
    const own = env?.AGENT_OFFICE_GITLAB_TOKEN && env.AGENT_OFFICE_GITLAB_USER;
    if (path === 'user' && own) return `${own}\n`;
    if (path === 'user') {
      let api = this.api;
      try {
        this.actor?.who();
        api = this.actor ?? this.api;
      } catch {
        // nobody picked: the floor's own
      }
      return `${(await api.call('GET', 'user')).data.username}\n`;
    }
    const labelsOf = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/labels\b/.exec(path);
    const actions = this.actionsFor(env);
    if (labelsOf && actions) return actions.labels(kindOf(args), Number(labelsOf[1]));
    const lines = (items: unknown[]) => items.map((x) => `${JSON.stringify(x)}\n`).join('');
    if (/^repos\/\{owner\}\/\{repo\}\/labels\b/.test(path)) {
      const list = await this.api.all('/labels?with_counts=false');
      return lines(list.map((l) => ({ name: l.name, color: String(l.color ?? '#888888').replace(/^#/, ''), description: l.description ?? '' })));
    }
    const comments = /^repos\/\{owner\}\/\{repo\}\/pulls\/(\d+)\/comments\b/.exec(path);
    if (comments) return lines(await this.lineComments(Number(comments[1])));
    throw new GitLabError(`The office can't read that on a GitLab floor (gh api ${path.split('?')[0]})`);
  }

  private async issues(state: string, limit: number) {
    const s = LIST_STATE[state] ?? 'opened';
    const list = await this.api.all(`/issues?state=${s}&with_labels_details=true&order_by=updated_at&sort=desc`, Math.max(1, Math.min(limit, MAX_ITEMS)));
    return list.map((i) => ({
      number: i.iid,
      title: i.title,
      state: i.state === 'opened' ? 'OPEN' : 'CLOSED',
      url: i.web_url,
      author: login(i.author),
      labels: (i.labels ?? []).map(labelOf),
      assignees: (i.assignees ?? (i.assignee ? [i.assignee] : [])).map(login),
      createdAt: i.created_at,
      updatedAt: i.updated_at,
      body: String(i.description ?? ''),
      comments: Number(i.user_notes_count ?? 0),
    }));
  }

  private async pulls(state: string, limit: number) {
    const s = LIST_STATE[state] ?? 'opened';
    const list = await this.api.all(`/merge_requests?state=${s}&with_labels_details=true&order_by=updated_at&sort=desc`, Math.max(1, Math.min(limit, MAX_ITEMS)));
    // The board shows each open one's pipeline and whether it's approved: GitLab's list has neither.
    const open = list.filter((m) => m.state === 'opened').slice(0, DETAILED_OPEN);
    const details = new Map(await Promise.all(open.map(async (m) => [m.iid, await this.boardDetail(m)] as const)));
    return list.map((m) => {
      const d = details.get(m.iid);
      return {
        number: m.iid,
        title: m.title,
        state: stateOf(m.state),
        isDraft: !!(m.draft ?? m.work_in_progress),
        url: m.web_url,
        author: login(m.author),
        labels: (m.labels ?? []).map(labelOf),
        reviewDecision: d?.decision ?? '',
        headRefName: m.source_branch ?? '',
        headRefOid: m.sha ?? undefined,
        baseRefName: m.target_branch ?? '',
        createdAt: m.created_at ?? '',
        updatedAt: m.updated_at ?? m.created_at ?? '',
        additions: 0,
        deletions: 0,
        statusCheckRollup: d?.rollup ?? [],
        body: String(m.description ?? ''),
        closingIssuesReferences: closingIssues(m.description).map((number) => ({ number })),
      };
    });
  }

  /** An open merge request's latest pipeline and approvals, read again only when its commit or a minute has passed. */
  private async boardDetail(m: any) {
    const had = this.detail.get(m.iid);
    if (had && had.sha === m.sha && Date.now() - had.at < 60_000) return had;
    const [pipes, approvals] = await Promise.all([this.api.get(`/merge_requests/${m.iid}/pipelines?per_page=1`).catch(() => []), this.api.get(`/merge_requests/${m.iid}/approvals`).catch(() => undefined)]);
    const p = Array.isArray(pipes) ? pipes[0] : undefined;
    const d = { sha: m.sha, at: Date.now(), rollup: p ? [checkOfStatus('pipeline', p.status, p.web_url)] : [], decision: decisionOf(approvals) };
    this.detail.set(m.iid, d);
    return d;
  }

  private async repo() {
    const p = await this.api.get('');
    const method = String(p.merge_method ?? 'merge');
    return {
      nameWithOwner: String(p.path_with_namespace ?? this.api.remote.path),
      squashMergeAllowed: p.squash_option !== 'never',
      // GitLab merges one way per project: a merge commit, or (rebase_merge, ff) the branch's own commits.
      mergeCommitAllowed: method === 'merge',
      rebaseMergeAllowed: method !== 'merge',
    };
  }

  private async pull(n: number) {
    const [mr, notes, approvals, commits] = await Promise.all([
      this.api.get(`/merge_requests/${n}`),
      this.api.all(`/merge_requests/${n}/notes?sort=asc&order_by=created_at`),
      this.api.get(`/merge_requests/${n}/approvals`).catch(() => undefined),
      this.api.all(`/merge_requests/${n}/commits`, 250),
    ]);
    const pipeline = mr.head_pipeline;
    const jobs = pipeline?.id ? await this.api.all(`/pipelines/${pipeline.id}/jobs?include_retried=false`, 200).catch(() => []) : [];
    const web = String(mr.web_url ?? '');
    const at = (x: any) => x.created_at ?? '';
    return {
      number: mr.iid,
      url: web,
      body: String(mr.description ?? ''),
      state: stateOf(mr.state),
      isDraft: !!(mr.draft ?? mr.work_in_progress),
      reviewDecision: decisionOf(approvals),
      headRefName: mr.source_branch,
      baseRefName: mr.target_branch,
      ...mergeStateOf(mr),
      commits,
      // The conversation: line comments are their own list (read), and GitLab's own notes ("added 1 commit") aren't anyone's.
      comments: notes.filter((x) => !x.system && x.type !== 'DiffNote').map((x) => commentOf(x, web)),
      // An approval is a review with nothing to say.
      reviews: (approvals?.approved_by ?? []).map((a: any) => ({ id: `approval-${a.user?.id ?? a.user?.username}`, author: login(a.user), body: '', submittedAt: at(a) || mr.updated_at, state: 'APPROVED' })),
      statusCheckRollup: jobs.length
        ? jobs.map((j) => ({ ...checkOfStatus(String(j.name), j.status, j.web_url, !!j.allow_failure), workflowName: j.stage }))
        : pipeline
          ? [checkOfStatus('pipeline', pipeline.status, pipeline.web_url)]
          : [],
    };
  }

  /** The comments on lines of a merge request's diff, as `gh api …/pulls/N/comments --jq` prints them. */
  private async lineComments(n: number) {
    const [mr, threads] = await Promise.all([this.api.get(`/merge_requests/${n}`), this.api.all(`/merge_requests/${n}/discussions`)]);
    const web = String(mr.web_url ?? '');
    const out: unknown[] = [];
    for (const t of threads) {
      const notes = (t.notes ?? []).filter((x: any) => x.type === 'DiffNote' && x.position && !x.system);
      const first = notes[0]?.id;
      for (const x of notes) {
        const p = x.position;
        const right = p.new_line != null;
        out.push({
          id: x.id,
          in_reply_to_id: x.id === first ? null : first,
          path: p.new_path ?? p.old_path,
          line: right ? p.new_line : (p.old_line ?? null),
          side: right ? 'RIGHT' : 'LEFT',
          body: String(x.body ?? ''),
          user: x.author?.username ?? 'ghost',
          created_at: x.created_at,
          html_url: noteUrl(web, x.id),
        });
      }
    }
    return out;
  }

  private async diff(n: number): Promise<string> {
    let files: any[];
    try {
      files = await this.api.all(`/merge_requests/${n}/diffs`, 3000);
    } catch (err) {
      // Older GitLab (before 15.7) has the diff only on /changes.
      if (!/no such thing/.test((err as Error).message)) throw err;
      files = (await this.api.get(`/merge_requests/${n}/changes`)).changes ?? [];
    }
    return files.map(unifiedDiff).join('');
  }

  /**
   * Board actions as the person taking them, when the office handed over their own identity
   * (Floor.actingAs puts it in `env`), else as whoever board actions act as for everyone.
   */
  private actionsFor(env?: Record<string, string>): GitLabActions | undefined {
    const username = env?.AGENT_OFFICE_GITLAB_USER;
    const token = env?.AGENT_OFFICE_GITLAB_TOKEN;
    if (!username || !token) return this.actions;
    const had = this.own.get(username);
    if (had?.token === token) return had.actions;
    const { remote, fetchFn } = this.api;
    const actions = new GitLabActions(new GitLabApi(remote, () => ({ host: remote.host, username, token }), fetchFn));
    this.own.set(username, { token, actions });
    return actions;
  }

  /** Opening or changing a worker's merge request: as the GitLab identity the office handed over for it (Floor.prAs), else the floor's. */
  private as(env?: Record<string, string>): GitLabApi {
    const username = env?.AGENT_OFFICE_GITLAB_USER;
    const token = env?.AGENT_OFFICE_GITLAB_TOKEN;
    const { remote, fetchFn } = this.api;
    return username && token ? new GitLabApi(remote, () => ({ host: remote.host, username, token }), fetchFn) : this.api;
  }

  /** The open merge requests from a branch, as `gh pr list --head` lists them. */
  private async byBranch(branch: string) {
    return (await this.api.all(`/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`, 5)).map((m) => ({ number: m.iid, url: m.web_url }));
  }

  /** `gh pr create --head B [--base T] --title … --body …`: prints the new merge request's URL, or the one its branch already has. */
  private async create(args: string[], env?: Record<string, string>): Promise<string> {
    const head = flag(args, '--head');
    if (!head) throw new GitLabError('Say which branch the merge request is from');
    const target = flag(args, '--base') ?? String((await this.api.get('')).default_branch ?? 'main');
    try {
      const made = await this.as(env).send('POST', '/merge_requests', { source_branch: head, target_branch: target, title: flag(args, '--title') ?? head, description: flag(args, '--body') ?? '', remove_source_branch: true });
      return `${made.web_url}\n`;
    } catch (err) {
      // GitLab refuses a second one for the same branch; gh answers with the one there is.
      if (/answered 409/.test((err as Error).message)) {
        const [open] = await this.byBranch(head);
        if (open) return `${open.url}\n`;
      }
      throw err;
    }
  }

  /** `gh pr edit <n|URL> --body …` (the list of a change's merge requests across repositories). */
  private async edit(n: number, args: string[], env?: Record<string, string>): Promise<string> {
    const body = flag(args, '--body');
    if (body === undefined) throw new GitLabError(`The office can't do that on a GitLab floor (gh pr edit without --body)`);
    await this.as(env).send('PUT', `/merge_requests/${n}`, { description: body });
    return '';
  }

  private async issue(n: number) {
    const [i, notes] = await Promise.all([this.api.get(`/issues/${n}`), this.api.all(`/issues/${n}/notes?sort=asc&order_by=created_at`)]);
    const web = String(i.web_url ?? '');
    return { number: i.iid, state: i.state === 'opened' ? 'OPEN' : 'CLOSED', body: String(i.description ?? ''), comments: notes.filter((x) => !x.system).map((x) => commentOf(x, web)) };
  }
}

/**
 * The `gh` a GitLab floor's boards run: the identity the floor was cloned as (else the first the
 * office has for that host), asked again each time, so a token rotated in Secrets is used at once.
 */
export function gitlabGh(remote: Remote, logins: (host: string) => RemoteLogin[], remoteAs?: string, opts: { fetchFn?: Fetch; actAs?: (host: string) => RemoteLogin | undefined } = {}): GhRunner {
  const fetchFn = opts.fetchFn ?? fetch;
  const pick: LoginFor = () => {
    const all = logins(remote.host);
    return all.find((l) => l.username === remoteAs) ?? all[0] ?? `This project is on ${remote.host}, and the office has no GitLab identity there to read its boards with. An admin adds one in ☰ → 🗝️ Secrets`;
  };
  // Board actions act as the person's own identity when they picked one (handed over per action, see
  // GitLabGh.actionsFor), else the one an admin picked for everyone: never a worker's, and not the
  // floor's own, which nobody chose to act for people.
  const actor: LoginFor = () =>
    opts.actAs?.(remote.host) ??
    `Board actions on ${remote.host} act as a GitLab identity an admin picks, or your own: in ☰ → 🗝️ Secrets, add your own GitLab identity for ${remote.host} and tick “Board actions act as me”`;
  return new GitLabGh(new GitLabApi(remote, pick, fetchFn), new GitLabApi(remote, actor, fetchFn)).run;
}
