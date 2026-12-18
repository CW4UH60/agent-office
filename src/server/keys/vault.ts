// ☰ → Keys: the office makes short-lived keys for the workers that ask, out of root credentials an
// admin keeps here (see docs/keys.md).
//
// The server decides and makes them, not an agent: a root credential is sealed with the office's
// secrets key, opened only for a call to its provider, and never put in a worker's environment, the key
// manager's included. A key manager only says yes or no; what may be had is up to the policies
// (policy.ts), and the key itself goes to the worker that asked (leases.ts).
import { randomBytes } from 'node:crypto';
import { KEY_MAX_MS, KEY_MIN_MS, type KeyCredentialDraft, type KeyCredentialInfo, type KeyPolicyDraft, type KeyPolicyInfo, type KeyProvider, type KeyRequestInfo, type KeyScope, type KeyScopeOption, type KeysState, type KeyTargets } from '../../shared/protocol.js';
import { keyAdapters, type KeyAdapter } from './adapters.js';
import { Leases, line, said, shown } from './leases.js';
import { unsign } from './signing.js';
import { MAX_SCOPES, readWho, span, splitScope, whoMatches } from './policy.js';
import { isOver, KeyStore, lastFour } from './store.js';
import { byAdmin, MAX_POLICIES, OFFICE, type KeyActor, type KeyAsk, type KeyBy, type KeyError, type KeyEvent, type KeyOffer, type KeyRevoker, type KeyVaultOptions, type StoredCredential, type StoredRequest } from './types.js';

const MAX_CREDENTIALS = 50;
const MAX_VALUE = 64 * 1024;
const PAST_SHOWN = 50;
/** A provider that won't say which keys there are is asked again after this. */
const STRAYS_MS = 5 * 60_000;

const UNREADABLE = 'The office’s keys file can’t be read: an admin has to fix it first';
const UNSAVED = 'Couldn’t save it on the office’s disk';

export class KeyVault {
  private store: KeyStore;
  private leases: Leases;
  private adapters: Record<KeyProvider, KeyAdapter>;
  private now: () => number;
  private sweeping: Promise<void> | undefined;
  /** When each credential's provider is asked next for keys the office has no record of; once is enough. */
  private strays = new Map<string, number>();

  constructor(private opts: KeyVaultOptions) {
    this.now = opts.now ?? Date.now;
    this.adapters = keyAdapters(opts.fetch);
    this.store = new KeyStore(opts);
    this.leases = new Leases(this.store, opts, (c) => this.adapters[c.provider]);
    for (const c of this.store.data.credentials) this.hideRoot(c);
  }

  /** A root credential has no business on any screen. */
  private hideRoot(c: StoredCredential, value = this.store.opened(c)?.value) {
    this.opts.hide?.(`root:${c.id}`, value);
  }

  // --- For the workers (over the hook server) -----------------------------------------------------
  // Every `workerId` here is one the caller has authenticated (WorkerManager.authenticate).

  /** What a worker may ask for. */
  offers(workerId: string): KeyOffer[] {
    const w = this.leases.grantee(workerId);
    if (typeof w === 'string') return [];
    return this.store.data.policies.flatMap((p) => {
      const c = this.store.credential(p.credentialId);
      if (!c || c.deleting || !p.who.some((r) => whoMatches(r, w))) return [];
      return [{ credentialId: c.id, credential: c.label, provider: c.provider, account: c.account, scopes: structuredClone(p.scopes.filter((s) => !this.adapters[c.provider].never?.(s))), maxMs: p.maxMs, approval: p.approval }];
    });
  }

  /**
   * Asks for a key. Outside the policies it's refused at once (the answer is a KeyError that says why). Inside,
   * the answer is the request: `pending` until the key manager answers, or `ready` to collect.
   */
  request(workerId: string, ask: KeyAsk): Promise<KeyRequestInfo | KeyError> {
    return this.leases.request(workerId, ask);
  }

  /** The value of a key that's ready, to the worker that asked for it, once. */
  collect(workerId: string, id: string, attempt?: string): { value: string; request: KeyRequestInfo } | KeyError {
    return this.leases.collect(workerId, id, attempt);
  }

  /** Whether that collection attempt is the one that got this worker's key. */
  collectedBy(workerId: string, id: string, attempt: string): boolean {
    const r = this.store.request(id);
    return !!r && r.worker.id === workerId && r.attempt === attempt;
  }

  /** Approves a request and makes its key. The answer is the request, without the value, or what went wrong. */
  approve(actor: KeyActor, id: string): Promise<KeyRequestInfo | KeyError> {
    return this.leases.approve(actor, id);
  }

  deny(actor: KeyActor, id: string, why?: string): KeyError | undefined {
    return this.leases.deny(actor, id, why);
  }

  /** Revokes a key, or takes back a request. Says what's wrong when it isn't over yet. */
  revoke(by: KeyRevoker, id: string): Promise<KeyError | undefined> {
    return this.leases.revoke(by, id);
  }

  /** The worker is leaving: all its keys go. Returns how many the provider hasn't revoked yet (it's asked again until it has). */
  revokeAllFor(workerId: string, why = 'The worker left the office', by: KeyBy = OFFICE): Promise<number> {
    return this.leases.endAll((r) => r.worker.id === workerId, by, why);
  }

  /** A worker's own requests and keys, newest first. */
  listFor(workerId: string): KeyRequestInfo[] {
    return this.store.data.requests
      .filter((r) => r.worker.id === workerId)
      .reverse()
      .map(shown);
  }

  /** What waits for the key manager, oldest first; nothing to any other worker. */
  pendingFor(managerId: string): KeyRequestInfo[] {
    if (typeof this.leases.grantee(managerId) === 'string' || !this.opts.isManager(managerId)) return [];
    return this.store.data.requests.filter((r) => r.status === 'pending').map(shown);
  }

  /** Tells `fn` whenever a request is waiting for the key manager, ready to collect, or over. Returns what stops that. */
  on(fn: (e: KeyEvent) => void): () => void {
    return this.leases.on(fn);
  }

  // --- For admins (☰ → Keys) ----------------------------------------------------------------------
  // The caller has checked that it's an admin; `by` is their name.

  state(targets: KeyTargets): KeysState {
    const { credentials, policies, requests } = this.store.data;
    const newest = (at: 'requestedAt' | 'endedAt') => (a: StoredRequest, b: StoredRequest) => (b[at] ?? 0) - (a[at] ?? 0);
    return {
      credentials: credentials.map((c): KeyCredentialInfo => {
        const { enc: _enc, version: _version, ...info } = c;
        return { ...info, ...(this.store.opened(c) === undefined ? { unreadable: true as const } : {}) };
      }),
      policies: structuredClone([...policies, ...this.store.refused.map(unsign)]),
      pending: requests.filter((r) => r.status === 'pending').map(shown),
      leases: requests.filter((r) => r.status !== 'pending' && !isOver(r)).sort(newest('requestedAt')).map(shown),
      past: requests.filter(isOver).sort(newest('endedAt')).slice(0, PAST_SHOWN).map(shown),
      targets,
      audit: this.store.history.shown(),
      ...(this.store.unreadable ? { unreadable: true as const } : {}),
      ...(this.store.data.alarm ? { alarm: this.store.data.alarm } : {}),
    };
  }

  /** Adds a root credential, once its provider says it works, or changes one's label or value. */
  async saveCredential(by: string, draft: KeyCredentialDraft): Promise<{ id: string } | string> {
    if (this.store.unreadable) return UNREADABLE;
    if (!draft || typeof draft !== 'object') return 'Nothing to save';
    const old = draft.id === undefined ? undefined : this.store.credential(String(draft.id));
    if (draft.id !== undefined && !old) return 'That credential is gone';
    const label = line(draft.label, 60) || old?.label;
    if (!label) return 'Give it a label, like “Cloudflare production”';
    const provider = old?.provider ?? draft.provider;
    if (typeof provider !== 'string' || !Object.hasOwn(this.adapters, provider)) return 'Pick where its keys come from';
    const adapter = this.adapters[provider];
    const read = old ? { account: old.account } : adapter.readAccount(line(draft.account, 100));
    if (typeof read === 'string') return read;
    if (old && draft.account && line(draft.account, 100).toLowerCase() !== old.account.toLowerCase()) return 'A credential keeps its account, since the policies go by it: add another for another account';
    const value = typeof draft.value === 'string' ? draft.value.trim() : '';
    if (!old && !value) return 'Paste the value';
    if (Buffer.byteLength(value) > MAX_VALUE || value.includes('\0')) return 'That value can’t be kept';
    if (value) {
      try {
        await adapter.check({ account: read.account, value });
      } catch (err) {
        return said(err);
      }
    }
    // Others may have saved while the provider was asked: look again.
    const all = this.store.data.credentials;
    const now = old && this.store.credential(old.id);
    if (old && !now) return 'That credential is gone';
    if (all.some((c) => c.id !== now?.id && c.label.toLowerCase() === label.toLowerCase())) return `There’s a credential called ${label} already`;
    if (!now && all.length >= MAX_CREDENTIALS) return `An office keeps at most ${MAX_CREDENTIALS} root credentials`;
    const at = this.now();
    const id = now?.id ?? randomBytes(8).toString('hex');
    const fresh = value ? { enc: this.store.sealed({ id, provider, account: read.account }, value), last4: lastFour(value) } : undefined;
    const next: StoredCredential = now
      ? { ...now, label, ...(fresh ? { ...fresh, version: now.version + 1, rotatedBy: by, rotatedAt: at, needsRotation: undefined, unconfirmed: undefined } : {}) }
      : { id, label, provider, account: read.account, ...fresh!, version: 1, addedBy: by, addedAt: at };
    this.store.data.credentials = now ? all.map((c) => (c === now ? next : c)) : [...all, next];
    // An admin is dealing with the keys: what they had to know has been seen.
    const { alarm } = this.store.data;
    delete this.store.data.alarm;
    if (!this.store.save()) {
      this.store.data.credentials = all;
      this.store.data.alarm = alarm;
      return UNSAVED;
    }
    const what = `${next.label} (${next.provider}, ${next.account})`;
    if (!now) this.store.note('credential.added', byAdmin(by), what, next.id);
    else if (fresh) this.store.note('credential.rotated', byAdmin(by), `a new value for ${what}`, next.id);
    else if (label !== now.label) this.store.note('credential.changed', byAdmin(by), `${now.label} is now ${what}`, next.id);
    if (fresh) {
      // The keys lent out of a static credential are its old value: they're over. The rest can be revoked with the new one.
      if (now && !adapter.revocable) await this.leases.endAll((r) => r.credentialId === next.id && r.status !== 'pending', byAdmin(by), 'The credential has a new value: ask again');
      this.hideRoot(next, value);
      this.leases.retryNow(next.id);
      this.strays.delete(next.id);
      void this.sweep();
    }
    return { id: next.id };
  }

  /**
   * Makes a credential good again that came out of a file the office can't vouch for. The provider is asked
   * whether it's one for that account. Nobody can be for a static one that isn't sealed as this very credential:
   * it may be a copy of any of the office's Secrets, which its keys would hand out, so that takes the value.
   */
  async confirmCredential(by: string, id: string): Promise<string | undefined> {
    if (this.store.unreadable) return UNREADABLE;
    const c = this.store.credential(id);
    if (!c) return 'That credential is gone';
    if (!c.unconfirmed) return undefined;
    const opened = this.store.opened(c);
    const adapter = Object.hasOwn(this.adapters, c.provider) ? this.adapters[c.provider] : undefined;
    if (!opened || !adapter) return 'Its value can’t be read: paste it again with New value';
    if (opened.old && !adapter.revocable) return 'The office can’t tell that this is the value an admin put in: paste it again with New value';
    try {
      await adapter.check({ account: c.account, value: opened.value });
    } catch (err) {
      return said(err);
    }
    if (this.store.credential(id) !== c || !c.unconfirmed) return 'It was changed in the meantime: look again';
    const { enc, last4 } = c;
    Object.assign(c, { enc: this.store.sealed(c, opened.value), last4: lastFour(opened.value) });
    delete c.unconfirmed;
    const { alarm } = this.store.data;
    delete this.store.data.alarm;
    if (!this.store.save()) {
      Object.assign(c, { enc, last4, unconfirmed: true });
      this.store.data.alarm = alarm;
      return UNSAVED;
    }
    this.store.note('credential.confirmed', byAdmin(by), `${c.label} (${c.provider}, ${c.account})`, id);
    this.leases.retryNow(id);
    void this.sweep();
    return undefined;
  }

  /**
   * Deletes a root credential: no more keys from it, its policies go, and every key made with it is
   * revoked first, since that takes the credential. While the provider hasn't revoked them all it stays,
   * marked `deleting`, and goes by itself once they are. Says so when that's how it went.
   */
  async deleteCredential(by: string, id: string): Promise<string | undefined> {
    if (this.store.unreadable) return UNREADABLE;
    const c = this.store.credential(id);
    if (!c) return 'That credential is gone';
    if (!c.deleting) {
      const { policies } = this.store.data;
      const { refused } = this.store;
      c.deleting = true;
      this.store.data.policies = policies.filter((p) => p.credentialId !== id);
      this.store.refused = refused.filter((p) => p.credentialId !== id);
      if (!this.store.save()) {
        delete c.deleting;
        this.store.data.policies = policies;
        this.store.refused = refused;
        return UNSAVED;
      }
      this.store.note('credential.deleted', byAdmin(by), `${c.label} (${c.provider}, ${c.account}), its policies and its keys`, id);
    }
    const left = await this.leases.endAll((r) => r.credentialId === id, byAdmin(by), 'Its root credential was deleted');
    if (!left) return void this.dropDeleted();
    return `${left} of its keys ${left === 1 ? 'isn’t' : 'aren’t'} revoked yet: the office keeps asking, and the credential goes once ${left === 1 ? 'it is' : 'they are'}`;
  }

  /** Forgets the credentials being deleted that no key needs any more. */
  private dropDeleted() {
    const { credentials, requests } = this.store.data;
    const going = credentials.filter((c) => c.deleting && !requests.some((r) => r.credentialId === c.id && !isOver(r)));
    if (!going.length) return;
    this.store.data.credentials = credentials.filter((c) => !going.includes(c));
    for (const c of going) this.opts.hide?.(`root:${c.id}`);
    this.store.save();
  }

  /** What a credential's keys could be allowed to do, as its provider says. */
  async scopesOf(credentialId: string): Promise<KeyScopeOption[] | string> {
    const c = this.store.credential(credentialId);
    if (!c) return 'That credential is gone';
    if (c.unconfirmed) return 'Confirm the root credential first';
    const value = this.store.valueOf(c);
    if (value === undefined) return 'The root credential can’t be opened: enter it again';
    try {
      return await this.adapters[c.provider].scopes({ account: c.account, value });
    } catch (err) {
      return said(err);
    }
  }

  /** The scopes an admin picked, named: those the policy had keep their names, the rest are looked up. */
  private async readScopes(raw: unknown, c: StoredCredential, had: KeyScope[]): Promise<KeyScope[] | string> {
    if (!Array.isArray(raw) || !raw.length) return 'Pick what its keys may do';
    if (raw.length > MAX_SCOPES) return `A policy has at most ${MAX_SCOPES} scopes`;
    let options: KeyScopeOption[] | undefined;
    const out: KeyScope[] = [];
    for (const id of new Set(raw as unknown[])) {
      if (typeof id !== 'string') return 'Those scopes can’t be read';
      const old = had.find((s) => s.id === id);
      if (old) {
        const never = this.adapters[c.provider].never?.(old);
        if (never) return `${old.name} isn’t given out: ${never}`;
        out.push(old);
        continue;
      }
      if (!options) {
        const found = await this.scopesOf(c.id);
        if (typeof found === 'string') return found;
        options = found;
      }
      const { base, zone } = splitScope(id);
      const o = options.find((x) => x.id === base);
      if (!o) return `${c.label} has no scope ${id.slice(0, 80)} to give`;
      if (o.unavailable) return `${o.name} isn’t given out: ${o.unavailable}`;
      if (zone && !o.zones) return `${o.name} is about the account, so it can’t be narrowed to a zone`;
      out.push(zone ? { id: `${o.id}@${zone}`, name: `${o.name}@${zone}` } : { id: o.id, name: o.name });
    }
    return out;
  }

  /** Adds a policy or changes one. Keys given under what it no longer allows are revoked. One that was refused is good again once it's saved. */
  async savePolicy(by: string, draft: KeyPolicyDraft): Promise<{ id: string } | string> {
    if (this.store.unreadable) return UNREADABLE;
    if (!draft || typeof draft !== 'object') return 'Nothing to save';
    const find = () => [...this.store.data.policies, ...this.store.refused].find((p) => p.id === draft.id);
    const old = draft.id === undefined ? undefined : find();
    if (draft.id !== undefined && !old) return 'That policy is gone';
    const credential = this.store.credential(String(draft.credentialId));
    if (!credential || credential.deleting) return 'Pick the root credential its keys come from';
    if (credential.unconfirmed) return 'Confirm the root credential first';
    if (old && old.credentialId !== credential.id) return 'A policy keeps its credential: add another for another one';
    const who = readWho(draft.who);
    if (typeof who === 'string') return who;
    if (!Number.isInteger(draft.maxMs) || draft.maxMs < KEY_MIN_MS || draft.maxMs > KEY_MAX_MS) return `A key lasts between ${span(KEY_MIN_MS)} and ${span(KEY_MAX_MS)}`;
    if (draft.approval !== 'auto' && draft.approval !== 'manager') return 'Say whether the key manager approves each key';
    const scopes = await this.readScopes(draft.scopes, credential, old && !this.store.refused.includes(old) ? old.scopes : []);
    if (typeof scopes === 'string') return scopes;
    // Others may have saved while the provider was asked: look again.
    const all = this.store.data.policies;
    const { refused } = this.store;
    const now = old && find();
    const wasRefused = !!now && refused.includes(now);
    if ((old && !now) || this.store.credential(credential.id)?.deleting !== undefined || !this.store.credential(credential.id)) return 'It was deleted in the meantime';
    if ((!now || wasRefused) && all.length >= MAX_POLICIES) return `An office keeps at most ${MAX_POLICIES} key policies`;
    const at = this.now();
    const note = line(draft.note, 200);
    const next: KeyPolicyInfo = {
      id: now?.id ?? randomBytes(8).toString('hex'),
      credentialId: credential.id,
      who,
      scopes,
      maxMs: draft.maxMs,
      approval: draft.approval,
      ...(note ? { note } : {}),
      // Whatever a refused one says of itself, it's whoever saves it now that stands for it.
      createdBy: (!wasRefused && now?.createdBy) || by,
      createdAt: (!wasRefused && now?.createdAt) || at,
      ...(now && !wasRefused ? { changedBy: by, changedAt: at } : {}),
    };
    this.store.data.policies = now && !wasRefused ? all.map((p) => (p === now ? next : p)) : [...all, next];
    this.store.refused = refused.filter((p) => p !== now);
    if (!this.store.save()) {
      this.store.data.policies = all;
      this.store.refused = refused;
      return UNSAVED;
    }
    const people = who.map((r) => Object.entries(r).map(([k, v]) => `${k} ${v}`).join(' + ')).join(' or ') || 'nobody yet';
    this.store.note(wasRefused ? 'policy.confirmed' : now ? 'policy.changed' : 'policy.added', byAdmin(by), `${credential.label} for ${people}: ${scopes.map((s) => s.name).join(', ')}, up to ${span(next.maxMs)}, ${next.approval === 'auto' ? 'approved by itself' : 'approved by the key manager'}`, next.id);
    if (now) await this.leases.recheck(byAdmin(by), 'The key policy changed');
    return { id: next.id };
  }

  /** Deletes a policy, and revokes the keys given under it. Says so when the provider hasn't revoked them all yet. */
  async deletePolicy(by: string, id: string): Promise<string | undefined> {
    if (this.store.unreadable) return UNREADABLE;
    const all = this.store.data.policies;
    const { refused } = this.store;
    const p = [...all, ...refused].find((x) => x.id === id);
    if (!p) return 'That policy is gone';
    this.store.data.policies = all.filter((x) => x !== p);
    this.store.refused = refused.filter((x) => x !== p);
    if (!this.store.save()) {
      this.store.data.policies = all;
      this.store.refused = refused;
      return UNSAVED;
    }
    this.store.note('policy.deleted', byAdmin(by), `the one for ${this.store.credential(p.credentialId)?.label ?? 'a credential that’s gone'}`, id);
    const why = 'Its key policy was deleted';
    const left = (await this.leases.endAll((r) => r.policyId === id && r.status !== 'pending', byAdmin(by), why)) + (await this.leases.recheck(byAdmin(by), why));
    return left ? `${left} of its keys ${left === 1 ? 'isn’t' : 'aren’t'} revoked yet: the office keeps asking the provider` : undefined;
  }

  // --- Housekeeping -------------------------------------------------------------------------------

  /** Once for each credential, since the office started or it got its value: revokes the keys out there with no record of them. */
  private async revokeStrays(): Promise<void> {
    for (const c of [...this.store.data.credentials]) {
      if (c.unconfirmed || (this.strays.get(c.id) ?? 0) > this.now()) continue;
      this.strays.set(c.id, Infinity);
      try {
        await this.leases.revokeStrays(c);
      } catch (err) {
        this.strays.set(c.id, this.now() + STRAYS_MS);
        console.error(`agent-office: couldn't look for keys to ${c.label} with no record: ${said(err)}`);
      }
    }
  }

  /**
   * Revokes the keys the recovery record says are out and no trusted record holds, with the root credential
   * they were made with. One the provider won't revoke yet is asked again later; one whose root can't be
   * opened, or whose provider can't revoke, is said so and forgotten.
   */
  private async revokeOrphans(): Promise<void> {
    for (const o of [...this.store.orphans]) {
      if ((this.strays.get(`orphan:${o.tokenId}`) ?? 0) > this.now()) continue;
      const adapter = Object.hasOwn(this.adapters, o.provider) ? this.adapters[o.provider] : undefined;
      const value = adapter?.revocable ? this.store.orphanRoot(o) : undefined;
      const forget = (what: string) => {
        this.store.orphans = this.store.orphans.filter((x) => x !== o);
        this.store.save();
        this.store.note('key.stray-revoked', OFFICE, what, o.request);
      };
      if (value === undefined) {
        forget(`couldn’t revoke a key to ${o.provider} account ${o.account} that had no record any more (request ${o.request}): its root credential can’t be opened. Revoke token ${o.tokenId} there by hand`);
        continue;
      }
      try {
        await adapter!.revoke({ account: o.account, value }, o.tokenId);
        forget(`a key to ${o.provider} account ${o.account} that had no record any more (request ${o.request})`);
      } catch (err) {
        this.strays.set(`orphan:${o.tokenId}`, this.now() + STRAYS_MS);
        console.error(`agent-office: couldn't revoke a key with no record (request ${o.request}): ${said(err)}`);
      }
    }
  }

  /** Revokes what has run out or lost its holder, and tries again what a provider wouldn't revoke. One at a time. */
  sweep(): Promise<void> {
    return (this.sweeping ??= this.leases
      .sweep()
      .then(() => this.revokeOrphans())
      .then(() => this.revokeStrays())
      .then(() => this.dropDeleted())
      .catch((err: Error) => console.error(`agent-office: sweeping the keys failed: ${err.message}`))
      .finally(() => (this.sweeping = undefined)));
  }
}
