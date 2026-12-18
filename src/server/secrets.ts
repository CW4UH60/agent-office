// ☰ → Secrets: tokens and keys the office keeps, and which workers get them.
//
// An admin adds a secret (an environment variable, a file, or a GitLab identity) and says who gets
// it with rules: an agent provider, a floor, one worker, or any mix. Anyone with an account can keep
// personal ones too, which only their own workers get (secrets-owners.ts). A worker gets what's
// granted to it when it starts (see WorkerManager.launch), so a new value or a new grant reaches a
// running worker when it's restarted; the Secrets window says who is behind, and restarts them.
//
// Values are write-only from the browser's side: they come in, and never go back out. On disk they
// are encrypted (AES-256-GCM) with a key from the office's environment (AGENT_OFFICE_SECRETS_KEY,
// which deploy/provision.sh keeps in a root-only file) or, without one, a key file beside them.
// What a worker's terminal prints is passed through `masker`, which blanks out any value it knows.
//
// This keeps secrets out of repositories, chat and screens, and gives each worker only what it was
// granted. It is not a wall between workers: they all run as the office's own user, so one that
// goes looking can read another's environment (see docs/secrets.md).
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SecretAudit, SecretDraft, SecretHolder, SecretInfo, SecretKind, SecretsState } from '../shared/protocol.js';
import { fillEnv } from './secrets-env.js';
import { maskText, needlesOf, streamMasker, type Masker } from './secrets-mask.js';
import { badRules, mayChange, OFFICE, ownerOfNew, sees, type SecretViewer, MAX_PERSONAL } from './secrets-owners.js';
import { badEnvName, clean, cleanRules, gitlabUser, grantedTo, hintOf, HOST, label, MAX_SECRETS, MAX_VALUE, type GitLabLookup, type Saved, type SecretScene, type SecretTarget, type Stored } from './secrets-rules.js';
import { parseKey, seal, signingSealer, unseal, type Sealed, type SigningSealer } from './secrets-seal.js';

export { gitlabTokenVar } from './secrets-env.js';
export { needlesOf, type Masker } from './secrets-mask.js';
export { OFFICE, viewerOf, type SecretViewer } from './secrets-owners.js';
export { gitlabUser, type GitLabIdentity, type GitLabLookup, type SecretScene, type SecretTarget } from './secrets-rules.js';
export { parseKey } from './secrets-seal.js';


/** A personal value shorter than this is never blanked on screens (see needles). */
const MASK_MIN_PERSONAL = 12;const AUDIT_KEPT = 1000;
const AUDIT_SHOWN = 60;
const day = 86_400_000;

/** A GitLab identity with its token, as the office signs in with it. */
export interface GitLabLogin {
  host: string;
  username: string;
  token: string;
}

export class Secrets {
  private file: string;
  private auditFile: string;
  private filesDir: string;
  private data: Saved = { v: 1, secrets: [], delivered: {}, retired: [] };
  private audit: SecretAudit[] = [];
  /** The key new values are sealed with first, then any other that may open an older one. */
  private keys: Buffer[];
  readonly keyFrom: 'env' | 'file';
  private needleCache?: string[];
  /** Values other parts of the office want hidden too, by a name of theirs (see hideAlso). */
  private also = new Map<string, string>();
  /** When each secret running out was last said, so it's said once a day. */
  private warned = new Map<string, number>();
  /** The state file couldn't be read: nothing is written over it. */
  private unreadable = false;

  constructor(
    dataDir: string,
    envKey?: string,
    private lookup: GitLabLookup = gitlabUser,
    private now: () => number = Date.now,
  ) {
    this.file = path.join(dataDir, 'secrets.json');
    this.auditFile = path.join(dataDir, 'secrets-audit.jsonl');
    this.filesDir = path.join(dataDir, 'secret-files');
    const keyFile = path.join(dataDir, 'secrets.key');
    const fromEnv = parseKey(envKey);
    if (envKey && !fromEnv) console.error('agent-office: AGENT_OFFICE_SECRETS_KEY is not 64 hex characters or 32 bytes of base64 — using a key file instead');
    let fromFile: Buffer | undefined;
    try {
      if (existsSync(keyFile)) fromFile = parseKey(readFileSync(keyFile, 'utf8'));
    } catch {
      // unreadable: as if it weren't there
    }
    if (!fromEnv && !fromFile) {
      fromFile = randomBytes(32);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(keyFile, fromFile.toString('hex'), { mode: 0o600 });
    }
    this.keys = [fromEnv, fromFile].filter((k): k is Buffer => !!k);
    this.keyFrom = fromEnv ? 'env' : 'file';
    this.load();
  }

  private load() {
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>;
        this.data = {
          v: 1,
          secrets: Array.isArray(raw.secrets) ? raw.secrets.filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string' && s.enc && Array.isArray(s.rules)) : [],
          delivered: raw.delivered && typeof raw.delivered === 'object' ? raw.delivered : {},
          retired: Array.isArray(raw.retired) ? raw.retired : [],
        };
      } catch (err) {
        this.unreadable = true;
        console.error(`agent-office: ${this.file} couldn't be read, so no secrets are given out until it's fixed: ${(err as Error).message}`);
      }
    }
    try {
      if (existsSync(this.auditFile)) {
        const lines = readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean);
        this.audit = lines.slice(-AUDIT_KEPT).flatMap((l) => {
          try {
            return [JSON.parse(l) as SecretAudit];
          } catch {
            return [];
          }
        });
        if (lines.length > AUDIT_KEPT * 2) writeFileSync(this.auditFile, `${this.audit.map((a) => JSON.stringify(a)).join('\n')}\n`, { mode: 0o600 });
      }
    } catch {
      // the history is a nicety
    }
  }

  private persist() {
    this.needleCache = undefined;
    if (this.unreadable) return;
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      console.error(`agent-office: couldn't save ${this.file}: ${(err as Error).message}`);
    }
  }

  /** Adds to the history; `owner` is the account whose personal secret it was about. */
  private note(by: string, what: string, owner?: string) {
    const entry: SecretAudit = { at: this.now(), by, what, ...(owner ? { owner } : {}) };
    this.audit.push(entry);
    if (this.audit.length > AUDIT_KEPT) this.audit.splice(0, this.audit.length - AUDIT_KEPT);
    try {
      appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // the history is a nicety
    }
  }

  private valueOf(s: { enc: Sealed }): string | undefined {
    return unseal(this.keys, s.enc);
  }

  /** The secrets a worker gets (see grantedTo: never another account's). */
  private granted(t: SecretTarget): Stored[] {
    return grantedTo(this.data.secrets, t);
  }

  private loginOf(s: Stored | undefined): GitLabLogin | undefined {
    const token = s?.kind === 'gitlab' && s.gitlab ? this.valueOf(s) : undefined;
    return token !== undefined && s?.gitlab ? { host: s.gitlab.host, username: s.gitlab.username, token } : undefined;
  }

  /**
   * The office-wide GitLab identities kept for `host` (every host's, with none named), for the
   * office's own look at a project there (remote-floors.ts) and a floor's boards. Never a personal
   * one: that would show everyone what only its owner may see, under their name.
   */
  gitlabTokens(host?: string): GitLabLogin[] {
    return this.data.secrets.flatMap((s) => {
      const l = !s.owner && (!host || s.gitlab?.host === host) ? this.loginOf(s) : undefined;
      return l ? [l] : [];
    });
  }

  /** The GitLab identity on `host` a worker gets (the one it pushes and opens merge requests as), if any. */
  loginFor(t: SecretTarget, host: string): GitLabLogin | undefined {
    return this.loginOf(this.granted(t).find((s) => s.kind === 'gitlab' && s.gitlab?.host === host));
  }

  /**
   * The GitLab identity board actions on `host`'s floors act as: `account`'s own, if they ticked
   * "Board actions act as me" on it, else the office-wide one an admin picked, if any.
   */
  boardsToken(host: string, account?: string): GitLabLogin | undefined {
    const picked = (owner: string | undefined) => this.data.secrets.find((x) => x.kind === 'gitlab' && x.boards && x.owner === owner && x.gitlab?.host === host);
    return (account ? this.loginOf(picked(account)) : undefined) ?? this.loginOf(picked(undefined));
  }

  /**
   * Puts what's granted to a worker in the environment it's about to start with, and remembers what
   * it got. Returns what it was given, by name.
   */
  apply(t: SecretTarget, env: Record<string, string>): string[] {
    this.clearFiles(t.id);
    const mine = this.granted(t);
    const { items, given } = fillEnv(mine, env, (s) => this.valueOf(s), (name, value) => this.writeFile(t.id, name, value));
    const had = this.data.delivered[t.id];
    if (given.length) this.data.delivered[t.id] = { name: t.name, floor: t.floor, at: this.now(), items };
    else delete this.data.delivered[t.id];
    if (given.length || had) {
      this.prune();
      this.persist();
    }
    if (given.length) this.note('office', `${t.name} started with ${given.join(', ')}`, mine.some((s) => s.owner) ? t.owner : undefined);
    return given;
  }

  private writeFile(workerId: string, name: string, value: string): string | undefined {
    try {
      const dir = path.join(this.filesDir, workerId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, name);
      writeFileSync(file, value, { mode: 0o600 });
      return file;
    } catch (err) {
      console.error(`agent-office: couldn't write the ${name} secret's file: ${(err as Error).message}`);
      return undefined;
    }
  }

  private clearFiles(workerId: string) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workerId)) return;
    try {
      rmSync(path.join(this.filesDir, workerId), { recursive: true, force: true });
    } catch {
      // nothing there
    }
  }

  /** Seals a value under the office's key, for other parts of the office that keep a secret on disk (machine-keys.ts). */
  sealText(text: string): Sealed {
    return seal(this.keys[0], text);
  }

  unsealText(enc: Sealed): string | undefined {
    return unseal(this.keys, enc);
  }

  /** The same, and signing, with keys made from the office's for that part alone (the key vault). */
  sealerFor(purpose: string): SigningSealer {
    return signingSealer(this.keys, purpose);
  }

  /** A worker left the office: what it held goes with it. */
  workerGone(workerId: string) {
    this.clearFiles(workerId);
    if (!this.data.delivered[workerId]) return;
    delete this.data.delivered[workerId];
    this.prune();
    this.persist();
  }

  /** Forgets what workers that aren't in the office any more were given (they left while it was down). */
  forgetAllBut(workerIds: Set<string>) {
    let changed = false;
    for (const id of Object.keys(this.data.delivered)) {
      if (workerIds.has(id)) continue;
      delete this.data.delivered[id];
      this.clearFiles(id);
      changed = true;
    }
    if (!changed) return;
    this.prune();
    this.persist();
  }

  /** Drops retired values no running worker holds any more. */
  private prune() {
    const held = new Set<string>();
    for (const d of Object.values(this.data.delivered)) for (const [id, v] of Object.entries(d.items)) held.add(`${id}@${v}`);
    this.data.retired = this.data.retired.filter((r) => held.has(`${r.id}@${r.version}`));
  }

  /** Keeps a value that's being replaced or deleted for as long as a worker still holds it, to hide it on screens. */
  private retire(s: Stored) {
    const held = Object.values(this.data.delivered).some((d) => d.items[s.id] === s.version);
    if (held) this.data.retired.push({ id: s.id, version: s.version, enc: s.enc });
  }

  /**
   * Adds a secret or changes one, for `who` (an admin: office-wide ones, or their own; anyone else:
   * only their own). `workers` are the office's workers and whose they are, to check a personal
   * secret's rules against. Returns its id, or what's wrong with the draft.
   */
  async save(by: string, raw: SecretDraft, who: SecretViewer = OFFICE, workers: { id: string; owner?: string }[] = []): Promise<{ id: string } | string> {
    if (this.unreadable) return "The office's secrets file can't be read; nothing was saved";
    if (!raw || typeof raw !== 'object') return 'Nothing to save';
    const existing = raw.id ? this.data.secrets.find((s) => s.id === raw.id) : undefined;
    // Someone else's personal secret is "gone" to them, as if it weren't there at all.
    if (raw.id && (!existing || !sees(who, existing))) return 'That secret is gone';
    const denied = existing && mayChange(who, existing);
    if (denied) return denied;
    const kind: SecretKind = existing ? existing.kind : raw.kind === 'file' || raw.kind === 'gitlab' ? raw.kind : 'env';
    const whose = existing ? { owner: existing.owner } : ownerOfNew(who, raw.personal, this.data.secrets);
    if (typeof whose === 'string') return whose;
    const owner = whose.owner;
    if (!existing && !owner && this.data.secrets.filter((s) => !s.owner).length >= MAX_SECRETS) return `An office keeps at most ${MAX_SECRETS} secrets`;

    const rules = cleanRules(raw.rules);
    const badRule = owner && badRules(rules, owner, workers, existing?.rules);
    if (badRule) return badRule;
    const note = clean(raw.note, 200) || undefined;
    const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0 ? Math.floor(raw.expiresAt) : undefined;
    const boards = kind === 'gitlab' && raw.boards === true ? (true as const) : undefined;

    let value = typeof raw.value === 'string' ? raw.value : '';
    if (kind !== 'file') value = value.trim();
    if (Buffer.byteLength(value) > MAX_VALUE) return `A secret holds at most ${MAX_VALUE / 1024} KB`;
    if (!existing && !value.trim()) return 'Paste the value';
    if (kind !== 'file' && /[\r\n\0]/.test(value)) return 'A value with several lines goes in a File secret';
    if (value.includes('\0')) return "A value can't hold a NUL character";

    let name = existing?.name ?? '';
    let gitlab = existing?.gitlab;
    if (kind === 'gitlab') {
      name = 'GITLAB_TOKEN';
      const host = (clean(raw.host, 260) || existing?.gitlab?.host || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
      if (!HOST.test(host)) return 'Type the GitLab host, like gitlab.example.com';
      // Who the token is comes from GitLab itself, so commits and merge requests link to that user.
      if (value || host !== existing?.gitlab?.host) {
        const token = value || (existing ? this.valueOf(existing) : undefined);
        if (!token) return 'Paste the token again';
        const identity = await this.lookup(host, token);
        if (typeof identity === 'string') return identity;
        gitlab = { host, ...identity };
      }
    } else {
      name = clean(raw.name, 80) || name;
      const bad = badEnvName(name, !!owner);
      if (bad) return bad;
    }

    // The await above let other saves in: look the secret up again.
    const s = existing ? this.data.secrets.find((x) => x.id === existing.id) : undefined;
    if (existing && !s) return 'That secret is gone';
    // And count again: a slow GitLab lookup mustn't let a burst of saves past the limit.
    if (!s && owner && this.data.secrets.filter((x) => x.owner === owner).length >= MAX_PERSONAL) return `You can keep at most ${MAX_PERSONAL} secrets of your own`;
    const at = this.now();
    // One per host among the office-wide ones, and one per host among each person's own.
    if (boards) for (const o of this.data.secrets) if (o !== s && o.owner === owner && o.gitlab?.host === gitlab?.host) delete o.boards;
    if (!s) {
      const made: Stored = { id: randomBytes(8).toString('hex'), kind, name, note, expiresAt, rules, version: 1, enc: seal(this.keys[0], value), hint: hintOf(kind, value), createdBy: by, createdAt: at, gitlab, boards, ...(owner ? { owner } : {}) };
      this.data.secrets.push(made);
      this.persist();
      this.note(by, `added ${owner ? 'their own ' : ''}${label(made)}${rules.length ? '' : ' (granted to nobody yet)'}`, owner);
      return { id: made.id };
    }
    const changes: string[] = [];
    if (value) {
      this.retire(s);
      s.enc = seal(this.keys[0], value);
      s.hint = hintOf(kind, value);
      s.version += 1;
      s.rotatedBy = by;
      s.rotatedAt = at;
      changes.push('new value');
    }
    if (name !== s.name) changes.push(`renamed from ${s.name}`);
    if (JSON.stringify(rules) !== JSON.stringify(s.rules)) changes.push('grants changed');
    if (expiresAt !== s.expiresAt) changes.push(expiresAt ? 'expiry set' : 'expiry cleared');
    if (gitlab?.host !== s.gitlab?.host) changes.push(`host ${gitlab?.host}`);
    if (boards !== s.boards) changes.push(boards ? 'board actions act as it' : 'board actions no longer act as it');
    s.name = name;
    s.note = note;
    s.expiresAt = expiresAt;
    s.rules = rules;
    s.gitlab = gitlab;
    s.boards = boards;
    this.warned.delete(s.id);
    this.persist();
    if (changes.length) this.note(by, `${value ? 'rotated' : 'changed'} ${label(s)}: ${changes.join(', ')}`, owner);
    return { id: s.id };
  }

  /** Deletes a secret, if `who` may. Workers that were started with it keep it until they restart. */
  remove(by: string, id: string, who: SecretViewer = OFFICE): string | undefined {
    const i = this.data.secrets.findIndex((s) => s.id === id);
    if (i < 0 || !sees(who, this.data.secrets[i])) return 'That secret is gone';
    const denied = mayChange(who, this.data.secrets[i]);
    if (denied) return denied;
    const [s] = this.data.secrets.splice(i, 1);
    this.retire(s);
    this.warned.delete(id);
    this.persist();
    this.note(by, `deleted ${label(s)}`, s.owner);
    return undefined;
  }

  /**
   * Deletes the personal secrets of accounts that aren't in `keep` (revoked, or deleted from the
   * terminal while the office was closed). Returns how many went.
   */
  forgetOwnersBut(keep: Set<string>, by = 'office'): number {
    const gone = this.data.secrets.filter((s) => s.owner !== undefined && !keep.has(s.owner));
    if (!gone.length) return 0;
    for (const s of gone) {
      this.retire(s);
      this.warned.delete(s.id);
    }
    this.data.secrets = this.data.secrets.filter((s) => !gone.includes(s));
    this.persist();
    // For the admins' history, so without what they were.
    this.note(by, `deleted ${gone.length} personal secret${gone.length === 1 ? '' : 's'}: their account is gone`);
    return gone.length;
  }

  /** An account was revoked: its personal secrets go with it. */
  ownerGone(account: string, by = 'office'): number {
    return this.forgetOwnersBut(new Set(this.data.secrets.flatMap((s) => (s.owner && s.owner !== account ? [s.owner] : []))), by);
  }

  /** Says in the history that someone restarted workers to hand them their secrets. */
  restarted(by: string, names: string[], owner?: string) {
    if (names.length) this.note(by, `restarted ${names.join(', ')} to pick up ${names.length === 1 ? 'its' : 'their'} secrets`, owner);
  }

  /** Where each running worker stands on a secret (see SecretHolder). */
  private holders(s: Stored | undefined, id: string, scene: SecretScene): SecretHolder[] {
    const out: SecretHolder[] = [];
    const readable = !!s && this.valueOf(s) !== undefined;
    for (const w of scene.workers) {
      if (!w.running) continue; // one that's asleep gets today's secrets when it wakes
      const got = this.data.delivered[w.id]?.items[id];
      const due = readable && this.granted(w).some((g) => g.id === id);
      const status = due ? (got === s!.version ? 'current' : got !== undefined ? 'old' : 'missing') : got !== undefined ? 'revoked' : undefined;
      if (status) out.push({ workerId: w.id, name: w.name, floor: w.floor, status });
    }
    return out;
  }

  /**
   * The running workers that don't hold what they should: of one secret, or of any (a deleted one
   * included), as far as `who` may see. Anyone but an admin hears only of their own workers.
   */
  behind(scene: SecretScene, id?: string, who: SecretViewer = OFFICE): SecretHolder[] {
    const ids = id ? [id] : [...new Set([...this.data.secrets.map((s) => s.id), ...Object.values(this.data.delivered).flatMap((d) => Object.keys(d.items))])];
    const theirs = who.admin ? scene : { ...scene, workers: scene.workers.filter((w) => w.owner !== undefined && w.owner === who.account) };
    const seen = new Map<string, SecretHolder>();
    for (const sid of ids) {
      const s = this.data.secrets.find((x) => x.id === sid);
      if (s && !sees(who, s)) continue;
      for (const h of this.holders(s, sid, theirs)) if (h.status !== 'current' && !seen.has(h.workerId)) seen.set(h.workerId, h);
    }
    return [...seen.values()];
  }

  /**
   * What `who` sees: an admin, the office-wide secrets and their own, and how many others keep;
   * anyone else, only their own, their own workers and their own part of the history.
   */
  state(scene: SecretScene, who: SecretViewer = OFFICE): SecretsState {
    const secrets: SecretInfo[] = this.data.secrets.filter((s) => sees(who, s)).map((s) => ({
      id: s.id,
      kind: s.kind,
      name: s.name,
      note: s.note,
      hint: s.hint,
      expiresAt: s.expiresAt,
      rules: s.rules,
      version: s.version,
      createdBy: s.createdBy,
      createdAt: s.createdAt,
      rotatedBy: s.rotatedBy,
      rotatedAt: s.rotatedAt,
      gitlab: s.gitlab,
      ...(s.boards ? { boards: true as const } : {}),
      ...(s.owner ? { personal: true as const } : {}),
      unreadable: this.valueOf(s) === undefined || undefined,
      holders: this.holders(s, s.id, scene),
    }));
    const { agents, floors } = scene;
    const mine = (w: { owner?: string }) => !!who.account && w.owner === who.account;
    const workers = scene.workers.filter((w) => who.admin || mine(w)).map(({ running: _running, owner: _owner, ...w }) => (mine({ owner: _owner }) ? { ...w, mine: true as const } : w));
    // Their own part of the history, and for admins the office-wide part: never what someone else keeps.
    const audit = this.audit.filter((a) => (a.owner === undefined ? who.admin : a.owner === who.account)).slice(-AUDIT_SHOWN).reverse();
    const othersPersonal = who.admin ? this.data.secrets.filter((s) => s.owner !== undefined && s.owner !== who.account).length : undefined;
    return { secrets, targets: { agents, floors, workers }, audit, keyFrom: this.keyFrom, ...(othersPersonal ? { othersPersonal } : {}) };
  }

  /**
   * The secrets running out within a week (or already) that haven't been said in the last day.
   * Asking counts as saying them, so `heard` says whether there's someone in to tell (a personal
   * one's owner, or an admin): one nobody would hear keeps for later.
   */
  expiring(within = 7 * day, heard: (owner?: string) => boolean = () => true): { name: string; expiresAt: number; owner?: string }[] {
    const at = this.now();
    const out: { name: string; expiresAt: number; owner?: string }[] = [];
    for (const s of this.data.secrets) {
      if (!s.expiresAt || s.expiresAt - at > within) continue;
      if (at - (this.warned.get(s.id) ?? 0) < day || !heard(s.owner)) continue;
      this.warned.set(s.id, at);
      out.push({ name: s.kind === 'gitlab' ? `${s.gitlab?.username ?? 'GitLab'}@${s.gitlab?.host ?? ''}` : s.name, expiresAt: s.expiresAt, ...(s.owner ? { owner: s.owner } : {}) });
    }
    return out;
  }

  // -----------------------------------------------------------------------------------------------
  // Hiding values on screens: every secret's, personal ones included, whoever's screen it is.

  /** Hides a value another part of the office knows (keys/) on screens as well, until `name` is given none. */
  hideAlso(name: string, value?: string) {
    if (value === undefined) this.also.delete(name);
    else this.also.set(name, value);
    this.needleCache = undefined;
  }

  /** Every string to blank out: each value there is, and each a running worker still holds. Longest first. */
  private needles(): string[] {
    if (this.needleCache) return this.needleCache;
    const all = new Set<string>();
    for (const s of [...this.data.secrets, ...this.data.retired]) {
      const v = this.valueOf(s);
      // A person's own short value isn't blanked on everyone's screens: any word could be made one.
      if (v !== undefined) for (const n of needlesOf(v)) if (!('owner' in s && s.owner) || n.length >= MASK_MIN_PERSONAL) all.add(n);
    }
    for (const v of this.also.values()) for (const n of needlesOf(v)) all.add(n);
    return (this.needleCache = [...all].sort((a, b) => b.length - a.length));
  }

  /** `text` with every value it shows blanked out, dot for character, so nothing on a screen moves. */
  mask(text: string): string {
    return maskText(text, this.needles());
  }

  /** The same for a terminal's output as it streams (see secrets-mask.ts). */
  masker(emit: (data: string) => void): Masker {
    return streamMasker(() => this.needles(), emit);
  }
}
