// The floor's GitHub boards: refreshing them, opening issues, making labels, and merging, commenting
// on, closing and labeling issues and pull requests, as whoever asks (see withGitHub; on a GitLab floor, Floor.actingAs).
import type { GitHubClientMsg } from '../../../shared/protocol.js';
import { GH_COMMENT_MAX, GH_LABEL_COLOR, GH_LABEL_DESCRIPTION_MAX, GH_LABEL_MAX, GH_TITLE_MAX } from '../../../shared/protocol.js';
import { num, str } from '../../office/input.js';
import { here } from './common.js';
import { ISSUE_CLOSED } from '../../queue-auth.js';
import type { HandlerMap, ViewPieces } from './types.js';

export const issuesView: ViewPieces['issues'] = (_ctx, floor) => floor?.github.issues ?? { items: [], fetchedAt: 0, loading: false };
export const pullsView: ViewPieces['pulls'] = (_ctx, floor) => floor?.github.pulls ?? { items: [], fetchedAt: 0, loading: false };

export const githubHandlers = {
  'gh.refresh'(ctx, c) {
    void ctx.floorOf(c)?.github.refresh();
  },
  'gh.merge'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const n = num(msg.number);
    const method = (['squash', 'merge', 'rebase'] as const).find((m) => m === msg.method);
    if (!floor || !Number.isSafeInteger(n) || n <= 0 || !method) return;
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.merge(n, method, msg.deleteBranch === true, msg.auto === true, as).then((error) => {
          ctx.sendTo(c, { t: 'gh.merged', number: n, error });
          if (error) return;
          ctx.toastFloor(floor, msg.auto ? `${who} set PR #${n} to merge once its checks pass` : `🎉 ${who} merged PR #${n}`);
          // An auto-merge rings once GitHub gets round to it and the boards see it merged.
          if (!msg.auto) floor.merged(n, who);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.merged', number: n, error }),
      floor,
    );
  },
  'gh.comment'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const n = num(msg.number);
    const kind = msg.kind === 'pull' ? 'pull' : 'issue';
    if (!floor || !Number.isSafeInteger(n) || n <= 0) return;
    const body = typeof msg.body === 'string' ? msg.body : '';
    // Refused rather than cut short: a comment that silently lost its end would read as finished.
    const invalid = !body.trim() ? 'The comment is empty' : body.length > GH_COMMENT_MAX ? `GitHub takes comments of up to ${GH_COMMENT_MAX} characters` : '';
    if (invalid) {
      ctx.sendTo(c, { t: 'gh.commented', kind, number: n, error: invalid });
      return;
    }
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.comment(kind, n, body, as).then((r) => {
          ctx.sendTo(c, { t: 'gh.commented', kind, number: n, ...r });
          if (r.comment) ctx.toastFloor(floor, `💬 ${who} commented on ${kind === 'pull' ? 'PR' : 'issue'} #${n}`);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.commented', kind, number: n, error }),
      floor,
    );
  },
  'gh.close'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const n = num(msg.number);
    const kind = msg.kind === 'issue' || msg.kind === 'pull' ? msg.kind : undefined;
    if (!floor || !Number.isSafeInteger(n) || n <= 0 || !kind) return;
    const reason = msg.reason === 'not planned' ? 'not planned' : 'completed';
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.close(kind, n, { comment: str(msg.comment, 20000).trim() || undefined, reason, deleteBranch: msg.deleteBranch === true }, as).then((error) => {
          ctx.sendTo(c, { t: 'gh.closed', kind, number: n, error });
          if (error) return;
          if (kind === 'pull') return ctx.toastFloor(floor, `${who} closed PR #${n} without merging`);
          // Nobody should be seated for an issue that's closed.
          // It's closed on the forge, by someone allowed to: whoever queued it, it comes off.
          const dropped = floor.queue.dropIssue(n, ISSUE_CLOSED) === true;
          ctx.toastFloor(floor, `${who} closed issue #${n}${reason === 'not planned' ? ' as not planned' : ''}${dropped ? ' and took it off the queue' : ''}`);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.closed', kind, number: n, error }),
      floor,
    );
  },
  'gh.labels'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const n = num(msg.number);
    const kind = msg.kind === 'issue' || msg.kind === 'pull' ? msg.kind : undefined;
    if (!floor || !Number.isSafeInteger(n) || n <= 0 || !kind) return;
    const names = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map((l) => str(l, GH_LABEL_MAX + 1)).filter((l) => l && l.length <= GH_LABEL_MAX))].slice(0, 100);
    const add = names(msg.add);
    const remove = names(msg.remove).filter((l) => !add.includes(l));
    if (!add.length && !remove.length) {
      ctx.sendTo(c, { t: 'gh.labeled', kind, number: n, error: 'No labels to change' });
      return;
    }
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.setLabels(kind, n, add, remove, as).then((r) => {
          ctx.sendTo(c, { t: 'gh.labeled', kind, number: n, ...r });
          if (r.labels) ctx.toastFloor(floor, `🏷️ ${who} labeled ${kind === 'pull' ? 'PR' : 'issue'} #${n}: ${[...add.map((l) => `+${l}`), ...remove.map((l) => `−${l}`)].join(' ')}`);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.labeled', kind, number: n, error }),
      floor,
    );
  },
  'gh.newIssue'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const id = str(msg.id, 64);
    if (!floor || !id) return;
    const title = (typeof msg.title === 'string' ? msg.title : '').trim().replace(/\s+/g, ' ');
    const body = typeof msg.body === 'string' ? msg.body.trim() : '';
    const labels = [...new Set((Array.isArray(msg.labels) ? msg.labels : []).map((l) => str(l, GH_LABEL_MAX + 1)).filter((l) => l && l.length <= GH_LABEL_MAX))].slice(0, 100);
    // Refused rather than cut short, as a comment is.
    const invalid = !title ? 'Give the issue a title' : title.length > GH_TITLE_MAX ? `A title can be up to ${GH_TITLE_MAX} characters` : body.length > GH_COMMENT_MAX ? `A description can be up to ${GH_COMMENT_MAX} characters` : '';
    if (invalid) {
      ctx.sendTo(c, { t: 'gh.issueCreated', id, error: invalid });
      return;
    }
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.newIssue(title, body, labels, as).then((r) => {
          ctx.sendTo(c, { t: 'gh.issueCreated', id, ...r });
          if (r.number) ctx.toastFloor(floor, `📌 ${who} opened issue #${r.number}: ${title.length > 80 ? `${title.slice(0, 79)}…` : title}`);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.issueCreated', id, error }),
      floor,
    );
  },
  'gh.newLabel'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    const id = str(msg.id, 64);
    if (!floor || !id) return;
    const name = (typeof msg.name === 'string' ? msg.name : '').trim().replace(/\s+/g, ' ');
    const color = typeof msg.color === 'string' ? msg.color.trim() : '';
    const description = (typeof msg.description === 'string' ? msg.description : '').trim().replace(/\s+/g, ' ');
    const invalid = !name
      ? 'Give the label a name'
      : name.length > GH_LABEL_MAX
        ? `A label's name can be up to ${GH_LABEL_MAX} characters`
        : !GH_LABEL_COLOR.test(color)
          ? 'Pick a color for the label (six hex digits, like #d73a4a)'
          : description.length > GH_LABEL_DESCRIPTION_MAX
            ? `A label's description can be up to ${GH_LABEL_DESCRIPTION_MAX} characters`
            : '';
    if (invalid) {
      ctx.sendTo(c, { t: 'gh.labelCreated', id, error: invalid });
      return;
    }
    ctx.withGitHub(
      c,
      (as) =>
        void floor.github.newLabel(name, color, description, as).then((r) => {
          ctx.sendTo(c, { t: 'gh.labelCreated', id, ...r });
          if (r.label) ctx.toastFloor(floor, `🏷️ ${who} made the label ${r.label.name}`);
        }),
      (error) => ctx.sendTo(c, { t: 'gh.labelCreated', id, error }),
      floor,
    );
  },
} satisfies HandlerMap<GitHubClientMsg>;
