// Machine keys: Cloudflare Access service tokens the office makes for people's own agents (see
// docs/access.md). An agent that can't open a browser (a build server, a scheduled job, a cloud
// agent) sends a key's client id and secret on each request; Access lets it through on the office's
// Service Auth policy, and the office checks it in as the person who made the key (the client id →
// account link in access-login.ts).
//
// An admin gives the office a Cloudflare API token and the account's id once (☰ → 🔑 Accounts →
// Cloudflare API). The token is sealed with the office's secrets key and never goes back to a browser.
// Then each person makes, lists and revokes their own keys in ☰ → 🤝 Sharing.
//
// The office only ever touches what it made itself, by id: the tokens it created, and one
// app-scoped policy ("Agent Office: machine agents") on the office's Access application, whose
// include list it keeps equal to the live keys. Cloudflare won't take a policy that includes nobody,
// so when the last key goes the policy goes too. Every change to Cloudflare is made one at a time,
// and a change that fails half-way is undone, so nothing is recorded that Cloudflare doesn't have.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ACCOUNT_ID_RE, CfApi, CfError, gone, type Fetch } from './cf-api.js';
import type { Sealed } from './secrets-seal.js';

export const POLICY_NAME = 'Agent Office: machine agents';
/** How many live keys one person may have. */
export const MAX_KEYS = 5;
/** How long a key lasts, in Cloudflare's duration format (hours: it has no days). */
export const DURATIONS = { '30d': { days: 30, cf: '720h' }, '90d': { days: 90, cf: '2160h' }, '1y': { days: 365, cf: '8760h' } } as const;
export type KeyDuration = keyof typeof DURATIONS;

const DAY = 86_400_000;
/** Making keys, per person: one every this often… */
const MAKE_GAP_MS = 10_000;
/** …and no more than this many an hour. */
const MAKES_PER_HOUR = 6;
const SWEEP_GAP_MS = 60_000;

/** Seals and opens values with the office's secrets key (Secrets.sealText / unsealText). */
export interface Sealer {
  seal(text: string): Sealed;
  unseal(enc: Sealed): string | undefined;
}

interface CfSaved {
  accountId: string;
  token: Sealed;
  /** The token's last four characters, to recognise it by. */
  hint: string;
  app: { id: string; name: string; domain?: string };
  checkedAt: number;
  by: string;
}

/** A key the office made. `accountId` is the office account it acts for. */
export interface MachineKey {
  tokenId: string;
  clientId: string;
  accountId: string;
  /** The Cloudflare account it lives in. */
  cfAccountId: string;
  label: string;
  /** Its name in Cloudflare. */
  name: string;
  createdAt: number;
  expiresAt: number;
  /** It ran out, and its client id no longer acts for anyone. */
  unlinked?: boolean;
}

interface Saved {
  v: 1;
  cf?: CfSaved;
  /** The office's own policy: its id, the application it's on, and the tokens it includes now. */
  policy?: { id: string; appId: string; precedence?: number; tokens: string[] };
  keys: MachineKey[];
}

/** What admins see of the Cloudflare settings: never the token itself. */
export interface CloudflareView {
  set: boolean;
  accountId?: string;
  tokenHint?: string;
  app?: { name: string; domain?: string };
  checkedAt?: number;
  by?: string;
  /** Live keys, everyone's. */
  keys: number;
  policy: boolean;
}

/** A key as its owner (or an admin) sees it: never the secret, which only the answer to make() has. */
export interface KeyView {
  tokenId: string;
  clientId: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  accountId: string;
  owner?: string;
}

export interface KeyViewer {
  accountId?: string;
  admin: boolean;
}

export interface MachineKeysOptions {
  dataDir: string;
  /** The office's Access application AUD tag (AGENT_OFFICE_ACCESS_AUD), when Access sign-in is on. */
  aud(): string | undefined;
  sealer: Sealer;
  /** Links a client id to the account it acts for at /api/visit, or unlinks it (AccessLogin.setServiceToken). */
  link(clientId: string, accountId: string | undefined): void;
  fetch?: Fetch;
  now?: () => number;
}

/** A label: one line, at most 40 characters. */
export function cleanLabel(raw: unknown): string {
  return typeof raw === 'string'
    ? raw
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40)
    : '';
}

const msg = (err: unknown) => (err instanceof CfError ? err.message : 'something went wrong');

export class MachineKeys {
  private file: string;
  private data: Saved = { v: 1, keys: [] };
  private now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private makes = new Map<string, number[]>();
  private sweptAt = 0;
  /** The file was there but couldn't be read: nothing is written over it. */
  private unreadable = false;

  constructor(private opts: MachineKeysOptions) {
    this.file = path.join(opts.dataDir, 'machine-keys.json');
    this.now = opts.now ?? Date.now;
    let text: string | undefined;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      // no keys yet
    }
    if (text !== undefined) {
      try {
        const raw = JSON.parse(text) as Partial<Saved>;
        this.data = {
          v: 1,
          cf: raw.cf && typeof raw.cf.accountId === 'string' && raw.cf.token ? raw.cf : undefined,
          policy: raw.policy && typeof raw.policy.id === 'string' ? { ...raw.policy, tokens: Array.isArray(raw.policy.tokens) ? raw.policy.tokens : [] } : undefined,
          keys: Array.isArray(raw.keys) ? raw.keys.filter((k) => k && typeof k.tokenId === 'string' && typeof k.clientId === 'string' && typeof k.accountId === 'string') : [],
        };
      } catch (err) {
        this.unreadable = true;
        console.error(`agent-office: ${this.file} couldn't be read, so no machine keys are made or revoked until it's fixed: ${(err as Error).message}`);
      }
    }
  }

  /** Changes to Cloudflare happen one at a time, so two people's keys never race over the policy. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private save(): boolean {
    if (this.unreadable) return false;
    // Written whole and renamed into place, so a crash never leaves half a file.
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
      return true;
    } catch (err) {
      console.error(`agent-office: couldn't save ${this.file}: ${(err as Error).message}`);
      return false;
    }
  }

  private expired(k: MachineKey) {
    return k.expiresAt <= this.now();
  }

  private live(except?: string): MachineKey[] {
    return this.data.keys.filter((k) => !this.expired(k) && k.tokenId !== except);
  }

  /** The API, with the saved token opened; or why there's none. */
  private api(): CfApi | string {
    if (this.unreadable) return 'The office’s machine-keys file can’t be read: an admin has to fix it first';
    const cf = this.data.cf;
    if (!cf) return 'The office isn’t connected to Cloudflare yet: an admin sets it up in ☰ → 🔑 Accounts → Cloudflare API';
    const token = this.opts.sealer.unseal(cf.token);
    if (!token) return 'The saved Cloudflare API token can’t be opened (the office’s secrets key changed): an admin enters it again';
    return new CfApi(cf.accountId, token, this.opts.fetch);
  }

  view(): CloudflareView {
    const cf = this.data.cf;
    const keys = this.live().length;
    if (!cf) return { set: false, keys, policy: !!this.data.policy };
    return { set: true, accountId: cf.accountId, tokenHint: cf.hint, app: { name: cf.app.name, domain: cf.app.domain }, checkedAt: cf.checkedAt, by: cf.by, keys, policy: !!this.data.policy };
  }

  /**
   * Saves the account id and API token (or, with no token, checks the saved one again): the token has
   * to work, and the account has to hold the Access application with the office's AUD tag.
   */
  configure(by: string, accountIdRaw: unknown, tokenRaw: unknown): Promise<CloudflareView | string> {
    return this.serial(async () => {
      if (this.unreadable) return 'The office’s machine-keys file can’t be read: an admin has to fix it first';
      const accountId = typeof accountIdRaw === 'string' ? accountIdRaw.trim().toLowerCase() : '';
      if (!ACCOUNT_ID_RE.test(accountId)) return 'The account ID is 32 letters and digits (Cloudflare dashboard → the account → Overview, or the URL)';
      const given = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
      if (given && !/^[\w.-]{20,256}$/.test(given)) return 'That doesn’t look like a Cloudflare API token';
      const token = given || (this.data.cf && this.opts.sealer.unseal(this.data.cf.token));
      if (!token) return 'Paste the API token';
      const aud = this.opts.aud();
      if (!aud) return 'Cloudflare Access sign-in is off here (AGENT_OFFICE_ACCESS_AUD isn’t set), so there’s no application to connect to';
      if (this.data.cf && this.data.cf.accountId !== accountId && this.data.keys.length) return 'There are machine keys in the other Cloudflare account: revoke them all first';
      const api = new CfApi(accountId, token, this.opts.fetch);
      try {
        await api.verify();
      } catch (err) {
        return `The API token didn’t work: ${msg(err)}`;
      }
      let app;
      try {
        app = await api.appByAud(aud);
      } catch (err) {
        return `The token works, but it couldn’t list Access applications (it needs Access: Apps and Policies: Edit): ${msg(err)}`;
      }
      if (!app) return `The token works, but no Access application in that account has the office’s AUD tag (${aud.slice(0, 8)}…)`;
      this.data.cf = { accountId, token: this.opts.sealer.seal(token), hint: `…${token.slice(-4)}`, app: { id: app.id, name: app.name, domain: app.domain }, checkedAt: this.now(), by };
      if (!this.save()) return 'Couldn’t save the settings on the office’s disk';
      return this.view();
    });
  }

  /** Forgets the account id and token: only once no keys are left, which would otherwise be stranded. */
  forget(): Promise<string | undefined> {
    return this.serial(async () => {
      if (this.data.keys.length) return 'Revoke the machine keys first: the office needs the token to delete them';
      this.data.cf = undefined;
      this.data.policy = undefined;
      return this.save() ? undefined : 'Couldn’t save the settings on the office’s disk';
    });
  }

  /** The keys `viewer` may see: their own, or everyone's for an admin. */
  list(viewer: KeyViewer, nameOf: (accountId: string) => string | undefined = () => undefined): KeyView[] {
    return this.data.keys
      .filter((k) => viewer.admin || (viewer.accountId && k.accountId === viewer.accountId))
      .map((k) => ({ tokenId: k.tokenId, clientId: k.clientId, label: k.label, createdAt: k.createdAt, expiresAt: k.expiresAt, expired: this.expired(k), accountId: k.accountId, owner: nameOf(k.accountId) }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Counts one key made by `who`; false when they're making them too fast. */
  private allowMake(who: string): boolean {
    const now = this.now();
    const times = (this.makes.get(who) ?? []).filter((t) => now - t < 3_600_000);
    if (times.length >= MAKES_PER_HOUR || (times.length && now - times[times.length - 1] < MAKE_GAP_MS)) {
      this.makes.set(who, times);
      return false;
    }
    times.push(now);
    this.makes.set(who, times);
    return true;
  }

  /**
   * Makes a key for `owner`: the service token in Cloudflare, then the policy that lets it in, then
   * the record and the client id → account link. The secret is in the answer and nowhere else.
   */
  make(owner: { id: string; email?: string; name: string }, labelRaw: unknown, durationRaw: unknown): Promise<{ key: KeyView; clientSecret: string } | string> {
    const label = cleanLabel(labelRaw);
    if (!label) return Promise.resolve('Give the key a label, like “build server”');
    const duration = (typeof durationRaw === 'string' && Object.hasOwn(DURATIONS, durationRaw) ? durationRaw : '1y') as KeyDuration;
    return this.serial(async () => {
      const api = this.api();
      if (typeof api === 'string') return api;
      if (this.live().filter((k) => k.accountId === owner.id).length >= MAX_KEYS) return `You have ${MAX_KEYS} machine keys already: revoke one first`;
      if (!this.allowMake(owner.id)) return 'You’re making keys too fast: wait a little';
      const cf = this.data.cf!;
      const name = `agent-office: ${owner.email ?? owner.name} · ${label}`.slice(0, 120);
      let made;
      try {
        made = await api.createToken(name, DURATIONS[duration].cf);
      } catch (err) {
        return `Cloudflare didn’t make the key: ${msg(err)}`;
      }
      const t = made;
      const undo = async (why: string) => {
        try {
          await api.deleteToken(t.id);
        } catch (err) {
          if (!gone(err)) return `${why}, and the token “${name}” couldn’t be deleted again (${msg(err)}): delete it in Zero Trust → Access → Service credentials`;
        }
        return `${why}; the token was deleted again, so nothing changed`;
      };
      try {
        await this.syncPolicy(api, [...this.live().map((k) => k.tokenId), t.id]);
      } catch (err) {
        this.save();
        return undo(`Cloudflare wouldn’t let the key in on the office’s policy (${msg(err)})`);
      }
      const now = this.now();
      const cfExpiry = t.expires_at ? Date.parse(t.expires_at) : NaN;
      const key: MachineKey = { tokenId: t.id, clientId: t.client_id, accountId: owner.id, cfAccountId: cf.accountId, label, name, createdAt: now, expiresAt: Number.isFinite(cfExpiry) && cfExpiry > now ? cfExpiry : now + DURATIONS[duration].days * DAY };
      this.data.keys.push(key);
      if (!this.save()) {
        this.data.keys = this.data.keys.filter((k) => k !== key);
        await this.syncPolicy(api, this.live().map((k) => k.tokenId)).catch(() => undefined);
        return undo('Couldn’t save the key on the office’s disk');
      }
      this.opts.link(key.clientId, owner.id);
      console.log(`  made machine key “${label}” (${key.clientId}) for account ${owner.id}`);
      return { key: this.list({ admin: true }).find((k) => k.tokenId === key.tokenId)!, clientSecret: t.client_secret! };
    });
  }

  /** Revokes a key: out of the policy, then deleted in Cloudflare, then forgotten. If Cloudflare says no, nothing changes. */
  revoke(viewer: KeyViewer, tokenId: unknown): Promise<string | undefined> {
    return this.serial(() => this.revokeNow(viewer, tokenId));
  }

  private async revokeNow(viewer: KeyViewer, tokenId: unknown): Promise<string | undefined> {
    const key = this.data.keys.find((k) => k.tokenId === tokenId);
    // Someone else's key is as unknown as a missing one, to anyone but an admin.
    if (!key || (!viewer.admin && key.accountId !== viewer.accountId)) return 'There’s no such machine key';
    const api = this.api();
    if (typeof api === 'string') return api;
    const inPolicy = this.data.policy?.tokens.includes(key.tokenId) ?? false;
    if (inPolicy) {
      try {
        await this.syncPolicy(api, this.live(key.tokenId).map((k) => k.tokenId));
      } catch (err) {
        this.save();
        return `Cloudflare wouldn’t update the office’s policy (${msg(err)}), so the key still works`;
      }
    }
    try {
      await api.deleteToken(key.tokenId);
    } catch (err) {
      if (!gone(err)) {
        // Put it back in the policy, so what the office says matches what Cloudflare has.
        if (inPolicy && !this.expired(key)) await this.syncPolicy(api, this.live().map((k) => k.tokenId)).catch(() => undefined);
        this.save();
        return `Cloudflare wouldn’t delete the key (${msg(err)}), so it still works`;
      }
    }
    this.data.keys = this.data.keys.filter((k) => k !== key);
    this.save();
    this.opts.link(key.clientId, undefined);
    console.log(`  revoked machine key “${key.label}” (${key.clientId})`);
    return undefined;
  }

  /** An account was revoked: its keys stop acting for it at once, and are deleted in Cloudflare. */
  accountGone(accountId: string): Promise<string[]> {
    const theirs = this.data.keys.filter((k) => k.accountId === accountId);
    for (const k of theirs) this.opts.link(k.clientId, undefined);
    return this.serial(async () => {
      const errors: string[] = [];
      for (const k of theirs) {
        const err = await this.revokeNow({ admin: true }, k.tokenId);
        if (err && err !== 'There’s no such machine key') errors.push(`${k.label}: ${err}`);
      }
      if (errors.length) console.error(`agent-office: couldn't revoke every machine key of a revoked account (tried again later): ${errors.join('; ')}`);
      return errors;
    });
  }

  /**
   * Tidies up, now and then: keys of accounts that are gone are revoked (an account revoked from the
   * command line, with the office stopped), and keys that ran out stop acting for anyone and leave
   * the policy. Expired keys stay listed, as expired, until their owner removes them.
   */
  sweep(accountExists: (id: string) => boolean, force = false): Promise<void> {
    if (!force && this.now() - this.sweptAt < SWEEP_GAP_MS) return Promise.resolve();
    this.sweptAt = this.now();
    const orphans = [...new Set(this.data.keys.filter((k) => !accountExists(k.accountId)).map((k) => k.accountId))];
    return this.serial(async () => {
      let changed = false;
      for (const k of this.data.keys) {
        if (this.expired(k) && !k.unlinked) {
          this.opts.link(k.clientId, undefined);
          k.unlinked = true;
          changed = true;
        }
      }
      const p = this.data.policy;
      const live = new Set(this.live().map((k) => k.tokenId));
      if (p && p.tokens.some((id) => !live.has(id))) {
        const api = this.api();
        if (typeof api !== 'string') await this.syncPolicy(api, [...live]).catch((err) => console.error(`agent-office: couldn't take expired machine keys out of the Access policy: ${msg(err)}`));
        changed = true;
      }
      if (changed) this.save();
    }).then(async () => {
      for (const id of orphans) await this.accountGone(id);
    });
  }

  /**
   * Makes the office's policy include exactly `tokenIds`: made on first use (after every other policy
   * on the application), changed after that, and deleted when there's nobody left to let in.
   */
  private async syncPolicy(api: CfApi, tokenIds: string[]): Promise<void> {
    const app = this.data.cf?.app;
    if (!app) throw new CfError('The office isn’t connected to an Access application', 400);
    let p = this.data.policy;
    if (p && p.appId !== app.id) {
      // The office moved to another application: its old policy goes, and a new one is made.
      await api.deletePolicy(p.appId, p.id).catch((err) => {
        if (!gone(err)) throw err;
      });
      this.data.policy = p = undefined;
    }
    if (!tokenIds.length) {
      if (p) {
        try {
          await api.deletePolicy(p.appId, p.id);
        } catch (err) {
          if (!gone(err)) throw err;
        }
        this.data.policy = undefined;
      }
      return;
    }
    if (p) {
      try {
        await api.putPolicy(app.id, { id: p.id, name: POLICY_NAME, precedence: p.precedence, tokenIds });
        p.tokens = [...tokenIds];
        return;
      } catch (err) {
        // Someone deleted it in the dashboard: it's made again below.
        if (!gone(err)) throw err;
        this.data.policy = undefined;
      }
    }
    // After the application's other policies, so it never changes how anyone else gets in.
    const others = await api.appPolicies(app.id);
    const precedence = Math.max(0, ...others.map((x) => (typeof x.precedence === 'number' ? x.precedence : 0))) + 1;
    const made = await api.putPolicy(app.id, { name: POLICY_NAME, precedence, tokenIds });
    this.data.policy = { id: made.id, appId: app.id, precedence: typeof made.precedence === 'number' ? made.precedence : precedence, tokens: [...tokenIds] };
  }
}
