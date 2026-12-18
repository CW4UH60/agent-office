import type http from 'node:http';
import type https from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { relayUpgrade, tunneledService } from '../relay.js';
import { sameOrigin } from '../http/util.js';
import type { Ctx } from '../office/context.js';
import { onConnection } from './connection.js';
import { accessSession } from '../http/routes/cf-access.js';

function refuseUpgrade(socket: Duplex) {
  socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
  socket.destroy();
}

/**
 * Takes the WebSockets opened on `server`: a service tunnel's are relayed to that worker's server,
 * and the office's own /ws needs a session, from a page that is the office itself.
 */
export function acceptWebSockets(ctx: Ctx, server: http.Server | https.Server) {
  const { cfg, auth } = ctx;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const tunneled = tunneledService(req, cfg.port, cfg.tailnet, (port) => ctx.services.lookup(port));
    if (tunneled) {
      if (tunneled.svc !== 'gone' && auth.fromAnyCookie(req)) return relayUpgrade(req, socket, head, tunneled.svc);
      return refuseUpgrade(socket);
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://x');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws' || !sameOrigin(req, cfg)) return refuseUpgrade(socket);
    const cookie = auth.fromRequest(req);
    if (cookie) return wss.handleUpgrade(req, socket, head, (ws) => onConnection(ctx, ws, url, cookie));
    // Behind Cloudflare Access its token is a session too; someone still in the lobby gets no socket at all.
    void accessSession(ctx, req).then(
      (via) => {
        if (!via || !('session' in via)) return refuseUpgrade(socket);
        const session = via.session;
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ctx, ws, url, session));
      },
      () => refuseUpgrade(socket),
    );
  });
}
