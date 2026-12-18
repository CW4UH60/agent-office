// Hand-offs (⚙️ Settings → Workers): when a worker opens a pull request, or finishes a task, the
// office seats another worker, on the agent the rule says, with what the first one did, to review it,
// test it, or do what the rule says. "When Claude opens a PR, Codex reviews it." The rules are kept in
// .agent-office/handoffs.json with what has already set each one off, so nothing is handed over twice.
//
// The office looks every few seconds (startHandoffs). A rule turned on (or added) doesn't go back over
// what already happened: what would set it off then is marked as done. Workers a hand-off seated never
// set one off themselves, so two rules can't hand work back and forth for ever.
//
// With accounts, a rule belongs to whoever made it: the account that receives the work, whose
// sign-ins its workers run on. Work from another account's worker comes in only as links and a
// short note (see handoff-payload.ts), and runs by itself only when the receiver trusts the sender;
// otherwise it waits for the receiver's OK here, for a week at most.

import { randomBytes } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { HandoffDo, HandoffRule, HandoffRuleInput, HandoffsState, HandoffWhen, PendingHandoff, WorkerInfo } from '../shared/protocol.js';
import { isAgentEffort, isAgentProvider, PROVIDER_META, type AgentProvider } from '../shared/providers.js';
import { DESK_BY_ID } from '../shared/layout.js';
import { validateWorkerEffort, validateWorkerModel } from './agents.js';
import { OFFICE, principal } from './handoff-payload.js';

const MAX_RULES = 20;
/** How many of the things that set rules off are remembered (oldest forgotten first). */
const MAX_FIRED = 2000;
const WHENS: readonly HandoffWhen[] = ['pr', 'done', 'asked'];
const DOS: readonly HandoffDo[] = ['review', 'test', 'custom'];
/** How long a hand-off waits for its receiver's OK, and how many wait for each. */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_PENDING = 50;
const MAX_TRUST = 100;

/** A hand-off waiting for its receiver's OK, with whose it is. */
type Waiting = PendingHandoff & { owner: string };

/** A floor, as the rules see it: its id, its workers and whose each one is. */
export interface HandoffFloor {
  id: string;
  workers: WorkerInfo[];
  /** The account a worker runs as (undefined: the office); everyone's the office's when missing. */
  ownerOf?: (id: string) => string | undefined;
}

/** A rule set off by a worker: what to hand over, and the key that marks it done. */
export interface Due {
  rule: HandoffRule;
  floor: string;
  worker: WorkerInfo;
  /** The worker's owner. */
  from?: string;
  key: string;
}

/**
 * Whether work from `from`'s worker comes to the rule's owner as from another account: only an
 * account's rule can say so. A building-wide rule takes everyone's, as it always has.
 */
export const crossAccount = (rule: HandoffRule, from: string | undefined) => rule.owner !== undefined && principal(from) !== rule.owner;

/** Whether the rule's `source` lets `from`'s workers set it off. */
export function fromSource(rule: HandoffRule, from: string | undefined): boolean {
  if (rule.owner === undefined) return true;
  const src = rule.source ?? 'mine';
  if (src === 'anyone') return true;
  if (src === 'mine') return principal(from) === rule.owner;
  return principal(from) === src;
}

/** What sets a rule off on `w` now, as a key, or undefined when nothing does (or it can't set any off). */
export function eventKey(when: HandoffWhen, w: WorkerInfo): string | undefined {
  if (when === 'asked') return undefined;
  if (when === 'pr') return w.pr ? `pr:${w.id}:${w.pr.number}` : undefined;
  // Finished: at rest after having worked, once per task it was on.
  if (w.status !== 'done' || !w.workedMs) return undefined;
  const task = w.task?.name ?? w.prompt?.slice(0, 80) ?? '';
  return `done:${w.id}:${task}`;
}

/** Whether a worker can set hand-offs off at all: an agent at a desk, not a board agent or at the meeting table. */
function canHandOff(w: WorkerInfo): boolean {
  return w.kind === 'agent' && !w.meeting && !DESK_BY_ID.get(w.deskId)?.station;
}

export class Handoffs {
  private rules: HandoffRule[] = [];
  private fired: string[] = [];
  /** The workers a hand-off seated, by id. */
  private seated: string[] = [];
  /** The worker each seated one may report back to with `office-workers tell`, by the seated one's id. */
  private back: Record<string, string> = {};
  /** Whom each account (or the office) trusts, by its id. */
  private trust: Record<string, string[]> = {};
  private waiting: Waiting[] = [];
  private file: string;

  constructor(
    dataDir: string,
    private onState: (state: HandoffsState) => void,
    /** Whether an account is still there. A rule whose owner has gone is kept, switched off, for an admin to decide on. */
    private isAccount: (id: string) => boolean = () => true,
  ) {
    this.file = path.join(dataDir, 'handoffs.json');
    this.restore();
  }

  /** Every rule: the building's view, for the office itself (and the shared password). */
  state(): HandoffsState {
    return { rules: this.rules.map((r) => ({ ...r })) };
  }

  /**
   * What one person sees: their own rules and the building-wide ones (every rule, for an admin),
   * whom they trust, and what waits for their OK. `account` undefined is the shared password.
   */
  view(account: string | undefined, admin: boolean, people: { id: string; name: string }[]): HandoffsState {
    this.expire();
    const me = principal(account);
    const rules = this.rules.filter((r) => admin || r.owner === undefined || r.owner === account).map((r) => ({ ...r, ...(this.orphan(r) ? { orphan: true as const } : {}) }));
    const pending = this.waiting.filter((p) => p.owner === me).map(({ owner: _o, ...p }) => ({ ...p, worker: { ...p.worker } }));
    return { rules, ...(account ? { you: account } : {}), trust: [...(this.trust[me] ?? [])], pending, people };
  }

  /** Whether a rule's owner has gone: it sets nothing off until an admin takes it over or takes it away. */
  orphan(r: HandoffRule): boolean {
    return r.owner !== undefined && !this.isAccount(r.owner);
  }

  /**
   * An admin takes over a rule whose owner has gone: as their own (`owner`), or building-wide
   * (undefined). It stays off until they turn it on, having read what it does.
   */
  adopt(id: string, owner: string | undefined, by: string): HandoffRule | string {
    const i = this.rules.findIndex((r) => r.id === id);
    if (i < 0) return 'That hand-off is gone: someone took it away';
    const r = this.rules[i];
    if (!this.orphan(r)) return 'That hand-off still has its owner';
    if (owner === undefined && r.when === 'asked') return 'Only an account can take work handed to it: make it yours, or take it away';
    if (this.count(owner) >= MAX_RULES) return `At most ${MAX_RULES} hand-offs${owner === undefined ? ' for the building' : ' each'}`;
    const { owner: _o, source, ...rest } = r;
    // A rule that took work from one named account goes back to the new owner's own workers.
    const next: HandoffRule = { ...rest, ...(owner !== undefined ? { owner, ...(source && source !== 'mine' && source !== 'anyone' ? {} : source ? { source } : {}) } : {}), on: false, by, at: Date.now() };
    this.rules[i] = next;
    this.changed();
    return next;
  }

  /** How many rules `owner` has (undefined: the building-wide ones). */
  private count(owner: string | undefined): number {
    return this.rules.filter((r) => r.owner === owner).length;
  }

  /**
   * Lets go of what belonged to accounts that have gone, or named them: their trust lists, their
   * place on other people's, and hand-offs waiting for or from them. Their rules stay (see orphan).
   */
  tidy(): boolean {
    const here = (who: string) => who === OFFICE || this.isAccount(who);
    let changed = false;
    for (const [owner, list] of Object.entries(this.trust)) {
      const kept = here(owner) ? list.filter(here) : [];
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length) this.trust[owner] = kept;
      else delete this.trust[owner];
    }
    const waiting = this.waiting.filter((p) => here(p.owner) && here(p.from));
    if (waiting.length !== this.waiting.length) {
      this.waiting = waiting;
      changed = true;
    }
    if (changed) this.changed();
    return changed;
  }

  /** Whether `owner` (an account's id, or the office) trusts `who`. */
  trusts(owner: string, who: string): boolean {
    return owner === who || (this.trust[owner]?.includes(who) ?? false);
  }

  /** `owner` trusts `who` now (on), or no longer. Only an account keeps a list: the office's is nobody's to write. */
  setTrust(owner: string, who: string, on: boolean): string | undefined {
    if (owner === OFFICE) return 'Only an account keeps a list of accounts it trusts';
    if (owner === who) return 'You always trust yourself';
    const list = this.trust[owner] ?? [];
    if (on === list.includes(who)) return undefined;
    if (on && list.length >= MAX_TRUST) return `At most ${MAX_TRUST} accounts`;
    this.trust[owner] = on ? [...list, who] : list.filter((x) => x !== who);
    this.changed();
    return undefined;
  }

  /** The rule with this id, if `account` may change it: their own, or any for an admin. */
  editable(id: string, account: string | undefined, admin: boolean): HandoffRule | undefined {
    const r = this.rules.find((x) => x.id === id);
    return r && (admin || (r.owner !== undefined && r.owner === account)) ? r : undefined;
  }

  /** An account's rules for work handed to it with `office-workers handoff`, on `floor`, that take it from `from`. */
  askedRule(owner: string, floor: string, from: string | undefined): HandoffRule | undefined {
    return this.rules.find((r) => r.on && !this.orphan(r) && r.when === 'asked' && r.owner === owner && (!r.floor || r.floor === floor) && fromSource(r, from));
  }

  /** A hand-off waits for `owner`'s OK; the oldest go past MAX_PENDING. */
  addPending(owner: string, p: Omit<PendingHandoff, 'id' | 'at' | 'expires'>, now = Date.now()): PendingHandoff {
    const item: Waiting = { ...p, id: randomBytes(6).toString('hex'), at: now, expires: now + PENDING_TTL_MS, owner };
    this.waiting.push(item);
    const mine = this.waiting.filter((x) => x.owner === owner);
    if (mine.length > MAX_PENDING) {
      const drop = new Set(mine.slice(0, mine.length - MAX_PENDING));
      this.waiting = this.waiting.filter((x) => !drop.has(x));
    }
    this.changed();
    const { owner: _o, ...out } = item;
    return out;
  }

  /** Takes a waiting hand-off of `owner`'s off the list, to accept or decline it. */
  takePending(owner: string, id: string): PendingHandoff | undefined {
    this.expire();
    const i = this.waiting.findIndex((x) => x.id === id && x.owner === owner);
    if (i < 0) return undefined;
    const [{ owner: _o, ...p }] = this.waiting.splice(i, 1);
    this.changed();
    return p;
  }

  /** Puts back a hand-off taken to accept that couldn't be seated, as it was. */
  putBack(owner: string, p: PendingHandoff) {
    if (p.expires <= Date.now() || this.waiting.some((x) => x.id === p.id)) return;
    this.waiting.push({ ...p, owner });
    this.changed();
  }

  /** Hand-offs nobody said yes or no to in a week go. True when some did. */
  expire(now = Date.now()): boolean {
    const before = this.waiting.length;
    this.waiting = this.waiting.filter((x) => x.expires > now);
    if (this.waiting.length === before) return false;
    this.changed();
    return true;
  }

  /**
   * Adds a rule, or changes the one with its id; `floors` are what's in the building now, to mark
   * what already happened as done. A string says what's wrong with it.
   */
  save(input: HandoffRuleInput, by: string, providers: readonly AgentProvider[], floors: HandoffFloor[], owner?: string, admin = true): HandoffRule | string {
    const rule = readRule(input, providers);
    if (typeof rule === 'string') return rule;
    const i = input.id ? this.rules.findIndex((r) => r.id === input.id) : -1;
    if (input.id && i < 0) return 'That hand-off is gone: someone took it away';
    // Someone else's rule, or a building-wide one, is theirs (or the admins') to change.
    if (i >= 0 && !this.editable(this.rules[i].id, owner, admin)) return 'That hand-off is someone else’s';
    // A new rule is its maker's; a changed one stays whose it was.
    const whose = i >= 0 ? this.rules[i].owner : owner;
    if (i < 0 && this.count(whose) >= MAX_RULES) return `At most ${MAX_RULES} hand-offs${whose === undefined ? ' for the building' : ' each'}`;
    // Another person's rule runs on their sign-ins: an admin may switch it off (or take it away), never rewrite it.
    if (i >= 0 && whose !== undefined && whose !== owner) {
      if (this.orphan(this.rules[i])) return 'Its owner’s account is gone: make it yours or the building’s first, or take it away';
      if (rule.on) return 'That hand-off is someone else’s: you can turn it off or take it away, and only they change it';
      const off: HandoffRule = { ...this.rules[i], on: false, by, at: Date.now() };
      this.rules[i] = off;
      this.changed();
      return off;
    }
    if (whose === undefined && (rule.when === 'asked' || rule.source)) return rule.when === 'asked' ? 'Only an account can take work handed to it' : 'Only an account’s hand-offs say whose workers set them off';
    const saved: HandoffRule = { ...rule, ...(whose !== undefined ? { owner: whose } : {}), id: i >= 0 ? this.rules[i].id : randomBytes(4).toString('hex'), by, at: Date.now() };
    if (i >= 0) this.rules[i] = saved;
    else this.rules.push(saved);
    // What already happened doesn't set it off now.
    for (const d of this.matches(saved, floors)) this.markFired(d.key);
    this.changed();
    return saved;
  }

  remove(id: string): HandoffRule | undefined {
    const i = this.rules.findIndex((r) => r.id === id);
    if (i < 0) return undefined;
    const [gone] = this.rules.splice(i, 1);
    this.changed();
    return gone;
  }

  /** The rules set off now, each once. */
  due(floors: HandoffFloor[]): Due[] {
    const out: Due[] = [];
    for (const rule of this.rules) if (rule.on && !this.orphan(rule)) for (const d of this.matches(rule, floors)) if (!this.fired.includes(d.key)) out.push(d);
    return out;
  }

  /** It has been handed over (or tried): never again. */
  markFired(key: string) {
    if (this.fired.includes(key)) return;
    this.fired.push(key);
    if (this.fired.length > MAX_FIRED) this.fired.splice(0, this.fired.length - MAX_FIRED);
    this.persist();
  }

  /** A worker a hand-off seated: it never sets one off itself. `reportsTo` is the worker it may tell what it found, if any. */
  markSeated(id: string, reportsTo?: string) {
    this.seated.push(id);
    if (this.seated.length > MAX_FIRED) {
      for (const gone of this.seated.splice(0, this.seated.length - MAX_FIRED)) delete this.back[gone];
    }
    if (reportsTo) this.back[id] = reportsTo;
    this.persist();
  }

  isSeated(id: string): boolean {
    return this.seated.includes(id);
  }

  /** The worker `id` was seated to report back to, when it may. */
  reportsTo(id: string): string | undefined {
    return Object.hasOwn(this.back, id) ? this.back[id] : undefined;
  }

  private matches(rule: HandoffRule, floors: HandoffFloor[]): Due[] {
    const out: Due[] = [];
    for (const f of floors) {
      if (rule.floor && rule.floor !== f.id) continue;
      for (const w of f.workers) {
        if (!canHandOff(w) || this.seated.includes(w.id)) continue;
        if (rule.from && w.provider !== rule.from) continue;
        const from = f.ownerOf?.(w.id);
        if (!fromSource(rule, from)) continue;
        const ev = eventKey(rule.when, w);
        if (ev) out.push({ rule, floor: f.id, worker: w, ...(from !== undefined ? { from } : {}), key: `${rule.id}|${ev}` });
      }
    }
    return out;
  }

  private changed() {
    this.persist();
    this.onState(this.state());
  }

  private restore() {
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as { rules?: unknown[]; fired?: unknown[]; seated?: unknown[]; back?: unknown; trust?: unknown; pending?: unknown[] };
      const strs = (a: unknown) => (Array.isArray(a) ? a.filter((k): k is string => typeof k === 'string') : []);
      for (const r of s.rules ?? []) {
        const rule = readRule(r as HandoffRuleInput, undefined);
        const o = r as Partial<HandoffRule>;
        const owner = typeof o.owner === 'string' && o.owner ? { owner: o.owner } : {};
        if (typeof rule !== 'string' && typeof o.id === 'string') this.rules.push({ ...rule, ...owner, id: o.id, by: typeof o.by === 'string' ? o.by : 'someone', at: typeof o.at === 'number' ? o.at : 0 });
      }
      this.fired = strs(s.fired);
      this.seated = strs(s.seated);
      if (s.back && typeof s.back === 'object') for (const [k, v] of Object.entries(s.back)) if (typeof v === 'string') this.back[k] = v;
      if (s.trust && typeof s.trust === 'object') for (const [k, v] of Object.entries(s.trust)) this.trust[k] = strs(v);
      this.waiting = (s.pending ?? []).filter((p): p is Waiting => !!p && typeof p === 'object' && typeof (p as Waiting).id === 'string' && typeof (p as Waiting).owner === 'string' && typeof (p as Waiting).expires === 'number');
    } catch {
      // none yet
    }
  }

  private persist() {
    try {
      const { rules, fired, seated, back, trust, waiting: pending } = this;
      writeFileAtomic(this.file, JSON.stringify({ rules, fired, seated, back, trust, pending }, null, 2));
    } catch {
      // disk issues shouldn't take the office down
    }
  }
}

/** A rule from what was sent (or saved), checked; `providers` are the agents the office can hire (any it knows, when undefined). */
export function readRule(input: HandoffRuleInput, providers: readonly AgentProvider[] | undefined): Omit<HandoffRule, 'id' | 'by' | 'at'> | string {
  const r = (input ?? {}) as Partial<HandoffRuleInput>;
  if (!WHENS.includes(r.when as HandoffWhen)) return 'Say when: a worker opens a pull request (pr), finishes a task (done), or hands you work (asked)';
  if (!DOS.includes(r.do as HandoffDo)) return 'Say what the next worker does: review, test or custom';
  const hireable = (p: unknown): p is AgentProvider => isAgentProvider(p) && p !== 'visitor' && (!providers || providers.includes(p));
  if (!hireable(r.to)) return 'Say which agent it goes to';
  if (r.from !== undefined && r.from !== null && !isAgentProvider(r.from)) return 'Unknown agent to hand off from';
  const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : undefined;
  const modelError = validateWorkerModel('agent', r.to, model);
  if (modelError) return modelError;
  const effort = isAgentEffort(r.effort) ? r.effort : undefined;
  const effortError = validateWorkerEffort('agent', r.to, effort);
  if (effortError) return effortError;
  const text = typeof r.text === 'string' ? r.text.replace(/\r\n?/g, '\n').trim().slice(0, 4000) : '';
  if (r.do === 'custom' && !text) return 'Say what the next worker should do';
  const floor = typeof r.floor === 'string' && r.floor ? r.floor : undefined;
  const source = typeof r.source === 'string' && /^[\w-]{1,64}$/.test(r.source) ? r.source : undefined;
  return {
    on: r.on !== false,
    when: r.when as HandoffWhen,
    ...(r.from ? { from: r.from } : {}),
    to: r.to,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    do: r.do as HandoffDo,
    ...(r.do === 'custom' ? { text } : {}),
    ...(floor ? { floor } : {}),
    ...(source ? { source } : {}),
  };
}

/** The agent's name, for prompts and toasts: "Codex", "a visitor". */
export const agentName = (p: AgentProvider | undefined) => (p ? PROVIDER_META[p].name : 'an agent');

const quote = (s: string) =>
  s
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');

/**
 * The prompt for the worker a rule seats, from the worker that set it off: what that one was asked,
 * where its work is, what it says it did, and what to do with it. In the office's words for GitHub;
 * a GitLab floor's go through glabText.
 */
export function handoffPrompt(rule: HandoffRule, w: WorkerInfo, base?: string): string {
  const pr = w.pr;
  const branch = w.worktree?.branch;
  const from = w.worktree?.from ?? base;
  const asked = (w.prompt ?? w.task?.summary ?? w.task?.name ?? '').slice(0, 1500);
  const said = [w.task?.name && w.task.summary ? `${w.task.name}: ${w.task.summary}` : '', w.activity ?? ''].filter(Boolean).join('. ');
  const what = pr ? `opened pull request #${pr.number} (${pr.url})` : `finished a task${branch ? ` on branch ${branch}` : ''}`;
  const lines = [`🤝 Handed over by the office: ${w.name} (${agentName(w.provider)}) ${what}.`, ''];
  if (asked) lines.push(`What ${w.name} was asked to do:`, quote(asked), '');
  if (said) lines.push(`Where ${w.name} says it got to: ${said}`, '');
  const diff = pr ? `read its description and diff (\`gh pr view ${pr.number}\`, \`gh pr diff ${pr.number}\`)` : branch ? `look at what it changed (\`git log --oneline ${from ?? 'main'}..${branch}\`, \`git diff ${from ?? 'main'}...${branch}\`)` : 'look at what it changed';
  const where = pr ? `Check out its branch (\`gh pr checkout ${pr.number}\`)` : branch ? `Check out its branch (\`git checkout ${branch}\`; it's in ${w.name}'s worktree too)` : 'Find its work in the project';
  const leave = pr ? `on the pull request with \`gh pr comment ${pr.number}\`` : 'in your reply';
  const vars: Record<string, string> = { worker: w.name, pr: pr ? String(pr.number) : '', url: pr?.url ?? '', task: asked, branch: branch ?? '' };
  if (rule.do === 'review') {
    lines.push(
      `You're its reviewer. ${where}, ${diff}, and check that it does what was asked: look for bugs, missing tests, security problems and anything risky, and run the tests.`,
      `Leave your review ${leave}: a short summary, then each thing to change and why. Don't push to its branch.`,
    );
  } else if (rule.do === 'test') {
    lines.push(
      `You're its tester. ${where}, ${diff}, then run the whole test suite and try the change for real where you can (the build, the app, the edge cases the task suggests).`,
      `Report what passes and what fails, with how to reproduce each failure, ${leave}. Don't push to its branch.`,
    );
  } else {
    lines.push((rule.text ?? '').replace(/\{\{(\w+)\}\}/g, (m, k: string) => (Object.hasOwn(vars, k) ? vars[k] : m)));
  }
  lines.push('', `When you're done, tell ${w.name} what you found with \`office-workers tell ${w.id} --prompt "…"\` (or the tell_worker tool), so it can act on it.`);
  return lines.join('\n');
}

/** "review", "test" or the rule's own words, for toasts. */
export const doing = (rule: HandoffRule) => (rule.do === 'custom' ? 'follow up' : rule.do);
