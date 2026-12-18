// The page's end of the office's socket: noticing one that has gone quiet, and saying when nothing was sent.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
}

const listeners = new Map<string, () => void>();
const g = globalThis as Record<string, unknown>;
g.WebSocket = FakeSocket;
g.location = { protocol: 'http:', host: 'office.test', pathname: '/' };
// Looked up at call time, so the test's mocked timers are the ones used.
g.window = {
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
};
g.fetch = async () => ({ status: 200 });

const { Net } = await import('../src/client/net.js');
const profile = () => ({ name: 'Ada', color: '#fff', look: { skin: 0, hair: 0, style: 0 } });
/** Lets the whoami check (a fetch) and what follows it run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a socket that stops answering is given up, and the office is tried again', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.after(() => mock.timers.reset());
  FakeSocket.all.length = 0;
  const net = new Net(profile as never, () => null);
  const status: boolean[] = [];
  net.onStatus((up) => status.push(up));

  assert.equal(net.send({ t: 'chat', text: 'too early' }), false, 'nothing is sent before it opens');
  net.connect();
  const first = FakeSocket.all[0];
  first.open();
  assert.equal(net.send({ t: 'chat', text: 'hi' }), true);

  // Each beat asks; an answer (any message) keeps the socket.
  mock.timers.tick(20_000);
  assert.equal(JSON.parse(first.sent.at(-1)!).t, 'ping');
  first.onmessage!({ data: JSON.stringify({ t: 'pong', at: 0, now: 0 }) });
  mock.timers.tick(20_000);
  assert.equal(first.closed, false);

  // A whole beat with no answer: it's gone, whatever the browser says.
  mock.timers.tick(20_000);
  assert.equal(first.closed, true);
  assert.deepEqual(status, [true, false]);
  assert.equal(net.send({ t: 'chat', text: 'lost' }), false);

  await settle();
  // Coming back online cuts the wait short, and only one new socket is made for it.
  listeners.get('online')!();
  mock.timers.tick(10_000);
  assert.equal(FakeSocket.all.length, 2);
  FakeSocket.all[1].open();
  assert.deepEqual(status, [true, false, true]);
  // The old socket's late close changes nothing.
  first.onclose?.();
  assert.equal(net.up, true);
});

test('behind Cloudflare Access, an account taken away opens the page again, to the lobby', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const was = { fetch: g.fetch, location: g.location };
  t.after(() => {
    mock.timers.reset();
    Object.assign(g, was);
  });
  let reloads = 0;
  g.location = { ...(was.location as object), reload: () => reloads++ };
  for (const [answer, want] of [
    [{ status: 403, json: async () => ({ lobby: 'waiting' }) }, 1],
    [{ status: 403, json: async () => Promise.reject(new Error('Cloudflare’s own page')) }, 0],
    [{ status: 200 }, 0],
  ] as const) {
    reloads = 0;
    FakeSocket.all.length = 0;
    g.fetch = async () => answer;
    new Net(profile as never, () => null).connect();
    FakeSocket.all[0].open();
    FakeSocket.all[0].onclose!();
    await settle();
    assert.equal(reloads, want, String(answer.status));
    mock.timers.tick(10_000);
    assert.equal(FakeSocket.all.length, want ? 1 : 2, 'and only an office that is still yours is tried again');
  }
});
