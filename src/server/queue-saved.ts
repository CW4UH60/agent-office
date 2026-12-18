// A task as queue.json has it, back into one the queue can use: the file is the office's own, but
// it may be from an older version or edited by hand, so every field is checked.
import { isAgentProvider, type AgentProvider, type QueueTask } from '../shared/protocol.js';
import { savedEffort, savedModel } from '../shared/providers.js';
import { isTaskRole } from '../shared/roles.js';

/** The task saved as `s`, or undefined when it's missing what every task has. */
export function savedTask(s: Partial<QueueTask>, defaultProvider: AgentProvider): QueueTask | undefined {
  if (typeof s.id !== 'string' || typeof s.prompt !== 'string' || typeof s.title !== 'string') return undefined;
  const provider = isAgentProvider(s.provider) ? s.provider : defaultProvider;
  return {
    id: s.id,
    provider,
    model: savedModel(provider, s.model),
    effort: savedEffort(provider, s.effort),
    role: isTaskRole(s.role) ? s.role : undefined,
    ...(s.matching === true && s.status !== 'running' && s.status !== 'done' ? { matching: true as const } : {}),
    reusedFrom: typeof s.reusedFrom === 'string' ? s.reusedFrom : undefined,
    issue: typeof s.issue === 'number' ? s.issue : undefined,
    title: s.title,
    prompt: s.prompt,
    addedBy: s.addedBy ?? '?',
    owner: typeof s.owner === 'string' && s.owner ? s.owner : undefined,
    addedAt: s.addedAt ?? Date.now(),
    status: s.status === 'running' || s.status === 'done' ? s.status : 'queued',
    workerId: s.workerId,
    workerName: s.workerName,
    branch: s.branch,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    outcome: s.outcome,
    error: s.error,
    pr: s.pr,
  };
}
