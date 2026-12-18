// One office per data folder. A second one started there by mistake (by hand beside the service,
// say) would take the workers' terminal host from the first, which then resumes every worker in a
// process of its own: two agents per worker on the same session and worktree. So an office says
// it's here in office.lock, and the next one looks before it opens anything.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LOCK_FILE = 'office.lock';

/** How long an office that's on its way out (a restart) is waited for before the new one gives up. */
const WAIT_MS = 5000;

interface Holder {
  pid: number;
  at: number;
}

function readHolder(file: string): Holder | undefined {
  try {
    const h = JSON.parse(readFileSync(file, 'utf8')) as Partial<Holder>;
    return Number.isInteger(h?.pid) && h.pid! > 0 ? { pid: h.pid!, at: Number(h.at) || 0 } : undefined;
  } catch {
    return undefined;
  }
}

/** What process `pid` was started as, or undefined when that can't be told. */
function commandOf(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
    if (process.platform === 'win32') return undefined;
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/**
 * Whether the office that wrote the lock is still running. A pid outlives its process in the file
 * (a crash, a reboot) and is handed to something else in time, so a live pid only counts when it
 * still looks like an office; where that can't be told, a live pid is believed.
 */
export function officeRunning(pid: number, command: (pid: number) => string | undefined = commandOf): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM: it's there, and someone else's.
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  const cmd = command(pid);
  return cmd === undefined || /agent-office|server[\\/]cli\./.test(cmd);
}

/**
 * Takes `dataDir` for this office. Returns how to give it back, or, when another office has it,
 * what to tell whoever started this one. An office that's closing is waited for (`waitMs`).
 */
export async function takeOfficeLock(dataDir: string, waitMs = WAIT_MS, running: (pid: number) => boolean = officeRunning): Promise<(() => void) | string> {
  const file = path.join(dataDir, LOCK_FILE);
  const until = Date.now() + waitMs;
  for (;;) {
    const holder = readHolder(file);
    if (!holder || holder.pid === process.pid || !running(holder.pid)) break;
    if (Date.now() >= until) return `another office (pid ${holder.pid}) is already running in ${dataDir}. Stop it first, or start this one somewhere else (--home, or another project).`;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
  } catch {
    // A folder that can't be written to has bigger problems, which the office says for itself.
    return () => {};
  }
  return () => {
    // Only our own: by now a newer office may have taken it.
    if (readHolder(file)?.pid === process.pid) rmSync(file, { force: true });
  };
}
