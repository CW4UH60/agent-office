// The loopback-only server for the workers' own calls: their agents' hook events, and the office's
// queue and workers for the board agents and the office-workers command. Also tasks dispatched to
// the office from outside it (office-dispatch.ts), and agents working elsewhere checking in for a
// desk (office-visitors.ts), with a token only root and the office can read.
import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Ctx } from '../office/context.js';
import { readBody, send } from '../http/util.js';
import { officeQueue } from './office-queue.js';
import { officeWorkers } from './office-workers.js';
import { officeKeys } from './office-keys.js';
import { officeDispatch, writeDispatchToken } from './office-dispatch.js';
import { officeVisitors } from './office-visitors.js';
import { providerHook } from '../providers/index.js';
import type { AgentProvider } from '../../shared/providers.js';

/** Starts the hook server, and says which port it listens on. */
export async function startHookServer(ctx: Ctx): Promise<{ hookServer: http.Server; hookPort: number }> {
  const dispatchToken = writeDispatchToken(ctx.cfg.dataDir);
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return send(res, 400, {});
    }
    if (url.pathname === '/office/queue') return officeQueue(ctx, req, res, url);
    if (url.pathname === '/office/workers' || url.pathname.startsWith('/office/workers/')) return officeWorkers(ctx, req, res, url);
    if (url.pathname === '/office/keys' || url.pathname.startsWith('/office/keys/')) return officeKeys(ctx, req, res, url);
    if (url.pathname === '/office/dispatch') return officeDispatch(ctx, dispatchToken, req, res);
    if (url.pathname === '/office/visitors') return officeVisitors(ctx, dispatchToken, req, res);
    // Each provider with hooks has its route, /hooks/<provider> (see providers/).
    const route = url.pathname.startsWith('/hooks/') ? url.pathname.slice('/hooks/'.length) : '';
    const hook = providerHook(route);
    if (req.method !== 'POST' || !hook) return send(res, 404, { ok: false });
    let payload: unknown = {};
    try {
      const body = await readBody(req);
      payload = body ? JSON.parse(body) : {};
    } catch {
      if (hook.strictJson) return send(res, 400, { ok: false });
      // permissive: a bad payload still counts as the event
    }
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const workerId = url.searchParams.get('worker') ?? '';
    const workers = ctx.workerFloor(workerId)?.workers;
    if (!workers) return send(res, 401, {});
    const event = url.searchParams.get('event') ?? '';
    const ok = workers.handleProviderHook(route as AgentProvider, workerId, token, event, payload);
    send(res, ok ? 200 : 401, {});
  };
  // A handler that throws still answers: the caller (a worker's hook, a pipeline) is waiting on it.
  const hookServer = http.createServer((req, res) => {
    answer(req, res).catch((err) => {
      console.error(`agent-office: ${req.method} ${req.url?.split('?')[0]} on the hook server failed:`, err);
      if (!res.headersSent) send(res, 500, { ok: false, error: 'The office hit an error handling this' });
      else res.destroy();
    });
  });
  // Workers' terminals outlive a restart of the office (see ptys.ts) with this address in their
  // environment, so listen where the last office did when that port is free.
  const hookPortPath = path.join(ctx.cfg.dataDir, 'hook-port');
  const listenHooks = (port: number) =>
    new Promise<void>((resolve, reject) => {
      hookServer.once('error', reject);
      hookServer.listen(port, '127.0.0.1', () => {
        hookServer.off('error', reject);
        resolve();
      });
    });
  let lastHookPort = 0;
  try {
    lastHookPort = Number(readFileSync(hookPortPath, 'utf8')) || 0;
  } catch {
    // first start
  }
  await listenHooks(lastHookPort).catch(() => listenHooks(0));
  const hookPort = (hookServer.address() as { port: number }).port;
  writeFileSync(hookPortPath, String(hookPort), { mode: 0o600 });
  return { hookServer, hookPort };
}
