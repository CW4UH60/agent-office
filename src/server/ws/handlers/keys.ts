// ☰ → Keys: root credentials, who may have keys made with them, and the keys there are (see
// keys/vault.ts). Admins only: an admin account, or the shared password. A root credential's value
// comes in with 'keys.credential.save' and never goes back out.
import type { KeysClientMsg } from '../../../shared/protocol.js';
import { sendKeys } from '../../keys/office.js';
import { KeyError } from '../../keys/types.js';
import type { Client } from '../../office/client.js';
import type { Ctx } from '../../office/context.js';
import { str } from '../../office/input.js';
import type { HandlerMap } from './types.js';

const admin = (ctx: Ctx, c: Client): boolean => {
  if (ctx.meOf(c.accountId).admin) return true;
  ctx.warn(c, 'Only admins can manage keys');
  return false;
};

/** Waits for what an admin asked for, and tells them why when it didn't happen. */
const tell = (ctx: Ctx, c: Client, doing: Promise<unknown>) =>
  void doing.then(
    (r) => ctx.warn(c, r instanceof KeyError ? r.message : typeof r === 'string' ? r : undefined),
    (err: Error) => {
      console.error(`agent-office: a change to the keys failed: ${err.message}`);
      ctx.warn(c, 'That didn’t work: the office’s log says why');
    },
  );

const save = (ctx: Ctx, c: Client, what: 'credential' | 'policy', saving: Promise<{ id: string } | string>) =>
  void saving.then(
    (r) => ctx.sendTo(c, typeof r === 'string' ? { t: 'keys.saved', what, error: r } : { t: 'keys.saved', what, id: r.id }),
    (err: Error) => {
      console.error(`agent-office: saving a key ${what} failed: ${err.message}`);
      ctx.sendTo(c, { t: 'keys.saved', what, error: 'That didn’t work: the office’s log says why' });
    },
  );

export const keysHandlers = {
  'keys.get'(ctx, c) {
    if (admin(ctx, c)) sendKeys(ctx, c);
  },
  'keys.credential.save'(ctx, c, msg) {
    if (admin(ctx, c)) save(ctx, c, 'credential', ctx.keys.saveCredential(c.peer.name, msg.draft));
  },
  'keys.credential.confirm'(ctx, c, msg) {
    if (admin(ctx, c)) tell(ctx, c, ctx.keys.confirmCredential(c.peer.name, str(msg.id, 32)));
  },
  'keys.credential.delete'(ctx, c, msg) {
    if (admin(ctx, c)) tell(ctx, c, ctx.keys.deleteCredential(c.peer.name, str(msg.id, 32)));
  },
  'keys.scopes'(ctx, c, msg) {
    if (!admin(ctx, c)) return;
    const credentialId = str(msg.credentialId, 32);
    void ctx.keys.scopesOf(credentialId).then((r) => ctx.sendTo(c, { t: 'keys.scopes', credentialId, ...(typeof r === 'string' ? { error: r } : { scopes: r }) }));
  },
  'keys.policy.save'(ctx, c, msg) {
    if (admin(ctx, c)) save(ctx, c, 'policy', ctx.keys.savePolicy(c.peer.name, msg.draft));
  },
  'keys.policy.delete'(ctx, c, msg) {
    if (admin(ctx, c)) tell(ctx, c, ctx.keys.deletePolicy(c.peer.name, str(msg.id, 32)));
  },
  'keys.approve'(ctx, c, msg) {
    if (admin(ctx, c)) tell(ctx, c, ctx.keys.approve({ kind: 'admin', name: c.peer.name }, str(msg.id, 32)));
  },
  'keys.deny'(ctx, c, msg) {
    if (admin(ctx, c)) ctx.warn(c, ctx.keys.deny({ kind: 'admin', name: c.peer.name }, str(msg.id, 32), str(msg.why, 1000))?.message);
  },
  'keys.revoke'(ctx, c, msg) {
    if (admin(ctx, c)) tell(ctx, c, ctx.keys.revoke({ kind: 'admin', name: c.peer.name }, str(msg.id, 32)));
  },
} satisfies HandlerMap<KeysClientMsg>;
