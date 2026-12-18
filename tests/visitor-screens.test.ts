// Visitors' screens on the office's current script (server/visitor-screens.ts), and who a `visit`
// pipeline says the visitor belongs to (.gitlab-ci.yml).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isStale, noteScreen, refreshVisitorScreens, scriptVersion, screenVersion } from '../src/server/visitor-screens.js';

const root = path.join(import.meta.dirname, '..');

test("a screen is started again when the office's script changed since it started, or nobody noted what it started on", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-screens-'));
  try {
    const script = path.join(dir, 'visitor-screen.js');
    writeFileSync(script, 'old');
    const old = scriptVersion(script);
    assert.match(old ?? '', /^[0-9a-f]{16}$/);
    assert.equal(scriptVersion(script), old, 'the same script is the same version');
    assert.equal(scriptVersion(path.join(dir, 'gone.js')), undefined);

    const dataDir = path.join(dir, 'data');
    mkdirSync(path.join(dataDir, 'visitors'), { recursive: true });
    assert.equal(screenVersion(dataDir, 'v1'), undefined, 'started by an office that noted nothing');
    noteScreen(dataDir, 'v1', old);
    assert.equal(screenVersion(dataDir, 'v1'), old);
    noteScreen(dataDir, 'v2', undefined);
    assert.equal(screenVersion(dataDir, 'v2'), undefined, 'nothing noted when the script could not be read');

    writeFileSync(script, 'new');
    const now = scriptVersion(script);
    assert.notEqual(now, old);
    assert.deepEqual([isStale(old, old), isStale(old, now), isStale(undefined, now), isStale(old, undefined)], [false, true, true, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starting up, the office restarts only visitors' running screens that are on an older script", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-screens-'));
  try {
    const script = path.join(dir, 'visitor-screen.js');
    writeFileSync(script, 'new');
    const dataDir = path.join(dir, '.agent-office');
    mkdirSync(path.join(dataDir, 'visitors'), { recursive: true });
    noteScreen(dataDir, 'current', scriptVersion(script));
    noteScreen(dataDir, 'older', 'a-version-gone-by');
    const workers = [
      { id: 'current', provider: 'visitor', status: 'working' },
      { id: 'older', provider: 'visitor', status: 'needs_input' },
      { id: 'unnoted', provider: 'visitor', status: 'idle' },
      { id: 'asleep', provider: 'visitor', status: 'exited' },
      { id: 'agent', provider: 'claude', status: 'working' },
    ];
    const restarted: string[] = [];
    const floor = { def: { dir }, workers: { list: () => workers, restart: (id: string) => void restarted.push(id) } };
    const ctx = { floors: new Map([['f', floor]]) };
    assert.deepEqual(refreshVisitorScreens(ctx as never, script), ['older', 'unnoted']);
    assert.deepEqual(restarted, ['older', 'unnoted']);
    // Mid-deploy, with the script not there to read: nothing is restarted onto it.
    assert.deepEqual(refreshVisitorScreens(ctx as never, path.join(dir, 'gone.js')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** What the `visit` job sends the office, from the job's own script in .gitlab-ci.yml. */
function visitBody(env: Record<string, string>): Record<string, unknown> {
  const ci = readFileSync(path.join(root, '.gitlab-ci.yml'), 'utf8');
  const script = /\nvisit:[\s\S]*?node -e '([\s\S]*?)'\s*\|\s*sudo -n \/usr\/local\/sbin\/agent-office-dispatch visit/.exec(ci)?.[1];
  assert.ok(script, "the visit job's script");
  const r = spawnSync(process.execPath, ['-e', script], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

test("a visit pipeline sends VISIT_OWNER, or else its GitLab user's own VISIT_OWNER_<login> variable", () => {
  const base = { VISIT_ACTION: 'update', VISIT_KEY: 'chat-1', VISIT_STATUS: 'working' };
  // Every character of the login outside A-Z, a-z, 0-9 and _ becomes _.
  assert.deepEqual(visitBody({ ...base, GITLAB_USER_LOGIN: 'claude.planner', VISIT_OWNER_claude_planner: 'vc_planner' }), { action: 'update', key: 'chat-1', status: 'working', owner: 'vc_planner' });
  assert.equal(visitBody({ ...base, GITLAB_USER_LOGIN: 'a-b.c@d+e', VISIT_OWNER_a_b_c_d_e: 'vc_abcde' }).owner, 'vc_abcde');
  // One given outright wins; one meant for another login, or none at all, sends none.
  assert.equal(visitBody({ ...base, GITLAB_USER_LOGIN: 'claude.planner', VISIT_OWNER: 'vc_given', VISIT_OWNER_claude_planner: 'vc_planner' }).owner, 'vc_given');
  assert.equal('owner' in visitBody({ ...base, GITLAB_USER_LOGIN: 'wcpurser', VISIT_OWNER_claude_planner: 'vc_planner' }), false);
  assert.equal('owner' in visitBody({ ...base }), false);
  assert.equal(visitBody({ ...base, VISIT_JSON: JSON.stringify({ owner: 'vc_json' }) }).owner, 'vc_json');
});
