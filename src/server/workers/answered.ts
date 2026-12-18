// A permission prompt that was answered, read off the worker's screen. The hooks only say the call
// it was for has ended, which for an approved test run or dev server is minutes later or never
// (Codex leaves a long command running in the background and carries on), and the worker would go
// on asking for input it already has. Its screen is looked at as its output lands, and only while
// an approval is open: nothing polls, and a prompt answered at once isn't missed.
import type { WorkerStatus } from '../../shared/protocol.js';
import type { ScreenPrompt } from '../providers/types.js';
import type { HeadlessTerminal } from './terminal.js';
import type { Worker } from './types.js';

/** How long the worker has to be back at work: one prompt closing as the next opens isn't an answer to both. */
export const ANSWERED_AFTER_MS = 400;
/** A prompt showing this soon after an answer is one that was already asked for, drawn late. */
const DRAWN_LATE_MS = 10_000;
/** The rows looked at, from the bottom of the screen up. */
const TAIL = 24;

/** The last rows of the screen with something on them, top to bottom. */
function tail(term: HeadlessTerminal): string[] {
  const buf = term.buffer.active;
  const rows: string[] = [];
  for (let y = term.rows - 1; y >= 0 && rows.length < TAIL; y--) {
    const row = buf.getLine(buf.baseY + y)?.translateToString(true).trimEnd();
    if (row) rows.unshift(row);
  }
  return rows;
}

/** A worker's permission prompts, from the hook that asks to the answer on its screen. */
export class Approval {
  /** Permission hooks so far: each is an approval of its own, and the last one's prompt has to have been seen. */
  private asked = 0;
  /** Which of them the prompt last on screen was for. */
  private seen = 0;
  /** The terminal buffer that prompt was in: in the other one, something is open over it. */
  private buffer?: string;
  /** The prompt of an earlier approval, still up when the last one was asked for. */
  private earlier?: string;
  private waiting = false;
  private answeredAt = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    private w: Worker,
    private prompt: ScreenPrompt,
    private setStatus: (status: WorkerStatus) => void,
  ) {}

  /** Its hook says it wants permission (and the worker needs input). The prompt may be drawn already, or still to come. */
  ask() {
    const rows = this.waiting && this.w.term ? tail(this.w.term) : [];
    this.earlier = this.prompt.open(rows) ? looks(rows) : undefined;
    this.asked++;
    this.waiting = true;
    this.answeredAt = 0;
    this.stop();
    this.look();
  }

  /** The office restarted with this approval open: its prompt was up before, whatever the screen shows now. */
  resume() {
    this.asked++;
    this.seen = this.asked;
    this.waiting = true;
    this.buffer = this.w.term?.buffer.active.type;
    this.look();
  }

  /** The screen changed. */
  look() {
    const { term, info } = this.w;
    if (this.answeredAt && Date.now() - this.answeredAt > DRAWN_LATE_MS) this.answeredAt = 0;
    if (!term || !(this.waiting || this.answeredAt)) return;
    if (info.status !== 'needs_input' && !(this.answeredAt && info.status === 'working')) {
      // Its hooks got there first: the call is over, or the turn is.
      this.waiting = false;
      this.answeredAt = 0;
      this.stop();
      return;
    }
    const rows = tail(term);
    if (this.prompt.open(rows)) {
      this.stop();
      if (this.earlier !== undefined && this.earlier === looks(rows)) return;
      this.earlier = undefined;
      this.seen = this.asked;
      this.buffer = term.buffer.active.type;
      if (!this.answeredAt) return;
      // Asked for while another was open, and only drawn now.
      this.answeredAt = 0;
      this.waiting = true;
      this.prompt.reopened?.(this.w.state);
      this.setStatus('needs_input');
      return;
    }
    this.earlier = undefined;
    // Gone isn't enough: it's also out of sight behind a transcript or a diff opened over it.
    if (!this.waiting || this.seen !== this.asked || this.buffer !== term.buffer.active.type || !this.prompt.busy(rows)) this.stop();
    else this.timer ??= setTimeout(() => this.release(), ANSWERED_AFTER_MS);
  }

  /** Forgets an answer it was about to take. */
  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private release() {
    this.timer = undefined;
    const { info, state } = this.w;
    if (!this.waiting || info.status !== 'needs_input') return;
    this.waiting = false;
    this.answeredAt = Date.now();
    if (this.prompt.answered?.(state)) return; // a question it also asked is still open
    info.activity = info.activity?.replace(/^Wants permission: /, '');
    this.setStatus('working');
  }
}

/** A prompt as it looks whichever of its answers is picked. */
const looks = (rows: string[]) => rows.slice(-12).join('\n').replace(/[❯›]/g, ' ');

/** The end of an open permission prompt, as Claude and Codex both draw it: numbered answers, and how to cancel under them. */
export function promptOpen(rows: string[]): boolean {
  return /\besc to cancel\b/i.test(rows.slice(-3).join('\n')) && rows.slice(-14).some((r) => /^\s*[❯›]?\s*\d\. /.test(r));
}
