// A worker's terminal as the office mirrors it: a headless xterm, read off as screen frames for the
// browsers and as text for what's on it.
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import type { Run, WorkerInfo, WorkerStatus } from '../../shared/protocol.js';
import { FLAG_BOLD, FLAG_DIM, FLAG_INVERSE, RGB_FLAG } from '../../shared/protocol.js';
import { providerAdapter } from '../providers/index.js';
import { SCROLLBACK } from '../ptys.js';
import { screenSnapshot } from '../screen.js';
import { Approval } from './answered.js';
import type { Worker, WorkerEvents } from './types.js';

export type HeadlessTerminal = InstanceType<typeof headless.Terminal>;

/** How often each screen is sent whole, since diffs can be dropped for slow clients. */
const KEYFRAME_MS = 8000;
/** Between a worker's saved scrollback and what it prints after the office restarted. */
export const RESTORED_NOTE = '\x1b[2m──── the office restarted · earlier output above ────\x1b[0m\r\n';

/**
 * A fresh screen for a worker's terminal, in place of the one it had, reading its progress reports
 * (`progress`, see ProviderAdapter.screen) and its title off it.
 */
export function newTerm(w: Worker, on: { progress?(busy: boolean): void; title(title: string): void }): HeadlessTerminal {
  const term = new headless.Terminal({ cols: w.info.cols, rows: w.info.rows, scrollback: SCROLLBACK, allowProposedApi: true });
  const ser = new serialize.SerializeAddon();
  term.loadAddon(ser as any);
  // OSC 9;4 progress (Claude Code emits it): 0 = idle, anything else = busy. Catches Esc-cancel,
  // which fires no Stop hook.
  const progress = on.progress;
  if (progress) {
    term.parser.registerOscHandler(9, (data: string) => {
      const m = /^4;(\d)/.exec(data);
      if (m) progress(m[1] !== '0');
      return true;
    });
  }
  term.onTitleChange((title: string) => on.title(title));
  w.term?.dispose();
  w.approval?.stop();
  w.approval = undefined;
  w.term = term;
  w.ser = ser;
  w.snapshot = screenSnapshot(term, ser);
  w.lastLines = [];
  w.screenDirty = true;
  w.fresh = undefined;
  w.stale = false;
  w.spentSeen = undefined;
  return term;
}

/**
 * Fills a new terminal with what came before this run (the last one's output, or the screen of one
 * taken back from the host) and marks where this run's own starts. `live`: that screen is the
 * process's own as it stands, looked at once before the mark goes down.
 */
export function writeBefore(w: Worker, term: HeadlessTerminal, text: string, live?: () => void) {
  w.stale = !live;
  term.write(text, () => {
    if (w.term !== term) return;
    live?.();
    w.fresh = term.registerMarker(0);
    w.stale = false;
  });
}

/** Full screens for every running worker — sent to people as they walk in. */
export function fullScreens(workers: Iterable<Worker>) {
  const out: { workerId: string; frame: NonNullable<ReturnType<typeof snapshotScreen>> }[] = [];
  for (const w of workers) {
    if (!w.term) continue;
    const frame = snapshotScreen(w.term, []);
    if (frame) out.push({ workerId: w.info.id, frame });
  }
  return out;
}

/** Sends every screen that changed (see snapshotScreen), each looked at by `check` first. */
export function flushScreens(workers: Iterable<Worker>, events: WorkerEvents, check: (w: Worker) => void) {
  const now = Date.now();
  for (const w of workers) {
    if (!w.term) continue;
    // Diffs can be dropped for slow clients, so resend the whole screen now and then.
    if (now - w.keyframeAt > KEYFRAME_MS) {
      w.keyframeAt = now;
      w.lastLines = [];
      w.screenDirty = true;
    }
    if (!w.screenDirty) continue;
    w.screenDirty = false;
    check(w);
    const frame = snapshotScreen(w.term, w.lastLines);
    if (frame) events.screen(w.info.id, frame);
  }
}

/** The rows of the screen that changed since `last` (all of them when its size changed), or null when none did. */
export function snapshotScreen(term: HeadlessTerminal, last: string[]) {
  const buf = term.buffer.active;
  const cols = term.cols;
  const rows = term.rows;
  const full = last.length !== rows;
  const lines: Record<number, Run[]> = {};
  let changed = false;
  const cell = buf.getNullCell();
  for (let y = 0; y < rows; y++) {
    const line = buf.getLine(buf.viewportY + y);
    const runs: Run[] = [];
    if (line) {
      let cur: Run | null = null;
      for (let x = 0; x < cols; x++) {
        line.getCell(x, cell);
        const width = cell.getWidth();
        if (width === 0) continue;
        const ch = cell.getChars() || ' ';
        const fg = cell.isFgDefault() ? -1 : cell.isFgRGB() ? RGB_FLAG | cell.getFgColor() : cell.getFgColor();
        const bg = cell.isBgDefault() ? -1 : cell.isBgRGB() ? RGB_FLAG | cell.getBgColor() : cell.getBgColor();
        const flags = (cell.isBold() ? FLAG_BOLD : 0) | (cell.isInverse() ? FLAG_INVERSE : 0) | (cell.isDim() ? FLAG_DIM : 0);
        if (cur && cur[1] === fg && cur[2] === bg && cur[3] === flags) cur[0] += ch;
        else {
          cur = [ch, fg, bg, flags];
          runs.push(cur);
        }
      }
    }
    // Trim trailing default-styled whitespace to keep frames small.
    while (runs.length) {
      const r = runs[runs.length - 1];
      if (r[2] !== -1 || r[3] & FLAG_INVERSE) break;
      const trimmed = r[0].replace(/\s+$/, '');
      if (trimmed) {
        r[0] = trimmed;
        break;
      }
      runs.pop();
    }
    const key = JSON.stringify(runs);
    if (full || last[y] !== key) {
      lines[y] = runs;
      last[y] = key;
      changed = true;
    }
  }
  last.length = rows;
  if (!changed) return null;
  return { cols, rows, lines, full, cursor: [buf.cursorX, buf.cursorY] as [number, number] };
}

/** The text on screen, leaving out rows above buffer row `from`. */
export function screenText(term: HeadlessTerminal, from = 0): string {
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let y = Math.max(0, from - buf.viewportY); y < term.rows; y++) out.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '');
  return out.join('\n');
}

/**
 * What a worker's screen says that its hooks don't (see ProviderAdapter.screen), looked at whenever
 * the screen changes. An agent can sit at its prompt without being usable: Claude stuck on a
 * first-run screen, or not signed in on this machine. And a turn can end with no hook to say so:
 * Codex out of usage stops and waits, or never starts on the prompt it was hired with. The first is flagged as needing a human until the screen
 * moves on; the second is a turn that's over, with why on its desk (and the office shows it out of
 * tokens where it can read the plan: see out-of-tokens.ts).
 */
export function checkScreen(w: Worker, setStatus: (status: WorkerStatus) => void) {
  const screen = w.info.kind === 'agent' ? providerAdapter(w.info.provider)?.screen : undefined;
  if (!w.term || !screen) return;
  const s = w.info.status;
  const buf = w.term.buffer.active;
  // Out of usage before it began, it takes no prompt and fires no hook at all: that silence is not
  // a login to complete (see ProviderAdapter.bootHint), so its start is read for the message too.
  const booting = s === 'starting' || (!!w.bootBlocked && s === 'needs_input');
  if (screen.spent && (s === 'working' || booting) && buf.type === 'normal' && !(booting && w.stale)) {
    // Each such message counts once: a worker prompted again is working until the screen says it anew.
    // One that hasn't started goes by this run's output only, not by what the last run left above it.
    const top = Math.max(buf.viewportY, (w.spentSeen?.line ?? -1) + 1, booting ? (w.fresh?.line ?? 0) : 0);
    const found = screen.spent(screenText(w.term, top).split('\n'));
    if (found) {
      w.spentSeen = w.term.registerMarker(top + found.row - (buf.baseY + buf.cursorY));
      w.bootBlocked = false;
      w.info.activity = found.says;
      setStatus('done');
    }
    if (found || s === 'working') return;
  }
  if (!screen.blocked || (s !== 'starting' && s !== 'idle' && !(w.bootBlocked && s === 'needs_input'))) return;
  // Only this run's output counts: a "Not logged in" in the scrollback from before is old news.
  const text = screenText(w.term, buf.type === 'normal' ? Math.max(0, w.fresh?.line ?? 0) : 0);
  const blocked = screen.blocked(text, s === 'starting' || !!w.bootBlocked);
  if (blocked && s !== 'needs_input') {
    w.bootBlocked = true;
    w.info.activity = blocked;
    setStatus('needs_input');
  } else if (!blocked && w.bootBlocked && s === 'needs_input') {
    w.bootBlocked = false;
    w.info.activity = undefined;
    setStatus('idle');
  }
}

/** A worker's approvals, or none when its provider's prompts can't be told from its screen. */
export function approvalOf(w: Worker, setStatus: (status: WorkerStatus) => void): Approval | undefined {
  const prompt = w.info.kind === 'agent' ? providerAdapter(w.info.provider)?.screen?.prompt : undefined;
  return prompt && (w.approval ??= new Approval(w, prompt, setStatus));
}

/** Picks up an approval that was open when the office restarted. */
export function resumeApproval(w: Worker, setStatus: (status: WorkerStatus) => void) {
  if (w.info.status === 'needs_input' && !w.bootBlocked && w.info.activity?.startsWith('Wants permission: ')) approvalOf(w, setStatus)?.resume();
}

/** What a browser opening the terminal of a worker that isn't running sees. */
export function offlineBanner(info: WorkerInfo): string {
  const hint = info.kind === 'shell' ? ' Press R to restart it.' : info.sessionId ? ' Press R to resume the session.' : '';
  return `\x1b[2m${info.name} is not running.${hint}\x1b[0m\r\n`;
}
