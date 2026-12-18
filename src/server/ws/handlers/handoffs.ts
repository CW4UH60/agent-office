// ⚙️ Settings → Hand-offs: each person's rules, the accounts they trust, and the hand-offs that wait
// for their OK (see server/handoffs.ts). Everyone hears about a building-wide rule; an account's own
// rules, trust list and hand-offs are theirs alone.
import type { HandoffsClientMsg } from '../../../shared/protocol.js';
import { agentName } from '../../handoffs.js';
import { OFFICE } from '../../handoff-payload.js';
import { acceptPending, sendHandoffs, whoIs } from '../../office/handoffs.js';
import type { Ctx } from '../../office/context.js';
import type { Client } from '../../office/client.js';
import type { HandlerMap } from './types.js';

/** A building-wide rule's news goes to everyone; an account's own to that person. */
const tell = (ctx: Ctx, c: Client, owner: string | undefined, text: string) => {
  if (!owner) return ctx.toastAll(text);
  ctx.sendTo(c, { t: 'toast', text, level: 'info' });
  // Someone else's rule (an admin switched it off or took it away): its owner hears of it too.
  if (owner !== c.accountId) for (const o of ctx.clients.values()) if (!o.out && o.accountId === owner) ctx.sendTo(o, { t: 'toast', text: `${text} (yours)`, level: 'warn' });
};

export const handoffsHandlers = {
  'handoffs.save'(ctx, c, msg) {
    const who = c.peer.name;
    const floors = [...ctx.floors.values()].map((f) => ({ id: f.id, workers: f.workers.list(), ownerOf: (id: string) => f.workers.ownerOf(id) }));
    const providers = ctx.floorOf(c)?.project.agentProviders ?? [...ctx.floors.values()][0]?.project.agentProviders ?? [];
    const was = msg.rule?.id ? ctx.handoffs.state().rules.find((r) => r.id === msg.rule.id) : undefined;
    const r = ctx.handoffs.save(msg.rule, who, providers, floors, c.accountId, ctx.meOf(c.accountId).admin);
    if (typeof r === 'string') return ctx.warn(c, r);
    const when = r.when === 'pr' ? 'opens a pull request' : r.when === 'done' ? 'finishes a task' : 'hands you work';
    const from = r.when === 'asked' ? 'someone' : r.from ? `a ${agentName(r.from)} worker` : 'a worker';
    const what = `when ${from} ${when}, ${agentName(r.to)} ${r.do === 'custom' ? 'follows up' : `${r.do}s it`}`;
    if (!was) tell(ctx, c, r.owner, `🤝 ${who} added a hand-off: ${what}`);
    else if (was.on !== r.on) tell(ctx, c, r.owner, `🤝 ${who} turned ${r.on ? 'on' : 'off'} the hand-off: ${what}`);
    else tell(ctx, c, r.owner, `🤝 ${who} changed a hand-off: ${what}`);
  },
  'handoffs.remove'(ctx, c, msg) {
    const mine = typeof msg.id === 'string' ? ctx.handoffs.editable(msg.id, c.accountId, ctx.meOf(c.accountId).admin) : undefined;
    if (!mine) return ctx.warn(c, 'That hand-off is someone else’s, or already gone');
    const gone = ctx.handoffs.remove(mine.id);
    if (gone) tell(ctx, c, gone.owner, `🤝 ${c.peer.name} took away a hand-off to ${agentName(gone.to)}`);
  },
  'handoffs.adopt'(ctx, c, msg) {
    if (!ctx.meOf(c.accountId).admin) return ctx.warn(c, 'Only an admin decides what becomes of a hand-off whose owner has gone');
    if (msg.as === 'mine' && !c.accountId) return ctx.warn(c, 'Sign in with your own account to make it yours');
    const r = typeof msg.id === 'string' ? ctx.handoffs.adopt(msg.id, msg.as === 'mine' ? c.accountId : undefined, c.peer.name) : 'No such hand-off';
    if (typeof r === 'string') return ctx.warn(c, r);
    ctx.sendTo(c, { t: 'toast', text: `🤝 The hand-off to ${agentName(r.to)} is ${r.owner ? 'yours' : 'the building’s'} now, and off: turn it on once you've read it`, level: 'info' });
  },
  'handoffs.trust'(ctx, c, msg) {
    if (!c.accountId) return ctx.warn(c, 'Sign in with your own account to keep a list of accounts you trust');
    const who = typeof msg.account === 'string' ? msg.account : '';
    if (msg.on && who !== OFFICE && !ctx.accounts.get(who)) return ctx.warn(c, 'There’s no such account');
    ctx.warn(c, ctx.handoffs.setTrust(c.accountId, who, msg.on === true));
    if (msg.on === true) ctx.sendTo(c, { t: 'toast', text: `🤝 You trust ${whoIs(ctx, who === OFFICE ? undefined : who)} now: their workers' hand-offs run without asking, and their workers may direct yours`, level: 'info' });
  },
  'handoffs.accept'(ctx, c, msg) {
    if (typeof msg.id !== 'string') return;
    const to = typeof msg.to === 'string' ? msg.to : undefined;
    const what = msg.do === 'review' || msg.do === 'test' ? msg.do : undefined;
    void acceptPending(ctx, c, msg.id, { ...(to ? { to } : {}), ...(what ? { do: what } : {}) }).then((err) => ctx.warn(c, err));
  },
  'handoffs.decline'(ctx, c, msg) {
    if (!c.accountId || typeof msg.id !== 'string') return;
    const p = ctx.handoffs.takePending(c.accountId, msg.id);
    if (p) ctx.sendTo(c, { t: 'toast', text: `🤝 Turned down ${p.fromName}'s hand-off`, level: 'info' });
    // takePending told everyone already; this is for a stale list.
    else sendHandoffs(ctx);
  },
} satisfies HandlerMap<HandoffsClientMsg>;
