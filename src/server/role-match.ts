// Which job a task calls for (shared/roles.ts), decided by a model: the small one the office already
// names workers' tasks with (Claude Haiku, through the `claude` CLI), told how by the 'queue.match'
// prompt. It can say the task is too big for one worker, which sends it to a project manager.
// Without the CLI, or when it doesn't answer, the task's own words decide (roleFor), which never
// picks a project manager.

import { TASK_ROLES, isTaskRole, roleFor, type WorkerRole } from '../shared/roles.js';
import { askSmallModel } from './tasks.js';

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: { role: { type: 'string', enum: [...TASK_ROLES, 'general'] } },
  required: ['role'],
  additionalProperties: false,
});
/** A task waits on this before it's seated, so it gets less time than a sign does. */
const TIMEOUT_MS = 25_000;
const TASK_MAX = 6000;

export interface RoleMatch {
  /** The job the task goes to. None: a generalist. */
  role?: WorkerRole;
  /** Who decided: the model, or the task's own words when the model couldn't be asked. */
  by: 'model' | 'words';
}

/** The model's answer, read from the CLI's JSON envelope: a job, 'general', or null when it isn't one. */
export function parseMatch(out: string | null): WorkerRole | 'general' | null {
  if (out === null) return null;
  try {
    const res = JSON.parse(out);
    if (res?.is_error) return null;
    let v = res?.structured_output;
    if (!v && typeof res?.result === 'string') v = JSON.parse(res.result.replace(/^```(json)?|```$/g, ''));
    const role = typeof v?.role === 'string' ? v.role.trim().toLowerCase() : '';
    return isTaskRole(role) || role === 'general' ? role : null;
  } catch {
    return null;
  }
}

export class RoleMatcher {
  /**
   * @param claude the `claude` binary, or null to go by the task's words alone
   * @param system the matcher's instructions, as the office has them now (the 'queue.match' prompt)
   * @param ask the model call, for a test to stand in for
   */
  constructor(
    private claude: string | null,
    private env: Record<string, string>,
    private system: () => string,
    private ask: typeof askSmallModel = askSmallModel,
  ) {}

  async match(task: string): Promise<RoleMatch> {
    const text = task.trim();
    const words = (): RoleMatch => ({ role: roleFor(text), by: 'words' });
    if (!text) return { by: 'words' };
    if (!this.claude) return words();
    const said = parseMatch(await this.ask(this.claude, this.env, this.system(), text.slice(0, TASK_MAX), SCHEMA, TIMEOUT_MS).catch(() => null));
    if (said === null) return words();
    return { role: said === 'general' ? undefined : said, by: 'model' };
  }
}
