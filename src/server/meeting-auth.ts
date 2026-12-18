// Who may stop a meeting, clear the meeting room, or call a new meeting over the last one's table.
// A meeting's workers run as whoever called it (its owner), on their sign-ins, and stopping it types
// Esc into each busy worker's terminal while clearing it sends every one of them home. So these are
// for its owner or an admin, as sending one of its workers home by hand is (office/access.ts's
// cantSendHome), and each worker still at the table must pass that check too. A meeting with no
// owner (called on the shared password) is the office's own: the admins'. On Operations, whose
// workers work for the office itself, only admins do any of it, whoever called the meeting.
//
// MeetingRoom (meetings.ts) asks the guard after finding the meeting and before any effect, and the
// guard asks who the actor is afresh each time, so an admin demoted since can't still do it, nor can
// a start that waited on a sign-in or a fresh base.
import { isOperationsFloor } from '../shared/floors.js';
import type { Meeting, WorkerInfo } from '../shared/protocol.js';

/** Who is asking, as the office knows them now: their account (none on the shared password) and whether they're an admin. */
export interface MeetingActor {
  readonly account: string | undefined;
  readonly admin: boolean;
}

/** Why the actor may not act on a meeting, or undefined when they may: what MeetingRoom asks. */
export type MeetingGuard = (m: Pick<Meeting, 'title' | 'owner' | 'seats'>) => string | undefined;

/** What the guard does to the meeting: stop it (Esc), or send its workers home (clear, or a new meeting making room). */
export type MeetingAct = 'stop' | 'clear';

export const ADMINS_MEET_OPERATIONS = "Only admins run meetings on the Operations floor: its workers work for the office itself";

/**
 * The guard for whoever `actor()` says is asking, on `floor`. `worker` is the per-worker check (who may
 * send that worker home), asked of every worker of the meeting still on the floor.
 */
export const meetingGuard =
  (actor: () => MeetingActor, floor: { id: string; workers: { list(): WorkerInfo[] } }, worker: (info: WorkerInfo) => string | undefined, act: MeetingAct): MeetingGuard =>
  (m) => {
    const me = actor();
    if (isOperationsFloor(floor) && !me.admin) return ADMINS_MEET_OPERATIONS;
    const ids = new Set(m.seats.map((s) => s.workerId).filter(Boolean));
    const seated = floor.workers.list().filter((w) => ids.has(w.id));
    // Everyone already went home: clearing the table only files it with the earlier meetings.
    if (act === 'clear' && !seated.length) return undefined;
    if (!me.admin && !(m.owner && m.owner === me.account)) {
      const verb = act === 'stop' ? 'stop it' : 'send its workers home';
      return m.owner
        ? `“${m.title}” runs as whoever called it: only they or an admin can ${verb}`
        : `“${m.title}” is the office's own meeting (on the office's sign-ins): only admins can ${verb}`;
    }
    for (const w of seated) {
      const no = worker(w);
      if (no) return no;
    }
    return undefined;
  };
