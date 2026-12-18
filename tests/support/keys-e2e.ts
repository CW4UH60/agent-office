// A whole office for the end-to-end tests of the keys (docs/keys.md): the real server in a folder of its
// own, people signed in over the WebSocket, workers at desks in real terminals, and the office-keys
// that's on their PATH. Two things aren't real: Cloudflare, an HTTP server here that the office's
// calls to api.cloudflare.com are sent to, and the clock, which can be moved on.
//
// Everything that comes out of it is kept (what browsers were sent, the log, what commands printed), so
// `leaks()` can look through all of it for a value that shouldn't be there.
import assert from 'node:assert/strict';
import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { format } from 'node:util';
import WebSocket from 'ws';
import { loadConfig } from '../../src/server/config.js';
import { startServer } from '../../src/server/server.js';
import { OPERATIONS } from '../../src/shared/floors.js';
import type { ClientMsg, KeyApproval, KeyRequestInfo, KeyStatus, KeysState, KeyWho, ServerMsg } from '../../src/shared/protocol.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const ACCOUNT = 'a1'.repeat(16);
export const OTHER_ACCOUNT = 'b2'.repeat(16);
export const ROOT = 'root-token-of-the-first-account-0001';
export const OTHER_ROOT = 'root-token-of-the-other-account-0002';
export const DNS = 'd'.repeat(32);
export const SCRIPTS = 'e'.repeat(32);

/** Looks until `look` finds something. Generous, since it only takes that long when it fails. */
export async function until<T>(what: string, look: () => T | undefined | false | null, ms = 30_000): Promise<T> {
  for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    const got = look();
    if (got) return got;
  }
  throw new Error(`no ${what} within ${ms / 1000} seconds`);
}

// --- Cloudflare -----------------------------------------------------------------------------------

export interface CfCall {
  method: string;
  /** After /accounts/<id>. */
  path: string;
  account: string;
  status: number;
}

interface CfToken {
  id: string;
  value: string;
  account: string;
  body: { name: string; expires_on: string; policies: { effect: string; resources: Record<string, unknown>; permission_groups: { id: string }[] }[] };
  deleted: boolean;
}

/** Cloudflare's account token API, as far as the office uses it: a token only works in its own account, and what isn't known is a 404. */
async function fakeCloudflare() {
  const roots: Record<string, string> = { [ACCOUNT]: ROOT, [OTHER_ACCOUNT]: OTHER_ROOT };
  const calls: CfCall[] = [];
  const tokens: CfToken[] = [];
  /** Calls it answers with a 500, as `METHOD /path`. */
  const cf = { calls, tokens, down: undefined as RegExp | undefined, slowMs: 0 };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const m = /^\/client\/v4\/accounts\/([0-9a-f]{32})(\/.*)$/.exec(req.url ?? '');
    const [account, where] = m ? [m[1], m[2]] : ['', req.url ?? ''];
    const answer = async (status: number, result: unknown, message?: string) => {
      calls.push({ method: req.method!, path: where, account, status });
      if (cf.slowMs) await new Promise((r) => setTimeout(r, cf.slowMs));
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ success: status < 300, result, errors: message ? [{ code: 1000, message }] : [] }));
    };
    if (cf.down?.test(`${req.method} ${where}`)) return answer(500, null, 'Internal error');
    if (!m || req.headers.authorization !== `Bearer ${roots[account]}`) return answer(403, null, 'Authentication error');
    if (req.method === 'GET' && where === '/tokens/verify') return answer(200, { id: 'root', status: 'active' });
    if (req.method === 'GET' && where === '/tokens/permission_groups') {
      return answer(200, [
        { id: DNS, name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] },
        { id: SCRIPTS, name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'] },
      ]);
    }
    if (req.method === 'POST' && where === '/tokens') {
      const made = { id: randomBytes(16).toString('hex'), value: `cfat_${randomBytes(24).toString('hex')}`, account, body: JSON.parse(text), deleted: false };
      tokens.push(made);
      return answer(200, { id: made.id, value: made.value });
    }
    if (req.method === 'GET' && where.startsWith('/tokens?')) return answer(200, tokens.filter((x) => x.account === account && !x.deleted).map((x) => ({ id: x.id, name: x.body.name })));
    const token = req.method === 'DELETE' && tokens.find((x) => where === `/tokens/${x.id}` && x.account === account && !x.deleted);
    if (!token) return answer(404, null, 'Not found');
    token.deleted = true;
    return answer(200, { id: token.id });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    ...{ calls, tokens },
    get down() {
      return cf.down;
    },
    set down(which) {
      cf.down = which;
    },
    /** How long its answers take to arrive, once it has done what was asked. */
    get slowMs() {
      return cf.slowMs;
    },
    set slowMs(ms) {
      cf.slowMs = ms;
    },
    base,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    /** The token made for a request: the office names it after that. */
    tokenOf: (id: string) => {
      const token = tokens.find((x) => x.body.name.includes(id));
      assert.ok(token, `Cloudflare made a token for request ${id}`);
      return token;
    },
    /** How often it was asked to make, or to delete, a token. */
    count: (method: 'POST' | 'DELETE') => calls.filter((c) => c.method === method).length,
  };
}

// --- The office -----------------------------------------------------------------------------------

export interface Person {
  say(msg: ClientMsg): void;
  inbox: ServerMsg[];
  raw: string[];
  ws: WebSocket;
}

export interface Desk {
  id: string;
  name: string;
  env: Record<string, string>;
  /** Types a line to it, as a person in its terminal would; it runs as a command. */
  type(command: string): void;
  /** What has been typed to it, by people and by the office. */
  heard(): string;
  /** Runs a shell command as it, and waits. */
  run(command: string): Promise<Ran>;
}

export interface Ran {
  worker: string;
  command: string;
  code: number;
  out: string;
  err: string;
}

/** A command that was refused: it says so in its exit code, says why, and prints nothing that could be taken for a key. */
export function refused(r: Ran, why: RegExp, what = r.command) {
  assert.deepEqual([r.code, r.out], [1, ''], `${what}: ${r.err}`);
  assert.match(r.err, why, what);
}

/** The office's own periodic looks (the key sweeper's, the nudges') come by at least this often. */
const LOOKS_MS = [5_000, 20_000] as const;

/** What puts things back as they were, the last thing set up first. */
type Undo = (() => unknown)[];

/** Does all of it, whatever goes wrong on the way, and then says what did. */
async function putBack(undo: Undo) {
  const wrong: unknown[] = [];
  for (const fn of undo.splice(0).reverse()) {
    try {
      await fn();
    } catch (err) {
      wrong.push(err);
    }
  }
  if (wrong.length) throw wrong.length === 1 ? wrong[0] : new AggregateError(wrong, wrong.map((err) => (err as Error).message).join('; '));
}

export async function startKeysOffice() {
  const undo: Undo = [];
  try {
    return await open(undo);
  } catch (err) {
    await putBack(undo).catch((also: Error) => console.error(`and closing it again failed: ${also.message}`));
    throw err;
  }
}

async function open(undo: Undo) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'keys-e2e-'));
  undo.push(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  // The tests may be run by a worker in a real office: none of these may lead there.
  for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_OFFICE_')) delete process.env[k];

  const log: string[] = [];
  for (const how of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const was = console[how];
    console[how] = (...args: unknown[]) => void log.push(format(...args));
    undo.push(() => (console[how] = was));
  }

  /** Every process started from here on. */
  const started: ChildProcess[] = [];
  const onStart = (message: unknown) => void started.push((message as { process: ChildProcess }).process);
  subscribe('child_process', onStart);
  undo.push(() => unsubscribe('child_process', onStart));
  /** The processes that keep the workers' terminals. They end a little after the office, and work in its folder. */
  const hosts = () => started.filter((p) => p.spawnargs.some((a) => /ptyhost\.[jt]s$/.test(a)));
  const ended = () => hosts().every((p) => p.exitCode !== null || p.signalCode !== null);

  const cloudflare = await fakeCloudflare();
  undo.push(cloudflare.close);
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    if (url.origin === 'https://api.cloudflare.com') return realFetch(`${cloudflare.base}${url.pathname}${url.search}`, init);
    return Promise.reject(new TypeError(`no network in these tests: ${url.origin}`));
  }) as typeof fetch;
  undo.push(() => (globalThis.fetch = realFetch));

  // The office's clock runs as usual, and ahead by however much the tests have moved it on.
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  undo.push(() => (Date.now = realNow));
  const looks: (() => void)[] = [];
  const realInterval = globalThis.setInterval;
  undo.push(() => (globalThis.setInterval = realInterval));
  globalThis.setInterval = ((fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms >= LOOKS_MS[0] && ms <= LOOKS_MS[1]) looks.push(fn);
    return realInterval(fn, ms, ...args);
  }) as typeof setInterval;

  // Long waits nobody is left to see (a worker's twelve seconds to start, say) don't keep the process around after close().
  const waits: unknown[] = [];
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    const timer = realTimeout(fn, ms, ...args);
    if ((ms ?? 0) >= LOOKS_MS[0]) waits.push(timer);
    return timer;
  }) as typeof setTimeout;
  undo.push(() => (globalThis.setTimeout = realTimeout), () => waits.forEach((timer) => (timer as NodeJS.Timeout).unref()));

  const [project, publicDir, home, workers, bin] = ['project', 'public', 'home', 'workers', 'bin'].map((d) => path.join(tmp, d));
  for (const d of [project, publicDir, home, workers, bin]) mkdirSync(d);
  // This machine's own sign-ins are no part of it.
  for (const name of ['codex', 'gh', 'glab']) writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const searched = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${searched}`;
  undo.push(() => (process.env.PATH = searched));
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']]) execFileSync('git', args, { cwd: project });
  for (const page of ['index', 'login', 'claim', 'join', 'lite']) writeFileSync(path.join(publicDir, `${page}.html`), '<!doctype html>');

  // An agent that says what it was started with, keeps what it's told, and runs the lines that start with "$ ".
  const agent = path.join(tmp, 'claude');
  writeFileSync(
    agent,
    `#!/bin/sh
[ -n "$AGENT_OFFICE_WORKER_ID" ] || exit 0
d='${workers}'/"$AGENT_OFFICE_WORKER_ID"
mkdir -p "$d"; : > "$d/heard"; env > "$d/env.part"; mv "$d/env.part" "$d/env"
while IFS= read -r line; do
  printf '%s\\n' "$line" >> "$d/heard"
  case "$line" in '$ '*) eval "\${line#??}" ;; esac
done
`,
  );
  chmodSync(agent, 0o755);
  // A member's worker is a shell here, which needs no sign-in of theirs.
  const shell = process.env.SHELL;
  process.env.SHELL = agent;
  undo.push(() => (shell === undefined ? delete process.env.SHELL : (process.env.SHELL = shell)));

  const cfg = loadConfig([project, '--home', home, '--projects', path.join(tmp, 'projects'), '--password', 'keys-test', '--no-open', '--weather', 'clear', '--agent', agent]);
  // Any free port: the command line doesn't take 0, but the office says which one it got.
  cfg.port = 0;
  // With the office and its hosts gone, and everything they wrote still there.
  let lastLook: () => void = () => undefined;
  undo.push(() => lastLook());
  undo.push(async () => {
    try {
      assert.ok(hosts().length, 'the office keeps its terminals in hosts of their own');
      await until('end to the terminals’ hosts', ended, 15_000);
    } finally {
      for (const p of hosts()) p.kill('SIGKILL');
      await until('end to the killed hosts', ended, 5_000);
    }
  });
  const office = await startServer(cfg, { publicDir });
  const people: Person[] = [];
  undo.push(() => {
    for (const p of people) p.ws.close();
    office.shutdown();
  });
  cfg.port = (office.server.address() as net.AddressInfo).port;
  globalThis.setInterval = realInterval;
  const base = `http://127.0.0.1:${cfg.port}`;

  // --- People ---
  const comeIn = async (door: string, body: object, floor = '', name = ''): Promise<Person> => {
    const res = await fetch(`${base}${door}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, await res.text());
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${new URLSearchParams({ floor, name })}`, { headers: { cookie: res.headers.get('set-cookie')!.split(';')[0], origin: base } });
    const person: Person = { ws, inbox: [], raw: [], say: (msg) => ws.send(JSON.stringify(msg)) };
    ws.on('message', (raw) => {
      person.raw.push(raw.toString());
      person.inbox.push(JSON.parse(raw.toString()));
    });
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    people.push(person);
    await until('welcome', () => person.inbox.some((m) => m.t === 'welcome'));
    return person;
  };
  const admin = await comeIn('/api/login', { password: 'keys-test' });
  /** Another admin on the shared password, under a name they picked. */
  const adminCalled = (name: string) => comeIn('/api/login', { password: 'keys-test' }, '', name);
  /** Signs up with an invite, and comes in as a member. */
  const member = async (name: string) => {
    const invite = office.accounts.invite('Ada', 'member', name);
    assert.ok(typeof invite !== 'string', String(invite));
    const person = await comeIn('/api/join', { token: invite.token, name, password: `${name}-password-123` });
    return { ...person, accountId: office.accounts.state(new Set()).accounts.find((a) => a.name === name)!.id };
  };

  // --- What the admin sees and does in ☰ → Keys ---
  const keys = (): KeysState | undefined => admin.inbox.findLast((m) => m.t === 'keys')?.state;
  const requests = () => [...(keys()?.pending ?? []), ...(keys()?.leases ?? []), ...(keys()?.past ?? [])];
  /** The newest request of a worker's, as the admin sees it. */
  const latest = (worker: Desk) => requests().filter((r) => r.worker.id === worker.id).sort((a, b) => b.requestedAt - a.requestedAt)[0];
  /** Sends something to save, and waits for what came of it. */
  const save = async (msg: Extract<ClientMsg, { t: 'keys.credential.save' | 'keys.policy.save' }>) => {
    const from = admin.inbox.length;
    admin.say(msg);
    return until(`answer to ${msg.t}`, () => admin.inbox.slice(from).find((m) => m.t === 'keys.saved'));
  };
  const saved = async (msg: Parameters<typeof save>[0]) => {
    const r = await save(msg);
    assert.ok(r.id, `${msg.t}: ${r.error}`);
    return r.id;
  };
  let labels = 0;
  /** A root credential for one of Cloudflare's accounts, under a label of its own. */
  const credential = async (account = ACCOUNT) => {
    const label = `Cloudflare ${++labels}`;
    return { label, id: await saved({ t: 'keys.credential.save', draft: { label, provider: 'cloudflare', account, value: account === ACCOUNT ? ROOT : OTHER_ROOT } }) };
  };
  /** A policy for DNS alone, two hours at most. */
  const policy = (credentialId: string, who: KeyWho, approval: KeyApproval = 'auto') => saved({ t: 'keys.policy.save', draft: { credentialId, who: [who], scopes: [DNS], maxMs: 2 * HOUR, approval } });
  /** Waits until the admin sees a request with this status. */
  const reaches = (id: string, status: KeyStatus): Promise<KeyRequestInfo> => until(`${status} for request ${id} (it’s ${requests().find((r) => r.id === id)?.status})`, () => requests().find((r) => r.id === id && r.status === status));

  // --- Workers ---
  const ran: Ran[] = [];
  const desks = new Map<string, Desk>();
  let seats = 0;
  const seated = async (person: Person, ask: object): Promise<Desk> => {
    const deskId = `desk-${++seats}`;
    const from = person.inbox.length;
    person.say({ t: 'worker.spawn', deskId, ...ask });
    const info = await until(`worker at ${deskId}`, () => person.inbox.slice(from).flatMap((m) => (m.t === 'worker.update' && m.worker.deskId === deskId ? [m.worker] : []))[0]);
    const dir = path.join(workers, info.id);
    const dump = await until(`${info.name} to start`, () => existsSync(path.join(dir, 'env')) && readFileSync(path.join(dir, 'env'), 'utf8'));
    const env = Object.fromEntries([...dump.matchAll(/^(PATH|AGENT_OFFICE_(?:HOOK_URL|HOOK_TOKEN|WORKER_ID))=(.*)$/gm)].map((m) => [m[1], m[2]]));
    person.say({ t: 'worker.attach', workerId: info.id });
    const desk: Desk = {
      id: info.id,
      name: info.name,
      env,
      type: (command) => person.say({ t: 'term.input', workerId: info.id, data: `$ ${command}\r` }),
      heard: () => readFileSync(path.join(dir, 'heard'), 'utf8'),
      run: (command) => runAs(desk, command),
    };
    desks.set(desk.id, desk);
    // Its agent is up and waiting, as Claude Code's own hooks say.
    if (info.kind === 'agent') await hook(desk, 'SessionStart');
    return desk;
  };
  const hook = async (desk: Desk, event: string) => {
    const res = await fetch(`${desk.env.AGENT_OFFICE_HOOK_URL}/hooks/claude?worker=${desk.id}&event=${event}`, { method: 'POST', headers: { authorization: `Bearer ${desk.env.AGENT_OFFICE_HOOK_TOKEN}` }, body: '{}' });
    assert.equal(res.status, 200, `${event} from ${desk.name}`);
  };
  const runAs = (desk: Desk, command: string, env = desk.env) =>
    new Promise<Ran>((resolve) => {
      execFile('/bin/sh', ['-c', command], { env, timeout: 60_000 }, (err, out, stderr) => {
        const r: Ran = { worker: desk.id, command, code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out, err: stderr };
        ran.push(r);
        resolve(r);
      });
    });
  const hire = () => seated(admin, { provider: 'claude', prompt: 'Wait' });
  /** A member's own worker. */
  const hireFor = (person: Person) => seated(person, { kind: 'shell' });
  let boss: Desk | undefined;
  /** The key manager, on the Operations floor: hired when it's first asked for. */
  const keyManager = async () => {
    if (boss) return boss;
    const upstairs = await comeIn('/api/login', { password: 'keys-test' }, OPERATIONS);
    boss = await seated(upstairs, { provider: 'claude', role: 'keys' });
    assert.equal(office.floors().find((f) => f.id === OPERATIONS)!.workers.get(boss.id)!.role, 'keys');
    return boss;
  };

  /** Asks for a key and leaves it at that: answers with the request, wherever it got to. */
  const ask = async (worker: Desk, label: string, more = '') => {
    const r = await worker.run(`office-keys request --credential '${label}' --scope 'DNS Write' --duration 1h --reason 'Point the site at its host' --wait 0 ${more}`);
    const id = /Request (\w{16}) is waiting|Key (\w{16}) is (?:ready|revoked)|office-keys revoke (\w{16})/.exec(r.err)?.slice(1).find(Boolean);
    assert.ok(id, `office-keys says which request it is: exit ${r.code}, ${r.err}`);
    return { ...r, id };
  };

  // --- Time ---
  /** Moves the office's clock on, and has what it does every few seconds come by. */
  const pass = async (ms: number) => {
    ahead += ms;
    for (const look of looks) look();
    // The heartbeat is one of them: everyone's answer to it is in before it can come by again.
    await Promise.all(
      people.filter((p) => p.ws.readyState === WebSocket.OPEN).map(
        (p) =>
          new Promise<void>((r) => {
            p.ws.once('pong', () => r());
            p.ws.ping();
          }),
      ),
    );
  };

  // --- Leaks ---
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
  /** Everywhere a root token or a key shows up that it shouldn't. A key may be in what one command of its holder's printed on stdout. */
  const leaks = () => {
    const roots = [ROOT, OTHER_ROOT];
    const minted = cloudflare.tokens.map((x) => x.value);
    const places: [string, string][] = [
      // The office's home with its data folder, the projects, the floors' checkouts, and what workers started with and were told.
      ...files(tmp).map((f): [string, string] => [`the file ${path.relative(tmp, f)}`, readFileSync(f, 'latin1')]),
      ['the office’s log', log.join('\n')],
      ...people.flatMap((p) => p.raw.map((m): [string, string] => [`a message to a browser (${(JSON.parse(m) as ServerMsg).t})`, m])),
      ...ran.map((r): [string, string] => [`stderr of ${r.command}`, r.err]),
    ];
    const found = [...new Set(places.filter(([, text]) => [...roots, ...minted].some((v) => text.includes(v))).map(([where]) => where))];
    for (const r of ran) if (roots.some((v) => r.out.includes(v))) found.push(`a root token in stdout of ${r.command}`);
    for (const v of minted) {
      const shown = ran.filter((r) => r.out.includes(v));
      if (shown.length > 1) found.push(`a key printed ${shown.length} times: ${shown.map((r) => r.command).join(' | ')}`);
      const holder = requests().find((r) => cloudflare.tokens.some((x) => x.value === v && x.body.name.includes(r.id)))?.worker.id;
      for (const r of shown) if (r.worker !== holder) found.push(`another worker’s key in stdout of ${r.command}`);
    }
    return found;
  };

  /** How often Cloudflare has been asked in vain to delete a request's key, by what's on disk once that try is over and the next is planned. */
  const failedTries = (id: string) => (JSON.parse(readFileSync(path.join(cfg.dataDir, 'keys.json'), 'utf8')) as { requests: { id: string; tries?: number }[] }).requests.find((r) => r.id === id)?.tries ?? 0;

  lastLook = () => assert.deepEqual(leaks(), [], 'left behind by closing the office');
  /** Closes the office, looks for leaks once more in what that left behind, and puts everything back, also when some of it fails. */
  const close = () => putBack(undo);

  return { cloudflare, dataDir: cfg.dataDir, log, admin, adminCalled, member, people, keys, save, credential, policy, reaches, requests, latest, hire, hireFor, keyManager, hook, runAs, ask, pass, ran, failedTries, leaks, close };
}

export type KeysOffice = Awaited<ReturnType<typeof startKeysOffice>>;
