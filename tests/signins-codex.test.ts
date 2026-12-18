// Everyone's own ChatGPT / Codex sign-in (server/signins-codex.ts): reading the device flow's output,
// each account's own CODEX_HOME in its workers' environment, and hiring a Codex worker before signing in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SignIns } from '../src/server/signins.js';
import { CODEX_DEVICE_URL, codexTrusts, describeAuth, parseDeviceCode } from '../src/server/signins-codex.js';
import { gates } from '../src/server/office/gates.js';
import { signinsHandlers } from '../src/server/ws/handlers/signins.js';
import { Ledger } from '../src/server/usage.js';
import { WorkerManager } from '../src/server/workers.js';
import { PROVIDERS } from '../src/server/providers/index.js';
import type { SignInsState } from '../src/shared/protocol.js';

const ID = 'acct000001';
const ADMIN = 'admin00001';

function dir(t: { after(fn: () => void): void }) {
  const d = mkdtempSync(path.join(tmpdir(), 'office-codex-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The office's own environment, with OpenAI credentials of its own that no account may get. */
const officeEnv = (root: string) => () => ({
  PATH: process.env.PATH ?? '',
  HOME: root,
  OPENAI_API_KEY: 'sk-office-own-key-000000000000',
  OPENAI_BASE_URL: 'https://office.example/v1',
  CODEX_HOME: path.join(root, 'office-codex'),
  CODEX_API_KEY: 'office-codex-key',
});

function signIns(root: string, codex: string | null = null, changed: string[] = []) {
  return new SignIns(path.join(root, 'data'), null, null, officeEnv(root), (id) => id === ADMIN, (id) => void changed.push(id), codex);
}

async function waitFor(what: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.ok(what(), 'timed out');
}

test('the one-time code and page come out of what `codex login --device-auth` prints, however it words it', () => {
  // As Codex prints it today, colours and all.
  const today =
    '\x1b[1mWelcome to Codex\x1b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mABCD-EFGH\x1b[0m\n\n\x1b[90mDevice codes are a common phishing target. Never share this code.\x1b[0m\n';
  assert.deepEqual(parseDeviceCode(today), { url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH' });
  // On one line, with a longer code and a full stop after the link.
  assert.deepEqual(parseDeviceCode('Open this URL in a browser: https://auth.openai.com/codex/device. Then enter this one-time code ABCD-12345\r\n'), {
    url: 'https://auth.openai.com/codex/device',
    code: 'ABCD-12345',
  });
  // The link carries the code in its query: the code still comes from the text, not the link.
  assert.deepEqual(parseDeviceCode('Visit https://auth.openai.com/codex/device?user_code=WXYZ-9876 and enter code: WXYZ-9876'), {
    url: 'https://auth.openai.com/codex/device?user_code=WXYZ-9876',
    code: 'WXYZ-9876',
  });
  // Nothing yet, or only the page so far.
  assert.deepEqual(parseDeviceCode(''), { url: undefined, code: undefined });
  assert.deepEqual(parseDeviceCode('Open https://auth.openai.com/codex/device\n'), { url: 'https://auth.openai.com/codex/device', code: undefined });
  // Words with hyphens aren't codes.
  assert.equal(parseDeviceCode('Starting device-code sign-in for one-time use…').code, undefined);
  assert.equal(CODEX_DEVICE_URL, 'https://auth.openai.com/codex/device');
  // Only OpenAI's own pages are ever handed over as the place to sign in.
  assert.equal(parseDeviceCode('Open https://evil.example/device?openai.com then enter code ABCD-EFGH').url, undefined);
  assert.equal(parseDeviceCode('See https://evil.example/device or https://chatgpt.com/codex/device code ABCD-EFGH').url, 'https://chatgpt.com/codex/device');
});

test('who an auth.json signs in as', () => {
  const claims = Buffer.from(JSON.stringify({ email: 'bill@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url');
  assert.equal(describeAuth(JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: `x.${claims}.y` } })), 'bill@example.com · Plus');
  assert.equal(describeAuth(JSON.stringify({ OPENAI_API_KEY: 'sk-proj-abcdefghijklmnopqrstuvwxyz1234' })), 'an API key (…1234)');
  assert.equal(describeAuth('{}'), undefined);
  assert.equal(describeAuth('not json'), undefined);
});

test("a folder the office's Codex trusts", () => {
  const config = 'model = "gpt-5"\n\n[projects."/srv/a"]\ntrust_level = "trusted"\n\n[projects."/srv/b"]\ntrust_level = "untrusted"\n';
  assert.equal(codexTrusts(config, '/srv/a'), true);
  assert.equal(codexTrusts(config, '/srv/b'), false);
  assert.equal(codexTrusts(config, '/srv/c'), false);
});

test("an account's Codex workers get its own CODEX_HOME, and none of the office's OpenAI credentials", (t) => {
  const root = dir(t);
  const s = signIns(root);
  const env = s.apply(ID, officeEnv(root)(), []);
  const home = path.join(root, 'data', 'homes', ID, 'codex');
  assert.equal(env.CODEX_HOME, home);
  for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) assert.equal(env[k], undefined, k);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.match(readFileSync(path.join(home, 'config.toml'), 'utf8'), /cli_auth_credentials_store = "file"/);

  // Only Claude, or only GitHub: Codex's are left as they were.
  assert.equal(s.apply(ID, officeEnv(root)(), [], 'claude').OPENAI_API_KEY, 'sk-office-own-key-000000000000');
  assert.equal(s.apply(ID, officeEnv(root)(), [], 'github').CODEX_HOME, path.join(root, 'office-codex'));
  assert.equal(s.apply(ID, officeEnv(root)(), [], 'codex').CODEX_HOME, home);

  // An admin on the office's own keeps the office's; anyone else can't pick it.
  assert.match(String(s.useOffice(ID, 'codex')), /Only admins/);
  assert.equal(s.useOffice(ADMIN, 'codex'), undefined);
  assert.equal(s.apply(ADMIN, officeEnv(root)(), []).OPENAI_API_KEY, 'sk-office-own-key-000000000000');
  assert.equal(s.ready(ADMIN, 'codex'), true);
  assert.equal(s.state(ADMIN).codex.how, 'office');
});

test("the folders the office's Codex trusts are trusted in an account's too", (t) => {
  const root = dir(t);
  mkdirSync(path.join(root, 'office-codex'), { recursive: true });
  writeFileSync(path.join(root, 'office-codex', 'config.toml'), '[projects."/srv/proj"]\ntrust_level = "trusted"\n');
  const s = signIns(root);
  const env = s.apply(ID, officeEnv(root)(), ['/srv/proj', '/srv/other']);
  const mine = readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8');
  assert.equal(codexTrusts(mine, '/srv/proj'), true);
  assert.equal(codexTrusts(mine, '/srv/other'), false);
  // Again: not twice.
  s.apply(ID, officeEnv(root)(), ['/srv/proj']);
  assert.equal(readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8'), mine);
});

test("without the Codex CLI, a pasted key is saved as Codex would, and signing out deletes it", async (t) => {
  const root = dir(t);
  const s = signIns(root);
  assert.equal(s.ready(ID, 'codex'), false);
  assert.match(s.why('codex'), /^Sign in to ChatGPT \/ Codex first/);
  assert.match(String(s.start(ID, 'codex')), /isn't installed.*paste an OpenAI API key/);
  assert.match(String(await s.token(ID, 'codex', 'not-a-key')), /doesn't look like an OpenAI API key/);

  const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234';
  assert.equal(await s.token(ID, 'codex', `  ${key}\n`), undefined);
  const auth = path.join(root, 'data', 'homes', ID, 'codex', 'auth.json');
  assert.deepEqual(JSON.parse(readFileSync(auth, 'utf8')), { OPENAI_API_KEY: key });
  assert.equal(statSync(auth).mode & 0o777, 0o600);
  assert.equal(s.ready(ID, 'codex'), true);
  const state = s.state(ID).codex;
  assert.equal(state.status, 'ok');
  assert.equal(state.how, 'token');
  assert.equal(state.who, 'an API key (…1234)');
  assert.match(String(state.error), /Codex CLI \(codex\) isn't installed/);

  await s.signOut(ID, 'codex');
  assert.equal(existsSync(auth), false);
  assert.equal(s.ready(ID, 'codex'), false);
  assert.equal(s.state(ID).codex.status, 'none');
  s.shutdown();
});

test('with the Codex CLI: the device flow hands back its code, a key goes in on stdin, and status says who', async (t) => {
  const root = dir(t);
  const argsLog = path.join(root, 'args.log');
  // A stand-in for `codex login`, writing auth.json where CODEX_HOME says, as the real one does.
  const codex = path.join(root, 'codex');
  writeFileSync(
    codex,
    `#!/bin/sh
echo "$@" >> "${argsLog}"
[ -n "$OPENAI_API_KEY" ] && { echo "office key leaked" >&2; exit 3; }
case "$1 $2" in
  "login --device-auth")
    printf 'Follow these steps to sign in with ChatGPT using device code authorization:\\n\\n1. Open this link in your browser\\n   https://auth.openai.com/codex/device\\n\\n2. Enter this one-time code (expires in 15 minutes)\\n   QWER-TY12\\n'
    sleep 1
    echo '{"OPENAI_API_KEY":null,"tokens":{"id_token":"x.eyJlbWFpbCI6ImFkYUBleGFtcGxlLmNvbSJ9.y"}}' > "$CODEX_HOME/auth.json"
    exit 0 ;;
  "login --with-api-key")
    read key
    printf '{"OPENAI_API_KEY":"%s"}' "$key" > "$CODEX_HOME/auth.json"
    exit 0 ;;
  "login status")
    if [ -f "$CODEX_HOME/auth.json" ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi
    echo "Not logged in" >&2; exit 1 ;;
esac
exit 2
`,
    { mode: 0o755 },
  );
  const changed: string[] = [];
  const s = signIns(root, codex, changed);

  await s.look(ID, true);
  assert.equal(s.state(ID).codex.status, 'none');
  assert.equal(s.state(ID).codex.error, undefined);

  assert.equal(s.start(ID, 'codex'), undefined);
  await waitFor(() => !!s.state(ID).codex.pending?.code);
  assert.deepEqual(s.state(ID).codex.pending, { url: 'https://auth.openai.com/codex/device', code: 'QWER-TY12' });
  await waitFor(() => s.state(ID).codex.status === 'ok');
  assert.equal(s.state(ID).codex.who, 'ada@example.com');
  assert.equal(s.state(ID).codex.how, 'login');
  assert.equal(s.ready(ID, 'codex'), true);
  assert.ok(changed.includes(ID));

  const key = 'sk-proj-zyxwvutsrqponmlkjihgfedcba9876';
  assert.equal(await s.token(ID, 'codex', key), undefined);
  assert.equal(s.state(ID).codex.who, 'an API key (…9876)');
  // Never on its command line.
  assert.equal(readFileSync(argsLog, 'utf8').includes(key), false);
  s.shutdown();
});

test("hiring a Codex worker for an account that hasn't signed in is refused the way Claude's is", (t) => {
  const root = dir(t);
  const data = path.join(root, '.agent-office');
  mkdirSync(data, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const s = signIns(root);
  const workers = new WorkerManager(root, data, 'claude', [], { url: 'http://127.0.0.1:1', token: '' }, { update() {}, remove() {}, data() {}, screen() {}, toast() {} }, new Ledger(data, { pauseHiring: false }, () => {}, () => {}), undefined, undefined, s);
  t.after(() => workers.shutdown());

  assert.equal(PROVIDERS.codex.signIn, 'codex');
  assert.equal(workers.spawn('desk-1', 'Ann', undefined, false, 'agent', 'codex', undefined, undefined, undefined, ID), s.why('codex'));
  assert.match(String(workers.spawn('desk-1', 'Ann', undefined, false, 'agent', 'claude', undefined, undefined, undefined, ID)), /^Sign in to Claude first/);

  // What the office checks before it gets that far asks for the same sign-in.
  const g = gates({ signins: s } as never);
  assert.equal(g.claudeFor('codex'), 'codex');
  assert.equal(g.claudeFor('claude'), 'claude');
  assert.equal(g.claudeFor('grok'), undefined);
});

test('the sign-ins messages carry the codex kind both ways', async () => {
  const calls: unknown[][] = [];
  const signins = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => (calls.push([name, ...args]), name === 'token' || name === 'signOut' ? Promise.resolve(undefined) : undefined) });
  const ctx = { signins, warn() {}, sendTo() {} } as never;
  const c = { accountId: ID } as never;
  signinsHandlers['signins.start'](ctx, c, { t: 'signins.start', which: 'codex' });
  signinsHandlers['signins.token'](ctx, c, { t: 'signins.token', which: 'codex', token: 'sk-x' });
  signinsHandlers['signins.office'](ctx, c, { t: 'signins.office', which: 'codex' });
  signinsHandlers['signins.signout'](ctx, c, { t: 'signins.signout', which: 'codex' });
  signinsHandlers['signins.cancel'](ctx, c, { t: 'signins.cancel', which: 'codex' });
  // Anything else still means Claude, as before.
  signinsHandlers['signins.start'](ctx, c, { t: 'signins.start', which: 'nope' as never });
  assert.deepEqual(calls, [
    ['start', ID, 'codex'],
    ['token', ID, 'codex', 'sk-x'],
    ['useOffice', ID, 'codex'],
    ['signOut', ID, 'codex'],
    ['cancel', ID, 'codex'],
    ['start', ID, 'claude'],
  ]);

  const state: SignInsState = {
    claude: { status: 'ok', how: 'login', who: 'a@b.c' },
    github: { status: 'none', how: 'login' },
    codex: { status: 'busy', how: 'login', pending: { url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH' } },
    office: false,
  };
  assert.deepEqual(JSON.parse(JSON.stringify({ t: 'signins', state })), { t: 'signins', state });
});

test("whose plan a Codex worker counts against: its hirer's own only once they have a sign-in of their own", async (t) => {
  const s = signIns(dir(t));
  // No Codex sign-in of their own: a worker of theirs still running was hired on the office's, before each person had one.
  assert.equal(s.codex.ownPlan(ID), false);
  assert.equal(s.codex.ownPlan(ADMIN), false);
  assert.equal(await s.token(ID, 'codex', 'sk-proj-abcdefghijklmnopqrstuvwxyz1234'), undefined);
  assert.equal(s.codex.ownPlan(ID), true);
  // An admin who chose the office's is on the office's, sign-in of their own or not.
  assert.equal(await s.token(ADMIN, 'codex', 'sk-proj-abcdefghijklmnopqrstuvwxyz5678'), undefined);
  assert.equal(s.codex.ownPlan(ADMIN), true);
  assert.equal(s.useOffice(ADMIN, 'codex'), undefined);
  assert.equal(s.codex.ownPlan(ADMIN), false);
  // Signing out of one's own is remembered: workers hired before then were on it, and can't go on.
  assert.equal(s.codex.signedOutAt(ID), undefined);
  const before = Date.now();
  await s.signOut(ID, 'codex');
  assert.equal(s.codex.ownPlan(ID), false);
  assert.ok((s.codex.signedOutAt(ID) ?? 0) >= before);
  // Never signed in, on the office's, or signed in again: nothing to say.
  await s.signOut(ADMIN, 'codex');
  assert.equal(s.codex.signedOutAt(ADMIN), undefined, 'the office\'s sign-in was what they were on');
  assert.equal(await s.token(ID, 'codex', 'sk-proj-abcdefghijklmnopqrstuvwxyz1234'), undefined);
  assert.equal(s.codex.signedOutAt(ID), undefined);
});
