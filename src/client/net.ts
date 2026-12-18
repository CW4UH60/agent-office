import type { ClientMsg, ServerMsg } from '../shared/protocol';
import { lastFloor, store, type Profile, type Spot } from './state';

type Handler = (msg: ServerMsg) => void;

/**
 * How often the office is asked whether it's still there. A socket can stay "open" for minutes after
 * the network under it has gone (a laptop waking, a change of Wi-Fi), and the browser can't see the
 * server's own pings, so one that goes a whole beat unanswered is taken for lost.
 */
const HEARTBEAT_MS = 20_000;

/** The sign-in page, coming back to the 2D view afterwards if that's where you are (see login.ts). */
export function loginUrl(): string {
  return location.pathname === '/lite' ? '/login?next=/lite' : '/login';
}

export class Net {
  private ws: WebSocket | null = null;
  private handlers: Handler[] = [];
  private statusHandlers: ((up: boolean) => void)[] = [];
  private retry = 0;
  private closedByUs = false;
  /** The server is restarting on purpose: retry every second instead of backing off. */
  private restartExpected = false;
  /** The wait before the next try, for `online` to cut short. */
  private retryTimer: number | undefined;
  private heartbeat: number | undefined;
  /** A ping is out and nothing has come back since. */
  private awaiting = false;
  up = false;

  constructor(
    private profile: () => Profile,
    /** Where you are (or were, before this page), to be put back in the same spot. */
    private where: () => Spot | null,
    /** On the 2D view: in the office without standing anywhere in it (see PeerInfo.lite). */
    private lite = false,
  ) {}

  onMessage(h: Handler) {
    this.handlers.push(h);
  }

  onStatus(h: (up: boolean) => void) {
    this.statusHandlers.push(h);
  }

  connect() {
    const { name, color, look } = this.profile();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const q = new URLSearchParams({ name, color, skin: String(look.skin), hair: String(look.hair), style: String(look.style) });
    // Back to the floor you were on (after a reload or a restart), in the spot you were in there.
    const floor = store.floor ?? lastFloor();
    if (floor) q.set('floor', floor);
    if (this.lite) q.set('lite', '1');
    const at = this.where();
    if (floor && at?.floor === floor) {
      for (const k of ['x', 'y', 'z'] as const) q.set(k, at[k].toFixed(2));
      q.set('rotY', at.facing.toFixed(3));
    }
    const ws = new WebSocket(`${proto}://${location.host}/ws?${q}`);
    this.ws = ws;
    this.listenForOnline();
    ws.onopen = () => {
      this.retry = 0;
      this.up = true;
      this.awaiting = false;
      clearInterval(this.heartbeat);
      this.heartbeat = window.setInterval(() => this.beat(ws), HEARTBEAT_MS);
      this.statusHandlers.forEach((h) => h(true));
    };
    ws.onmessage = (ev) => {
      this.awaiting = false;
      let msg: ServerMsg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      for (const h of this.handlers) h(msg);
    };
    ws.onclose = () => void this.lost(ws);
  }

  /** `ws` is gone (it closed, or stopped answering): says so, and tries again after a wait. */
  private async lost(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.ws = null;
    clearInterval(this.heartbeat);
    this.up = false;
    this.statusHandlers.forEach((h) => h(false));
    if (this.closedByUs) return;
    // Session expired? Go back to the door.
    try {
      const res = await fetch('/api/whoami', { cache: 'no-store' });
      // An admin took your account away, so you're back in the lobby: opening the page again shows it.
      // Only the office's own 403 says so; Cloudflare's is a sign-in that ran out (access-session.ts).
      if (res.status === 403 && ((await res.json().catch(() => ({}))) as { lobby?: string }).lobby) return location.reload();
      if (res.status === 401) {
        location.href = loginUrl();
        return;
      }
    } catch {
      // offline; keep retrying
    }
    // Jittered, so a restarted office isn't met by everyone in the same instant.
    const delay = this.restartExpected ? 1000 : Math.min(8000, 500 * 2 ** this.retry++) * (0.75 + Math.random() * 0.5);
    this.retryTimer = window.setTimeout(() => this.reconnect(), delay);
  }

  private reconnect() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (!this.ws && !this.closedByUs) this.connect();
  }

  /** Asks the office whether it's there, and gives the socket up when the last ask went unanswered. */
  private beat(ws: WebSocket) {
    if (this.ws !== ws) return;
    if (this.awaiting) {
      // Its close handshake could take as long again to time out, so don't wait for onclose.
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
      void this.lost(ws);
      return;
    }
    this.awaiting = true;
    this.send({ t: 'ping', at: performance.now() });
  }

  private listening = false;
  /** Back on the network: try now, instead of sitting out the rest of the wait. */
  private listenForOnline() {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener('online', () => {
      if (this.retryTimer !== undefined) this.reconnect();
    });
  }

  /** Tries again now, if it's waiting to (signed in to Cloudflare again: see shared/access-session.ts). */
  retryNow() {
    if (this.retryTimer !== undefined) this.reconnect();
  }

  expectRestart() {
    this.restartExpected = true;
  }

  /** Sends `msg`, and says whether it went: nothing is kept for later while the office is out of reach. */
  send(msg: ClientMsg): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }
}
