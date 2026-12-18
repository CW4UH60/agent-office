// Only admins hire the office's own workers. A worker runs as an account (its owner, on that
// account's own sign-ins: anyone with an account hires those for themselves) or as the office (no
// owner, on the office's own sign-ins, which only admins use: see office/access.ts). So a hire that
// would run as the office needs an admin to answer for it: the shared password's admin guest, or a
// building-wide hand-off rule (which only admins make). In an office with no accounts yet, everyone is
// the admin guest, so every worker is the office's and hires as before.
//
// WorkerManager.spawn asks cantHire before it seats anyone, whichever way the hire came in (a desk, a
// board agent, a worker's office-workers hire, the queue, a meeting, a hand-off, a dispatch), so a new
// way in can't skip it. The ways in also ask first, to say no before they start fetching or set
// anything else off, and in words for whoever asked.
import type { AgentProvider, WorkerInfo } from '../../shared/protocol.js';
import { KEY_MANAGER, type WorkerRole } from '../../shared/roles.js';

/** Who may hire, as the office knows it now: accounts can be removed, and the shared password switched off. */
export interface HireRule {
  /** Whether the account is (still) there. */
  account(accountId: string): boolean;
  /** Whether the shared password's admin guest can still come in. */
  guestIn(): boolean;
  /** Whether the office has no accounts yet: then everyone who comes in is the admin guest. */
  noAccounts(): boolean;
  /** On the Operations floor only (server/operations.ts): just admins hire there, and it's the one place for a key manager. */
  operations?: {
    /** Whether the account is an admin's. */
    admin(accountId: string): boolean;
    /** Whether the floor has its key manager already. */
    staffed(): boolean;
  };
}

/**
 * Who answers for a worker that runs as the office (no owner): the shared password's admin guest who
 * hired it (or queued its task, or called its meeting), or a building-wide hand-off rule. Nothing
 * else does: a worker of the office's asking to hire is turned away once the office has accounts.
 */
export type OfficeHire = 'guest' | 'rule';

/** What someone is told when a hire would run as the office and no admin answers for it. */
export const ADMINS_HIRE = "Only admins can hire the office's own workers (no owner, on the office's sign-ins)";

/** What a member is told on the Operations floor. */
export const ADMINS_HIRE_OPERATIONS = "Only admins hire on the Operations floor: its workers work for the office itself";
/** What a worker there is told once whoever it runs as has stopped being an admin. */
export const ADMINS_RUN_OPERATIONS = "Only admins' workers act on the others on the Operations floor, and whoever you run as isn't one now";
export const KEYS_ON_OPERATIONS = 'A key manager works on the Operations floor: an admin hires it there';
/** What anything but a person is told: a key manager answers workers' key requests, so one that a worker hired could approve its own hirer's. */
export const PEOPLE_HIRE_KEYS = 'Only a person hires a key manager: an admin, in the browser, on the Operations floor';

/** What the Operations floor adds to who may hire: why not, if that's why. Off it, only that a key manager isn't hired. */
function cantStaff(rule: HireRule, provider: AgentProvider | undefined, owner: string | undefined, role: WorkerRole | undefined, person: boolean): string | undefined {
  if (role === KEY_MANAGER && !person) return PEOPLE_HIRE_KEYS;
  const ops = rule.operations;
  if (!ops) return role === KEY_MANAGER ? KEYS_ON_OPERATIONS : undefined;
  if (provider === 'visitor') return "The Operations floor is for the office's own workers: check in on a project's floor";
  if (owner && rule.account(owner) && !ops.admin(owner)) return ADMINS_HIRE_OPERATIONS;
  return role === KEY_MANAGER && ops.staffed() ? 'The Operations floor has its key manager already' : undefined;
}

/**
 * Why this hire can't happen, or undefined when it can. `provider` is the new worker's (undefined
 * for a shell); `owner` is the account it would run as. A visitor isn't a hire: its desk runs the
 * office's own screen script for an agent working somewhere else, on nobody's sign-ins. `role` is the
 * job it's hired for, when there is one. `person` is whether someone in the browser asked for this
 * hire themselves: only the browser's own handlers say so, so any other way in is refused a key manager.
 */
export function cantHire(rule: HireRule | undefined, provider: AgentProvider | undefined, owner: string | undefined, office?: OfficeHire, role?: WorkerRole, person = false): string | undefined {
  // No rule: a WorkerManager made on its own, outside a floor (the tests). Every floor gives it one.
  if (!rule) return undefined;
  const operations = cantStaff(rule, provider, owner, role, person);
  if (operations) return operations;
  if (provider === 'visitor') return undefined;
  if (owner) return rule.account(owner) ? undefined : "The account it would run as isn't in the office any more";
  if (office === 'rule' || rule.noAccounts()) return undefined;
  if (office === 'guest') return rule.guestIn() ? undefined : `${ADMINS_HIRE}, and the shared password is off now: sign in with your account`;
  return `${ADMINS_HIRE}: a worker of the office's can't hire one`;
}

/**
 * Whether a worker on the Operations floor may answer key requests: hired for that job, by a person,
 * as the office or as someone who is an admin now. The one rule for it, asked by the vault
 * (key-manager.ts), by whether the floor has its key manager, and as the floor takes its workers back.
 * A worker runs as whoever hired it, so one an admin hired could otherwise seat its own approver.
 */
export const answersKeys = (w: WorkerInfo, owner: string | undefined, admin: (accountId: string) => boolean): boolean =>
  w.kind === 'agent' && w.role === KEY_MANAGER && !!w.byPerson && (owner === undefined || admin(owner));

/**
 * The workers that may answer key requests, the one that does first: the earliest hired. There can be
 * more than one when an admin stopped being one, a second key manager was hired, and they're an admin again.
 */
export const keyManagers = (workers: { list(): WorkerInfo[]; ownerOf(id: string): string | undefined }, admin: (accountId: string) => boolean): WorkerInfo[] =>
  workers
    .list()
    .filter((w) => answersKeys(w, workers.ownerOf(w.id), admin))
    .sort((a, b) => hiredAt(a) - hiredAt(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** When it was hired, for putting them in order: one saved without a time that makes sense goes last, so the order is still the same every time. */
const hiredAt = (w: WorkerInfo): number => (Number.isFinite(w.createdAt) ? w.createdAt : Infinity);

/**
 * Keeps a floor's saved workers to what could have been hired: one key manager, on Operations (the
 * only floor whose rule has `operations`), that may answer requests. Any other saved as one keeps its
 * desk and its work, with no job.
 */
export function checkKeyManagers(workers: { list(): WorkerInfo[]; ownerOf(id: string): string | undefined }, rule: Pick<HireRule, 'operations'>): void {
  const { operations } = rule;
  const manager = operations && keyManagers(workers, operations.admin)[0];
  for (const w of workers.list()) {
    if (w.role !== KEY_MANAGER || w === manager) continue;
    w.role = undefined;
    console.error(`agent-office: ${w.name} (${w.id}) was saved as a key manager it can't be, so it comes back without that job`);
  }
}

/** Who answers for a hire by the person on a connection with no account: the shared password's admin guest. */
export const guestHire = (accountId: string | undefined): OfficeHire | undefined => (accountId ? undefined : 'guest');

/** Why the person on a connection (`accountId`, or none on the shared password) can't hire right now. */
export const cantHireAs = (rule: HireRule | undefined, accountId: string | undefined): string | undefined => cantHire(rule, undefined, accountId, guestHire(accountId));
