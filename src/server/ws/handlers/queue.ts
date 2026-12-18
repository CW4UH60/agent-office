// The floor's task queue: adding, moving and retrying tasks, moving one to another floor, and how many workers it keeps busy.
import { isAgentEffort, isAgentProvider, type QueueClientMsg } from '../../../shared/protocol.js';
import { OPEN_CODE_MODEL_MAX } from '../../../shared/providers.js';
import { isRoleChoice } from '../../../shared/roles.js';
import { num, str } from '../../office/input.js';
import { moveQueueTask } from '../../queue-transfer.js';
import { cantUseQueue, clientActor, mayChange, taskGuard } from '../../queue-auth.js';
import type { Ctx } from '../../office/context.js';
import type { Client } from '../../office/client.js';
import { here } from './common.js';
import { cantHireAs, guestHire } from '../../workers/hiring.js';
import type { HandlerMap, ViewPieces } from './types.js';

export const queueView: ViewPieces['queue'] = (_ctx, floor) => floor?.queue.state() ?? { tasks: [], maxWorkers: 0 };

/** Who is on this connection now: an admin's role is asked afresh at each change, never taken from the task. */
const actor = (ctx: Ctx, c: Client) => clientActor(ctx.meOf, c.accountId);

export const queueHandlers = {
  'queue.add'(ctx, c, msg) {
    const who = c.peer.name;
    const floor = here(ctx, c);
    if (!floor) return;
    const no = cantHireAs(floor.workers.hiring, c.accountId);
    if (no) return ctx.warn(c, no);
    if (msg.provider !== undefined && (!isAgentProvider(msg.provider) || !floor.project.agentProviders.includes(msg.provider))) {
      ctx.warn(c, 'Unknown agent provider');
      return;
    }
    const issue = Number.isInteger(msg.issue) && (msg.issue as number) > 0 ? (msg.issue as number) : undefined;
    const model = msg.model === undefined ? undefined : str(msg.model, OPEN_CODE_MODEL_MAX + 1);
    const effort = isAgentEffort(msg.effort) ? msg.effort : undefined;
    // Its worker runs on the sign-ins of whoever queued it, whenever it gets a desk.
    ctx.withSignIn(c, ctx.claudeFor(msg.provider ?? floor.workers.officeDefault.provider), () => {
      const err = floor.queue.add(str(msg.prompt, 20000), who, str(msg.title, 200), issue, msg.provider, model, effort, c.accountId, isRoleChoice(msg.role) ? msg.role : 'auto', guestHire(c.accountId));
      if (err) ctx.warn(c, err);
      else ctx.toastFloor(floor, `📋 ${who} queued ${issue !== undefined ? `issue #${issue}` : 'a task'}`);
    });
  },
  'queue.remove'(ctx, c, msg) {
    const floor = here(ctx, c);
    if (floor) ctx.warn(c, floor.queue.remove(str(msg.taskId, 32), taskGuard(actor(ctx, c), floor)));
  },
  'queue.move'(ctx, c, msg) {
    const floor = ctx.floorOf(c);
    if (floor) ctx.warn(c, floor.queue.move(str(msg.taskId, 32), num(msg.delta) < 0 ? -1 : 1, taskGuard(actor(ctx, c), floor)));
  },
  'queue.retry'(ctx, c, msg) {
    const floor = here(ctx, c);
    // Back on the queue, it hires again, as whoever queued it: so only they or an admin put it back.
    if (floor) ctx.warn(c, floor.queue.retry(str(msg.taskId, 32), taskGuard(actor(ctx, c), floor)));
  },
  'queue.transfer'(ctx, c, msg) {
    const who = c.peer.name;
    const from = here(ctx, c);
    if (!from) return;
    const to = ctx.floors.get(str(msg.floor, 64));
    if (!to) return ctx.warn(c, 'No such floor');
    // It keeps running as whoever queued it on the other floor too: only they or an admin move it.
    const r = moveQueueTask(ctx, from, to, str(msg.taskId, 32), who, taskGuard(actor(ctx, c), from));
    if (typeof r === 'string') ctx.warn(c, r);
  },
  'queue.clear'(ctx, c) {
    const floor = ctx.floorOf(c);
    const me = actor(ctx, c);
    // Everyone clears the finished tasks they may change: theirs, or everyone's for an admin.
    if (floor && !cantUseQueue(me, floor)) floor.queue.clear(mayChange(taskGuard(me, floor)));
  },
  'queue.limit'(ctx, c, msg) {
    const floor = ctx.floorOf(c);
    if (!floor) return;
    // On Operations only admins set how many of the office's own workers it keeps busy.
    const no = cantUseQueue(actor(ctx, c), floor);
    if (no) return ctx.warn(c, no);
    floor.queue.setLimit(num(msg.maxWorkers));
  },
} satisfies HandlerMap<QueueClientMsg>;
