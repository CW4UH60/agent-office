// Visitors: agents working somewhere else (Claude in a chat, Codex on another machine) that check in
// to the office for a desk, so everyone can watch them work. A visitor is a worker on the `visitor`
// provider (providers/visitor.ts): its terminal runs bin/visitor-screen.js, which reads the visitor's
// reports from a feed file in the floor's data folder, shows them, and passes each on to the office on
// /hooks/visitor with the desk's own hook token. Anything typed to its desk (a prompt, tell_worker, a
// hand-off) lands in its inbox file, which the visitor collects with its next report.
//
// This file is what both ends share: where those files are, and what a report may say.

import path from 'node:path';
import type { WorkerAction, WorkerTask } from '../shared/protocol.js';

/** The folder in a floor's data folder (its .agent-office) where its visitors' feeds and inboxes are. */
export const visitorDir = (dataDir: string) => path.join(dataDir, 'visitors');

/** A visitor's feed: one report per line, as JSON, newest last. */
export const feedFile = (dataDir: string, workerId: string) => path.join(visitorDir(dataDir), `${workerId}.jsonl`);

/** What was typed to a visitor's desk since it last checked in: one message per line, as JSON. */
export const inboxFile = (dataDir: string, workerId: string) => path.join(visitorDir(dataDir), `${workerId}.inbox.jsonl`);

/** How a visitor says it's doing. */
export type VisitorStatus = 'working' | 'needs_input' | 'done' | 'idle';
const STATUSES: readonly VisitorStatus[] = ['working', 'needs_input', 'done', 'idle'];
const ACTIONS: readonly WorkerAction[] = ['read', 'edit', 'test', 'web', 'failing'];

/** One report from a visitor, as its feed keeps it and /hooks/visitor takes it. */
export interface VisitorReport {
  at: number;
  /** What the office calls it ("Claude (chat)"). */
  name?: string;
  status?: VisitorStatus;
  /** What it's doing right now, for the line under its card. */
  activity?: string;
  /** What it's on, for the card above its head. */
  task?: WorkerTask;
  /** What its latest step looks like from across the room. */
  action?: WorkerAction;
  /** A longer note for its terminal: what it found, what it decided, what it handed over. */
  note?: string;
  /** A pull or merge request it opened, by URL: its desk shows it, and the hand-off rules see it. */
  pr?: string;
}

/** Text from outside, made safe to show: no control characters, spaces squeezed, at most `max` characters. */
export function cleanText(value: unknown, max: number, lines = false): string | undefined {
  if (typeof value !== 'string') return undefined;
  const flat = lines
    ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u0080-\u009f]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n')
    : value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ');
  const s = flat.trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A pull or merge request's web address, when that's what `value` is. */
function prUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  return /^https:\/\/[\w.-]+(?::\d+)?\/[^\s]+\/(?:pull|-\/merge_requests)\/\d+\/?$/.test(s) && s.length <= 300 ? s.replace(/\/$/, '') : undefined;
}

/** A report from what a visitor sent, keeping only what it may say; undefined when it says nothing. */
export function readVisitorReport(body: unknown, now = Date.now()): VisitorReport | undefined {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const r: VisitorReport = { at: typeof b.at === 'number' && Number.isFinite(b.at) ? b.at : now };
  const name = cleanText(b.name, 32);
  if (name) r.name = name;
  if (STATUSES.includes(b.status as VisitorStatus)) r.status = b.status as VisitorStatus;
  const activity = cleanText(b.activity, 120);
  if (activity) r.activity = activity;
  const t = (b.task && typeof b.task === 'object' ? b.task : {}) as Record<string, unknown>;
  const taskName = cleanText(typeof b.task === 'string' ? b.task : t.name, 60);
  if (taskName) r.task = { name: taskName, summary: cleanText(t.summary, 160) ?? r.activity ?? '' };
  if (ACTIONS.includes(b.action as WorkerAction)) r.action = b.action as WorkerAction;
  const note = cleanText(b.note, 4000, true);
  if (note) r.note = note;
  const pr = prUrl(b.pr);
  if (pr) r.pr = pr;
  return Object.keys(r).length > 1 ? r : undefined;
}
