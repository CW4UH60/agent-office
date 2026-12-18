import { WebSocket } from 'ws';
import type { GhAs } from '../signins.js';
import type { Floor } from '../floor.js';
import type { SignInKind } from '../../shared/protocol.js';
import type { Ctx, Gates } from './context.js';
import type { Client } from './client.js';
import { clientActor, stillQueued, taskGuard } from '../queue-auth.js';

/** What has to be true before something happens for someone: a sign-in of their own, a fresh base, GitHub. */
export function gates(ctx: Ctx): Gates {
  /**
   * A worker took on GitHub issue `n` (handed over from its window, or its card dropped on the desk):
   * it moves to In progress on the board and is assigned on GitHub (see GitHub.claim), and comes off
   * the queue so nobody else is seated for it: if it's theirs or they're an admin. Somebody else's
   * waiting task for it would run as that account, so it stays, and they're told.
   */
  const takeIssue = (c: Client, floor: Floor, n: number) => {
    const kept = floor.queue.dropIssue(n, taskGuard(clientActor(ctx.meOf, c.accountId), floor));
    if (typeof kept === 'string') ctx.warn(c, stillQueued(n, kept));
    const as = floor.actingAs(c.accountId);
    if (typeof as === 'string') return ctx.warn(c, `Couldn't assign issue #${n} on GitHub: ${as}`);
    void floor.github.claim(n, as).then((err) => ctx.warn(c, err && `Couldn't assign issue #${n} on GitHub: ${err}`));
  };

  /**
   * Runs `go` once `c` has a sign-in of their own to `which` (only accounts need one: on the shared
   * password it's the office's own). Without one it looks again, since they may have just signed
   * in from a shell, and otherwise tells them why (`refused`, else a toast) and opens their sign-ins.
   */
  const withSignIn = (c: Client, which: SignInKind | undefined, go: () => void, refused?: (why: string) => void) => {
    const { signins } = ctx;
    const id = c.accountId;
    const ready = (a: string) => !which || signins.ready(a, which);
    if (!which || !id || ready(id)) return go();
    void signins.look(id, true).then(() => {
      if (c.out || c.ws.readyState !== WebSocket.OPEN) return;
      if (ready(id)) return go();
      const why = signins.why(which);
      if (refused) refused(why);
      else ctx.warn(c, why);
      ctx.sendTo(c, { t: 'signins.needed', which, why });
    });
  };
  /**
   * Runs `go` once a worktree made on `floor` would start from what's on GitHub now (see
   * Worktrees.fetch): right away when that was just fetched, else after a fetch, if `c` and the floor
   * are still there.
   */
  const withFreshBase = (c: Client, floor: Floor | Floor[], go: () => void) => {
    const all = Array.isArray(floor) ? floor : [floor];
    const fetching = all.map((f) => f.workers.fetchBase()).filter((p) => p !== undefined);
    if (!fetching.length) return go();
    void Promise.all(fetching).then(() => {
      if (c.out || c.ws.readyState !== WebSocket.OPEN || all.some((f) => ctx.floors.get(f.id) !== f)) return;
      go();
    });
  };
  /**
   * Runs `go` with how the office acts on GitHub for `c`: as them, or as itself (no account, or an
   * admin's choice). On a GitLab `floor` no GitHub sign-in is needed: its boards act as a GitLab
   * identity from Secrets (Floor.actingAs).
   */
  const withGitHub = (c: Client, go: (as: GhAs | undefined) => void, refused?: (why: string) => void, floor?: Floor) => {
    if (floor?.def.remote) {
      const as = floor.actingAs(c.accountId);
      return typeof as === 'string' ? (refused ?? ((why: string) => ctx.warn(c, why)))(as) : go(as);
    }
    withSignIn(
      c,
      'github',
      () => {
        const as = c.accountId ? ctx.signins.ghAs(c.accountId) : undefined;
        if (typeof as !== 'string') return go(as);
        if (refused) refused(as);
        else ctx.warn(c, as);
      },
      refused,
    );
  };
  /** The sign-in of its own the worker it starts needs: Claude to run Claude, ChatGPT / Codex to run Codex. */
  const claudeFor = (provider: string | undefined): SignInKind | undefined => (provider === 'claude' || provider === 'codex' ? provider : undefined);

  return { takeIssue, withSignIn, withFreshBase, withGitHub, claudeFor };
}
