// Codex: its native lifecycle hooks (see ../codex.ts), set on its command line, report on
// /hooks/codex; its usage is read from the root session's rollout (see codex-usage.ts).
import { homedir } from 'node:os';
import path from 'node:path';
import { codexBusy, codexHookArgs, codexModelArgs, codexSpent, normalizeCodexHook, writeCodexHook } from '../codex.js';
import { CodexUsageReader } from '../codex-usage.js';
import { codexMcpArgs } from '../office-workers.js';
import { promptOpen } from '../workers/answered.js';
import { reduceLifecycle, type ToolTracker } from '../workers/lifecycle.js';
import type { WorkerHandle } from '../workers/types.js';
import type { ProviderAdapter } from './types.js';

interface CodexState {
  usage: CodexUsageReader;
  /** Where its sessions are logged (see codexHome). */
  home?: string;
  /** Its root session's rollout, as its hooks name it. */
  transcript?: string;
  /** Its tool calls in flight, and which of them wait on the person (see tracker). */
  tools: Map<string, string>;
  pending: Set<string>;
  permissionUnknown?: boolean;
  /** A question it asked without saying which call that is. */
  questionUnknown?: boolean;
}

interface CodexSetup {
  hook: string;
  mcpScript?: string;
}

/** Where a Codex worker's sessions are logged, for reading its usage. */
function codexHome(cwd: string, env: NodeJS.ProcessEnv): string {
  return path.resolve(cwd, env.CODEX_HOME || path.join(env.HOME || homedir(), '.codex'));
}

/** Its tools that ask the person something. */
const ASKS = /(?:^|[.])(?:AskUserQuestion|request_user_input)$/;

/**
 * Codex's hooks never say a question was answered, so its tool calls are followed one by one: one
 * that asks the person something, or wants permission, keeps it needing input until it's over.
 */
function tracker(s: CodexState): ToolTracker {
  return {
    clear() {
      s.tools.clear();
      s.pending.clear();
      s.permissionUnknown = false;
      s.questionUnknown = false;
    },
    started(tool, toolUseId) {
      if (toolUseId && s.tools.size < 256) s.tools.set(toolUseId, tool ?? '');
      if (ASKS.test(tool ?? '')) {
        if (toolUseId) s.pending.add(toolUseId);
        else s.questionUnknown = true;
      }
    },
    permission(tool) {
      // PermissionRequest has no tool_use_id in the native schema. Keep every matching
      // active call pending so an unrelated parallel tool cannot dismiss the prompt.
      const candidates = [...s.tools].filter(([, t]) => t === tool);
      if (!candidates.length) s.permissionUnknown = true;
      for (const [id] of candidates) s.pending.add(id);
    },
    finished(toolUseId, tool) {
      // Only a question's own end is its answer, whatever else finishes meanwhile.
      if (ASKS.test(tool ?? '') && !(toolUseId && s.tools.has(toolUseId))) s.questionUnknown = false;
      if (toolUseId) {
        s.tools.delete(toolUseId);
        s.pending.delete(toolUseId);
      }
      if (!s.tools.size) s.permissionUnknown = false;
    },
    waiting: () => !!(s.pending.size || s.permissionUnknown || s.questionUnknown),
  };
}

/** Native Codex lifecycle hooks register the root rollout for bounded metric reads. */
function codexHook(h: WorkerHandle<CodexState>, event: string, payload: unknown): boolean {
  const report = normalizeCodexHook(event, payload);
  if (!report) return false;
  const s = h.state;
  return reduceLifecycle(h, report, {
    onSessionSwitch() {
      h.info.usage = undefined;
      s.transcript = undefined;
      s.usage = new CodexUsageReader();
    },
    onReport() {
      if (report.transcriptPath) s.transcript = report.transcriptPath;
      h.scheduleScan();
    },
    tools: tracker(s),
  });
}

export const codex: ProviderAdapter<CodexState, CodexSetup> = {
  id: 'codex',
  scrubEnv: ['CODEX_THREAD_ID', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'],
  createState: () => ({ usage: new CodexUsageReader(), tools: new Map(), pending: new Set() }),
  prepare: ({ dataDir, mcpScript }) => ({ hook: writeCodexHook(dataDir), mcpScript }),
  launch({ h, args, prompt, resumeSessionId, setup }) {
    // Resumed too: Codex resumes on whatever its config says now, not on the model the session ran on.
    args = codexModelArgs(args, h.info.model, h.info.effort);
    args.push(...codexHookArgs(setup.hook), ...(setup.mcpScript ? codexMcpArgs(setup.mcpScript) : []), '--no-alt-screen');
    if (resumeSessionId) args.push('resume', resumeSessionId);
    if (prompt) args.push('--', prompt);
    tracker(h.state).clear();
    return { args, rotateToken: true };
  },
  // Hired by an account, it runs on that account's own CODEX_HOME (see signins-codex.ts), which usage.locate reads.
  signIn: 'codex',
  bootHint: 'Open the terminal: complete login and review Office hooks in /hooks',
  hook: { strictJson: true, handle: codexHook },
  // Out of usage, its turn ends with no Stop hook, or never starts and fires none at all: that is read off its terminal.
  screen: {
    spent: codexSpent,
    prompt: {
      open: promptOpen,
      busy: codexBusy,
      // The approved command may run on in the background for good, with its PostToolUse still to
      // come: it's not waited for any more. A question it asked is, until that call is over.
      answered(s) {
        s.permissionUnknown = false;
        for (const id of s.pending) if (!ASKS.test(s.tools.get(id) ?? '')) s.pending.delete(id);
        return s.pending.size > 0 || !!s.questionUnknown;
      },
      reopened(s) {
        s.permissionUnknown = true;
      },
    },
  },
  usage: {
    persisted: true,
    scanOnExit: true,
    scan(h) {
      const { info, state: s } = h;
      if (!s.transcript || !s.home || !info.sessionId) return;
      const usage = s.usage.read(s.transcript, info.sessionId, s.home);
      if (usage && JSON.stringify(usage) !== JSON.stringify(info.usage)) {
        info.usage = usage;
        h.emit();
        h.persist();
      }
    },
    locate(h, cwd, env) {
      h.state.home = codexHome(cwd, env);
    },
    save: (s) => ({ codexTranscript: s.transcript }),
    restore(s, saved) {
      if (typeof saved.codexTranscript === 'string') s.transcript = saved.codexTranscript;
    },
  },
};
