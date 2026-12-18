// A key from being asked for to being revoked (see KeyStatus): the policy is checked against the
// worker that asked, looked up afresh at every step, the provider makes the key, the worker that asked
// collects it once, and it's revoked at the provider when its time is up or someone says so.
//
// A value is only ever in this object's memory: from when it's made until the key is over, so it can
// be handed over once and hidden on screens. After a restart the office no longer has it, so a key
// nobody had collected by then is revoked instead.
import { randomBytes } from 'node:crypto';
import { KEY_STATIC_SCOPE, type KeyRequestInfo } from '../../shared/protocol.js';
import { CfError } from '../cf-api.js';
import { cleanLabel } from '../machine-keys.js';
import type { KeyAdapter } from './adapters.js';
import { decide, MAX_SCOPES, span } from './policy.js';
import { isOver, lastFour, type KeyStore } from './store.js';
import { KeyError, OFFICE, type KeyActor, type KeyAsk, type KeyBy, type KeyEvent, type KeyRevoker, type KeyVaultOptions, type KeyWorker, type StoredCredential, type StoredRequest } from './types.js';

/** A key that was made waits this long to be collected, then it's revoked. */
export const COLLECT_MS = 15 * 60_000;
/** A request waits this long for the key manager. */
export const PENDING_MS = 24 * 3_600_000;
/** The requests and keys one worker may have going at once… */
export const MAX_OPEN = 10;
/** …and how often it may ask, refusals included. */
const ASKS = 30;
const ASKS_MS = 10 * 60_000;
/** A provider that won't revoke a key is asked again after a minute, then less and less often, up to this. */
const RETRY_MAX_MS = 30 * 60_000;
/** Once a key has been out of time for this long it stopped working by itself, whatever the provider says. */
const GIVE_UP_MS = 86_400_000;

const noSuch = () => new KeyError('You have no such key request', 'not-found');

/** What went wrong, for people: a provider's answer or our own words, and never anything else's. */
export const said = (err: unknown) => (err instanceof CfError || err instanceof KeyError ? err.message : 'something went wrong');

/** One line of a worker's or an admin's own words. */
export const line = (raw: unknown, max: number) =>
  typeof raw === 'string'
    ? raw
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

/** A request as it may be shown. */
export function shown(r: StoredRequest): KeyRequestInfo {
  const { version: _version, attempt: _attempt, ending: _ending, tries: _tries, retryAt: _retryAt, ...info } = r;
  return structuredClone(info);
}

/** What `r` gives, in words, for the history. */
const about = (r: StoredRequest) => `${r.scopes.map((s) => s.name).join(', ')} on ${r.credential} (${r.account}) for ${span(r.durationMs)}`;

export class Leases {
  private values = new Map<string, string>();
  /** The call to a provider each request is waiting on: making its key, or revoking it. */
  private calls = new Map<string, Promise<void>>();
  private asks = new Map<string, number[]>();
  private now: () => number;
  private listeners = new Set<(e: KeyEvent) => void>();

  constructor(
    private store: KeyStore,
    private opts: KeyVaultOptions,
    private adapter: (c: { provider: StoredRequest['provider'] }) => KeyAdapter,
  ) {
    this.now = opts.now ?? Date.now;
    let found = false;
    for (const r of store.data.requests) {
      if (r.status === 'minting') {
        // Whatever was made then, its value reached nobody, and it runs out by itself.
        found = true;
        Object.assign(r, { status: 'failed', endedAt: this.now(), endedBy: 'office', why: 'The office stopped while it was being made' });
        store.note('key.failed', OFFICE, `${r.worker.name}’s key: the office stopped while it was being made`, r.id);
      } else if (r.status === 'ready') {
        found = true;
        Object.assign(r, { status: 'revoking', ending: { status: 'revoked', by: 'office', from: 'office', why: 'The office restarted before it was collected: ask again' }, retryAt: 0 });
      }
    }
    if (found) store.save();
  }

  /** Tells `fn` whenever a request is waiting for the key manager, ready to collect, or over. Returns what stops that. */
  on(fn: (e: KeyEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: KeyEvent['type'], r: StoredRequest) {
    for (const fn of this.listeners) {
      try {
        fn({ type, request: shown(r) });
      } catch (err) {
        console.error(`agent-office: passing on a key request failed: ${(err as Error).message}`);
      }
    }
  }

  private open(): StoredRequest[] {
    return this.store.data.requests.filter((r) => !isOver(r));
  }

  /** The worker that asked for `r`, as the office knows it now, if a policy still gives it that; or why not. */
  private allowed(r: StoredRequest): { policyId: string; approval: 'auto' | 'manager' } | string {
    const w = this.grantee(r.worker.id);
    if (typeof w === 'string') return w;
    // The same worker, but somebody else's now: what was asked for, it asked for as someone else.
    if (w.owner !== r.worker.account) return 'The worker changed hands since it asked';
    const cred = this.store.credential(r.credentialId);
    if (!cred || cred.deleting) return 'The root credential it was asked from is gone';
    const d = decide(this.store.data.policies, w, { credentialId: r.credentialId, scopes: r.scopes.map((s) => s.id), durationMs: r.durationMs });
    return typeof d === 'string' ? d : { policyId: d.policy.id, approval: d.policy.approval };
  }

  /** A worker that may have keys at all: still in the office, and so is whoever hired it. */
  grantee(workerId: string): KeyWorker | string {
    const w = this.opts.worker(workerId);
    if (!w) return 'The worker that asked has left the office';
    if (w.owner !== undefined && this.opts.accountExists(w.owner) !== true) return 'The account that hired the worker is gone';
    return w;
  }

  private credentialFor(key: unknown): StoredCredential | undefined {
    const text = line(key, 100).toLowerCase();
    return this.store.data.credentials.find((c) => !c.deleting && (c.id === text || c.label.toLowerCase() === text));
  }

  async request(workerId: string, ask: KeyAsk): Promise<KeyRequestInfo | KeyError> {
    if (this.store.unreadable) return new KeyError('The office’s keys file can’t be read: an admin has to fix it first', 'unavailable');
    if (!ask || typeof ask !== 'object') return new KeyError('Say which credential, which scopes and how long', 'bad-request');
    const w = this.grantee(workerId);
    if (typeof w === 'string') return new KeyError(w, 'gone');
    const at = this.now();
    const lately = (this.asks.get(w.id) ?? []).filter((t) => at - t < ASKS_MS);
    if (lately.length >= ASKS) return new KeyError('You’re asking for keys too often: wait a little', 'over-limit');
    this.asks.set(w.id, [...lately, at]);
    if (this.open().filter((r) => r.worker.id === w.id).length >= MAX_OPEN) return new KeyError(`You have ${MAX_OPEN} keys and requests already: revoke one first`, 'over-limit');

    const cred = this.credentialFor(ask.credential);
    const raw: unknown[] = Array.isArray(ask.scopes) ? ask.scopes : [];
    if (raw.length > MAX_SCOPES || raw.some((s) => typeof s !== 'string')) return new KeyError(`Ask for at most ${MAX_SCOPES} scopes, by name`, 'bad-request');
    const scopes = cred?.provider === 'static' && !raw.length ? [KEY_STATIC_SCOPE] : (raw as string[]);
    const d = decide(this.store.data.policies, w, { credentialId: cred?.id ?? '', scopes, durationMs: ask.durationMs });
    if (typeof d === 'string' || !cred) {
      const why = typeof d === 'string' ? d : 'There’s no such credential';
      this.store.note('key.refused', { name: w.name, from: 'worker' }, `asked for ${scopes.map((s) => line(s, 80)).join(', ') || 'a key'} from ${line(ask.credential, 60) || 'nowhere'}: ${why}`);
      return new KeyError(why, 'not-covered');
    }
    const never = d.scopes.flatMap((s) => {
      const why = this.adapter(cred).never?.(s);
      return why ? [`${s.name} isn’t given out: ${why}`] : [];
    })[0];
    if (never) {
      this.store.note('key.refused', { name: w.name, from: 'worker' }, `asked for ${d.scopes.map((s) => s.name).join(', ')} from ${cred.label}: ${never}`);
      return new KeyError(never, 'not-covered');
    }
    const reason = line(ask.reason, 300);
    const r: StoredRequest = {
      id: randomBytes(8).toString('hex'),
      status: 'pending',
      credentialId: cred.id,
      credential: cred.label,
      provider: cred.provider,
      account: cred.account,
      scopes: d.scopes,
      durationMs: ask.durationMs,
      reason: this.opts.mask?.(reason) ?? reason,
      worker: { id: w.id, name: w.name, floor: w.floor, agent: w.agent, ...(w.owner ? { account: w.owner } : {}) },
      policyId: d.policy.id,
      requestedAt: at,
    };
    this.store.data.requests.push(r);
    if (!this.store.save()) {
      this.store.data.requests = this.store.data.requests.filter((x) => x !== r);
      return new KeyError('The office couldn’t save the request', 'unavailable');
    }
    this.store.note('key.requested', { name: w.name, from: 'worker' }, `${about(r)}${r.reason ? `: ${r.reason}` : ''}`, r.id);
    if (d.policy.approval === 'auto') {
      const err = await this.mint(r, { name: 'policy', from: 'office' });
      return err ?? shown(r);
    }
    this.emit('pending', r);
    return shown(r);
  }

  /** Who an answer goes down as, or why this one may not answer. */
  private answering(actor: KeyActor, r?: StoredRequest): KeyBy | KeyError {
    if (actor.kind === 'admin') return { name: actor.name, from: 'admin' };
    const w = this.grantee(actor.workerId);
    if (typeof w === 'string' || !this.opts.isManager(actor.workerId)) return new KeyError('Only the key manager answers key requests', 'not-manager');
    return r?.worker.id === w.id ? new KeyError('You can’t answer your own request: an admin does that in ☰ → Keys', 'own-request') : { name: w.name, from: 'manager' };
  }

  /** Approves a request: the policies are checked again for the worker that asked, whoever approves it. Then its key is made. */
  async approve(actor: KeyActor, id: string): Promise<KeyRequestInfo | KeyError> {
    const r = this.store.request(id);
    const who = this.answering(actor, r);
    if (who instanceof KeyError) return who;
    if (!r) return new KeyError('There’s no such key request', 'not-found');
    if (r.status !== 'pending') return new KeyError(`That request isn’t waiting any more: it’s ${r.status}`, 'over');
    const ok = this.allowed(r);
    if (typeof ok === 'string') {
      this.close(r, 'denied', OFFICE, ok);
      return new KeyError(`It can’t be approved: ${ok}`, 'not-covered');
    }
    r.policyId = ok.policyId;
    return (await this.mint(r, who)) ?? shown(r);
  }

  deny(actor: KeyActor, id: string, why?: string): KeyError | undefined {
    const r = this.store.request(id);
    const who = this.answering(actor, r);
    if (who instanceof KeyError) return who;
    if (!r) return new KeyError('There’s no such key request', 'not-found');
    if (r.status !== 'pending') return new KeyError(`That request isn’t waiting any more: it’s ${r.status}`, 'over');
    const text = line(why, 300);
    this.close(r, 'denied', who, this.opts.mask?.(text) ?? text);
    return undefined;
  }

  /** Ends a request no key was made for. */
  private close(r: StoredRequest, status: 'denied' | 'cancelled' | 'failed' | 'expired', by: KeyBy, why = '') {
    const at = this.now();
    if (status === 'denied') Object.assign(r, { decidedBy: by.name, decidedAt: at });
    Object.assign(r, { status, endedAt: at, endedBy: by.name, ...(why ? { why } : {}) });
    delete r.ending;
    this.store.save();
    this.store.note(`key.${status}`, by, `${r.worker.name}’s request for ${about(r)}${why ? `: ${why}` : ''}`, r.id);
    this.emit('over', r);
  }

  /** Runs a call to the provider that `r` waits on. */
  private async call(r: StoredRequest, fn: () => Promise<void>): Promise<void> {
    const run = fn();
    this.calls.set(r.id, run);
    try {
      await run;
    } finally {
      if (this.calls.get(r.id) === run) this.calls.delete(r.id);
    }
  }

  /** Makes the key of an approved request. Returns what went wrong. */
  private async mint(r: StoredRequest, by: KeyBy): Promise<KeyError | undefined> {
    // At once, before anything is waited for: a second approval finds it taken.
    Object.assign(r, { status: 'minting', decidedBy: by.name, decidedAt: this.now() });
    this.store.note('key.approved', by, `${r.worker.name}’s request for ${about(r)}`, r.id);
    await this.call(r, async () => {
      const cred = this.store.credential(r.credentialId);
      const value = cred && this.store.valueOf(cred);
      if (!this.store.save()) return this.close(r, 'failed', OFFICE, 'The office couldn’t save it');
      if (!cred || value === undefined) return this.close(r, 'failed', OFFICE, 'The root credential can’t be opened: an admin has to confirm it or enter it again');
      const expiresAt = Math.floor((this.now() + r.durationMs) / 1000) * 1000;
      let made;
      try {
        made = await this.adapter(r).mint({ account: cred.account, value }, { name: this.nameOf(r), scopes: r.scopes.map((s) => s.id), expiresAt });
      } catch (err) {
        return this.close(r, 'failed', OFFICE, `The key couldn’t be made: ${said(err)}`);
      }
      this.values.set(r.id, made.value);
      this.opts.hide?.(`key:${r.id}`, made.value);
      Object.assign(r, { createdAt: this.now(), version: cred.version, expiresAt, last4: lastFour(made.value), ...(made.tokenId ? { tokenId: made.tokenId } : {}) });
      // While the provider was making it, anything may have happened here.
      const ok = this.allowed(r);
      if (!r.ending && typeof ok === 'string') r.ending = { status: 'revoked', by: 'office', from: 'office', why: ok };
      r.status = r.ending ? 'revoking' : 'ready';
      if (!this.store.save() && !r.ending) {
        // A key the office wouldn't remember after a restart mustn't be out there.
        r.status = 'revoking';
        r.ending = { status: 'revoked', by: 'office', from: 'office', why: 'The office couldn’t save it' };
      }
      this.store.note('key.minted', OFFICE, `for ${r.worker.name}: ${about(r)}${r.last4 ? `, ending ${r.last4}` : ''}`, r.id);
      if (r.ending) return this.revokeNow(r);
      this.emit('ready', r);
    });
    const now: StoredRequest['status'] = r.status;
    return now === 'ready' || now === 'active' ? undefined : new KeyError(r.ending?.why ?? r.why ?? 'The key was revoked as soon as it was made', now === 'failed' ? 'provider' : 'over');
  }

  /** Hands a key to the worker that asked for it, once. `attempt` names this try, for a revoke of what it got alone. */
  collect(workerId: string, id: string, attempt?: string): { value: string; request: KeyRequestInfo } | KeyError {
    const r = this.store.request(id);
    if (!r || r.worker.id !== workerId) return noSuch();
    if (r.status === 'pending') return new KeyError('It’s still waiting for the key manager', 'not-ready');
    if (r.status === 'minting') return new KeyError('It’s still being made', 'not-ready');
    if (r.status === 'active') return new KeyError('You collected it already: a key is handed over once. Revoke it and ask again if you lost it', 'already-collected');
    if (r.status !== 'ready') return new KeyError(`It’s ${r.status}${r.why ? `: ${r.why}` : ''}`, 'over');
    const ok = this.allowed(r);
    const value = this.values.get(r.id);
    if (typeof ok === 'string' || value === undefined || (r.expiresAt ?? 0) <= this.now()) {
      const why = typeof ok === 'string' ? ok : 'It ran out before it was collected';
      void this.end(r, typeof ok === 'string' ? 'revoked' : 'expired', OFFICE, why);
      return new KeyError(why, 'over');
    }
    r.status = 'active';
    r.collectedAt = this.now();
    if (attempt) r.attempt = attempt;
    // If this can't be saved, a restart takes the key for uncollected and revokes it, which is the safe way round.
    this.store.save();
    this.store.note('key.collected', { name: r.worker.name, from: 'worker' }, `${about(r)}${r.last4 ? `, ending ${r.last4}` : ''}`, r.id);
    return { value, request: shown(r) };
  }

  /** Revokes a key, or takes back a request. Returns what's wrong, if it isn't over yet. */
  async revoke(by: KeyRevoker, id: string): Promise<KeyError | undefined> {
    const r = this.store.request(id);
    if (!r || (by.kind === 'holder' && r.worker.id !== by.workerId)) return by.kind === 'holder' ? noSuch() : new KeyError('There’s no such key', 'not-found');
    // Cleaning up after one collection: a request it never reached, or a key another one got, isn't its to end.
    if (by.kind === 'holder' && by.attempt !== undefined && r.attempt !== by.attempt) {
      return new KeyError(r.status === 'active' || isOver(r) ? 'That key wasn’t handed over to this command: it’s left as it is' : `It wasn’t handed over: it’s ${r.status}, and left as it is`, 'not-this-attempt');
    }
    if (isOver(r)) return undefined;
    const done = await this.end(r, 'revoked', by.kind === 'holder' ? { name: r.worker.name, from: 'worker' } : { name: by.name, from: 'admin' });
    return done ? undefined : new KeyError(`The provider hasn’t revoked it yet, and is asked again until it has (${r.why ?? 'no answer'})`, 'provider');
  }

  /** Ends whatever `r` is now. True once it's over, false while the provider hasn't confirmed. */
  async end(r: StoredRequest, status: 'revoked' | 'expired', by: KeyBy, why?: string): Promise<boolean> {
    if (r.status === 'pending') this.close(r, status === 'expired' ? 'expired' : 'cancelled', by, why);
    else if (!isOver(r)) {
      r.ending ??= { status, by: by.name, from: by.from, ...(why ? { why } : {}) };
      if (r.status !== 'minting') {
        r.status = 'revoking';
        this.store.save();
      }
      // A call that's under way usually finishes the job: the one making the key sees `ending`.
      const under = this.calls.get(r.id);
      if (under) {
        await under;
        if (isOver(r) || (r.retryAt ?? 0) > this.now()) return isOver(r);
      }
      await (this.calls.get(r.id) ?? this.call(r, () => this.revokeNow(r)));
    }
    return isOver(r);
  }

  /** Everything `which` picks is ended. Returns how many the provider hasn't revoked yet. */
  async endAll(which: (r: StoredRequest) => boolean, by: KeyBy, why: string): Promise<number> {
    const done = await Promise.all(this.open().filter(which).map((r) => this.end(r, 'revoked', by, why)));
    return done.filter((d) => !d).length;
  }

  /** A root credential has a new value: what couldn't be revoked with the old one needn't wait its turn. */
  retryNow(credentialId: string): void {
    for (const r of this.open()) if (r.credentialId === credentialId && r.status === 'revoking') r.retryAt = 0;
  }

  /** Asks the provider to revoke a key, and records how that went. */
  private async revokeNow(r: StoredRequest): Promise<void> {
    const ending = r.ending ?? { status: 'revoked' as const, by: 'office', from: 'office' as const };
    // One from before the history said whose doing what was: the office's own.
    const by: KeyBy = { name: ending.by, from: ending.from ?? 'office' };
    const adapter = this.adapter(r);
    const cred = this.store.credential(r.credentialId);
    if (adapter.revocable) {
      try {
        const value = cred && this.store.valueOf(cred);
        if (!cred || value === undefined) throw new KeyError(cred?.unconfirmed ? 'the root credential isn’t confirmed yet' : 'the root credential can’t be opened: enter it again');
        await adapter.revoke({ account: cred.account, value }, r.tokenId);
      } catch (err) {
        const at = this.now();
        const gaveUp = (r.expiresAt ?? at) + GIVE_UP_MS < at;
        r.tries = (r.tries ?? 0) + 1;
        r.why = said(err);
        if (r.tries === 1 || gaveUp) this.store.note('key.revoke-failed', by, `${r.worker.name}’s key to ${r.credential}: ${r.why}${gaveUp ? '. It ran out by itself, so it’s left at that' : ''}`, r.id);
        if (!gaveUp) {
          r.retryAt = at + Math.min(60_000 * 2 ** (r.tries - 1), RETRY_MAX_MS);
          this.store.save();
          return;
        }
      }
    } else if (cred && r.collectedAt !== undefined && cred.version === r.version) {
      // The value it holds is still the credential's, and nothing can take it back.
      cred.needsRotation = { since: this.now(), holder: r.worker.name };
    }
    this.values.delete(r.id);
    this.opts.hide?.(`key:${r.id}`);
    for (const k of ['ending', 'tries', 'retryAt', 'why'] as const) delete r[k];
    Object.assign(r, { status: ending.status, endedAt: this.now(), endedBy: ending.by, ...(ending.why ? { why: ending.why } : {}) });
    this.store.save();
    this.store.note(`key.${ending.status}`, by, `${r.worker.name}’s key to ${about(r)}${ending.why ? `: ${ending.why}` : ''}`, r.id);
    this.emit('over', r);
  }

  /** The policies changed: what they no longer allow is denied, or revoked. Returns how many aren't revoked yet. */
  async recheck(by: KeyBy, why: string): Promise<number> {
    const left = await Promise.all(
      this.open().map(async (r) => {
        if (r.status === 'revoking' || typeof this.allowed(r) !== 'string') return true;
        if (r.status !== 'pending') return this.end(r, 'revoked', by, why);
        this.close(r, 'denied', by, why);
        return true;
      }),
    );
    return left.filter((d) => !d).length;
  }

  /**
   * What a key is called at the provider: the request it came from, and whose it is. The part after the dot
   * only this office can make, so it knows its own keys there without a word from its files.
   */
  private nameOf(r: StoredRequest): string {
    return `agent-office key ${r.id}.${this.mark(r.id)} · ${cleanLabel(r.worker.name)}`;
  }

  private mark(id: string): string {
    return Buffer.from(this.opts.sealer.sign(JSON.stringify(['key', id])), 'base64').toString('hex').slice(0, 24);
  }

  /**
   * Revokes the keys this office made that it has no record of being out: a record that was deleted or marked
   * as over in its files doesn't keep a key going, nor does the office stopping halfway through making one.
   * Throws what the provider says.
   */
  async revokeStrays(c: StoredCredential): Promise<void> {
    const adapter = this.adapter(c);
    const value = this.store.valueOf(c);
    if (!adapter.made || value === undefined) return;
    const root = { account: c.account, value };
    for (const { tokenId, name } of await adapter.made(root)) {
      const [, id, mark] = /^agent-office key ([0-9a-f]{16})\.([0-9a-f]{24}) · /.exec(name) ?? [];
      if (!id || mark !== this.mark(id)) continue;
      // Looked up now, after the list came: one that's being made may be on it already.
      const r = this.store.request(id);
      if (r && !isOver(r) && (r.tokenId ?? tokenId) === tokenId) continue;
      await adapter.revoke(root, tokenId);
      this.store.note('key.stray-revoked', OFFICE, `a key to ${c.label} that the office had no record of being out (request ${id})`, id);
    }
  }

  /** What has run out, or whose holder is gone, is revoked; what the provider wouldn't revoke is tried again. */
  async sweep(): Promise<void> {
    const at = this.now();
    for (const [id, times] of this.asks) if (times.every((t) => at - t >= ASKS_MS)) this.asks.delete(id);
    await Promise.all(
      this.open().map((r) => {
        if (r.status === 'minting') return undefined;
        if (r.status === 'revoking') return (r.retryAt ?? 0) <= at ? this.end(r, 'revoked', OFFICE) : undefined;
        if (r.expiresAt !== undefined && r.expiresAt <= at) return this.end(r, 'expired', OFFICE);
        if (r.status === 'pending' && r.requestedAt + PENDING_MS <= at) return this.end(r, 'expired', OFFICE, 'Nobody answered it');
        if (r.status === 'ready' && (r.createdAt ?? 0) + COLLECT_MS <= at) return this.end(r, 'expired', OFFICE, 'It wasn’t collected in time');
        if (!this.opts.worker(r.worker.id)) return this.end(r, 'revoked', OFFICE, 'The worker left the office');
        if (r.worker.account && this.opts.accountExists(r.worker.account) === false) return this.end(r, 'revoked', OFFICE, 'The account that hired the worker is gone');
        return undefined;
      }),
    );
  }
}
