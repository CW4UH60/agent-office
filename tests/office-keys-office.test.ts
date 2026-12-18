// The whole way, in a real office: an admin sets a key up over the WebSocket, a worker at its desk asks
// for it with the office-keys on its PATH, and being sent home takes the key away.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { loadConfig } from '../src/server/config.js';
import { isKeyManager } from '../src/server/key-manager.js';
import type { Ctx } from '../src/server/office/context.js';
import { startServer } from '../src/server/server.js';
import { restoreWorkers } from '../src/server/workers/persist.js';
import type { Worker } from '../src/server/workers/types.js';
import { OPERATIONS } from '../src/shared/floors.js';
import type { KeysState, ServerMsg, WorkerInfo } from '../src/shared/protocol.js';

const VALUE = 'lent-out-password-0001';
let tmp = '';
let office: Awaited<ReturnType<typeof startServer>> | undefined;
let ws: WebSocket;
const inbox: ServerMsg[] = [];

async function until<T>(what: string, look: () => T | undefined | false, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const got = look();
    if (got) return got;
  }
  throw new Error(`no ${what} within ${ms}ms`);
}
const say = (msg: object) => ws.send(JSON.stringify(msg));
const last = <T extends ServerMsg['t']>(t: T) => inbox.findLast((m): m is Extract<ServerMsg, { t: T }> => m.t === t);
const keys = (): KeysState | undefined => last('keys')?.state;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'office-keys-office-'));
  const [project, publicDir] = ['project', 'public'].map((d) => path.join(tmp, d));
  for (const d of [project, publicDir, path.join(tmp, 'home')]) mkdirSync(d);
  writeFileSync(path.join(project, 'README.md'), '# keys\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']]) execFileSync('git', args, { cwd: project });
  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(publicDir, `${page}.html`), '<!doctype html>');
  // An agent that says what it was started with, and stays at its desk.
  const agent = path.join(tmp, 'claude');
  writeFileSync(agent, `#!/bin/sh\nif [ -n "$AGENT_OFFICE_WORKER_ID" ]; then f="${tmp}/env-$AGENT_OFFICE_WORKER_ID"; env > "$f.part" && mv "$f.part" "$f"; exec sleep 600; fi\n`);
  chmodSync(agent, 0o755);
  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  office = await startServer(loadConfig([project, '--home', path.join(tmp, 'home'), '--projects', path.join(tmp, 'projects'), '--port', String(port), '--password', 'keys-test', '--no-open', '--weather', 'clear', '--agent', agent]), { publicDir });
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'keys-test' }) });
  ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie: login.headers.get('set-cookie')!.split(';')[0], origin: base } });
  ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
});

after(() => {
  ws?.close();
  office?.shutdown();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('a worker gets a key from its desk, and loses it when it is sent home', async () => {
  await until('welcome', () => last('welcome'));
  say({ t: 'keys.credential.save', draft: { label: 'Registry', provider: 'static', account: 'ci-bot', value: VALUE } });
  const credentialId = await until('credential', () => keys()?.credentials[0]?.id);
  say({ t: 'keys.policy.save', draft: { credentialId, who: [{ agent: 'claude' }], scopes: ['full'], maxMs: 3_600_000, approval: 'auto' } });
  await until('policy', () => keys()?.policies.length);

  say({ t: 'worker.spawn', deskId: 'desk-1', prompt: 'Publish it', provider: 'claude' });
  // Each worker's environment is in a file of its own: several may start at once.
  const started = await until('worker', () => readdirSync(tmp).find((f) => /^env-\w+$/.test(f)));
  const dump = readFileSync(path.join(tmp, started), 'utf8');
  const env = Object.fromEntries(dump.split('\n').flatMap((l) => (/^(PATH|AGENT_OFFICE_\w+)=/.test(l) ? [[l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]] : [])));
  assert.ok(!dump.includes(VALUE), 'a root credential is in no worker’s environment');

  const { stdout, stderr } = await promisify(execFile)('/bin/sh', ['-c', `office-keys request --credential registry --duration 1h --reason "Publish the package" --keep -- sh -c "test \\"\\$OFFICE_KEY\\" = '${VALUE}' && echo published"`], { env });
  assert.equal(stdout, 'published\n');
  assert.ok(!stderr.includes(VALUE));
  const lease = await until('lease', () => keys()?.leases.find((r) => r.status === 'active'));
  assert.equal(lease.worker.id, env.AGENT_OFFICE_WORKER_ID);

  say({ t: 'worker.kill', workerId: lease.worker.id });
  // Well before the sweeper would come by (every 15 seconds).
  const gone = await until('revoked key', () => keys()?.past.find((r) => r.id === lease.id), 5000);
  assert.deepEqual([gone.status, gone.why], ['revoked', 'The worker left the office']);
  assert.ok(keys()?.credentials[0].needsRotation);
  assert.ok(!JSON.stringify(inbox).includes(VALUE), 'no browser was sent the value');
});

test('only a worker a person hired can be the key manager: not one from the queue, a dispatch or another worker', async () => {
  const floors = office!.floors();
  const [project, operations] = [floors.find((f) => f.id !== OPERATIONS)!, floors.find((f) => f.id === OPERATIONS)!];
  /** The worker there that was hired with this prompt. */
  const hired = (floor: typeof project, prompt: string) => until(`worker ${prompt}`, () => floor.workers.list().find((w) => w.prompt?.includes(prompt)));
  const post = async (path: string, token: string, body: object) => {
    const r = await fetch(`http://127.0.0.1:${office!.hookPort}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, await r.text());
  };

  const enter = inbox.length;
  say({ t: 'floor.go', floor: OPERATIONS });
  await until('the Operations floor', () => inbox.slice(enter).some((m) => m.t === 'floor.enter'));
  say({ t: 'operations.staff' });
  const person = await until('key manager', () => operations.workers.list().find((w) => w.role === 'keys'));
  say({ t: 'queue.add', prompt: 'by the queue', role: 'general' });
  const queued = await hired(operations, 'by the queue');
  // With the token of a worker beside the key manager (which can't hire anyone itself), which is as near as one gets.
  const token = /^AGENT_OFFICE_HOOK_TOKEN=(.*)$/m.exec(await until('its environment', () => existsSync(path.join(tmp, `env-${queued.id}`)) && readFileSync(path.join(tmp, `env-${queued.id}`), 'utf8')))![1];
  await post(`/office/workers?worker=${queued.id}`, token, { prompt: 'by a worker', worktree: false, role: 'general' });
  const byWorker = await hired(operations, 'by a worker');
  // Operations turns dispatches away, so this one is at a desk on the project's floor.
  const dispatchToken = ['home', 'project/.agent-office'].map((d) => path.join(tmp, d, 'dispatch-token')).find(existsSync);
  await post('/office/dispatch', readFileSync(dispatchToken!, 'utf8').trim(), { prompt: 'by a dispatch', worktree: false, role: 'general' });
  const dispatched = await hired(project, 'by a dispatch');

  /** Whether it would be the key manager, were it on Operations with that job: the office refuses to give it to any but the first. */
  const manager = (info: WorkerInfo) => {
    const keeper = { ...info, role: 'keys' as const };
    const floor = { id: OPERATIONS, workers: { list: () => [keeper], ownerOf: () => undefined } };
    return isKeyManager({ workerFloor: () => floor } as unknown as Ctx, keeper.id);
  };
  const all = [person, queued, byWorker, dispatched];
  assert.deepEqual(all.map(manager), [true, false, false, false]);

  // The same once the office has restarted, from what each floor saved.
  const restored = new Map<string, Worker>();
  for (const [floor, ids] of [[operations, all.slice(0, 3)], [project, [dispatched]]] as const) {
    const file = path.join(floor.def.dir, '.agent-office', 'workers.json');
    const saved = await until(`saved workers of ${floor.id}`, () => {
      const list = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as WorkerInfo[]) : [];
      return ids.every((w) => list.some((s) => s.id === w.id)) && list;
    });
    const copy = path.join(tmp, 'workers.json');
    writeFileSync(copy, JSON.stringify(saved));
    restoreWorkers(copy, restored, 'claude', () => false);
  }
  assert.deepEqual(all.map((w) => manager(restored.get(w.id)!.info)), [true, false, false, false]);
  // One saved before the office kept note of who hired it has to be hired again.
  const { byPerson: _, ...old } = person;
  assert.equal(manager(old), false);
});
