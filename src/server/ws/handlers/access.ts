// ☰ → 🤝 Sharing: a worker's owner saying who else may use it, and how many tokens they may spend there.
import { EVERYONE, type AccessClientMsg } from '../../../shared/protocol.js';
import { tokenCount } from '../../../shared/access.js';
import { isOperationsFloor } from '../../../shared/floors.js';
import { accessOf, accessView } from '../../office/access.js';
import { throttle } from '../../office/client.js';
import { readLimit } from '../../worker-access.js';
import { workerOf } from './common.js';
import type { HandlerMap, ViewPieces } from './types.js';

export const accessPiece: ViewPieces['workerAccess'] = (ctx, floor) => accessView(ctx, floor);

export const accessHandlers = {
  'access.set'(ctx, c, msg) {
    const w = workerOf(ctx, msg.workerId);
    if (!w) return ctx.warn(c, 'No such worker');
    const access = accessOf(ctx, w.floor, w.wid);
    if (!access) return ctx.warn(c, `${w.info.name} is the office's own: everyone can use it already`);
    // Only its owner says who else uses it: not an admin, and not someone it's shared with.
    if (!c.accountId || access.owner !== c.accountId) return ctx.warn(c, `Only ${access.ownerName} shares ${w.info.name}`);
    // Taking back a share from before this was refused is fine.
    if (msg.on === true && isOperationsFloor(w.floor)) return ctx.warn(c, `${w.info.name} works for the office on Operations: nobody shares a worker there`);
    const who = typeof msg.who === 'string' ? msg.who : '';
    const them = who === EVERYONE ? 'everyone' : ctx.accounts.get(who)?.name;
    if (!them || who === c.accountId) return ctx.warn(c, who === c.accountId ? "It's yours already" : 'There’s no such account');
    const limit = msg.limit === undefined ? undefined : readLimit(msg.limit);
    if (msg.on === true && msg.limit !== undefined && limit === undefined) return ctx.warn(c, 'A limit is a whole number of tokens, 1,000 at least');
    const had = access.grants.some((g) => g.who === who);
    const err = ctx.access.set(w.wid, who, msg.on === true, limit);
    if (err) return ctx.warn(c, err);
    if (msg.on !== true) {
      if (had) ctx.toastFloor(w.floor, `🤝 ${c.peer.name} no longer shares ${w.info.name} with ${them}`);
    } else if (!had) ctx.toastFloor(w.floor, `🤝 ${c.peer.name} shares ${w.info.name} with ${them}${limit ? `, up to ${tokenCount(limit)} tokens` : ''}`);
  },
  'access.code'(ctx, c, msg) {
    if (!c.accountId || !ctx.accounts.get(c.accountId)) return ctx.warn(c, 'A visitor code is for an account: on the office password, visitors are the office’s own');
    if (msg.do === 'make') {
      if (!throttle(c, 'access.code', 2000)) return;
      const { code, made } = ctx.visitorCodes.make(c.accountId);
      console.log(`  ${c.peer.name} made a new visitor code`);
      return ctx.sendTo(c, { t: 'accessCode', made, code });
    }
    if (msg.do === 'drop') ctx.visitorCodes.drop(c.accountId);
    ctx.sendTo(c, { t: 'accessCode', made: ctx.visitorCodes.madeAt(c.accountId) });
  },
} satisfies HandlerMap<AccessClientMsg>;
