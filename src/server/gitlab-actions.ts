// What people do from a GitLab floor's boards: comment, label, close, merge, take an issue for a
// worker, and the review panel's review. gitlab-gh.ts hands these `gh` commands here. They act as
// the GitLab identity an admin ticked "Board actions act as this identity" on in ☰ → Secrets (a
// person's own token), never as a worker's, so GitLab shows who did it. Without one they're refused
// with what to do.
//
// On GitHub a pull request is an issue too, so github.ts comments on and labels both the same way;
// on GitLab issue #4 and merge request !4 are different things. github.ts says which it means with
// an X-Agent-Office-Kind header on those calls (GitHub ignores it), read here by kindOf.

import { readFileSync } from 'node:fs';
import type { GitLabApi } from './gitlab-gh.js';

class ActionError extends Error {}

/** The header github.ts sends with comments and label changes, saying whether `n` is an issue or a pull request. */
export const KIND_HEADER = 'X-Agent-Office-Kind';

/** Every value of a flag that can repeat (`-f labels[]=a -f labels[]=b`), and `--name=value` ones. */
export function flagValues(args: string[], ...names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (names.includes(a) && i + 1 < args.length) out.push(args[++i]);
    else for (const n of names) if (n.startsWith('--') && a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
  }
  return out;
}

/** The `key=value` fields of `gh api -f`/`-F`, by key (a repeated key, like labels[], collects). */
function fieldsOf(args: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of flagValues(args, '-f', '-F', '--raw-field', '--field')) {
    const eq = f.indexOf('=');
    if (eq < 1) continue;
    const k = f.slice(0, eq);
    out.set(k, [...(out.get(k) ?? []), f.slice(eq + 1)]);
  }
  return out;
}

/** Whether github.ts meant an issue or a pull request: issue unless it said pull. */
export function kindOf(args: string[]): 'issue' | 'pull' {
  return flagValues(args, '-H', '--header').some((h) => new RegExp(`^${KIND_HEADER}:\\s*pull$`, 'i').test(h)) ? 'pull' : 'issue';
}

const positive = (v: string | undefined) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new ActionError(`Not an issue or merge request number: ${v}`);
  return n;
};

export class GitLabActions {
  /** The project's labels and their colors, for what a label change answers. */
  private colors?: { at: number; map: Promise<Map<string, string>> };

  constructor(
    /** As the identity board actions act as. */
    private api: GitLabApi,
  ) {}

  /** Where an issue (or merge request) lives, inside the project. */
  private path(kind: 'issue' | 'pull', n: number) {
    return `/${kind === 'pull' ? 'merge_requests' : 'issues'}/${n}`;
  }

  private url(kind: 'issue' | 'pull', n: number, note?: number) {
    return `${this.api.remote.url}/-/${kind === 'pull' ? 'merge_requests' : 'issues'}/${n}${note ? `#note_${note}` : ''}`;
  }

  private put(rest: string, body: Record<string, unknown>) {
    return this.api.call('PUT', `projects/${encodeURIComponent(this.api.remote.path)}${rest}`, body).then((r) => r.data);
  }

  private post(rest: string, body: Record<string, unknown>) {
    return this.api.call('POST', `projects/${encodeURIComponent(this.api.remote.path)}${rest}`, body).then((r) => r.data);
  }

  /** A comment, as github.ts's --jq on GitHub's answer prints it. */
  private async note(kind: 'issue' | 'pull', n: number, body: string) {
    if (!body.trim()) throw new ActionError('Say something to comment');
    const made = await this.post(`${this.path(kind, n)}/notes`, { body });
    return { id: String(made.id), author: { login: made.author?.username ?? this.api.who().username }, body: String(made.body ?? body), createdAt: made.created_at ?? new Date().toISOString(), url: this.url(kind, n, made.id) };
  }

  private async labelColors(): Promise<Map<string, string>> {
    if (!this.colors || Date.now() - this.colors.at > 60_000) {
      const map = this.api.all('/labels?with_counts=false').then((list) => new Map(list.map((l: any) => [String(l.name), String(l.color ?? '#888888').replace(/^#/, '')])));
      this.colors = { at: Date.now(), map };
      map.catch(() => (this.colors = undefined));
    }
    return this.colors.map;
  }

  /** An issue's or merge request's labels as GitHub's labels endpoint answers: [{name, color}]. */
  private async labelsOut(names: unknown): Promise<string> {
    const colors = await this.labelColors().catch(() => new Map<string, string>());
    const list = (Array.isArray(names) ? names : []).map((l: any) => (typeof l === 'string' ? l : String(l?.name ?? '')));
    return JSON.stringify(list.map((name) => ({ name, color: colors.get(name) ?? '888888' })));
  }

  /** Reads the labels an issue or merge request has now (github.ts's GET of …/issues/N/labels). */
  async labels(kind: 'issue' | 'pull', n: number): Promise<string> {
    return this.labelsOut((await this.api.get(this.path(kind, n))).labels);
  }

  /** The `gh` write commands github.ts runs. Resolves to what gh would have printed. */
  async run(args: string[]): Promise<string> {
    const [a, b] = args;
    if (a === 'api') {
      const method = (args[args.indexOf('--method') + 1] ?? 'GET').toUpperCase();
      const path = args.find((x, i) => i > 0 && x.startsWith('repos/')) ?? '';
      const fields = fieldsOf(args);
      let m = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/comments$/.exec(path);
      if (m && method === 'POST') return JSON.stringify(await this.note(kindOf(args), positive(m[1]), fields.get('body')?.[0] ?? ''));
      m = /^repos\/\{owner\}\/\{repo\}\/pulls\/(\d+)\/reviews$/.exec(path);
      if (m && method === 'POST') {
        // The review panel's review: a comment on the merge request, its text read from the file it names.
        const raw = fields.get('body')?.[0] ?? '';
        const body = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
        return `${(await this.note('pull', positive(m[1]), body)).url}\n`;
      }
      m = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/labels$/.exec(path);
      if (m && method === 'POST') {
        const add = (fields.get('labels[]') ?? []).filter((l) => l.trim());
        if (add.some((l) => l.includes(','))) throw new ActionError("GitLab label names can't have a comma in them");
        const kind = kindOf(args);
        return this.labelsOut((await this.put(this.path(kind, positive(m[1])), { add_labels: add.join(',') })).labels);
      }
      m = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/labels\/(.+)$/.exec(path);
      if (m && method === 'DELETE') {
        const kind = kindOf(args);
        return this.labelsOut((await this.put(this.path(kind, positive(m[1])), { remove_labels: decodeURIComponent(m[2]) })).labels);
      }
      // A new issue and a new label, from the issues board (github-create.ts).
      if (path === 'repos/{owner}/{repo}/issues' && method === 'POST') {
        const labels = (fields.get('labels[]') ?? []).filter((l) => l.trim());
        if (labels.some((l) => l.includes(','))) throw new ActionError("GitLab label names can't have a comma in them");
        const made = await this.post('/issues', { title: fields.get('title')?.[0] ?? '', description: fields.get('body')?.[0] ?? '', ...(labels.length ? { labels: labels.join(',') } : {}) });
        return JSON.stringify({ number: made.iid, url: made.web_url ?? this.url('issue', made.iid) });
      }
      if (path === 'repos/{owner}/{repo}/labels' && method === 'POST') {
        const name = fields.get('name')?.[0] ?? '';
        if (name.includes(',')) throw new ActionError("GitLab label names can't have a comma in them");
        const description = fields.get('description')?.[0];
        const made = await this.post('/labels', { name, color: `#${(fields.get('color')?.[0] ?? '888888').replace(/^#/, '')}`, ...(description ? { description } : {}) });
        this.colors = undefined;
        return JSON.stringify({ name: made.name ?? name, color: String(made.color ?? '#888888').replace(/^#/, ''), description: made.description || undefined });
      }
      throw new ActionError(`The office can't do that on a GitLab floor (gh api --method ${method} ${path.split('?')[0]})`);
    }
    if ((a === 'issue' || a === 'pr') && b === 'close') return this.close(a === 'pr' ? 'pull' : 'issue', positive(args[2]), args);
    if (a === 'pr' && b === 'merge') return this.merge(positive(args[2]), args);
    if (a === 'issue' && b === 'edit' && flagValues(args, '--add-assignee').includes('@me')) return this.claim(positive(args[2]));
    throw new ActionError(`The office can't do that on a GitLab floor yet (gh ${args.slice(0, 2).join(' ')})`);
  }

  /** Closes an issue, or a merge request without merging it, with its comment first; a merge request's branch goes too when asked. */
  private async close(kind: 'issue' | 'pull', n: number, args: string[]): Promise<string> {
    const comment = flagValues(args, '--comment')[0];
    if (comment?.trim()) await this.note(kind, n, comment);
    const closed = await this.put(this.path(kind, n), { state_event: 'close' });
    if (kind === 'pull' && args.includes('--delete-branch') && closed?.source_branch && closed.source_project_id === closed.target_project_id) {
      await this.api.call('DELETE', `projects/${encodeURIComponent(this.api.remote.path)}/repository/branches/${encodeURIComponent(closed.source_branch)}`).catch((err: Error) => {
        // Gone already is what was asked for.
        if (!/no such thing/.test(err.message)) throw err;
      });
    }
    return '';
  }

  /** Merges a merge request, squashed or not, or (--auto) once its pipeline passes. */
  private async merge(n: number, args: string[]): Promise<string> {
    const auto = args.includes('--auto');
    const body: Record<string, unknown> = { squash: args.includes('--squash'), should_remove_source_branch: args.includes('--delete-branch') };
    // auto_merge is GitLab 17's name for it; merge_when_pipeline_succeeds the older one.
    if (auto) Object.assign(body, { auto_merge: true, merge_when_pipeline_succeeds: true });
    try {
      await this.put(`/merge_requests/${n}/merge`, body);
    } catch (err) {
      const said = (err as Error).message;
      if (/answered 40[56]/.test(said)) throw new ActionError(`GitLab won't merge !${n} yet: ${said.replace(/^.*?answered 40[56]:?\s*/, '') || 'it has conflicts, an unfinished pipeline, missing approvals or open threads'}`);
      if (/answered 409/.test(said)) throw new ActionError(`!${n} changed while you looked at it: look again, then merge`);
      throw err;
    }
    return '';
  }

  /** A worker took the issue: it's assigned to whoever board actions act as, beside whoever had it. */
  private async claim(n: number): Promise<string> {
    const [me, issue] = await Promise.all([this.api.call('GET', 'user').then((r) => r.data), this.api.get(`/issues/${n}`)]);
    const ids: number[] = (issue.assignees ?? []).map((a: any) => Number(a.id)).filter((id: number) => Number.isSafeInteger(id));
    if (!ids.includes(Number(me.id))) await this.put(`/issues/${n}`, { assignee_ids: [...ids, Number(me.id)] });
    return '';
  }
}
