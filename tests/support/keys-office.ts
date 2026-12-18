// An office with a key vault for the tests: the real vault and hook server, a Cloudflare that only
// exists here, and stand-ins for the floors and the workers on them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Fetch } from '../../src/server/cf-api.js';
import { startHookServer } from '../../src/server/hooks/server.js';
import { isKeyManager } from '../../src/server/key-manager.js';
import { KeyVault } from '../../src/server/keys/vault.js';
import type { Ctx } from '../../src/server/office/context.js';
import { Secrets } from '../../src/server/secrets.js';
import type { KeyApproval, WorkerInfo, WorkerStatus } from '../../src/shared/protocol.js';

export const CF_ACCOUNT = 'a'.repeat(32);
export const ROOT = 'root-token-that-makes-tokens-0001';
export const DNS = 'd'.repeat(32);
export const WORKERS = 'e'.repeat(32);

type Seat = { floor: string; name: string; role?: string; owner?: string; status?: WorkerStatus; chain?: string[]; byPerson?: false };

export async function keysOffice(t: { after(fn: () => unknown): void }) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'office-keys-'));
  const cloudflare = { made: [] as { id: string; value: string; body: { expires_on: string } }[], deleted: [] as string[] };
  const fetchCf: Fetch = async (url, init) => {
    const answer = (result: unknown) => ({ status: 200, ok: true, json: async () => ({ success: true, result }) });
    if (url.endsWith('/tokens/verify')) return answer({ status: 'active' });
    if (url.endsWith('/tokens/permission_groups')) {
      return answer([{ id: DNS, name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] }, { id: WORKERS, name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'] }]);
    }
    if (init.method === 'GET') return answer([]);
    if (init.method === 'DELETE') {
      cloudflare.deleted.push(url.split('/').at(-1)!);
      return answer({});
    }
    const n = cloudflare.made.length + 1;
    const made = { id: `tok${n}`, value: `minted-value-number-${n}-abcdef`, body: JSON.parse(init.body!) };
    cloudflare.made.push(made);
    return answer({ id: made.id, value: made.value });
  };

  const seats = new Map<string, { floor: string; owner?: string; info: WorkerInfo }>();
  const prompts: { worker: string; text: string; by?: string }[] = [];
  const floorOf = (id: string) => ({
    id,
    workers: {
      list: () => [...seats.values()].filter((s) => s.floor === id).map((s) => s.info),
      get: (w: string) => (seats.get(w)?.floor === id ? seats.get(w)!.info : undefined),
      ownerOf: (w: string) => seats.get(w)?.owner,
      authenticate: (w: string, token: string) => (seats.get(w)?.floor === id && token === `tok-${w}` ? seats.get(w)!.info : undefined),
      prompt: (worker: string, text: string, by?: string) => void prompts.push({ worker, text, by }),
    },
  });
  const floors = new Map([['app', floorOf('app')], ['@operations', floorOf('@operations')]]);
  const secrets = new Secrets(dataDir);
  const accounts = { get: (id: string) => (id === 'ada' ? { id, role: 'admin' } : id === 'bob' ? { id, role: 'member' } : undefined) };
  const ctx = {
    cfg: { dataDir },
    floors,
    workerFloor: (id: string) => [...floors.values()].find((f) => f.workers.get(id)),
    accounts,
    handoffs: { trusts: () => false },
  } as unknown as Ctx;
  const keys = new KeyVault({
    dataDir,
    sealer: secrets.sealerFor('keys'),
    worker: (id) => {
      const s = seats.get(id);
      return s && { id, name: s.info.name, floor: s.floor, agent: s.info.provider ?? 'claude', owner: s.owner };
    },
    isManager: (id) => isKeyManager(ctx, id),
    accountExists: (id) => !!accounts.get(id),
    fetch: fetchCf,
  });
  ctx.keys = keys;

  const { hookServer, hookPort } = await startHookServer(ctx);
  t.after(() => {
    hookServer.close();
    hookServer.closeAllConnections();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${hookPort}`;

  const seat = (id: string, s: Seat) => {
    const info = { id, kind: 'agent', provider: 'claude', deskId: 'desk-1', name: s.name, status: s.status ?? 'idle', ...(s.role ? { role: s.role } : {}), ...(s.chain ? { chain: s.chain } : {}), ...(s.byPerson === false || s.chain ? {} : { byPerson: true }) } as unknown as WorkerInfo;
    seats.set(id, { floor: s.floor, owner: s.owner, info });
    return info;
  };
  /** A policy for one worker on a Cloudflare credential called Production: DNS alone, for at most two hours. */
  const policy = async (worker: string, approval: KeyApproval) => {
    const had = keys.state({ accounts: [], agents: [], floors: [], workers: [] }).credentials[0]?.id;
    const c = had ? { id: had } : await keys.saveCredential('Ada', { label: 'Production', provider: 'cloudflare', account: CF_ACCOUNT, value: ROOT });
    if (typeof c === 'string') throw new Error(c);
    const p = await keys.savePolicy('Ada', { credentialId: c.id, who: [{ worker }], scopes: [DNS], maxMs: 2 * 3_600_000, approval });
    if (typeof p === 'string') throw new Error(p);
    return p.id;
  };
  const call = async (worker: string, method: 'GET' | 'POST', action: string, body?: unknown, token = `tok-${worker}`) => {
    const at = new URL(`${url}/office/keys${action}`);
    at.searchParams.set('worker', worker);
    const res = await fetch(at, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
  const env = (worker: string) => ({ AGENT_OFFICE_HOOK_URL: url, AGENT_OFFICE_WORKER_ID: worker, AGENT_OFFICE_HOOK_TOKEN: `tok-${worker}` });
  return { ctx, keys, dataDir, cloudflare, prompts, seat, unseat: (id: string) => seats.delete(id), policy, call, env };
}

/** A request the policy above covers. */
export const ASK = { credential: 'production', scopes: ['DNS Write'], durationMs: 3_600_000, reason: 'Point the new site at its host' };
