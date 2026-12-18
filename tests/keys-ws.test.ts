// ☰ → Keys over the WebSocket (server/ws/handlers/keys.ts): admins only, and no value comes back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ClientMsg, ServerMsg } from '../src/shared/protocol.js';
import { officeKeys } from '../src/server/keys/office.js';
import { Secrets } from '../src/server/secrets.js';
import { dispatch } from '../src/server/ws/dispatch.js';
import type { Client } from '../src/server/office/client.js';
import type { Ctx } from '../src/server/office/context.js';

const VALUE = 'a-static-value-nobody-should-see';

test('only admins see or change the keys, and a value never comes back', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-keys-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent: { to: string; msg: ServerMsg }[] = [];
  const person = (name: string, accountId: string) => ({ id: name, accountId, peer: { name } }) as unknown as Client;
  const ada = person('Ada', 'ada');
  const bob = person('Bob', 'bob');
  const secrets = new Secrets(dir);
  const ctx = {
    cfg: { dataDir: dir },
    clients: new Map([['Ada', ada], ['Bob', bob]]),
    accounts: { get: (id: string) => ({ id, role: id === 'ada' ? 'admin' : 'member' }), state: () => ({ accounts: [{ id: 'ada', name: 'Ada' }] }) },
    meOf: (id: string) => ({ admin: id === 'ada' }),
    secretScene: () => ({ agents: [], floors: [], workers: [{ id: 'w', name: 'Pixel', floor: 'f', agent: 'claude', running: true, owner: 'bob' }] }),
    sendTo: (c: Client, msg: ServerMsg) => void sent.push({ to: c.peer.name, msg }),
    warn: (c: Client, text?: string) => text && sent.push({ to: c.peer.name, msg: { t: 'toast', text, level: 'warn' } }),
  } as unknown as Ctx;
  ctx.keys = officeKeys(ctx, secrets, () => ctx.secretScene());
  const settle = () => new Promise((r) => setTimeout(r, 20));

  const draft = { label: 'Mail', provider: 'static' as const, account: 'shop', value: VALUE };
  const all: ClientMsg[] = [
    { t: 'keys.get' }, { t: 'keys.credential.save', draft }, { t: 'keys.credential.confirm', id: 'x' }, { t: 'keys.credential.delete', id: 'x' }, { t: 'keys.scopes', credentialId: 'x' },
    { t: 'keys.policy.save', draft: { credentialId: 'x', who: [], scopes: [], maxMs: 1, approval: 'auto' } }, { t: 'keys.policy.delete', id: 'x' }, { t: 'keys.approve', id: 'x' }, { t: 'keys.deny', id: 'x' }, { t: 'keys.revoke', id: 'x' },
  ];
  for (const msg of all) dispatch(ctx, bob, msg);
  await settle();
  assert.equal(sent.length, all.length);
  for (const s of sent) assert.deepEqual([s.to, s.msg.t === 'toast' && s.msg.text], ['Bob', 'Only admins can manage keys']);

  sent.length = 0;
  dispatch(ctx, ada, { t: 'keys.credential.save', draft });
  await settle();
  assert.ok(sent.every((s) => s.to === 'Ada'), 'a member hears nothing of it');
  const state = sent.flatMap((s) => (s.msg.t === 'keys' ? [s.msg.state] : [])).pop()!;
  assert.equal(state.credentials[0].label, 'Mail');
  assert.equal(state.credentials[0].last4, '-see');
  assert.deepEqual(state.targets.workers, [{ id: 'w', name: 'Pixel', floor: 'f', agent: 'claude' }]);
  assert.ok(sent.some((s) => s.msg.t === 'keys.saved' && s.msg.id === state.credentials[0].id));
  for (const msg of all.slice(2)) dispatch(ctx, ada, msg);
  // Whatever a page sends, it's answered or dropped, never thrown.
  for (const t of ['keys.credential.save', 'keys.policy.save']) for (const bad of [undefined, null, 1, { id: 5 }, { who: 'x' }]) dispatch(ctx, ada, { t, draft: bad } as never);
  await settle();
  assert.ok(!JSON.stringify(sent).includes(VALUE));
  assert.ok(!JSON.stringify(sent).includes('"enc"'));
});
