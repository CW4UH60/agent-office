import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Secrets } from '../src/server/secrets.js';

const KEY = 'ab'.repeat(32);
const scene = { agents: [], floors: [], workers: [] };

test('one GitLab identity per host is picked for board actions, and only that one', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'secrets-boards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The stand-in GitLab says the token is whoever is next.
  let next = 'claude.office';
  const s = new Secrets(dir, KEY, async () => ({ username: next, name: next, email: `${next}@example.com` }));
  const claude = (await s.save('Chris', { kind: 'gitlab', host: 'gitlab.test', value: 'glpat-claude-0000000000001', rules: [{ agent: 'claude' }] })) as { id: string };
  next = 'wcpurser';
  const mine = (await s.save('Chris', { kind: 'gitlab', host: 'gitlab.test', value: 'glpat-chris-00000000000002', rules: [] })) as { id: string };
  assert.equal(s.boardsToken('gitlab.test'), undefined, 'none until an admin picks one');

  assert.deepEqual(await s.save('Chris', { id: mine.id, kind: 'gitlab', rules: [], boards: true }), { id: mine.id });
  assert.deepEqual(s.boardsToken('gitlab.test'), { host: 'gitlab.test', username: 'wcpurser', token: 'glpat-chris-00000000000002' });
  assert.equal(s.boardsToken('other.test'), undefined);
  const picked = () => s.state(scene).secrets.filter((x) => x.boards).map((x) => x.gitlab?.username);
  assert.deepEqual(picked(), ['wcpurser']);

  // Ticking another for the same GitLab moves it there.
  await s.save('Chris', { id: claude.id, kind: 'gitlab', rules: [{ agent: 'claude' }], boards: true });
  assert.equal(s.boardsToken('gitlab.test')?.username, 'claude.office');
  assert.deepEqual(picked(), ['claude.office']);

  // Unticked, nobody's picked; a Variable can't be picked at all.
  await s.save('Chris', { id: claude.id, kind: 'gitlab', rules: [{ agent: 'claude' }], boards: false });
  assert.equal(s.boardsToken('gitlab.test'), undefined);
  const v = (await s.save('Chris', { kind: 'env', name: 'DEPLOY_TOKEN', value: 'x', rules: [], boards: true })) as { id: string };
  assert.equal(s.state(scene).secrets.find((x) => x.id === v.id)?.boards, undefined);

  // It stays picked across a restart.
  await s.save('Chris', { id: mine.id, kind: 'gitlab', rules: [], boards: true });
  assert.equal(new Secrets(dir, KEY).boardsToken('gitlab.test')?.username, 'wcpurser');
});
