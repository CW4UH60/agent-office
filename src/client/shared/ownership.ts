/**
 * Whose a worker is, in a word: the office's own (no owner: it runs on the office's sign-ins, and
 * anyone signed in can type into it), or an account's. For the name tags over the workers and the
 * 🤖 Workers panel. No three.js here: the 2D view can import it too.
 */
import { store } from '../state';

/** The tag a worker of the office's own wears. */
export const OFFICE_TAG = '🏢';

/**
 * Whether the office has accounts, as far as this page can tell: you're signed in to one, or a
 * worker here runs as one. Without them every worker is the office's, and a tag on each says nothing.
 */
export const accountsHere = (): boolean => !!store.me.account || Object.keys(store.workerAccess).length > 0;

/** Whether a worker runs as the office (no owner), in an office where that sets it apart. */
export const isOfficeWorker = (workerId: string): boolean => accountsHere() && !store.workerAccess[workerId];

/** Its name as its name tag shows it: the office's own ones with 🏢 in front. */
export const ownedName = (workerId: string, name: string): string => (isOfficeWorker(workerId) ? `${OFFICE_TAG} ${name}` : name);

/** Whose it is, for the Workers panel's line under its name: 🏢 office, 👤 its owner, or nothing without accounts. */
export function ownerLine(workerId: string): string | undefined {
  if (!accountsHere()) return undefined;
  const a = store.workerAccess[workerId];
  return a ? `👤 ${a.ownerName}` : `${OFFICE_TAG} office`;
}
