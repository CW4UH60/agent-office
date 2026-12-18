import type http from 'node:http';
import { DESK_BY_ID } from '../../shared/layout.js';
import type { Ctx } from '../office/context.js';
import { str } from '../office/input.js';
import { KEY_MANAGER, ROLE_CHOICES, isRoleChoice } from '../../shared/roles.js';
import { readBody, send } from '../http/util.js';
import { findFloor, moveQueueTask, otherFloors } from '../queue-transfer.js';
import { PEOPLE_HIRE_KEYS } from '../workers/hiring.js';
import { agentActor, taskGuard } from '../queue-auth.js';

/**
 * The task queue, for the board agents (see stations.ts, which tells them how): GET lists it and the
 * other floors, POST adds a task, DELETE with ?task= takes a waiting one off, and PATCH with
 * {"task", "floor"} moves one that isn't running to another floor's queue (see queue-transfer.ts).
 * The agent's own hook token says who's asking.
 */
export async function officeQueue(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const workerId = url.searchParams.get('worker') ?? '';
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const floor = ctx.workerFloor(workerId);
  const agent = floor?.workers.authenticate(workerId, token);
  if (!floor || !agent) return send(res, 401, { error: 'Send your own AGENT_OFFICE_WORKER_ID as ?worker= and AGENT_OFFICE_HOOK_TOKEN as the bearer token' });
  if (!DESK_BY_ID.get(agent.deskId)?.station) return send(res, 403, { error: 'Only the agents standing by the boards can use the queue' });
  // A board agent changes only the tasks whoever it runs as may (see queue-auth.ts), asked afresh each time.
  const may = () => taskGuard(agentActor(floor.workers.ownerOf(agent.id), (a) => ctx.meOf(a).admin, !ctx.accounts.any), floor);
  const view = () => {
    const q = floor.queue.state();
    return {
      maxWorkers: q.maxWorkers,
      floors: otherFloors(ctx.floors.values(), floor),
      tasks: q.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, role: t.role, matching: t.matching, outcome: t.outcome, issue: t.issue, addedBy: t.addedBy, worker: t.workerName, branch: t.branch, pr: t.pr, error: t.error })),
    };
  };
  if (req.method === 'GET') return send(res, 200, view());
  if (req.method === 'DELETE') {
    const err = floor.queue.remove(url.searchParams.get('task') ?? '', may());
    return err ? send(res, 400, { error: err }) : send(res, 200, view());
  }
  if (req.method === 'PATCH') {
    let move: { task?: unknown; floor?: unknown };
    try {
      move = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: 'Send JSON: {"task": "<id>", "floor": "<floor id, name or repository>"}' });
    }
    const to = findFloor(ctx.floors.values(), str(move?.floor, 400));
    if (typeof to === 'string') return send(res, 400, { error: to });
    const r = moveQueueTask(ctx, floor, to, str(move?.task, 32), `The ${agent.name}`, may());
    if (typeof r === 'string') return send(res, 400, { error: r });
    return send(res, 200, { ok: true, task: { id: r.id, title: r.title, status: r.status }, floor: { id: to.id, name: to.project.name } });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'GET, POST, PATCH or DELETE' });
  let body: { prompt?: unknown; title?: unknown; issue?: unknown; role?: unknown };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { error: 'Send JSON: {"title": "…", "prompt": "…", "issue": 12, "role": "frontend"}' });
  }
  const issue = Number.isInteger(body?.issue) && (body.issue as number) > 0 ? (body.issue as number) : undefined;
  if (body?.role === KEY_MANAGER) return send(res, 400, { error: PEOPLE_HIRE_KEYS });
  if (body?.role !== undefined && !isRoleChoice(body.role)) return send(res, 400, { error: `role is one of ${ROLE_CHOICES.join(', ')}` });
  // With no job asked for, the office's model picks the one the task calls for.
  const role = isRoleChoice(body?.role) ? body.role : 'auto';
  // Its tasks run as whoever the board agent runs as.
  const err = floor.queue.add(str(body?.prompt, 20000), agent.name, str(body?.title, 200) || undefined, issue, undefined, undefined, undefined, floor.workers.ownerOf(agent.id), role);
  if (err) return send(res, 400, { error: err });
  const task = floor.queue.state().tasks.at(-1)!;
  ctx.toastFloor(floor, `📋 The ${agent.name} queued ${issue !== undefined ? `issue #${issue}` : `“${task.title}”`}`);
  send(res, 200, { ok: true, task: { id: task.id, title: task.title, status: task.status, ...(task.role ? { role: task.role } : {}), ...(task.matching ? { matching: true } : {}) } });
}
