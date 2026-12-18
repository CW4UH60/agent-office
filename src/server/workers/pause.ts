// What a worker that ended its turn is still waiting on, read off Claude Code's Stop hook: it lists the
// background tasks still running (`background_tasks`) and the wake-ups it has set (`session_crons`),
// either of which starts its next turn with nobody typing anything. See WorkerInfo.pausedOn.
import type { WorkerPause } from '../../shared/protocol.js';
import { truncate } from './util.js';

const KINDS: readonly WorkerPause['kind'][] = ['watching', 'waiting', 'scheduled'];
const WHAT = 80;

/**
 * A command that runs until it's stopped: a dev server, a file watcher, a log being followed. Left
 * running it isn't waited on, and a worker that started one would never read as done again.
 */
const KEEPS_RUNNING =
  /(?:^|[\s;&|/])(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:dev|start|serve|preview|watch)\b|(?:vite|nodemon|webpack-dev-server|http-server|uvicorn|gunicorn)(?! (?:build|optimize))(?=\s|$)|(?:next|nuxt|astro|wrangler|remix) dev\b|(?:next|rails|php artisan) (?:start|server|s|serve)\b|(?:flask|deno|cargo) (?:run|serve|watch)\b|(?:npx )?serve(?=\s|$)|python3? -m http\.server\b|(?:python3? )?\S*manage\.py runserver\b|docker compose up\b|tail (?:\S+ )*?(?:-\d*[fF]|--follow)\b)|\s--watch\b/;

const text = (v: unknown): string => (typeof v === 'string' ? truncate(v, WHAT) : '');
const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.slice(0, 50).filter((x) => x && typeof x === 'object') : []);

/** What a Stop hook's payload says the worker is waiting on; undefined when it's simply done. */
export function readPause(payload: unknown): WorkerPause | undefined {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const tasks = records(p.background_tasks).filter((t) => !(t.type === 'shell' && typeof t.command === 'string' && KEEPS_RUNNING.test(t.command)));
  const wakes = records(p.session_crons)
    .map((c) => ({ prompt: text(c.prompt), at: typeof c.next_fire_at === 'number' && Number.isFinite(c.next_fire_at) ? c.next_fire_at : undefined }))
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  if (tasks.length) {
    // Watching something is the better thing to say than a job that happens to run beside it.
    const t = tasks.find((x) => x.type === 'monitor') ?? tasks[0];
    const what = text(t.description) || text(t.name) || text(t.command) || text(t.tool) || text(t.type) || 'a background task';
    // A wake-up set beside a task is only there in case the task never says anything.
    return { kind: t.type === 'monitor' ? 'watching' : 'waiting', what, ...(tasks.length > 1 ? { more: tasks.length - 1 } : {}) };
  }
  if (!wakes.length) return undefined;
  const [{ prompt, at }] = wakes;
  // A loop that paces itself has a marker for a prompt (<<autonomous-loop-dynamic>>), which says nothing to anyone.
  return { kind: 'scheduled', what: prompt && !prompt.startsWith('<<') ? prompt : 'its next check', ...(wakes.length > 1 ? { more: wakes.length - 1 } : {}), ...(at !== undefined ? { until: at } : {}) };
}

/** One saved in workers.json, if it still is one. */
export function savedPause(v: unknown): WorkerPause | undefined {
  const p = v as Partial<WorkerPause> | undefined;
  if (!p || typeof p !== 'object' || !KINDS.includes(p.kind!) || !text(p.what)) return undefined;
  return { kind: p.kind!, what: text(p.what), ...(Number.isInteger(p.more) && p.more! > 0 ? { more: p.more } : {}), ...(Number.isFinite(p.until) ? { until: p.until } : {}) };
}
