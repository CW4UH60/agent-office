// A visitor: an agent working somewhere else that has a desk here (see ../visitors.ts). Its terminal
// runs bin/visitor-screen.js on its feed, which reports on /hooks/visitor; nothing here runs an
// agent, meters it or names its task: it says all that itself.
import { mkdirSync } from 'node:fs';
import { binScript } from '../workers/process.js';
import { feedFile, readVisitorReport, visitorDir } from '../visitors.js';
import { noteScreen, scriptVersion } from '../visitor-screens.js';
import type { WorkerHandle } from '../workers/types.js';
import type { ProviderAdapter } from './types.js';

/** What bin/visitor-screen.js runs with: where node is, the terminal, and how to reach the office. */
const SCREEN_ENV = /^(PATH|HOME|USER|SHELL|TERM|COLORTERM|LANG|LC_\w+|TZ|TMPDIR|SystemRoot|AGENT_OFFICE_\w+)$/i;

interface VisitorSetup {
  dataDir: string;
  script?: string;
}

/** A report its screen passed on: its card, status and pull request change to what it says. */
export function visitorHook(h: WorkerHandle, event: string, payload: unknown): boolean {
  if (event !== 'report') return false;
  const r = readVisitorReport(payload);
  if (!r) return false;
  const { info } = h;
  if (r.name) info.name = r.name;
  if (r.task) info.task = r.task;
  if (r.activity) info.activity = r.activity;
  else if (r.note) info.activity = r.note.split('\n')[0].slice(0, 120);
  // Its pull request, as though it had opened it itself in its terminal (see WorkerPrs.noteOwn).
  if (r.pr) h.notePr(/\/-\/merge_requests\//.test(r.pr) ? 'glab mr create' : 'gh pr create', r.pr);
  if (r.status) {
    // Done, idle or waiting: not acting anything out any more (setStatus clears it).
    if (r.status === 'working' && r.action) info.action = r.action;
    h.setStatus(r.status);
  } else if (r.action && info.status === 'working') info.action = r.action;
  h.emit();
  h.persist();
  return true;
}

export const visitor: ProviderAdapter<undefined, VisitorSetup> = {
  id: 'visitor',
  prepare({ dataDir }) {
    mkdirSync(visitorDir(dataDir), { recursive: true, mode: 0o700 });
    return { dataDir, script: binScript('visitor-screen.js') };
  },
  launch({ h: { info }, setup }) {
    // Which script its screen starts on, so a newer office knows to restart it (../visitor-screens.ts).
    noteScreen(setup.dataDir, info.id, scriptVersion(setup.script));
    return {
      // The office's own node, whatever is first on the PATH.
      args: [setup.script ?? 'visitor-screen.js', feedFile(setup.dataDir, info.id)],
      rotateToken: true,
      finishEnv(env) {
        if (!setup.script) throw new Error("bin/visitor-screen.js is missing from the office's install");
        // Its screen is the office's own script: it gets none of its owner's sign-ins or secrets.
        for (const k of Object.keys(env)) if (!SCREEN_ENV.test(k)) delete env[k];
      },
    };
  },
  titleNoise: /^(node|visitor-screen(\.js)?)$/i,
  hook: { strictJson: true, handle: visitorHook },
};
