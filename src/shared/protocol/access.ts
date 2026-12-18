// Sharing a worker: who besides its owner may use it, and how many tokens they may spend there
// (see server/worker-access.ts, and shared/access.ts for the rule both ends apply).

/** In a worker's list, everyone in the office rather than one account. */
export const EVERYONE = 'everyone';

/** Someone a worker's owner lets use it. */
export interface WorkerGrant {
  /** An account's id, or EVERYONE. */
  who: string;
  /** Their name, for the list. */
  name: string;
  /** The most tokens they may spend on it (input, output and cache writes); no limit when unset. */
  limit?: number;
  /** What they have spent on it so far. */
  used: number;
}

/** Whose a worker is, and who else may use it. Only workers that run as an account have one. */
export interface WorkerAccess {
  owner: string;
  ownerName: string;
  grants: WorkerGrant[];
}

/** By worker id, for the workers on your floor that belong to someone. */
export type WorkerAccessState = Record<string, WorkerAccess>;

export type AccessClientMsg =
  /** Let `who` (an account's id, or 'everyone') use your worker, up to `limit` tokens; or (off) no longer. */
  | { t: 'access.set'; workerId: string; who: string; on: boolean; limit?: number }
  /** Your visitor code (see server/visitor-codes.ts): whether you have one, a new one in its place, or none any more. */
  | { t: 'access.code'; do: 'get' | 'make' | 'drop' };

export type AccessServerMsg =
  /** Whose your floor's workers are and who may use them changed. */
  | { t: 'workerAccess'; workers: WorkerAccessState }
  /** To you alone: when your visitor code was made (none when unset), and the code itself just after you made it. */
  | { t: 'accessCode'; made?: number; code?: string };
