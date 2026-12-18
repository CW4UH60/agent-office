// Who may stop a meeting, clear the meeting room, or call a meeting over the last one's table
// (src/server/meeting-auth.ts): a meeting's workers run as whoever called it, and stopping it types
// Esc into their terminals while clearing it sends them all home. These go through the browser's
// meeting handlers and the meeting room itself, and check that a refusal leaves no effect behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MeetingRoom, type MeetingWorkers } from '../src/server/meetings.js';
import { meetingGuard, type MeetingAct } from '../src/server/meeting-auth.js';
import { meetingHandlers } from '../src/server/ws/handlers/meetings.js';
import { OPERATIONS } from '../src/shared/floors.js';
import type { Ctx } from '../src/server/office/context.js';
import type { Client } from '../src/server/office/client.js';
import type { MeetingRequest, WorkerInfo } from '../src/shared/protocol.js';

const ANN = 'acct-ann';
const BOB = 'acct-bob';
const ADA = 'acct-ada'; // an admin

/** A floor with a real meeting room on its own folder; its workers remember who they run as. */
function floor(id = 'alpha') {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-meet-auth-'));
  const dataDir = path.join(dir, '.agent-office');
  mkdirSync(dataDir, { recursive: true });
  const list: WorkerInfo[] = [];
  const owners = new Map<string, string | undefined>();
  const typed: string[] = [];
  const killed: string[] = [];
  let n = 0;
  const manager: MeetingWorkers = {
    defaultProvider: 'claude',
    list: () => list,
    seat(deskId, by, prompt, provider, model, effort, meeting, owner) {
      const w = { id: `w${++n}`, deskId, kind: 'agent', provider, prompt, name: `Worker ${n}`, color: '#fff', status: 'working', acked: true, createdBy: by, createdAt: 1, cols: 80, rows: 24, viewers: [], viewerIds: [], meeting: meeting.id } as WorkerInfo;
      list.push(w);
      owners.set(w.id, owner);
      return w;
    },
    prompt: () => undefined,
    write: (wid) => void typed.push(wid),
    async kill(wid) {
      killed.push(wid);
      const i = list.findIndex((w) => w.id === wid);
      if (i >= 0) list.splice(i, 1);
      return {};
    },
  };
  const meetings = new MeetingRoom(dir, dataDir, manager, undefined, { update() {}, toast() {}, hiringPaused: () => undefined, postReview: async () => '' });
  const start = (owner: string | undefined, title = 'Pick a cache') =>
    meetings.start({ pattern: 'debate', prompt: 'Which cache?', roles: [], title } as MeetingRequest, 'someone', () => undefined, owner);
  return {
    id, meetings, list, owners, typed, killed, start,
    workers: { list: () => list, ownerOf: (wid: string) => owners.get(wid) },
    close() { meetings.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}
type TestFloor = ReturnType<typeof floor>;

/** The office as the handlers see it: who's an admin is asked each time, so it can change mid-test. */
function office(f: TestFloor, { admins = new Set([ADA]), any = true } = {}) {
  const warned: string[] = [];
  const ctx = {
    floorOf: () => f,
    meOf: (account: string | undefined) => ({ admin: account ? admins.has(account) : true }), // the shared password's guest is an admin
    accounts: { any, get: (a: string) => ({ name: a.replace('acct-', '') }) },
    access: { of: (_wid: string, owner: string | undefined, nameOf: (a: string) => string | undefined) => (owner ? { owner, ownerName: nameOf(owner), grants: [] } : undefined) },
    warn: (_c: Client, text: string | undefined) => { if (text) warned.push(text); },
  } as unknown as Ctx;
  return { ctx, warned, admins };
}

const client = (account: string | undefined) => ({ accountId: account, peer: { name: account ?? 'guest' } }) as unknown as Client;
const stop = (ctx: Ctx, account: string | undefined) => meetingHandlers['meeting.stop'](ctx, client(account));
const clear = (ctx: Ctx, account: string | undefined) => meetingHandlers['meeting.clear'](ctx, client(account));

test("a member can't stop another account's meeting: nobody is sent Esc and it keeps running", (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, BOB);
  assert.match(warned[0], /only they or an admin can stop it/);
  assert.deepEqual(f.typed, []);
  assert.equal(f.meetings.state().current!.status, 'running');
});

test("a member can't clear another account's meeting: its workers stay and it stays on the table", (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, ANN);
  const before = f.meetings.state();
  clear(ctx, BOB);
  assert.match(warned[0], /only they or an admin can send its workers home/);
  assert.deepEqual(f.killed, []);
  assert.deepEqual(f.meetings.state(), before);
});

test('its owner stops and clears it', (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  const seated = f.list.map((w) => w.id);
  stop(ctx, ANN);
  assert.equal(f.meetings.state().current!.status, 'stopped');
  assert.deepEqual(f.typed, seated, 'every busy worker was told to stop');
  clear(ctx, ANN);
  assert.deepEqual(warned, []);
  assert.equal(f.meetings.state().current, null);
  assert.deepEqual(f.killed, seated);
});

test("an admin stops and clears anyone's meeting", (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, ADA);
  clear(ctx, ADA);
  assert.deepEqual(warned, []);
  assert.equal(f.meetings.state().current, null);
  assert.equal(f.list.length, 0);
});

test('an admin demoted since is refused: the role is asked afresh each time', (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned, admins } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, ADA);
  admins.delete(ADA);
  clear(ctx, ADA);
  assert.match(warned[0], /only they or an admin/);
  assert.deepEqual(f.killed, []);
});

test("the office's own meeting (no owner) is the admins' once there are accounts, and everyone's with none", (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(undefined), undefined);
  stop(ctx, BOB);
  assert.match(warned[0], /office's own meeting.*only admins/);
  assert.equal(f.meetings.state().current!.status, 'running');

  const g = floor(); t.after(() => g.close());
  const open = office(g, { admins: new Set(), any: false });
  assert.equal(g.start(undefined), undefined);
  stop(open.ctx, undefined);
  clear(open.ctx, undefined);
  assert.deepEqual(open.warned, []);
  assert.equal(g.meetings.state().current, null);
});

test('on Operations only admins stop or clear a meeting, even one its non-admin owner called', (t) => {
  const f = floor(OPERATIONS); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, ANN);
  assert.match(warned[0], /Only admins run meetings on the Operations floor/);
  assert.deepEqual(f.typed, []);
  assert.equal(f.meetings.state().current!.status, 'running');
  stop(ctx, ADA);
  clear(ctx, ANN);
  assert.match(warned[1], /Operations/);
  assert.deepEqual(f.killed, []);
  clear(ctx, ADA);
  assert.equal(warned.length, 2);
  assert.equal(f.meetings.state().current, null);
});

test("a worker at the table its caller may not send home stops the whole clear: nobody goes", (t) => {
  const f = floor(); t.after(() => f.close());
  const { ctx, warned } = office(f);
  assert.equal(f.start(ANN), undefined);
  stop(ctx, ANN);
  // One chair's worker runs as someone else now.
  f.owners.set(f.list[1].id, BOB);
  clear(ctx, ANN);
  assert.match(warned[0], /bob's: only they or an admin send it home/);
  assert.deepEqual(f.killed, []);
  assert.notEqual(f.meetings.state().current, null);
});

/** The guard the meeting.start handler gives the room, for `account` on `f`. */
const startGuard = (f: TestFloor, account: string | undefined, admins = new Set([ADA]), act: MeetingAct = 'clear') =>
  meetingGuard(() => ({ account, admin: account ? admins.has(account) : false }), f, (info) => (f.owners.get(info.id) && f.owners.get(info.id) !== account && !admins.has(account ?? '') ? 'not yours' : undefined), act);

test("calling a meeting over another account's finished one is refused before anything happens", (t) => {
  const f = floor(); t.after(() => f.close());
  assert.equal(f.start(ANN, 'First'), undefined);
  f.meetings.stop('Ann', () => undefined);
  const before = f.meetings.state();
  const no = f.meetings.start({ pattern: 'debate', prompt: 'Mine now', roles: [] } as MeetingRequest, 'Bob', startGuard(f, BOB), BOB);
  assert.match(no ?? '', /only they or an admin can send its workers home/);
  assert.deepEqual(f.killed, [], "Ann's workers weren't sent home");
  assert.deepEqual(f.meetings.state(), before, 'the room is as it was');
});

test("its owner or an admin calls the next meeting over it, and once everyone's gone anyone may", (t) => {
  const f = floor(); t.after(() => f.close());
  assert.equal(f.start(ANN, 'First'), undefined);
  f.meetings.stop('Ann', () => undefined);
  assert.equal(f.meetings.start({ pattern: 'debate', prompt: 'Next', roles: [] } as MeetingRequest, 'Ada', startGuard(f, ADA), ADA), undefined);
  assert.equal(f.meetings.state().current!.title, 'Next');
  f.meetings.stop('Ada', () => undefined);
  for (const w of [...f.list]) f.list.splice(f.list.indexOf(w), 1); // they went home on their own
  assert.equal(f.meetings.start({ pattern: 'debate', prompt: 'Third', roles: [] } as MeetingRequest, 'Bob', startGuard(f, BOB), BOB), undefined);
  assert.equal(f.meetings.state().current!.title, 'Third');
});
