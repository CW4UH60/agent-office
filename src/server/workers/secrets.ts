// What ☰ → Secrets (see ../secrets.ts) needs of a worker: its terminal with the values hidden, and a
// restart that hands it the secrets it's granted now.
import { providerAdapter } from '../providers/index.js';
import { clockWork } from './clock.js';
import { midTurn } from './lifecycle.js';
import type { HeadlessTerminal } from './terminal.js';
import type { Worker, WorkerContext, WorkerEvents, WorkerSecrets } from './types.js';

/** How long a worker being restarted is given to stop before it starts again. */
const RESTART_PAUSE_MS = 1500;

/**
 * Where what a worker's process prints goes: its screen, and whoever is watching. With secrets, a
 * value is blanked out on the way, so it never reaches the screen, the saved scrollback or a viewer.
 */
export function screenWriter(w: Worker, term: HeadlessTerminal, events: WorkerEvents, secrets?: WorkerSecrets): { write(data: string): void; flush(): void } {
  const show = (data: string) => {
    term.write(data, () => w.term === term && w.approval?.look()); // after each piece of output, so no prompt goes by unseen
    w.screenDirty = true;
    w.unsaved = true;
    if (w.viewers.size) events.data(w.info.id, data, [...w.viewers.keys()]);
  };
  const hidden = secrets?.masker(show);
  return hidden ? { write: (data) => hidden.write(data), flush: () => hidden.flush() } : { write: show, flush: () => {} };
}

/**
 * Stops a running worker and starts it again on the same session, so it picks up the secrets it's
 * granted now. One in the middle of a turn carries on with it; one that's asleep is left asleep,
 * since it gets them when it wakes anyway. Returns why it can't, if it can't.
 */
export function restartWorker(ctx: WorkerContext, id: string): string | undefined {
  const w = ctx.workers.get(id);
  if (!w) return 'No such worker';
  if (w.dsh) return `${w.info.name} can't be restarted from here: send it home and hire it again`;
  const proc = w.pty;
  if (!proc) return undefined;
  if (w.info.kind === 'agent' && midTurn(w)) w.interrupted = true;
  w.pty = undefined; // so its exit is taken as the office's doing, not the worker's
  try {
    proc.kill();
  } catch {
    // already gone
  }
  if (w.info.kind === 'agent' && w.handle) providerAdapter(w.info.provider)?.exited?.(w.handle, ctx.cwd(w.info)); // its exit may not be heard
  clockWork(w.info, 'starting');
  w.info.status = 'starting';
  ctx.emit(w);
  // A moment for the old process to let go of its session before the new one opens it.
  setTimeout(() => {
    if (ctx.closing || ctx.workers.get(id) !== w || w.pty || w.dsh) return;
    ctx.resume(id);
  }, RESTART_PAUSE_MS).unref?.();
  return undefined;
}
