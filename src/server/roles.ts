// What a worker hired for a job (shared/roles.ts) is told ahead of its first task. The briefs are
// prompts the office can rewrite in ⚙️ Settings ('role.<job>' in shared/prompts.ts).

import type { WorkerInfo } from '../shared/protocol.js';
import { ROLE_WAIT, roleList, type WorkerRole } from '../shared/roles.js';
import { officePrompt, type PromptSource } from './prompts.js';

/** A job's brief; empty when the office has it rewritten to nothing. */
export function roleBrief(role: WorkerRole, prompts?: PromptSource): string {
  return officePrompt(prompts, `role.${role}`, { roles: roleList() });
}

/**
 * A worker's first message: `prompt` (its own first one, unless another is given) with its job's
 * brief ahead of it. One hired for a job with no task yet gets the brief alone, and waits. A
 * generalist gets the prompt as it is.
 */
export function briefed(info: Pick<WorkerInfo, 'kind' | 'role' | 'prompt'>, prompts?: PromptSource, prompt: string | undefined = info.prompt): string | undefined {
  const brief = info.kind === 'agent' && info.role ? roleBrief(info.role, prompts) : '';
  return brief ? `${brief}\n\n${prompt ?? ROLE_WAIT}` : prompt;
}
