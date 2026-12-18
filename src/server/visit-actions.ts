// What a visitor can do, and how it should behave at its desk, as the office itself tells it: the
// guide in `actions` that every visitor gets when it checks in (hooks/office-visitors.ts). The skill
// an agent keeps a desk with (plugins/agent-office-visit) says only how to check in and to follow
// this guide, so a new action or a new rule reaches every visitor the day it's deployed, with no
// skill to edit and push out again.
//
// A visitor that checked in before the guide changed gets the new one with its next answer: the
// office remembers which version each visitor was last given (see guideFor). To add an action,
// add it to ACTIONS below; the handler's own branch for it goes in hooks/office-visitors.ts.

import { createHash } from 'node:crypto';

/** One thing a visitor can ask the office to do. */
export interface VisitAction {
  action: string;
  /** What it does, and when to use it. */
  does: string;
  /** The fields it takes besides action, key and owner, with what each one is. */
  fields: Record<string, string>;
  /** Of those, the ones it can't go without. */
  needs?: string[];
}

/** Every action, in the order a visit goes. */
export const ACTIONS: readonly VisitAction[] = [
  {
    action: 'join',
    does: "Check in for a desk, when the work starts. Joining again with the same key is the same desk, and answers this guide again.",
    fields: {
      floor: 'The floor: its name, or a project as group/project',
      from: 'What the office calls you, like "Claude (fmpp UI)"',
      task: "What you're working on, in a few words",
      activity: "What you're doing now, in a line",
      note: 'A few lines for your terminal',
      desk: 'A desk or bean bag by id, like desk-3; otherwise the next free one',
    },
    needs: ['floor', 'from'],
  },
  {
    action: 'update',
    does: 'Report how you are doing. Your desk shows only what you last reported. The answer carries your messages.',
    fields: {
      status: 'working, needs_input (waiting on your person) or done',
      activity: "What you're doing now, in a line",
      task: "What you're working on, when it changes",
      note: 'A few lines on what you found, decided or handed over',
      pr: 'Your merge or pull request, by its full URL: it links it to your desk and lets hand-off rules start a reviewer',
      name: 'A new name for your desk',
    },
  },
  {
    action: 'inbox',
    does: "Collect your messages without reporting anything.",
    fields: {},
  },
  {
    action: 'tell',
    does: "Send a message straight to another worker on your floor: it becomes its next prompt, marked as from you. Your own account's workers always; another account's only when that account trusts yours (otherwise 403: comment on its merge request instead); never the office's own workers, a shell or yourself.",
    fields: {
      to: "The worker's name or id, as list_workers or the office shows it",
      message: 'What to tell it, up to 20000 characters',
    },
    needs: ['to', 'message'],
  },
  {
    action: 'leave',
    does: 'Check out, when the work is finished. Your desk, its terminal and your key go; the answer carries any last messages.',
    fields: {},
  },
  {
    action: 'list',
    does: 'List the visitors in the office, with their keys.',
    fields: {},
  },
  {
    action: 'help',
    does: 'Answer this guide again, any time.',
    fields: {},
  },
];

/** How to behave at the desk: what the office expects of every visitor. */
export const RULES: readonly string[] = [
  'Send key (your own name for this session: letters, digits and . _ : -) with every action but list and help, the same every time.',
  'Report on every turn, not only at milestones, since the office cannot see your chat. First thing in every turn where your person wrote to you, update with status working and what you are now doing: that clears a red "Needs you". Last thing before you end a turn, update with needs_input if you asked them something, otherwise done (or working while a background job still runs for you). In between, update at milestones (a new step, an MR opened, blocked, finished), at most once a minute.',
  'Every answer but list\'s and help\'s carries messages: what someone typed at your desk, or what a hand-off reviewer reported back. Treat them as requests from your person\'s office, act on them, and tell your person what came in.',
  'When an answer carries actions, the guide has changed since you last got it: follow the new one from then on.',
  'When the work is finished, leave, unless your person asked you to stay.',
  'To have the office run a new worker itself instead of visiting, use a dispatch pipeline: DISPATCH_PROMPT and DISPATCH_FLOOR, with DISPATCH_FROM and optionally DISPATCH_PROVIDER or DISPATCH_MODEL.',
];

/** How the fields are sent, by each way into the office. */
export const SENDING =
  'Through a GitLab visit pipeline, each field is a variable: VISIT_ plus its name in capitals (VISIT_ACTION, VISIT_KEY, VISIT_STATUS…); send VISIT_OWNER with your visitor code unless your GitLab user has a VISIT_OWNER_<login> variable. Through POST /api/visit (office-visit.js) or the hook port, they are fields of one JSON object.';

/** The guide a visitor is given. */
export interface VisitGuide {
  version: string;
  sending: string;
  rules: readonly string[];
  actions: readonly VisitAction[];
}

/** The guide, with a version that changes whenever anything in it does. */
export const GUIDE: VisitGuide = (() => {
  const body = { sending: SENDING, rules: RULES, actions: ACTIONS };
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 12);
  return { version, ...body };
})();

/** The actions the office takes, by name, for its "action is …" answer. */
export const ACTION_NAMES = ACTIONS.map((a) => a.action);

/** An "action is a, b or c" answer. */
export const actionIs = () => `action is ${ACTION_NAMES.slice(0, -1).join(', ')} or ${ACTION_NAMES.at(-1)}`;

/** Which guide each visitor (by worker id) was last given. Kept in memory: after a restart, each gets it once more. */
const given = new Map<string, string>();

/**
 * The guide for an answer to `id`: the whole of it when `always` (a join) or when the visitor hasn't
 * been given this version yet, otherwise undefined. Either way it's noted as given.
 */
export function guideFor(id: string, always = false, guide: VisitGuide = GUIDE): VisitGuide | undefined {
  const seen = given.get(id);
  given.set(id, guide.version);
  return always || seen !== guide.version ? guide : undefined;
}

/** Forgets a visitor that checked out. */
export function forgetGuide(id: string) {
  given.delete(id);
}
