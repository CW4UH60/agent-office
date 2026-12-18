// Visitors: an agent working somewhere else checks in for a desk, reports how it's doing, gets what
// was typed to its desk, and checks out (see server/visitors.ts and hooks/office-visitors.ts). Boots
// the real office, as server-dispatch.test.ts does, so the visitor's screen really runs at its desk.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { startServer } from '../src/server/server.js';
import { readVisitorReport } from '../src/server/visitors.js';
import { NEEDS_OWNER, visitorKey } from '../src/server/hooks/office-visitors.js';
import { ACTION_NAMES, GUIDE } from '../src/server/visit-actions.js';
import { agentProviders } from '../src/server/agents.js';
import { Accounts } from '../src/server/accounts.js';
import { visitor } from '../src/server/providers/visitor.js';
import { readVisitorCode, VisitorCodes } from '../src/server/visitor-codes.js';

type Office = Awaited<ReturnType<typeof startServer>>;

let tmp = '';
let office: Office;
let hooks = '';
let token = '';
let adaId = '';
let adaCode = '';
let dataDir = '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

const visit = async (body: unknown, auth = token) => {
  const res = await fetch(`${hooks}/office/visitors`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
/** A call for one of Ada's visitors: with accounts, every visitor is someone's. */
const mine = (body: Record<string, unknown>) => visit({ ...body, owner: adaCode });

/** Waits until `ok` holds, for up to `ms`. */
async function until(ok: () => boolean, ms = 8000, what = 'it') {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`${what} didn't happen within ${ms}ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'agent-office-visitors-'));
  const home = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  const publicDir = path.join(tmp, 'public');
  const bin = path.join(tmp, 'bin');
  for (const d of [home, project, publicDir, path.join(publicDir, 'assets'), bin, path.join(tmp, 'projects')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(project, 'README.md'), '# visitors\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'], ['remote', 'add', 'origin', 'https://gitlab.test/group/app.git']]) execFileSync('git', args, { cwd: project });
  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(publicDir, `${page}.html`), `<!doctype html><title>${page}</title>`);
  const claude = path.join(bin, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 0\n');
  chmodSync(claude, 0o755);
  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];
  const port = await freePort();
  const cfg = loadConfig([project, '--home', home, '--projects', path.join(tmp, 'projects'), '--port', String(port), '--password', 'visitors', '--no-open', '--weather', 'clear', '--agent', claude]);
  // Ada's account, and the visitor code she made (☰ → 🤝 Sharing), there before the office opens.
  const accounts = new Accounts(cfg.dataDir);
  const invite = accounts.invite('test', 'member', 'Ada');
  assert.ok(typeof invite === 'object', String(invite));
  const ada = await accounts.join(invite.token, 'Ada', 'a long enough password');
  assert.ok(typeof ada === 'object', String(ada));
  adaId = ada.id;
  adaCode = new VisitorCodes(cfg.dataDir).make(adaId).code;
  dataDir = cfg.dataDir;
  office = await startServer(cfg, { publicDir });
  hooks = `http://127.0.0.1:${office.hookPort}`;
  token = readFileSync(path.join(cfg.dataDir, 'dispatch-token'), 'utf8').trim();
});

after(() => {
  office?.shutdown();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('a report keeps only what a visitor may say', () => {
  assert.equal(readVisitorReport({}), undefined);
  assert.equal(readVisitorReport({ status: 'asleep', pr: 'https://evil.example/x' }), undefined);
  const r = readVisitorReport({ name: ' Claude\u0007 (chat) ', status: 'working', task: 'Fix the login', activity: 'Reading auth.ts', action: 'read', pr: 'https://gitlab.purser.cloud/a/b/-/merge_requests/7', note: 'line one\nline two' }, 5);
  assert.deepEqual(r, { at: 5, name: 'Claude (chat)', status: 'working', activity: 'Reading auth.ts', task: { name: 'Fix the login', summary: 'Reading auth.ts' }, action: 'read', note: 'line one\nline two', pr: 'https://gitlab.purser.cloud/a/b/-/merge_requests/7' });
  assert.equal(visitorKey('chat-01P8:x'), 'chat-01P8:x');
  assert.equal(visitorKey('no spaces'), undefined);
  // Nobody hires a visitor from the office.
  assert.equal(agentProviders('claude').includes('visitor'), false);
});

test('a visitor checks in, reports, gets its messages and checks out', async () => {
  assert.equal((await visit({ action: 'list' }, 'nope')).status, 401);
  assert.equal((await mine({ action: 'update', key: 'nobody' })).status, 404);

  const joined = await mine({ action: 'join', key: 'chat-1', from: 'Claude (chat)', task: 'Agent Office visitors', activity: 'Checking in' });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const id = joined.body.visitor.id as string;
  assert.equal(joined.body.visitor.name, 'Claude (chat)');
  // The answer to joining is the office's guide to what a visitor can do, and how to behave.
  assert.equal(joined.body.actions.version, GUIDE.version);
  assert.deepEqual(joined.body.actions.actions.map((a: { action: string }) => a.action), ACTION_NAMES);
  const floor = office.floors()[0];
  const w = () => floor.workers.get(id)!;
  assert.equal(w().provider, 'visitor');
  // Its screen passes its first report on: its card says who it is and what it's on.
  await until(() => w().name === 'Claude (chat)' && w().task?.name === 'Agent Office visitors' && w().status === 'working', 10000, 'the first report');

  // Joining again with the same key is the same visitor, and hears the guide again.
  const again = await mine({ action: 'join', key: 'chat-1', floor: 'whatever' });
  assert.equal(again.body.visitor.id, id);
  assert.equal(again.body.actions.version, GUIDE.version);
  // A report doesn't: the guide hasn't changed since.
  assert.equal((await mine({ key: 'chat-1', activity: 'Reading' })).body.actions, undefined);
  assert.equal((await visit({ action: 'help' })).body.actions.version, GUIDE.version);
  assert.match((await mine({ action: 'dance', key: 'chat-1' })).body.error, /or help$/);

  const mr = 'https://gitlab.test/group/app/-/merge_requests/4';
  const done = await mine({ key: 'chat-1', status: 'done', activity: 'Opened the MR', pr: mr, note: 'Ready for review' });
  assert.equal(done.status, 200);
  // The answer says what it just reported, though its screen hasn't passed that on to its desk yet.
  assert.equal(done.body.visitor.status, 'done');
  await until(() => w().status === 'done' && w().pr?.number === 4, 10000, 'the done report');
  assert.equal(w().pr?.url, mr);

  // Typed at its desk: kept for it, and handed over with its next report.
  assert.equal(floor.workers.prompt(id, 'Please also update the docs', 'Ada'), undefined);
  const dataDir = path.join(floor.def.dir, '.agent-office');
  await until(() => existsSync(path.join(dataDir, 'visitors', `${id}.inbox.jsonl`)), 5000, 'the inbox');
  const got = await mine({ key: 'chat-1', activity: 'Updating the docs' });
  assert.deepEqual(got.body.messages.map((m: { text: string }) => m.text), ['Please also update the docs']);
  assert.deepEqual((await mine({ action: 'inbox', id })).body.messages, []);

  const listed = (await visit({ action: 'list' })).body.visitors;
  assert.deepEqual(listed.map((v: { id: string; key: string }) => [v.id, v.key]), [[id, 'chat-1']]);

  const left = await mine({ action: 'leave', key: 'chat-1' });
  assert.equal(left.status, 200);
  assert.equal(floor.workers.get(id), undefined);
  assert.equal(existsSync(path.join(dataDir, 'visitors', `${id}.jsonl`)), false);
  assert.equal((await mine({ action: 'leave', key: 'chat-1' })).status, 404);
});

test('a visitor sends a message straight to another agent on its floor, which says who it is from', async () => {
  const floor = office.floors()[0];
  const a = await mine({ action: 'join', key: 'tell-a', from: 'Claude (laptop)' });
  const b = await mine({ action: 'join', key: 'tell-b', from: 'Codex (ci)' });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const bId = b.body.visitor.id as string;
  // Both go by the names they gave once their desks have passed on their first reports.
  await until(() => floor.workers.get(a.body.visitor.id)?.name === 'Claude (laptop)' && floor.workers.get(bId)?.name === 'Codex (ci)', 10000, "the visitors' first reports");

  // Only a visitor that's here tells anyone, and it says who and what.
  assert.equal((await mine({ action: 'tell', key: 'nobody-here', to: 'Codex (ci)', message: 'hi' })).status, 404);
  assert.match((await mine({ action: 'tell', key: 'tell-a', message: 'hi' })).body.error, /Say who to tell/);
  assert.match((await mine({ action: 'tell', key: 'tell-a', to: 'Codex (ci)', message: ' \u0007 ' })).body.error, /Say what to tell it/);
  assert.equal((await mine({ action: 'tell', key: 'tell-a', to: 'Claude (laptop)', message: 'hi' })).status, 400, "that's itself");
  assert.equal((await mine({ action: 'tell', key: 'tell-a', to: 'Nobody', message: 'hi' })).status, 404);
  // Without its code, nobody tells anyone anything as it.
  assert.match((await visit({ action: 'tell', key: 'tell-a', to: 'Codex (ci)', message: 'hi' })).body.error, /belongs to an account/);

  const told = await mine({ action: 'tell', key: 'tell-a', to: 'codex (ci)', message: 'The API is merged:\nrebase onto main.' });
  assert.equal(told.status, 200, JSON.stringify(told.body));
  assert.equal(told.body.to.id, bId);
  assert.deepEqual(told.body.messages, []);
  const dataDir = path.join(floor.def.dir, '.agent-office');
  await until(() => existsSync(path.join(dataDir, 'visitors', `${bId}.inbox.jsonl`)), 5000, 'the inbox');
  const got = (await mine({ action: 'inbox', key: 'tell-b' })).body.messages.map((m: { text: string }) => m.text);
  assert.equal(got.length, 1);
  assert.match(got[0], /^A message from Claude \(laptop\), Ada's, an agent visiting the office from outside it \(at [^)]+\):\n\nThe API is merged:\nrebase onto main\.$/);
  for (const key of ['tell-a', 'tell-b']) assert.equal((await mine({ action: 'leave', key })).status, 200);
});

test("a visitor that checks in with an account's visitor code is theirs, and only speaks with that code", async () => {
  const floor = office.floors()[0];
  assert.equal((await visit({ action: 'join', key: 'chat-ada', from: 'Claude (chat)', owner: 'vc_' + 'y'.repeat(32) })).status, 403, "a code that is nobody's");
  assert.equal((await visit({ action: 'join', key: 'chat-ada', from: 'Claude (chat)', owner: 'nonsense' })).status, 403);
  const joined = await visit({ action: 'join', key: 'chat-ada', from: 'Claude (chat)', owner: adaCode });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const id = joined.body.visitor.id as string;
  assert.equal(floor.workers.ownerOf(id), adaId);
  assert.equal(JSON.stringify(joined.body).includes(adaCode), false, 'the code never comes back');

  // Its key is a name anyone could guess: without her code nothing reports, reads or checks out as it.
  for (const body of [{ key: 'chat-ada', status: 'done', pr: 'https://gitlab.test/group/app/-/merge_requests/9' }, { action: 'inbox', key: 'chat-ada' }, { action: 'inbox', id }, { action: 'leave', key: 'chat-ada' }, { action: 'join', key: 'chat-ada' }]) {
    const r = await visit(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(r.body.error, /belongs to an account/);
  }
  assert.equal(floor.workers.get(id)?.pr, undefined);
  assert.equal((await visit({ key: 'chat-ada', activity: 'Still here', owner: adaCode })).status, 200);

  // An office with accounts seats nobody's visitors: one with no code is turned away. A list needs none.
  const open = await visit({ action: 'join', key: 'chat-open', from: 'Codex' });
  assert.deepEqual([open.status, open.body.error], [403, NEEDS_OWNER]);
  assert.equal(floor.workers.list().some((w) => w.name === 'Codex'), false);
  assert.equal((await visit({ action: 'list' })).status, 200);
  assert.equal((await visit({ action: 'leave', key: 'chat-ada', owner: adaCode })).status, 200);
});

test("on the shared password a visitor needs no code; with accounts, one that's nobody's is the first code's that comes for it", async () => {
  const floor = office.floors()[0];
  // An office with no accounts yet (only the shared password): the office's own visitor, as ever.
  const file = path.join(dataDir, 'accounts.json');
  renameSync(file, `${file}.away`);
  let id = '';
  try {
    const open = await visit({ action: 'join', key: 'chat-old', from: 'Codex', status: 'needs_input', activity: 'Which branch?' });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    id = open.body.visitor.id as string;
    assert.equal(floor.workers.ownerOf(id), undefined);
    assert.equal((await visit({ key: 'chat-old', activity: 'Still asking' })).status, 200);
  } finally {
    renameSync(`${file}.away`, file);
  }

  // Accounts now. Until it's someone's, not another word from it without a code, nor a new one.
  for (const body of [{ key: 'chat-old', status: 'working' }, { action: 'inbox', key: 'chat-old' }, { action: 'join', key: 'chat-old' }, { action: 'join', key: 'chat-new', from: 'Codex' }]) {
    const r = await visit(body);
    assert.deepEqual([r.status, r.body.error], [403, NEEDS_OWNER], JSON.stringify(body));
  }
  assert.equal(floor.workers.ownerOf(id), undefined);

  // The first call with a code makes it that account's, as though it had joined with it.
  const claimed = await mine({ key: 'chat-old', status: 'working', activity: 'On main' });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.deepEqual([claimed.body.visitor.id, claimed.body.visitor.status], [id, 'working']);
  assert.equal(floor.workers.ownerOf(id), adaId);
  // From then on it's spoken for only with that code.
  assert.match((await visit({ key: 'chat-old', activity: 'Anyone' })).body.error, /belongs to an account/);
  assert.equal((await mine({ action: 'leave', key: 'chat-old' })).status, 200);
});

test('a visitor code is kept as a hash, and a new one or none ends the old one', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-codes-'));
  try {
    const codes = new VisitorCodes(dir, () => 5);
    assert.equal(codes.madeAt('ada'), undefined);
    const { code, made } = codes.make('ada');
    assert.match(code, /^vc_[\w-]{32}$/);
    assert.deepEqual([made, codes.madeAt('ada'), codes.ownerOf(code), codes.ownerOf(` ${code} `)], [5, 5, 'ada', 'ada']);
    assert.deepEqual([codes.ownerOf('vc_' + 'x'.repeat(32)), codes.ownerOf(undefined), codes.ownerOf({}), readVisitorCode('vc_short')], [undefined, undefined, undefined, undefined]);
    assert.equal(readFileSync(path.join(dir, 'visitor-codes.json'), 'utf8').includes(code), false);
    assert.equal(new VisitorCodes(dir).ownerOf(code), 'ada', 'across a restart');
    const next = codes.make('ada').code;
    assert.deepEqual([codes.ownerOf(code), codes.ownerOf(next)], [undefined, 'ada']);
    assert.deepEqual([codes.drop('ada'), codes.drop('ada'), codes.ownerOf(next)], [true, false, undefined]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a visitor's screen runs with none of its owner's sign-ins or secrets", () => {
  const env: Record<string, string> = { PATH: '/bin', HOME: '/h', TERM: 'xterm', LANG: 'C', AGENT_OFFICE_HOOK_URL: 'u', AGENT_OFFICE_HOOK_TOKEN: 't', GH_TOKEN: 'ghp', CLAUDE_CODE_OAUTH_TOKEN: 'c', GITLAB_TOKEN: 'g', CODEX_HOME: '/c' };
  visitor.launch({ h: { info: { id: 'v1' } }, setup: { dataDir: '/d', script: '/s.js' } } as never).finishEnv?.(env);
  assert.deepEqual(Object.keys(env).sort(), ['AGENT_OFFICE_HOOK_TOKEN', 'AGENT_OFFICE_HOOK_URL', 'HOME', 'LANG', 'PATH', 'TERM']);
});

test("a member's visitor checks in as theirs, and their code dispatches a worker that runs as them", async () => {
  // Ada is a member: her visitor runs the office's own screen script, on nobody's sign-ins.
  assert.equal(new Accounts(dataDir).get(adaId)?.role, 'member');
  const joined = await mine({ action: 'join', key: 'chat-member', from: 'Claude (chat)' });
  assert.equal(joined.status, 200, joined.body.error);
  assert.equal(office.floors()[0].workers.ownerOf(joined.body.visitor.id), adaId);
  assert.equal((await mine({ action: 'leave', key: 'chat-member' })).status, 200);
  // A dispatch with her code hires as her, so it isn't turned away as one of the office's.
  const res = await fetch(`${hooks}/office/dispatch`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'fix it', owner: adaCode }) });
  const body = (await res.json()) as { error?: string };
  assert.doesNotMatch(body.error ?? '', /office's own workers|visitor code/, String(body.error));
});
