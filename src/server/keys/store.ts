// What the key vault keeps on disk: keys.json (the root credentials sealed with the office's secrets
// key, the policies, and the requests with no values in them), keys-generation.json (which keys.json is
// the latest) and the history (audit.ts).
//
// Every worker runs as the office's own user, so one may write in these files. The office signs
// keys.json as a whole, and goes by it when it starts only if it's the very file it saved last. From any
// other (an edited one, an older one put back, one from before the office signed them) nothing is gone by
// until an admin has confirmed it: there's no way for a file to be signed without one. What a file says of
// itself never makes that easier, so an office that's been updated has to confirm once as well.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { KeyAuditEvent, KeyPolicyInfo, KeyStatus } from '../../shared/protocol.js';
import type { Sealed } from '../secrets-seal.js';
import { KeyHistory } from './audit.js';
import { readOwn, sameFile, writeOwn, type FileId } from './file.js';
import { Recovery, type OpenKey } from './recovery.js';
import { counterText, fileText, policyText, readablePolicy, requestText, sealedFor, unsign, type Counter } from './signing.js';
import { MAX_POLICIES, OFFICE, type KeyBy, type KeyVaultOptions, type Saved, type Signed, type StoredCredential, type StoredRequest } from './types.js';

/** How many requests that are over are kept to look back on. */
const PAST_KEPT = 300;
/** How many policies the office never signed are kept to show: a worker could write in any number. */
const MAX_REFUSED = 50;

const OVER: readonly KeyStatus[] = ['denied', 'cancelled', 'failed', 'revoked', 'expired'];
export const isOver = (r: { status: KeyStatus }) => OVER.includes(r.status);

const count = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

export class KeyStore {
  private file: string;
  private counterFile: string;
  private now: () => number;
  /** Which save this is: one more each time. */
  private gen = 0;
  /** Its policies are good to go by. A credential in it that's `unconfirmed` isn't. */
  data: Saved = { v: 1, credentials: [], policies: [], requests: [] };
  /**
   * The policies no admin stands for, each `tampered` or `unconfirmed`: to show, never to go by. All are shown
   * as readablePolicy makes them, whoever signed them once, since an old signature doesn't say an admin wants
   * them now.
   */
  refused: Signed<KeyPolicyInfo>[] = [];
  /** Of those, the ones the office signed at some time, as they were: what's saved, so they stay that way. */
  private signedOnce = new Map<string, Signed<KeyPolicyInfo>>();
  history: KeyHistory;
  /** The file was there but couldn't be read: nothing is given out, or written over it. */
  unreadable = false;
  /** Keys the recovery record (recovery.ts) says are out that no trusted record here holds: revoked, then forgotten. */
  orphans: OpenKey[] = [];
  private recovery: Recovery;

  constructor(private opts: KeyVaultOptions) {
    this.file = path.join(opts.dataDir, 'keys.json');
    this.counterFile = path.join(opts.dataDir, 'keys-generation.json');
    this.now = opts.now ?? Date.now;
    this.history = new KeyHistory(path.join(opts.dataDir, 'keys-audit.jsonl'));
    this.recovery = new Recovery(path.join(opts.dataDir, 'keys-open.json'), opts.sealer);
    const listed = this.recovery.read();
    const counter = this.readCounter();
    this.gen = counter?.gen ?? 0;
    let raw: Partial<Saved>;
    let id: FileId;
    try {
      const read = readOwn(this.file);
      id = read.id;
      raw = JSON.parse(read.text) as Partial<Saved>;
      if (!raw || !Array.isArray(raw.credentials) || !Array.isArray(raw.policies) || !Array.isArray(raw.requests)) throw new Error('it isn’t a keys file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.unreadable = true;
        console.error(`agent-office: ${this.file} couldn't be read, so no keys are given out or revoked until it's fixed: ${(err as Error).message}`);
      } else if (counter || this.recovery.found || this.history.any()) {
        // There were keys here. Never a quiet fresh start: what was out is revoked, and admins are told.
        this.orphans = listed;
        const what = `keys.json is gone: something other than the office deleted it, with the root credentials, policies and records of keys in it. ${count(listed.length, 'key that was', 'keys that were')} out ${listed.length === 1 ? 'is' : 'are'} revoked from the office's own record of them. Add the root credentials and policies again`;
        this.data.alarm = what;
        this.note('policy.tampered', OFFICE, what);
        this.save();
      }
      return;
    }
    const latest = this.isLatest(raw, counter, id);
    this.data = {
      v: 1,
      credentials: raw.credentials!.filter((c) => c && typeof c.id === 'string' && c.enc),
      policies: raw.policies!.filter((p) => p && typeof p.id === 'string' && Array.isArray(p.who) && Array.isArray(p.scopes) && typeof p.maxMs === 'number'),
      requests: raw.requests!.filter((r) => r && typeof r.id === 'string' && typeof r.worker?.id === 'string' && Array.isArray(r.scopes)),
    };
    if (typeof raw.alarm === 'string') this.data.alarm = raw.alarm.slice(0, 1000);
    this.readPolicies(latest);
    if (latest) this.data.requests = this.data.requests.map(unsign);
    // Before distrust saves: what it lists that no record here holds is revoked.
    // A record holds a key only if it's to be trusted: in a file that isn't the latest, only one the office signed.
    const holds = (r: Signed<StoredRequest>, o: OpenKey) =>
      !isOver(r) && r.status !== 'pending' && r.tokenId === o.tokenId && r.credentialId === o.credential && (latest || this.opts.sealer.signed(requestText(unsign(r)), r.mac));
    this.orphans = listed.filter((o) => !this.data.requests.some((r) => holds(r, o)));
    if (!latest) this.distrust();
    else if (this.orphans.length) {
      this.note('key.tampered', OFFICE, `${count(this.orphans.length, 'key the office made has', 'keys the office made have')} no record in keys.json any more: revoked from the office's own record of them`);
      this.save();
    }
  }

  // --- Is it the file the office saved last? --------------------------------------------------------

  private readCounter(): Counter | undefined {
    try {
      const c = JSON.parse(readOwn(this.counterFile).text) as Counter | null;
      const f = c?.file;
      const ok = !!f && typeof f === 'object' && [f.dev, f.ino, f.ctime].every((x) => typeof x === 'string');
      return c && Number.isSafeInteger(c.gen) && ok && this.opts.sealer.signed(counterText(c), c.mac) ? c : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The signature says the office wrote it, and the counter that it was the last. The counter is in reach
   * of whoever puts back an old keys.json, so it also says which file the office wrote: its device, inode
   * and change time to the nanosecond, which nobody but root can set back (file.ts). Anything short of all
   * that isn't the latest. A crash between the two files ends up here too, and an admin confirming is the
   * safe way out of it.
   */
  private isLatest(raw: Partial<Saved>, counter: Counter | undefined, id: FileId): boolean {
    return !!counter && raw.gen === counter.gen && this.opts.sealer.signed(fileText(raw), raw.mac) && sameFile(counter.file, id);
  }

  /** Splits the policies in those to go by and the rest, which only an admin's save makes good. */
  private readPolicies(latest: boolean) {
    const all: Signed<KeyPolicyInfo>[] = this.data.policies;
    const ours = (p: Signed<KeyPolicyInfo>) => this.opts.sealer.signed(policyText(p, this.credential(p.credentialId)), p.mac);
    const good = latest ? all.filter((p) => !p.unconfirmed && ours(p)) : [];
    this.data.policies = good.map(unsign);
    const ids = new Set(good.map((p) => p.id));
    // Every one the office signed at some time is kept for an admin to confirm (after an update that's all of
    // them), as many as an office may have. Of the ones it never signed, only a few.
    const rest = all.filter((p) => !good.includes(p));
    const signed = rest.filter((p) => ours(p)).slice(0, Math.max(0, MAX_POLICIES - good.length));
    this.refused = [...signed, ...rest.filter((p) => !signed.includes(p) && !ours(p)).slice(0, MAX_REFUSED)]
      .map((p) => {
        // It may say it's one that's good.
        const id = !ids.has(p.id) && p.id.length <= 32 ? p.id : randomBytes(8).toString('hex');
        ids.add(id);
        // One the office signed at some time may have been narrowed or deleted since: shown like any other.
        if (ours(p) && id === p.id) {
          this.signedOnce.set(id, p);
          return { ...readablePolicy(p), id, unconfirmed: true as const };
        }
        return { ...readablePolicy(p), id, ...(p.mac === undefined ? { unconfirmed: true as const } : { tampered: true as const }) };
      });
  }

  /** It isn't the file the office saved last: nothing in it counts until an admin says so. */
  private distrust() {
    const { credentials, requests } = this.data;
    for (const c of credentials) {
      c.unconfirmed = true;
      c.last4 = lastFour(this.peek(c) ?? '');
    }
    let ended = 0;
    this.data.requests = requests.map((signed: Signed<StoredRequest>) => {
      const r = unsign(signed);
      if (isOver(r)) return r;
      ended++;
      const why = 'The office’s keys file was changed outside the office, or is from before it was signed';
      // One that's as the office signed it at some time names a token the office made, so that can be revoked.
      if (r.status !== 'pending' && this.opts.sealer.signed(requestText(r), signed.mac)) {
        Object.assign(r, { status: 'revoking', retryAt: 0 });
        r.ending ??= { status: 'revoked', by: 'office', from: 'office', why };
        return r;
      }
      Object.assign(r, { status: r.status === 'pending' ? 'denied' : 'failed', endedAt: this.now(), endedBy: 'office', why });
      delete r.ending;
      return r;
    });
    const tampered = this.refused.filter((p) => p.tampered).length;
    const unconfirmed = this.refused.length - tampered;
    if (tampered) this.note('policy.tampered', OFFICE, `${count(tampered, 'key policy isn’t', 'key policies aren’t')} as the office saved ${tampered === 1 ? 'it, so it gives' : 'them, so they give'} nothing until an admin saves ${tampered === 1 ? 'it' : 'them'} again`);
    if (credentials.length || unconfirmed) this.note('policy.unconfirmed', OFFICE, `keys.json isn’t the one the office saved last (or is from before it was signed): ${count(credentials.length, 'credential', 'credentials')} and ${count(unconfirmed, 'policy', 'policies')} to confirm, and no keys until then`);
    if (ended) this.note('key.tampered', OFFICE, `${count(ended, 'request or key was', 'requests and keys were')} ended, since the file can’t be trusted`);
    this.save();
  }

  // --- Values ---------------------------------------------------------------------------------------

  /** A root credential's value, sealed to open for that credential alone. */
  sealed(c: Pick<StoredCredential, 'id' | 'provider' | 'account'>, value: string): Sealed {
    return this.opts.sealer.seal(value, sealedFor(c));
  }

  /** A root credential's value, for the server's own calls to the provider; nothing while an admin hasn't confirmed it. */
  valueOf(c: StoredCredential): string | undefined {
    return c.unconfirmed ? undefined : this.opts.sealer.unseal(c.enc, sealedFor(c));
  }

  /**
   * What's in it whether or not it's confirmed, to keep it off screens and to check it when an admin does.
   * `old`: sealed the way Secrets are, with nothing to say what it's for, so it may be somebody's copy of any
   * of those.
   */
  opened(c: StoredCredential): { value: string; old: boolean } | undefined {
    const value = this.opts.sealer.unseal(c.enc, sealedFor(c));
    if (value !== undefined) return { value, old: false };
    const old = c.unconfirmed ? this.opts.sealer.unsealOld(c.enc) : undefined;
    return old === undefined ? undefined : { value: old, old: true };
  }

  private peek = (c: StoredCredential) => this.opened(c)?.value;

  // --- Saving ---------------------------------------------------------------------------------------

  /** Saves everything, signed; false when it couldn't. */
  save(): boolean {
    if (this.unreadable) return false;
    const over = this.data.requests.filter(isOver);
    if (over.length > PAST_KEPT) {
      const drop = new Set(over.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0)).slice(0, over.length - PAST_KEPT));
      this.data.requests = this.data.requests.filter((r) => !drop.has(r));
    }
    const { sealer, dataDir } = this.opts;
    const file: Saved = {
      ...this.data,
      gen: ++this.gen,
      // The refused ones keep what they had for a signature, never a new one.
      policies: [
        ...this.data.policies.map((p) => ({ ...p, mac: sealer.sign(policyText(p, this.credential(p.credentialId))) })),
        ...this.refused.map((p) => {
          // Saved as it was signed, still marked as waiting for an admin (the mark isn't in what's signed).
          const once = this.signedOnce.get(p.id);
          return once ? { ...once, unconfirmed: true as const } : p.tampered ? { ...p, mac: '' } : p;
        }),
      ],
      requests: this.data.requests.map((r) => (isOver(r) ? r : { ...r, mac: sealer.sign(requestText(r)) })),
    };
    let err: Error | undefined;
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      // What it takes to revoke the keys that are out goes first, so it never lags behind keys.json.
      this.recovery.write(this.open());
      const counter = { gen: this.gen, file: writeOwn(this.file, JSON.stringify({ ...file, mac: sealer.sign(fileText(file)) }, null, 2)) };
      writeOwn(this.counterFile, JSON.stringify({ ...counter, mac: sealer.sign(counterText(counter)) }, null, 2));
    } catch (e) {
      err = e as Error;
    }
    if (err) console.error(`agent-office: couldn't save ${this.file}: ${err.message}`);
    this.opts.changed?.();
    return !err;
  }

  /** Every key that's out at a provider, and what it was made with: the recovery record (recovery.ts). */
  private open(): OpenKey[] {
    const out: OpenKey[] = this.data.requests.flatMap((r) => {
      const c = this.credential(r.credentialId);
      return !isOver(r) && r.tokenId && c ? [{ request: r.id, credential: c.id, provider: c.provider, account: c.account, enc: c.enc, tokenId: r.tokenId }] : [];
    });
    return [...out, ...this.orphans.filter((o) => !out.some((k) => k.tokenId === o.tokenId))];
  }

  /** An orphan's root credential, opened only to revoke it: never anything sealed another way. */
  orphanRoot(o: OpenKey): string | undefined {
    return this.opts.sealer.unseal(o.enc, sealedFor({ id: o.credential, provider: o.provider, account: o.account }));
  }

  /** Adds a line to the history, with any value the office knows blanked out of it. */
  note(event: KeyAuditEvent, by: KeyBy, what: string, id?: string): void {
    this.history.add({ at: this.now(), event, by: by.name, from: by.from, what: this.opts.mask?.(what) ?? what, ...(id ? { id } : {}) });
    this.opts.changed?.();
  }

  credential(id: string): StoredCredential | undefined {
    return this.data.credentials.find((c) => c.id === id);
  }

  request(id: string): StoredRequest | undefined {
    return this.data.requests.find((r) => r.id === id);
  }
}

/** A value's last four characters, unless that would give much of it away. */
export const lastFour = (value: string) => (value.length >= 12 && !/\s/.test(value.slice(-4)) ? value.slice(-4) : '');
