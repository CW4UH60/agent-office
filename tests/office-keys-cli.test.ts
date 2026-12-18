// bin/office-keys.js: its command line, and what it does against the real endpoint and vault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pty from '@lydell/node-pty';
import { UsageError } from '../bin/office-workers.js';
import { TOOLS, formatDuration, formatPending, handleMcp, main, parseArgs, parseDuration } from '../bin/office-keys.js';
import { codexMcpArgs, openCodeMcp } from '../src/server/office-workers.js';
import { ASK, keysOffice } from './support/keys-office.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'office-workers.js');
const KEYS = path.join(path.dirname(SCRIPT), 'office-keys.js');
const REQUEST = ['request', '--credential', 'Production', '--scope', 'DNS Write', '--duration', '1h', '--reason', 'DNS'];
const mcp = handleMcp as (msg: object, io: object) => Promise<any>;

/** Runs the command as `worker`, its waits cut to nothing; `tick` runs at each. */
async function run(o: Awaited<ReturnType<typeof keysOffice>>, worker: string, argv: string[], tick: () => unknown = () => {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: { argv: string[]; env: Record<string, string> }[] = [];
  const fake = (file: string, args: string[], opts: { env: Record<string, string> }) => {
    ran.push({ argv: [file, ...args], env: opts.env });
    return { on: (e: string, fn: (code: number) => void) => e === 'close' && setImmediate(() => fn(7)) };
  };
  const code = await main(argv, { env: o.env(worker), out: (s: string) => out.push(s), err: (s: string) => err.push(s), sleep: async () => void (await tick()), spawn: fake as never });
  return { code, out: out.join('\n'), err: err.join('\n'), ran };
}

test('reads its command line', () => {
  assert.deepEqual(parseArgs(['request', '--credential', 'CF', '--scope', 'a', '--scope=b', '--duration', '30m', '--reason', '--scope x']), {
    cmd: 'request', ask: { credential: 'CF', scopes: ['a', 'b'], durationMs: 1_800_000, reason: '--scope x' }, wait: 90,
  });
  const withRun = parseArgs([...REQUEST, '--wait', '0', '--env', 'CF_TOKEN', '--', 'npx', 'wrangler', '--help']) as { run?: string[]; env?: string; wait?: number };
  assert.deepEqual([withRun.run, withRun.env, withRun.wait], [['npx', 'wrangler', '--help'], 'CF_TOKEN', 0]);
  assert.deepEqual(parseArgs(['run', 'r1', '--', 'env']), { cmd: 'run', id: 'r1', run: ['env'] });
  assert.deepEqual(parseArgs(['status']), { cmd: 'status', json: false });
  assert.deepEqual(parseArgs(['deny', 'r1', '--reason', 'no']), { cmd: 'deny', id: 'r1', reason: 'no' });
  assert.deepEqual([parseDuration('2h'), parseDuration('1D'), formatDuration(5_400_000), formatDuration(86_400_000)], [7_200_000, 86_400_000, '90m', '1d']);
  const bad: [string[], RegExp][] = [
    [['frobnicate'], /Unknown command/],
    [['request', '--credential', 'CF', '--reason', 'x'], /how long you need it/],
    [['request', '--duration', '1h', '--reason', 'x'], /which credential/],
    [['request', '--credential', 'CF', '--duration', '1h'], /what the key is for/],
    [['request', '--credential', 'CF', '--duration', 'soon', '--reason', 'x'], /30m, 2h or 1d/],
    [[...REQUEST, '--env', 'X'], /after --/],
    [[...REQUEST, '--env', 'A-B', '--', 'env'], /variable's name/],
    [[...REQUEST, '--'], /command to run/],
    [['run', 'r1'], /command to run/],
    [[...REQUEST, '--keep'], /--keep is for the command/],
    [['collect'], /one request's id/],
    [['collect', 'r1'], /Nothing was collected.*office-keys run r1 -- <command>/],
    [[...REQUEST, '--print', '--', 'env'], /not both/],
    [['deny', 'r1'], /Say why/],
  ];
  for (const [argv, why] of bad) assert.throws(() => parseArgs(argv), (e: Error) => e instanceof UsageError && why.test(e.message), argv.join(' '));
});

test('a key that is ready is not collected or shown until it is run with, once', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const asked = await run(o, 'w1', REQUEST);
  const { value } = o.cloudflare.made[0];
  assert.deepEqual([asked.code, asked.out], [0, '']);
  const id = /office-keys run (\w+) -- <command>/.exec(asked.err)?.[1] ?? '';
  assert.equal((await run(o, 'w1', ['collect', id])).code, 2);
  assert.equal(o.keys.listFor('w1')[0].status, 'ready', 'still there to be used');
  const used = await run(o, 'w1', ['run', id, '--env', 'CF_TOKEN', '--', 'deploy']);
  assert.deepEqual([used.code, used.out, used.ran[0].env.CF_TOKEN], [7, '', value]);
  assert.equal(used.ran[0].env.CLOUDFLARE_API_TOKEN, undefined);
  const again = await run(o, 'w1', ['run', id, '--', 'deploy']);
  assert.deepEqual([again.code, again.ran.length], [1, 0]);
  assert.match(again.err, /It’s revoked/);
  assert.deepEqual(o.cloudflare.deleted, ['tok1'], 'given back as soon as the command ended');
  for (const r of [asked, used, again]) assert.ok(!r.err.includes(value));
});

test('with --print, prints the key, and only the key, on stdout; then it can be given back', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const r = await run(o, 'w1', [...REQUEST, '--print']);
  const { value } = o.cloudflare.made[0];
  assert.deepEqual([r.code, r.out], [0, value]);
  assert.match(r.err, /Warning: .*scrollback and in transcripts/);
  assert.ok(!r.err.includes(value));
  const id = /office-keys revoke (\w+)/.exec(r.err)?.[1] ?? '';
  const twice = await run(o, 'w1', ['collect', id, '--print']);
  assert.deepEqual([twice.code, twice.out], [1, '']);
  assert.match(twice.err, /collected it already/);
  assert.match((await run(o, 'w1', ['status', id])).out, /active · Production/);
  assert.match((await run(o, 'w1', ['revoke', id])).err, /is revoked/);
  assert.match((await run(o, 'w1', ['list'])).out, /Production .* up to 2h · approved at once/);
});

test('runs a command with the key in its environment, and says nothing of it', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const r = await run(o, 'w1', [...REQUEST, '--', 'wrangler', 'deploy']);
  const { value } = o.cloudflare.made[0];
  assert.deepEqual([r.code, r.out], [7, ''], "the command's own exit code");
  assert.ok(!r.err.includes(value));
  assert.deepEqual(r.ran[0].argv, ['wrangler', 'deploy']);
  assert.equal(r.ran[0].env.CLOUDFLARE_API_TOKEN, value);
});

test('a key is given back when its command ends or never starts, unless it is kept', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const real = (argv: string[]) => promisify(execFile)(process.execPath, [KEYS, ...argv], { env: { ...process.env, ...o.env('w1') } }).then((r) => ({ code: 0, ...r }), (e) => e as { code: number; stdout: string; stderr: string });
  const statuses = () => o.keys.listFor('w1').map((r) => r.status);

  const ran = await real([...REQUEST, '--', process.execPath, '-e', 'console.log(process.env.CLOUDFLARE_API_TOKEN.length); process.exitCode = 5']);
  assert.deepEqual([ran.code, ran.stdout.trim(), statuses()], [5, String(o.cloudflare.made[0].value.length), ['revoked']]);
  const missing = await real([...REQUEST, '--', 'no-such-command-here']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /is revoked[^]*Couldn't run no-such-command-here/);
  assert.deepEqual(statuses(), ['revoked', 'revoked']);
  // The same for a key that was ready and waiting.
  const ready = await real(REQUEST);
  const [{ id }] = o.keys.listFor('w1');
  assert.deepEqual([ready.code, statuses()[0]], [0, 'ready']);
  assert.equal((await real(['run', id, '--', 'no-such-command-here'])).code, 1);
  assert.equal(statuses()[0], 'revoked');
  assert.equal(o.cloudflare.deleted.length, 3, 'all of them at Cloudflare too');
  const kept = await real([...REQUEST, '--keep', '--', process.execPath, '-e', '']);
  assert.deepEqual([kept.code, statuses()[0]], [0, 'active']);
  assert.match(kept.stderr, /office-keys revoke \w+/);

  // Told to stop, itself alone, it stops the command and gives the key back before it goes.
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    const child = spawn(process.execPath, [KEYS, ...REQUEST, '--', process.execPath, '-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], { env: { ...process.env, ...o.env('w1') }, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGKILL'));
    const pid = Number(String((await once(child.stdout, 'data'))[0]));
    assert.equal(statuses()[0], 'active');
    child.kill(signal);
    assert.deepEqual(await once(child, 'exit'), [code, null], signal);
    assert.equal(statuses()[0], 'revoked', signal);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `the command is gone after ${signal}`);
  }
});

test('Ctrl+C in a terminal reaches the command once, and the key is given back after it', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  // Some commands take a second one as "drop everything", so it gets just the terminal's own.
  const tidy = 'let n = 0; process.on("SIGINT", () => { if (!n++) setTimeout(() => { console.log("interrupts: " + n); process.exit(4); }, 300); }); setInterval(() => {}, 1000); console.log("up")';
  const term = pty.spawn(process.execPath, [KEYS, ...REQUEST, '--', process.execPath, '-e', tidy], { cols: 200, rows: 40, env: { ...process.env, ...o.env('w1') } as Record<string, string> });
  let out = '';
  term.onData((d) => {
    if (!out.includes('up\r') && (out + d).includes('up\r')) term.write('\x03');
    out += d;
  });
  const { exitCode } = await new Promise<{ exitCode: number }>((resolve) => term.onExit(resolve));
  assert.equal(exitCode, 4, out);
  assert.match(out, /interrupts: 1\r/);
  assert.equal(o.keys.listFor('w1')[0].status, 'revoked');
});

test('told to stop while the key is handed over or given back, it still gives it back', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const env = { ...process.env, ...o.env('w1') };
  /** Runs it through an office that has done `action`, but sends the signal before its answer, or loses the answer. */
  const interrupted = async (action: string, signal: NodeJS.Signals | undefined, argv: string[], lose = false) => {
    const between = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await fetch(`${env.AGENT_OFFICE_HOOK_URL}${req.url}`, { method: req.method, headers: { authorization: req.headers.authorization! }, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      const body = await r.text();
      if (req.url!.startsWith(`/office/keys${action}?`)) {
        if (signal) child.kill(signal);
        await new Promise((done) => setTimeout(done, 200));
        if (lose) return void res.destroy();
      }
      res.writeHead(r.status).end(body);
    });
    await once(between.listen(0, '127.0.0.1'), 'listening');
    const child = spawn(process.execPath, [KEYS, ...argv], { env: { ...env, AGENT_OFFICE_HOOK_URL: `http://127.0.0.1:${(between.address() as AddressInfo).port}` }, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => (child.kill('SIGKILL'), between.close(), between.closeAllConnections()));
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const [code] = await once(child, 'close');
    return [code, out, o.keys.listFor('w1')[0].status];
  };
  const echo = ['--', 'echo', 'ran'];
  assert.deepEqual(await interrupted('/collect', 'SIGTERM', [...REQUEST, ...echo]), [143, '', 'revoked'], 'the command never starts');
  assert.deepEqual(await interrupted('/collect', 'SIGINT', [...REQUEST, '--keep', ...echo]), [130, '', 'revoked'], 'there is nothing to keep it for');
  assert.deepEqual(await interrupted('/collect', 'SIGTERM', [...REQUEST, '--print']), [143, '', 'revoked'], 'nor is it printed');
  assert.deepEqual(await interrupted('/collect', 'SIGTERM', [...REQUEST, ...echo], true), [1, '', 'revoked'], 'the answer lost as well');
  assert.deepEqual(await interrupted('/collect', undefined, [...REQUEST, ...echo], true), [1, '', 'revoked'], 'the answer lost, and nobody stopping it');
  assert.deepEqual(await interrupted('/revoke', 'SIGTERM', [...REQUEST, ...echo]), [0, 'ran\n', 'revoked'], 'the command had ended');
});

test('a static credential is not said to be revoked: its value still works', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  const c = await o.keys.saveCredential('Ada', { label: 'Registry', provider: 'static', account: 'ci-bot', value: 'lent-out-password-0001' });
  assert.ok(typeof c !== 'string', String(c));
  assert.notEqual(typeof (await o.keys.savePolicy('Ada', { credentialId: c.id, who: [{ worker: 'w1' }], scopes: ['full'], maxMs: 3_600_000, approval: 'auto' })), 'string');
  const ask = ['request', '--credential', 'Registry', '--duration', '1h', '--reason', 'Publish'];
  const STILL_WORKS = /given back, but its value still works: Registry is a static credential[^]*until an admin changes it/;
  const ran = await run(o, 'w1', [...ask, '--', 'publish']);
  assert.match(ran.err, STILL_WORKS);
  assert.doesNotMatch(ran.err, /is revoked/);
  assert.ok(o.keys.state({ accounts: [], agents: [], floors: [], workers: [] }).credentials[0].needsRotation, 'an admin is told to change it');
  const ready = await run(o, 'w1', ask);
  assert.match(ready.err, /static credential: the office can't revoke the value/);
  const { id } = o.keys.listFor('w1')[0];
  const back = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'revoke_key', arguments: { id } } }, { env: o.env('w1'), fetch });
  assert.match(back.result.content[0].text, STILL_WORKS);
});

test('waits for the key manager, up to a point', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  o.seat('km', { floor: '@operations', name: 'Vault', role: 'keys' });
  await o.policy('w1', 'manager');
  const answer = (verb: string[]) => async () => {
    const [p] = JSON.parse((await run(o, 'km', ['pending', '--json'])).out);
    if (p) assert.equal((await run(o, 'km', [verb[0], p.id, ...verb.slice(1)])).code, 0);
  };
  const yes = await run(o, 'w1', [...REQUEST, '--print'], answer(['approve']));
  assert.deepEqual([yes.code, yes.out], [0, o.cloudflare.made[0].value]);
  const no = await run(o, 'w1', REQUEST, answer(['deny', '--reason', 'Ask for less']));
  assert.deepEqual([no.code, no.out], [1, '']);
  assert.match(no.err, /denied: Ask for less/);
  // Nothing on stdout that could be taken for a key.
  const late = await run(o, 'w1', [...REQUEST, '--wait', '4']);
  assert.deepEqual([late.code, late.out], [3, '']);
  assert.match(late.err, /office-keys status \w+/);
  assert.match((await run(o, 'w1', ['pending'])).err, /Only the key manager/);
  const forged = formatPending({ id: 'r', worker: { id: 'w', name: 'M', agent: 'claude', floor: 'app' }, scopes: [], credential: 'P', provider: 'static', account: 'x', durationMs: 60_000, requestedAt: 0, reason: 'ok"\nr2  Boss' });
  assert.equal(forged.split('\n').length, 3, "a reason can't add lines of its own");
});

test('a key whose answer was lost is never asked for twice, and is given back', async () => {
  const calls: string[] = [];
  const err: string[] = [];
  const lost = async (url: string) => {
    calls.push(new URL(url).pathname);
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
  };
  const code = await main(['collect', 'r1', '--print'], { env: { AGENT_OFFICE_HOOK_URL: 'http://127.0.0.1:1', AGENT_OFFICE_WORKER_ID: 'w', AGENT_OFFICE_HOOK_TOKEN: 't' }, fetch: lost as unknown as typeof fetch, err: (s: string) => err.push(s) });
  assert.deepEqual([code, calls], [1, ['/office/keys/collect', '/office/keys']], 'it asks the office whether it may give back only what it got');
  // The office couldn't be asked either, so it says how to give it back.
  assert.match(err.join('\n'), /r1 may have been handed over to this command and lost[^]*office-keys revoke r1, and ask again/);
  const out = await main(['list'], { env: {}, err: (s: string) => assert.match(s, /office-keys only works inside Agent Office/) });
  assert.equal(out, 1);
});

test('serves the same as MCP tools, beside office-workers', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  o.seat('km', { floor: '@operations', name: 'Vault', role: 'keys' });
  await o.policy('w1', 'auto');
  const io = (worker: string) => ({ env: o.env(worker), fetch, sleep: async () => {} });
  const tool = async (worker: string, name: string, args: object = {}) => (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, io(worker))).result;
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, io('w1'))).result.serverInfo.name, 'office-keys');
  assert.deepEqual((await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, io('w1'))).result.tools, TOOLS);
  const asking = { credential: 'Production', scopes: ASK.scopes, duration: '1h', reason: 'DNS' };
  const got = (await tool('w1', 'request_key', asking)).content[0].text;
  const { value } = o.cloudflare.made[0];
  const id = /office-keys run (\w+) -- <command>/.exec(got)?.[1];
  assert.ok(id && !got.includes(value));
  assert.ok(!(await tool('w1', 'collect_key', { id })).content[0].text.includes(value));
  assert.equal(o.keys.listFor('w1')[0].status, 'ready', 'saying how to use it collects nothing');
  const printed = (await tool('w1', 'collect_key', { id, print: true })).content[0].text;
  assert.equal(printed.split('\n').at(-1), value);
  assert.match(printed, /Warning: .*transcripts/);
  assert.equal((await tool('w1', 'collect_key', { id })).isError, true);
  const second = (await tool('w1', 'request_key', { ...asking, print: true })).content[0].text;
  assert.equal(second.split('\n').at(-1), o.cloudflare.made[1].value);
  const refused = await tool('w1', 'request_key', { credential: 'Production', scopes: ASK.scopes, duration: '1d', reason: 'DNS' });
  assert.equal(refused.isError, true);
  assert.equal((await tool('w1', 'approve_key_request', { id: 'x' })).isError, true);
  assert.deepEqual(JSON.parse((await tool('km', 'pending_key_requests')).content[0].text), { pending: [] });

  // Every agent that takes the office's MCP server takes this one, with the office's variables.
  assert.ok(existsSync(SCRIPT));
  const codex = codexMcpArgs(SCRIPT).filter((a) => a.startsWith('mcp_servers.office-keys.'));
  assert.equal(codex.length, 3);
  assert.ok(codex.includes('mcp_servers.office-keys.env_vars=["AGENT_OFFICE_HOOK_URL","AGENT_OFFICE_WORKER_ID","AGENT_OFFICE_HOOK_TOKEN"]'));
  assert.deepEqual(Object.keys(openCodeMcp(SCRIPT)), ['agent-office', 'office-keys']);
});

test('a collection whose answer is lost, refused by a server error or unusable gives back what it got, and nothing else', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const status = (id: string) => o.keys.listFor('w1').find((r) => r.id === id)?.status;
  /** Runs the command through an office whose answer to /collect is `answer`: after it has collected, or without it ever hearing of it. */
  const through = async (argv: string[], answer: 'lost' | 500 | 'empty', reached: boolean, worker = 'w1') => {
    const out: string[] = [];
    const err: string[] = [];
    const sent: { path: string; body?: Record<string, unknown> }[] = [];
    const wrapped = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push({ path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (path !== '/office/keys/collect') return fetch(url, init);
      if (reached) await fetch(url, init);
      if (answer === 'lost') throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return new Response(answer === 500 ? 'Internal Server Error' : '{}', { status: answer === 500 ? 500 : 200 });
    }) as typeof fetch;
    const code = await main(argv, { env: o.env(worker), fetch: wrapped, out: (s: string) => out.push(s), err: (s: string) => err.push(s), spawn: (() => assert.fail('nothing runs without a key')) as never });
    return { code, out: out.join('\n'), err: err.join('\n'), sent };
  };
  const ready = async () => {
    assert.equal((await run(o, 'w1', REQUEST)).code, 0);
    return o.keys.listFor('w1')[0].id;
  };

  // Collected by one command, which has it; a second one's "already collected" is lost on the way.
  const first = await run(o, 'w1', ['request', ...REQUEST.slice(1), '--print']);
  const held = /office-keys revoke (\w+)/.exec(first.err)![1];
  const second = await through(['collect', held, '--print'], 'lost', true);
  assert.deepEqual([second.code, second.out, status(held)], [1, '', 'active'], 'the first command’s key is left alone');
  assert.match(second.err, /wasn’t handed over to this command, so it’s left as it is/);
  assert.deepEqual(o.cloudflare.deleted, []);
  const [collectBody, revokeBody] = second.sent.filter((x) => x.body).map((x) => x.body!);
  assert.ok(typeof collectBody.attempt === 'string' && collectBody.attempt === revokeBody.attempt, 'the clean-up names the attempt it cleans up after');

  for (const answer of ['lost', 500, 'empty'] as const) {
    // It never reached the office: the key is still there to be collected.
    const waiting = await ready();
    const missed = await through(['run', waiting, '--', 'deploy'], answer, false);
    assert.deepEqual([missed.code, status(waiting)], [1, 'ready'], `${answer}, never reached`);
    assert.match(missed.err, /left as it is/);
    // It reached the office and got the key, which nobody has now: given back.
    const lost = await through(['run', waiting, '--', 'deploy'], answer, true);
    assert.deepEqual([lost.code, lost.out, status(waiting)], [1, '', 'revoked'], `${answer}, collected`);
    assert.match(lost.err, answer === 'empty' ? /is revoked[^]*answer had no usable key in it/ : /is revoked/);
  }
  // Nor is a request that's still waiting taken back.
  o.seat('w2', { floor: 'app', name: 'Pip' });
  await o.policy('w2', 'manager');
  const pending = await run(o, 'w2', [...REQUEST, '--wait', '0']);
  const asked = /office-keys status (\w+)/.exec(pending.err)![1];
  assert.equal((await through(['run', asked, '--', 'deploy'], 500, false, 'w2')).code, 1);
  assert.equal(o.keys.listFor('w2')[0].status, 'pending');
});

test('over MCP too, a lost collection gives back only what it got', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const lostAfter = (async (url: string, init: RequestInit) => {
    if (!url.includes('/office/keys/collect')) return fetch(url, init);
    await fetch(url, init);
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const r = (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_key', arguments: { credential: 'Production', scopes: ASK.scopes, duration: '1h', reason: 'DNS', print: true } } }, { env: o.env('w1'), fetch: lostAfter, sleep: async () => {} })).result;
  assert.equal(r.isError, true);
  assert.ok(!r.content[0].text.includes(o.cloudflare.made[0].value));
  assert.match(r.content[0].text, /is revoked/);
  assert.equal(o.keys.listFor('w1')[0].status, 'revoked');
});

test('an answer that isn’t a key never shows what was in it, and is cleaned up after only when the office says how it went', async (t) => {
  const o = await keysOffice(t);
  o.seat('w1', { floor: 'app', name: 'Mochi' });
  await o.policy('w1', 'auto');
  const DUMMY = 'dummy-token-DO-NOT-SHOW-0001';
  const status = (id: string) => o.keys.listFor('w1').find((r) => r.id === id)?.status;
  type Rewrite = (real: Response) => Response | Promise<Response>;
  /** A fetch to the real office whose answers to `rewrite`'s paths are replaced, after the office has acted on them. */
  const wrap = (rewrite: Record<string, Rewrite>, sent: string[]) =>
    (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push(`${init.method ?? 'GET'} ${path}`);
      const real = await fetch(url, init);
      return rewrite[`${init.method ?? 'GET'} ${path}`]?.(real) ?? real;
    }) as typeof fetch;
  const cli = async (argv: string[], rewrite: Record<string, Rewrite>) => {
    const out: string[] = [];
    const err: string[] = [];
    const sent: string[] = [];
    const code = await main(argv, { env: o.env('w1'), fetch: wrap(rewrite, sent), out: (s: string) => out.push(s), err: (s: string) => err.push(s), spawn: (() => assert.fail('nothing runs without a key')) as never });
    return { code, out: out.join('\n'), err: err.join('\n'), sent };
  };
  const viaMcp = async (rewrite: Record<string, Rewrite>) => {
    const sent: string[] = [];
    const r = (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_key', arguments: { credential: 'Production', scopes: ASK.scopes, duration: '1h', reason: 'DNS', print: true } } }, { env: o.env('w1'), fetch: wrap(rewrite, sent), sleep: async () => {} })).result;
    return { text: r.content[0].text as string, isError: r.isError, id: o.keys.listFor('w1')[0].id };
  };
  const ready = async () => {
    assert.equal((await run(o, 'w1', REQUEST)).code, 0);
    return o.keys.listFor('w1')[0].id;
  };
  const json = (body: unknown, code = 200) => () => new Response(JSON.stringify(body), { status: code });
  const keyLike = async (real: Response, change: (b: { value: string; request: Record<string, unknown> }) => void) => {
    const b = await real.json();
    change(b);
    return new Response(JSON.stringify(b), { status: 200 });
  };

  // A 500 whose body is cut short, with a key in it: neither said nor shown, and the key is given back.
  const truncated = () => new Response(`{"value":"${DUMMY}",`, { status: 500 });
  let id = await ready();
  const cut = await cli(['collect', id, '--print'], { 'POST /office/keys/collect': truncated });
  assert.deepEqual([cut.code, cut.out, status(id)], [1, '', 'revoked']);
  assert.ok(!cut.err.includes(DUMMY), cut.err);
  assert.match(cut.err, /was 500, not a key[^]*/);
  const overMcp = await viaMcp({ 'POST /office/keys/collect': truncated });
  assert.equal(overMcp.isError, true);
  assert.ok(!overMcp.text.includes(DUMMY), overMcp.text);
  assert.equal(status(overMcp.id), 'revoked');

  // A key whose expiry or scopes can't be read isn't one: nothing is printed, and that very attempt is given back.
  for (const [what, change] of [
    ['expiry', (b: { request: Record<string, unknown> }) => (b.request.expiresAt = 1e30)],
    ['scopes', (b: { request: Record<string, unknown> }) => (b.request.scopes = [null])],
  ] as const) {
    id = await ready();
    const bad = await cli(['collect', id, '--print'], { 'POST /office/keys/collect': (real) => keyLike(real, change) });
    assert.deepEqual([bad.code, bad.out, status(id)], [1, '', 'revoked'], what);
    assert.ok(bad.sent.includes('POST /office/keys/revoke'), what);
    const mcpBad = await viaMcp({ 'POST /office/keys/collect': (real) => keyLike(real, change) });
    assert.deepEqual([mcpBad.isError, status(mcpBad.id)], [true, 'revoked'], `${what} over MCP`);
    assert.ok(!mcpBad.text.includes(o.cloudflare.made.at(-1)!.value));
  }

  // A redirect after the key was handed over isn't the office saying no.
  id = await ready();
  const moved = await cli(['run', id, '--', 'deploy'], { 'POST /office/keys/collect': () => new Response(null, { status: 302 }) });
  assert.deepEqual([moved.code, status(id)], [1, 'revoked']);

  // Giving back is said to have happened only when the office says so, of this key.
  for (const answer of [json({}), json({ ok: true, request: { id: 'someone-else', status: 'revoked' } })]) {
    id = await ready();
    const unsure = await cli(['run', id, '--', 'deploy'], { 'POST /office/keys/collect': json({}), 'POST /office/keys/revoke': answer });
    assert.equal(unsure.code, 1);
    assert.doesNotMatch(unsure.err, /is revoked/);
    assert.match(unsure.err, new RegExp(`office-keys status ${id} says active[^]*office-keys revoke ${id}`));
  }

  // An office from before attempts: nothing is given back after an answer that isn't a key, and it says how to by hand.
  const old = async (real: Response) => {
    const b = await real.json();
    delete b.attempts;
    return new Response(JSON.stringify(b), { status: real.status });
  };
  id = await ready();
  const legacy = await cli(['run', id, '--', 'deploy'], { 'POST /office/keys/collect': json({}, 500), 'GET /office/keys': old });
  assert.deepEqual([legacy.code, status(id)], [1, 'active']);
  assert.ok(!legacy.sent.includes('POST /office/keys/revoke'));
  assert.match(legacy.err, /too old to give back only what this command got[^]*office-keys revoke/);
});
