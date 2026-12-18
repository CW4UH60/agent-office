// The Codex plan limits of the ChatGPT account the office's Codex workers run on, for the same meter
// as Claude's. `codex app-server` answers `account/rateLimits/read` over JSON-RPC on stdio with the
// numbers Codex's /status shows. Asking starts no conversation and costs nothing, and Codex deals
// with the sign-in (auth.json, token refresh) itself. The app server is marked experimental, so an
// answer that doesn't look as expected shows nothing rather than a guess.

import { spawn } from 'node:child_process';
import os from 'node:os';
import type { PlanLimits, PlanWindow } from '../shared/protocol.js';
import { LimitsPoller } from './limits-poller.js';

const TIMEOUT_MS = 30_000;
const LABEL_MAX = 24;
/** The limit every Codex model counts against; others (a model of its own) are labelled by name. */
const MAIN_LIMIT = 'codex';

export class CodexLimitsReader extends LimitsPoller {
  /**
   * @param codex the `codex` binary, or null when it isn't installed (nothing is ever shown)
   * @param env environment for it: the one Codex workers get, so it reads the same CODEX_HOME
   */
  constructor(
    private codex: string | null,
    private env: Record<string, string>,
    wanted: () => boolean,
    onChange: (limits: PlanLimits) => void,
  ) {
    super(codex !== null, wanted, onChange);
  }

  protected ask() {
    return ask(this.codex!, this.env);
  }

  protected parse(answer: unknown): PlanLimits {
    return parseCodexLimits(answer);
  }
}

/** "5h session" and "Week" as Claude's meter says them; any other length by its hours or days. */
function windowLabel(mins: unknown): string {
  if (mins === 300) return '5h session';
  if (mins === 10080) return 'Week';
  if (typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0) return 'Limit';
  if (mins < 24 * 60) return `${Math.round(mins / 60) || 1}h window`;
  return `${Math.round(mins / (24 * 60))}-day window`;
}

function toWindow(w: any, prefix: string): (PlanWindow & { mins: number }) | null {
  if (typeof w?.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return null;
  const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : Infinity;
  const resetsAt = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt * 1000 : undefined;
  return { label: `${prefix}${windowLabel(w.windowDurationMins)}`, pct: Math.max(0, Math.min(100, w.usedPercent)), resetsAt, mins };
}

/** The windows of one limit, shortest first. */
function snapshotWindows(snap: any, prefix: string): PlanWindow[] {
  return [toWindow(snap?.primary, prefix), toWindow(snap?.secondary, prefix)]
    .filter((w): w is PlanWindow & { mins: number } => w !== null)
    .sort((a, b) => a.mins - b.mins)
    .map(({ label, pct, resetsAt }) => (resetsAt === undefined ? { label, pct } : { label, pct, resetsAt }));
}

/** `account/rateLimits/read`'s result as the meter shows it: the main limit first, then any other. */
export function parseCodexLimits(answer: unknown, now = Date.now()): PlanLimits {
  const a = answer && typeof answer === 'object' ? (answer as Record<string, any>) : {};
  const main = a.rateLimits && typeof a.rateLimits === 'object' ? a.rateLimits : undefined;
  const plan = typeof main?.planType === 'string' ? main.planType.slice(0, LABEL_MAX) : undefined;
  const byId: Record<string, any> = a.rateLimitsByLimitId && typeof a.rateLimitsByLimitId === 'object' ? a.rateLimitsByLimitId : {};
  const mainId = typeof main?.limitId === 'string' ? main.limitId : MAIN_LIMIT;
  const windows = snapshotWindows(byId[mainId] ?? main, '');
  for (const [id, snap] of Object.entries(byId)) {
    if (id === mainId) continue;
    const name = (typeof snap?.limitName === 'string' && snap.limitName.trim()) || id;
    windows.push(...snapshotWindows(snap, `${name.slice(0, LABEL_MAX)} `));
  }
  // The backend's own word that the plan's usage is spent, rather than a guess from 100%.
  const blocked = a.ordinaryUsageAllowed === false || (typeof main?.rateLimitReachedType === 'string' && !!main.rateLimitReachedType);
  return { plan, windows, at: now, ...(blocked && windows.length ? { blocked: true } : {}) };
}

/** `codex app-server`'s rate-limit answer, or null when it couldn't give one (signed out, no network). */
function ask(codex: string, env: Record<string, string>): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const child = spawn(codex, ['app-server'], { cwd: os.tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + '\n');
    const finish = (v: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
      // A closed stdin ends the app server; a stuck one is killed.
      child.stdin.end();
      setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), 10_000).unref();
    };
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === 1) {
          if (msg.error) return finish(null);
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
        } else if (msg?.id === 2) {
          finish(msg.error || !msg.result || typeof msg.result !== 'object' ? null : msg.result);
        }
      }
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => {});
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-office', version: '0' } } });
  });
}
