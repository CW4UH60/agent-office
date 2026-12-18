// Cursor CLI: its hooks go in the hooks.json of the folder each worker runs in (see ../cursor.ts),
// since that and ~/.cursor, which the office never touches, are the only places it reads them from,
// and report on /hooks/cursor. A folder with hooks of the project's own gets no Cursor worker (see
// ../cursor-hooks.ts). It runs on the machine's own Cursor login. Its spend isn't metered by the
// office, and nothing tells the office about a permission prompt: a worker waiting on one shows as
// working until it's answered.
import { cursorBlocked, normalizeCursorHook, withoutCursorLaunchArgs, writeCursorHook } from '../cursor.js';
import { addCursorHooks, cursorFolderRefused, removeCursorHooks } from '../cursor-hooks.js';
import { reduceLifecycle } from '../workers/lifecycle.js';
import type { ProviderAdapter } from './types.js';

interface CursorSetup {
  /** The helper its hooks run. */
  hook: string;
}

/** The office's own hook helpers, one per floor: the only ones whose entries it takes out of a folder again. */
const helpers = new Set<string>();

export const cursor: ProviderAdapter<undefined, CursorSetup> = {
  id: 'cursor',
  // What Cursor sets in its own shells. CURSOR_API_KEY stays: a worker signs in with it when it's set.
  scrubEnv: ['CURSOR_AGENT', 'CURSOR_CLI', 'CURSOR_INVOKED_AS', 'CURSOR_CONVERSATION_ID', 'CURSOR_REQUEST_ID'],
  prepare: ({ dataDir }) => {
    const hook = writeCursorHook(dataDir);
    helpers.add(hook);
    return { hook };
  },
  launch({ h: { info }, args, prompt, resumeSessionId, cwd, setup }) {
    // A folder with hooks of the project's own (.cursor/hooks.json, or Claude Code's that Cursor
    // imports) would have Cursor run its commands as the office's user: no worker there, trusted or
    // not (see ../cursor-hooks.ts).
    const refused = cursorFolderRefused(cwd, setup.hook);
    if (refused) {
      return {
        args: [],
        finishEnv() {
          throw new Error(refused);
        },
      };
    }
    args = withoutCursorLaunchArgs(args);
    // The folder the desk works in, with no hooks in it but the office's: no folder-trust prompt.
    // Cursor's own permission prompts stay as they are.
    args.push('--trust');
    // Its chat id is the first one its hooks name. A resumed chat keeps the model it had.
    if (resumeSessionId) args.push(`--resume=${resumeSessionId}`);
    else if (info.model) args.push('--model', info.model);
    if (prompt) args.push('--', prompt);
    return {
      args,
      rotateToken: true,
      // Its hooks go in just before it starts, so a start that fails sooner (its owner isn't signed in) leaves none behind.
      finishEnv() {
        const no = addCursorHooks(cwd, setup.hook, info.id);
        if (no) throw new Error(no);
      },
    };
  },
  exited: ({ info }, cwd) => removeCursorHooks(cwd, helpers, info.id),
  titleNoise: /^cursor( agent| cli)?$/i,
  hook: {
    strictJson: true,
    handle(h, event, payload) {
      const report = normalizeCursorHook(event, payload);
      if (!report) return false;
      // A chat started over inside the terminal fires no sessionStart: its first prompt is the first the office hears of it.
      if (report.event === 'UserPromptSubmit' && h.info.sessionId && h.info.sessionId !== report.sessionId) {
        reduceLifecycle(h, { sessionId: report.sessionId, event: 'SessionStart', source: 'clear' });
      }
      return reduceLifecycle(h, report);
    },
  },
  // A resumed chat fires no sessionStart, so it's idle as soon as it runs; the login screen is read off its terminal.
  screen: { blocked: cursorBlocked },
};
