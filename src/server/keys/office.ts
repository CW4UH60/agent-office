// The key vault in the office: who the workers are, which of them is a key manager, and telling the
// admins who are in what the keys are now.
import type { KeyTargets } from '../../shared/protocol.js';
import { KEY_OFFICE_ACCOUNT } from '../../shared/protocol.js';
import type { Client } from '../office/client.js';
import type { Ctx } from '../office/context.js';
import type { SecretScene, Secrets } from '../secrets.js';
import { isKeyManager } from '../key-manager.js';
import { KeyVault } from './vault.js';

const SWEEP_MS = 15_000;

export function officeKeys(ctx: Ctx, secrets: Secrets, scene: () => SecretScene): KeyVault {
  let telling = false;
  return new KeyVault({
    dataDir: ctx.cfg.dataDir,
    sealer: secrets.sealerFor('keys'),
    worker: (id) => scene().workers.find((w) => w.id === id),
    isManager: (id) => isKeyManager(ctx, id),
    accountExists: (id) => (ctx.accounts.unreadableFile ? undefined : !!ctx.accounts.get(id)),
    hide: (name, value) => secrets.hideAlso(name, value),
    mask: (text) => secrets.mask(text),
    // One message for everything that changes in one go.
    changed: () => {
      if (telling) return;
      telling = true;
      setImmediate(() => {
        telling = false;
        for (const c of ctx.clients.values()) if (!c.out && ctx.meOf(c.accountId).admin) sendKeys(ctx, c);
      });
    },
  });
}

function targets(ctx: Ctx): KeyTargets {
  const { agents, floors, workers } = ctx.secretScene();
  return {
    agents,
    floors,
    workers: workers.map(({ id, name, floor, agent }) => ({ id, name, floor, agent })),
    accounts: [{ id: KEY_OFFICE_ACCOUNT, name: 'The office’s own workers' }, ...ctx.accounts.state(new Set()).accounts.map((a) => ({ id: a.id, name: a.name }))],
  };
}

/** Sends an admin what the keys are now. The caller has checked that it's one. */
export function sendKeys(ctx: Ctx, c: Client): void {
  ctx.sendTo(c, { t: 'keys', state: ctx.keys.state(targets(ctx)) });
}

/** Looks for keys to revoke, now and every few seconds, once every floor is open and its workers are known. */
export function startKeySweeper(ctx: Ctx): () => void {
  void ctx.keys.sweep();
  const timer = setInterval(() => void ctx.keys.sweep(), SWEEP_MS);
  return () => clearInterval(timer);
}
