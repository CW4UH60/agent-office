// Telling a worker something: a prompt typed into its session, or kept for it when it's a visitor.
// Both ways an agent reaches another one go through here, so they keep to the same rules: a worker
// telling another on its floor (POST /office/workers/tell, see hooks/office-workers.ts), and an agent
// visiting from outside telling one at the desks around it (the visit `tell` action, see
// hooks/office-visitors.ts).
//
// A prompt typed into someone's worker runs on their sign-ins, so an agent reaches another account's
// worker only when that account trusts the sender's (mayAct). The office's own workers trust nobody
// else's, and a shell is never typed to, since it would run what it's told as a command.
import type { Floor } from './floor.js';
import type { WorkerInfo } from '../shared/protocol.js';
import type { Ctx } from './office/context.js';
import { cleanText, mayAct } from './handoff-payload.js';
import { findWorker } from './office-workers.js';
import { KEY_MANAGER } from '../shared/roles.js';

export type Told = { ok: true; worker: WorkerInfo } | { ok: false; status: number; error: string };

export interface TellOptions {
  /** Another reason `to` may hear from the sender even though its account doesn't trust the sender's. */
  alsoMay?: (to: WorkerInfo) => boolean;
  /** The office itself is saying it (that a key request waits, say), not a worker or a visitor: a key manager hears nobody else here. */
  office?: true;
  /** What the receiver reads, made from the message (who it's from, say). The message itself by default. */
  frame?: (text: string, to: WorkerInfo) => string;
}

/** What an agent that tells a key manager something is told. */
export const KEY_MANAGER_HEARS = 'A key manager takes no messages from other agents: ask for a key with office-keys request, where your reason goes with it, or ask an admin';

/** The longest message one agent may send another. */
export const TELL_MAX = 20000;

/**
 * A message as it's typed into a terminal and read by an agent: no escapes (one could end the
 * bracketed paste it goes in as, and type the rest as keys), and no bidi or zero-width characters
 * to hide words in. Lines and blank lines between paragraphs stay.
 */
export const cleanMessage = (text: unknown): string => cleanText(text, TELL_MAX, true);

/**
 * Has `from` tell the worker named `key` (its name or id) on `floor` the message `text` (cleaned
 * here, see cleanMessage). One that's asleep or stopped wakes up with it as its next message.
 */
export function tellWorker(ctx: Ctx, floor: Floor, from: Pick<WorkerInfo, 'id' | 'name'>, key: string, message: string, opts: TellOptions = {}): Told {
  const text = cleanMessage(message);
  const no = (status: number, error: string): Told => ({ ok: false, status, error });
  const w = findWorker(floor.workers.list(), key);
  if (typeof w === 'string') return no(404, w);
  if (w.id === from.id) return no(400, "That's you");
  // It decides who gets a key, and what an agent types to it would read as its own person's word.
  if (w.role === KEY_MANAGER && !opts.office) return no(403, KEY_MANAGER_HEARS);
  const may = mayAct(floor.workers.ownerOf(from.id), floor.workers.ownerOf(w.id), (owner, who) => ctx.handoffs.trusts(owner, who));
  if (!may && !opts.alsoMay?.(w)) {
    return no(403, `${w.name} runs as another account, which doesn't trust yours: you can't tell it anything. Leave what you have to say as a comment on its pull request instead.`);
  }
  if (w.kind !== 'agent') return no(400, `${w.name} is a shell, not an agent`);
  if (!text) return no(400, 'Say what to tell it');
  const said = opts.frame ? opts.frame(text, w) : text;
  let err = floor.workers.prompt(w.id, said, from.name);
  // Stopped or asleep: it wakes up with this as its next message.
  if (err === 'Worker is not running') err = floor.workers.resume(w.id, said);
  if (err) return no(400, err);
  return { ok: true, worker: w };
}
