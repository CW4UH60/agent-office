// What the task queue (queue.ts) needs from the rest of the office: the worker manager, and what it
// tells the floor. Narrow on purpose, so a smoke test can fake them.
import type { AgentChoice, AgentEffort, AgentProvider, QueueState, WorkerInfo } from '../shared/protocol.js';
import type { WorkerRole } from '../shared/roles.js';
import type { HireRule, OfficeHire } from './workers/hiring.js';

/** What the queue needs from the worker manager. Narrow on purpose, so a smoke test can fake it. */
export interface QueueWorkers {
  readonly defaultProvider: AgentProvider;
  /** What a task starts on when whoever queued it didn't pick (⚙️ Settings); the default provider without it. */
  readonly officeDefault?: AgentChoice;
  list(): WorkerInfo[];
  deskOccupied(deskId: string): boolean;
  /** How many rows the floor's back office is built out, for its desks (see WING). */
  wing?(): number;
  spawn(deskId: string, by: string, prompt: string, worktree: boolean, kind: 'agent', provider: AgentProvider, model?: string, effort?: AgentEffort, meeting?: undefined, owner?: string, repos?: [], more?: Pick<WorkerInfo, 'role'> & { office?: OfficeHire }): WorkerInfo | string;
  /** Who may hire (see workers/hiring.ts): asked when a task is added, and again by spawn when it's seated. */
  readonly hiring?: HireRule;
  /**
   * Resolves with a line about what became of the worker's worktree. `landed` is the head of its
   * merged pull request: what that delivered isn't work the worktree still holds.
   */
  kill(id: string, cleanup?: undefined, landed?: string): Promise<{ note?: string; error?: string }>;
  /** Types a prompt to a worker that's running, and wakes one that isn't with it: how a task goes to a worker already here. */
  prompt?(id: string, text: string, by?: string): string | undefined;
  resume?(id: string, prompt?: string): string | undefined;
  /** The account a worker runs as. */
  ownerOf?(id: string): string | undefined;
  /** The job a task calls for, as the office's model reads it (role-match.ts). Without it, the task's words decide. */
  matchRole?(task: string): Promise<{ role?: WorkerRole }>;
  /** Fetches what a new worktree starts from; undefined when there's nothing to wait for (see Worktrees.fetch). */
  fetchBase?(): Promise<void> | undefined;
}

export interface QueueEvents {
  update(state: QueueState): void;
  toast(text: string, level: 'info' | 'warn' | 'error'): void;
  /** Mark the issue as taken, on the board at once and on GitHub (as `owner`, when it's an account's task), which keeps it In progress. Resolves to an error message when it can't. */
  claimIssue(issue: number, owner?: string): Promise<string | undefined>;
  /** Ask GitHub for fresh pull requests, to pick up the one a worker just opened. */
  refreshGitHub(): void;
  /** Why no workers may be hired right now (today's budget is spent), if that's so. */
  hiringPaused(): string | undefined;
  /** How many more workers the office has room for under its worker limit (Infinity without one). */
  room?(): number;
  /** The last task on the queue just finished, done: nothing is left queued or running. */
  emptied(): void;
  /** What's added after a task that runs in its own worktree ('queue.worktree' in shared/prompts.ts); empty for nothing. */
  worktreeNote?(): string;
  /** What's added after a task given to a worker already here, with a worktree cut from `base` ('queue.reuse'); empty for nothing. */
  reuseNote?(base: string): string;
}
