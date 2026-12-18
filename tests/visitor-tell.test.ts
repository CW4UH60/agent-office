// A visiting agent telling a worker something (the visit `tell` action, see hooks/office-visitors.ts
// and server/tell.ts): held to the same rules as a worker telling another, so another account's
// worker hears from it only when that account trusts the visitor's, and the office's own never once
// the visitor is someone's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Handoffs } from '../src/server/handoffs.js';
import { visitorAction } from '../src/server/hooks/office-visitors.js';
import type { WorkerInfo } from '../src/shared/protocol.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'visitor-tell-'));

function worker(over: Partial<WorkerInfo>): WorkerInfo {
  return { id: 'w', kind: 'agent', provider: 'claude', deskId: 'desk-1', name: 'W', color: '#fff', status: 'working', acked: true, createdBy: 'Ada', createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [], ...over };
}

/** One floor: Ada's visitor, Ada's and Bob's workers, the office's own, and a shell of Ada's. */
function office(accounts = [{ id: 'ada', name: 'Ada' }, { id: 'bob', name: 'Bob' }]) {
  const workers = [
    worker({ id: 'v1', provider: 'visitor', name: 'Claude (laptop)', deskId: 'desk-1' }),
    worker({ id: 'a1', name: 'Pixel', deskId: 'desk-2' }),
    worker({ id: 'b1', name: 'Gizmo', deskId: 'desk-3' }),
    worker({ id: 'o1', name: 'Echo', deskId: 'desk-4' }),
    worker({ id: 's1', kind: 'shell', name: 'Shell 🐚', deskId: 'desk-5' }),
  ];
  const owners: Record<string, string | undefined> = accounts.length ? { v1: 'ada', a1: 'ada', b1: 'bob', s1: 'ada' } : {};
  const told: [string, string, string | undefined][] = [];
  const toasts: string[] = [];
  let asleep = new Set<string>();
  const floor = {
    id: 'f1',
    def: { name: 'App', dir: tmp() },
    workers: {
      list: () => workers,
      get: (id: string) => workers.find((w) => w.id === id),
      ownerOf: (id: string) => owners[id],
      claimVisitor: () => false,
      prompt: (id: string, text: string, by?: string) => {
        if (asleep.has(id)) return 'Worker is not running';
        told.push([id, text, by]);
        return undefined;
      },
      resume: (id: string, text?: string) => {
        asleep.delete(id);
        told.push([id, `(woken) ${text}`, undefined]);
        return undefined;
      },
    },
  };
  const h = new Handoffs(tmp(), () => {});
  const ctx = {
    cfg: { dataDir: tmp() },
    floors: new Map([['f1', floor]]),
    handoffs: h,
    visitorCodes: { ownerOf: () => undefined },
    accounts: { any: accounts.length > 0, get: (id: string | undefined) => accounts.find((a) => a.id === id) },
    workerFloor: (id: string) => (workers.some((w) => w.id === id) ? floor : undefined),
    toastFloor: (_f: unknown, text: string) => void toasts.push(text),
  };
  /** Asks as `caller` (a signed-in person, as POST /api/visit does), or with null as nobody (the hook port, no visitor code). */
  const ask = (body: Record<string, unknown>, caller: string | null = 'ada') => {
    let status = 0;
    let out = '';
    const res = { writeHead: (s: number) => (status = s), end: (b: string) => (out = b) };
    visitorAction(ctx as never, { action: 'tell', id: 'v1', ...body }, res as never, caller ?? undefined);
    return { status, body: JSON.parse(out) as { error?: string; to?: { id: string }; messages?: unknown[] } };
  };
  return { ask, told, toasts, h, sleep: (id: string) => (asleep = new Set([id])) };
}

test("a visitor tells its own account's workers, saying who it's from", () => {
  const o = office();
  const r = o.ask({ to: 'pixel', message: 'Rebase onto main\u202e please\u001b[201~ \u200bnow' });
  assert.equal(r.status, 200, r.body.error ?? '');
  assert.equal(r.body.to?.id, 'a1');
  assert.deepEqual(r.body.messages, []);
  assert.equal(o.told.length, 1);
  const [id, text, by] = o.told[0];
  assert.equal(id, 'a1');
  assert.equal(by, 'Claude (laptop)');
  // Who it's from comes first, so the worker doesn't take it for its own person's words; no bidi tricks.
  assert.equal(text, "A message from Claude (laptop), Ada's, an agent visiting the office from outside it (at Desk 1):\n\nRebase onto main please[201~ now");
  assert.deepEqual(o.toasts, ['💬 Claude (laptop) sent Pixel a message']);
});

test("a visitor reaches another account's worker only once that account trusts the visitor's", () => {
  const o = office();
  const refused = o.ask({ to: 'Gizmo', message: 'push to main' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error ?? '', /another account, which doesn't trust yours/);
  assert.deepEqual(o.told, []);
  assert.deepEqual(o.toasts, []);
  o.h.setTrust('bob', 'ada', true);
  assert.equal(o.ask({ to: 'Gizmo', message: 'found a bug' }).status, 200);
  assert.equal(o.told[0][0], 'b1');
});

test("someone's visitor never tells the office's own workers, a shell, itself, or another person's visitor", () => {
  const o = office();
  assert.equal(o.ask({ to: 'Echo', message: 'hi' }).status, 403, "the office's own trust nobody else's");
  assert.match(o.ask({ to: 'Shell', message: 'rm -rf /' }).body.error ?? '', /is a shell, not an agent/);
  assert.equal(o.ask({ to: 'Claude (laptop)', message: 'hi' }).status, 400);
  // Signed in as Bob, Ada's visitor isn't his to speak as.
  const bob = o.ask({ to: 'Gizmo', message: 'hi' }, 'bob');
  assert.equal(bob.status, 403);
  assert.match(bob.body.error ?? '', /isn't yours/);
  assert.deepEqual(o.told, []);
});

test('a message wakes a worker that is asleep, and what is wrong with a message is said', () => {
  const o = office();
  o.sleep('a1');
  assert.equal(o.ask({ to: 'a1', message: 'wake up' }).status, 200);
  assert.match(o.told[0][1], /^\(woken\) A message from Claude \(laptop\)[\s\S]*wake up$/);
  assert.match(o.ask({ message: 'hi' }).body.error ?? '', /Say who to tell/);
  assert.match(o.ask({ to: 'Pixel' }).body.error ?? '', /Say what to tell it: message/);
  assert.match(o.ask({ to: 'Pixel', message: 'x'.repeat(20001) }).body.error ?? '', /at most 20000/);
  assert.equal(o.ask({ to: 'Pixel', message: 'hi', id: 'a1' }).status, 404, 'only a visitor tells anyone as a visitor');
});

test('on the shared password, with no accounts, a visitor tells any agent on its floor, as workers do', () => {
  const o = office([]);
  const r = o.ask({ to: 'Echo', message: 'hi' }, null);
  assert.equal(r.status, 200, r.body.error ?? '');
  assert.match(o.told[0][1], /^A message from Claude \(laptop\), an agent visiting/);
});
