// ☰ → Secrets: adding, rotating, granting and deleting them. Admins (an admin account, or the shared
// password) manage the office-wide ones; anyone with an account manages their own personal ones
// (secrets-owners.ts says who may do what). A secret's value comes in with 'secrets.save' and never
// goes back out.
import type { SecretsClientMsg } from '../../../shared/protocol.js';
import type { Ctx } from '../../office/context.js';
import type { Client } from '../../office/client.js';
import { str } from '../../office/input.js';
import { viewerOf, type SecretViewer } from '../../secrets.js';
import type { HandlerMap } from './types.js';

/** Who `c` is to Secrets; if they may not use it at all, they're told so. */
const viewer = (ctx: Ctx, c: Client): SecretViewer | undefined => {
  const who = viewerOf(ctx.meOf(c.accountId), c.accountId);
  if (!who) ctx.warn(c, 'Sign in with an account of your own to keep secrets');
  return who;
};

export const secretsHandlers = {
  'secrets.get'(ctx, c) {
    const who = viewer(ctx, c);
    if (!who) return;
    ctx.sendTo(c, { t: 'secrets', state: ctx.secrets.state(ctx.secretScene(), who) });
  },
  'secrets.save'(ctx, c, msg) {
    const by = c.peer.name;
    const who = viewer(ctx, c);
    if (!who) return;
    void ctx.secrets
      .save(by, msg.draft, who, ctx.secretScene().workers)
      .then((r) => {
        if (typeof r === 'string') return ctx.sendTo(c, { t: 'secrets.saved', error: r });
        ctx.sendTo(c, { t: 'secrets.saved', id: r.id });
        ctx.secretsChanged();
      })
      .catch((err) => ctx.sendTo(c, { t: 'secrets.saved', error: (err as Error).message }));
  },
  'secrets.delete'(ctx, c, msg) {
    const by = c.peer.name;
    const who = viewer(ctx, c);
    if (!who) return;
    const err = ctx.secrets.remove(by, str(msg.id, 32), who);
    if (err) return ctx.warn(c, err);
    ctx.secretsChanged();
  },
  'secrets.restart'(ctx, c, msg) {
    const by = c.peer.name;
    const who = viewer(ctx, c);
    if (!who) return;
    const names: string[] = [];
    // Anyone but an admin only hears of, and restarts, their own workers.
    for (const h of ctx.secrets.behind(ctx.secretScene(), msg.id === undefined ? undefined : str(msg.id, 32), who)) {
      const err = ctx.workerFloor(h.workerId)?.workers.restart(h.workerId);
      if (err) ctx.warn(c, err);
      else names.push(h.name);
    }
    if (!names.length) return ctx.warn(c, 'Every running worker already has what it should');
    ctx.secrets.restarted(by, names, who.admin ? undefined : who.account);
    ctx.toastAll(`🗝️ ${by} restarted ${names.join(', ')} to pick up ${names.length === 1 ? 'its' : 'their'} secrets`);
    // They're back up a moment later (see WorkerManager.restart): then the window shows who holds what.
    setTimeout(() => ctx.secretsChanged(), 3000).unref();
  },
} satisfies HandlerMap<SecretsClientMsg>;
