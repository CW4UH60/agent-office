import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SignInState } from '../shared/protocol.js';
import { lastWords, plain, run } from './signins-util.js';

/*
 * Everyone's own ChatGPT / Codex
 * ------------------------------
 * The Codex half of signins.ts. Every account gets its own CODEX_HOME, .agent-office/homes/<id>/codex/,
 * and its Codex workers (and a shell at a desk) run with that in place of the office's, so `codex`
 * signs in, keeps its sessions and meters its usage there. Signing in happens from the office: it
 * runs `codex login --device-auth` and hands the browser the page and the one-time code, the way
 * GitHub's works. An OpenAI API key can be pasted instead. Admins may keep the office's own.
 *
 * What the office remembers about it (the office's own, who the last look found) is kept beside the
 * folder, in codex.json, not in it: CODEX_HOME is Codex's own.
 */

/** OpenAI credentials the office's own environment may carry. None of them reach anything run as someone else. */
export const CODEX_VARS = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT', 'AZURE_OPENAI_API_KEY', 'CODEX_HOME', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'];
/** Device codes last 15 minutes. */
const FLOW_MS = 15 * 60_000;
/** sk-…, sk-proj-…, sk-svcacct-… */
const OPENAI_KEY = /^sk-[A-Za-z0-9_-]{20,}$/;
/** Where the device flow is finished when the CLI doesn't print the page. */
export const CODEX_DEVICE_URL = 'https://auth.openai.com/codex/device';
const NOT_INSTALLED = "The Codex CLI (codex) isn't installed on the office's machine";

interface Saved {
  use?: 'office';
  /** Who the last look found it signed in as, so workers can start before the next look. */
  seen?: string;
  /** When they last signed out of a sign-in of their own: workers hired before then were on it. */
  out?: number;
}

interface Live {
  state: Omit<SignInState, 'how'>;
  flow?: { stop(): void };
}

/**
 * The page and one-time code in what `codex login --device-auth` printed so far. Read loosely: the
 * wording, colours and line breaks have changed between versions, so the code is the first thing
 * shaped like one (ABCD-EFGH, ABCD-12345) after the word "code", and the page is the first https
 * link to OpenAI's own sites: nothing else is ever handed to a browser as the place to sign in.
 */
const OPENAI_HOST = /(^|\.)(openai\.com|chatgpt\.com)$/i;
function openaiPage(link: string): boolean {
  try {
    return OPENAI_HOST.test(new URL(link).hostname);
  } catch {
    return false;
  }
}

export function parseDeviceCode(out: string): { url?: string; code?: string } {
  const text = plain(out);
  const links = (text.match(/https:\/\/[^\s"'<>]+/g)?.map((u) => u.replace(/[.,;:!?)\]]+$/, '')) ?? []).filter(openaiPage);
  const url = links.find((u) => /device/i.test(u)) ?? links[0];
  // Without the links, so a path in one can't be taken for the code.
  const rest = text.replace(/https?:\/\/\S+/g, ' ');
  const CODE = /(?<![A-Za-z0-9-])([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+)(?![A-Za-z0-9-])/;
  const at = rest.search(/code/i);
  const code = (at >= 0 ? CODE.exec(rest.slice(at)) : null)?.[1];
  return { url, code };
}

/** Who an auth.json signs in as: the email and plan in ChatGPT's id token, or the end of an API key. */
export function describeAuth(json: string): string | undefined {
  let auth: { OPENAI_API_KEY?: string | null; tokens?: { id_token?: string } | null };
  try {
    auth = JSON.parse(json);
  } catch {
    return undefined;
  }
  const idToken = auth?.tokens?.id_token;
  if (typeof idToken === 'string') {
    try {
      const claims = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
      const plan = claims?.['https://api.openai.com/auth']?.chatgpt_plan_type;
      const who = typeof claims?.email === 'string' ? claims.email : 'ChatGPT';
      return typeof plan === 'string' && plan ? `${who} · ${plan[0].toUpperCase()}${plan.slice(1)}` : who;
    } catch {
      return 'ChatGPT';
    }
  }
  const key = auth?.OPENAI_API_KEY;
  return typeof key === 'string' && key ? `an API key (…${key.slice(-4)})` : undefined;
}

/** A path as a TOML basic string, for a [projects."…"] table. */
const tomlString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Whether a Codex config.toml trusts `dir` (a [projects."dir"] table with trust_level = "trusted"). */
export function codexTrusts(config: string, dir: string): boolean {
  const lines = config.split('\n');
  const heads = new Set([`[projects.${tomlString(dir)}]`, `[projects.'${dir}']`]);
  const at = lines.findIndex((l) => heads.has(l.trim()));
  if (at < 0) return false;
  for (const l of lines.slice(at + 1)) {
    if (l.trim().startsWith('[')) break;
    if (/^\s*trust_level\s*=\s*["']trusted["']/.test(l)) return true;
  }
  return false;
}

export class CodexSignIns {
  private live = new Map<string, Live>();

  constructor(
    /** The `codex` binary, or null when it isn't installed. */
    private bin: string | null,
    /** The account's folder, made on first use (see SignIns.prepare). */
    private homeOf: (accountId: string) => string,
    private base: () => Record<string, string>,
    private mayUseOffice: (accountId: string) => boolean,
    private onChange: (accountId: string) => void,
    private now: () => number = Date.now,
  ) {}

  state(id: string): SignInState {
    return { ...this.get(id).state, how: this.how(id) };
  }

  /** Whether `id`'s Codex workers have a sign-in to start on, as far as the last look (or the folder) knows. */
  ready(id: string): boolean {
    return this.how(id) === 'office' || !!this.load(id).seen || existsSync(this.authFile(id));
  }

  /**
   * Whether `id`'s Codex workers are on a ChatGPT plan of their own, not the office's. Someone with
   * no Codex sign-in of their own can't start one, so a worker of theirs that is running was hired
   * before each person had their own and is on the office's (but see signedOutAt).
   */
  ownPlan(id: string): boolean {
    return this.how(id) !== 'office' && this.ready(id);
  }

  /** When `id` signed out of a Codex sign-in of their own and has had none since: their workers from before then can't go on. */
  signedOutAt(id: string): number | undefined {
    return this.how(id) !== 'office' && !this.ready(id) ? this.load(id).out : undefined;
  }

  /** Puts `id`'s own CODEX_HOME in place of the office's OpenAI credentials in `env`; `dirs` carry over the office's trust. */
  apply(id: string, env: Record<string, string>, dirs: string[] = []): Record<string, string> {
    if (this.how(id) === 'office') return env;
    for (const k of CODEX_VARS) delete env[k];
    env.CODEX_HOME = this.dir(id);
    if (dirs.length) this.trust(env.CODEX_HOME, dirs);
    return env;
  }

  /** Starts `codex login --device-auth` for `id`. The page and code come through state(). Returns why it can't. */
  start(id: string): string | undefined {
    if (!this.bin) return `${NOT_INSTALLED}: paste an OpenAI API key instead`;
    this.stop(id);
    const l = this.get(id);
    const env = { ...this.env(id), BROWSER: 'true', NO_COLOR: '1' };
    let out = '';
    const p = spawn(this.bin, ['login', '--device-auth'], { cwd: this.homeOf(id), env, stdio: ['ignore', 'pipe', 'pipe'] });
    const flow = { stop: () => void p.kill() };
    const timer = setTimeout(flow.stop, FLOW_MS);
    const onData = (d: Buffer) => {
      out = (out + d.toString('utf8')).slice(-20_000);
      if (l.flow !== flow || l.state.pending?.code) return;
      const { url, code } = parseDeviceCode(out);
      if (!code) return;
      l.state = { status: 'busy', pending: { url: url ?? CODEX_DEVICE_URL, code } };
      this.onChange(id);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (err) => {
      if (l.flow !== flow) return;
      l.flow = undefined;
      clearTimeout(timer);
      l.state = { status: 'none', error: `Couldn't start codex: ${err.message}` };
      this.onChange(id);
    });
    p.on('exit', (exitCode) => {
      clearTimeout(timer);
      if (l.flow !== flow) return;
      l.flow = undefined;
      if (exitCode === 0) {
        this.save(id, { ...this.load(id), use: undefined });
        l.state = { status: 'busy' };
      } else {
        // An older Codex has no device flow; say so rather than echo its usage text.
        const old = /unexpected argument|unrecognized|unknown (?:option|flag|argument)/i.test(out);
        l.state = { status: 'none', error: old ? 'This Codex CLI is too old to sign in with a code: update it, or paste an OpenAI API key' : lastWords(out) || 'Signing in stopped before it finished' };
      }
      this.onChange(id);
      void this.look(id).then(() => this.onChange(id));
    });
    l.flow = flow;
    l.state = { status: 'busy', pending: {} };
    this.onChange(id);
    return undefined;
  }

  /** Stops a sign-in under way. Like the rest, signins.ts looks again afterwards. */
  cancel(id: string) {
    this.stop(id);
  }

  /** A pasted OpenAI API key, stored the way Codex stores one. Resolves to why it didn't take. */
  async key(id: string, raw: string): Promise<string | undefined> {
    const key = raw.trim();
    this.stop(id);
    if (!OPENAI_KEY.test(key)) return "That doesn't look like an OpenAI API key (sk-…)";
    if (this.bin) {
      // On stdin, never the command line, where anyone on the machine could read it.
      const r = await run(this.bin, ['login', '--with-api-key'], this.env(id), `${key}\n`);
      if (r.code !== 0) return `Codex didn't take that key: ${r.last || 'codex login failed'}`;
    } else {
      // No CLI to do it: the same file it would have written.
      try {
        writeFileSync(path.join(this.dir(id), 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: key }, null, 2)}\n`, { mode: 0o600 });
      } catch (err) {
        return `Couldn't save the key: ${(err as Error).message}`;
      }
    }
    // Only now theirs: a key Codex refused leaves an admin on the office's own.
    this.save(id, { ...this.load(id), use: undefined });
    return undefined;
  }

  /** Uses the office machine's own Codex (admins only). */
  useOffice(id: string): string | undefined {
    if (!this.mayUseOffice(id)) return "Only admins can use the office's own sign-ins";
    this.stop(id);
    this.save(id, { use: 'office' });
    return undefined;
  }

  async signOut(id: string) {
    this.stop(id);
    const own = this.ownPlan(id);
    if (this.how(id) !== 'office') rmSync(this.authFile(id), { force: true });
    this.save(id, own ? { out: this.now() } : {});
  }

  /** Looks at who `id` is signed in as: `codex login status`, else what's in auth.json. */
  async look(id: string): Promise<void> {
    const l = this.get(id);
    if (l.flow) return;
    const office = this.how(id) === 'office';
    let who: string | undefined;
    let error: string | undefined;
    if (this.bin) {
      const r = await run(this.bin, ['login', 'status'], office ? this.base() : this.env(id));
      if (r.code === 0) who = (!office && this.described(id)) || (r.out.split('\n')[0] || r.last).replace(/^logged in using /i, '') || 'Signed in';
      else if (r.code < 0 && !/not logged in/i.test(r.last)) error = r.last || undefined;
    } else {
      who = office ? undefined : this.described(id);
      error = `${NOT_INSTALLED}: Codex workers can't start until it is`;
    }
    if (l.flow) return;
    l.state = who ? { status: 'ok', who, error } : { status: 'none', error };
    if (!office && this.load(id).seen !== who) this.save(id, { ...this.load(id), seen: who });
  }

  /** An account is gone (its folder goes with signins.ts's). */
  forget(id: string) {
    this.stop(id);
    this.live.delete(id);
  }

  shutdown() {
    for (const [id] of this.live) this.stop(id);
  }

  // ---------------------------------------------------------------------------

  /** A demoted admin's 'office' no longer counts: back to their own. A key on its own in auth.json is a pasted one. */
  private how(id: string): SignInState['how'] {
    if (this.load(id).use === 'office' && this.mayUseOffice(id)) return 'office';
    return /^an API key/.test(this.described(id) ?? '') ? 'token' : 'login';
  }

  private described(id: string): string | undefined {
    try {
      return describeAuth(readFileSync(this.authFile(id), 'utf8'));
    } catch {
      return undefined;
    }
  }

  private get(id: string): Live {
    let l = this.live.get(id);
    if (!l) {
      const seen = this.load(id).seen;
      l = { state: seen ? { status: 'ok', who: seen } : { status: 'none' } };
      this.live.set(id, l);
    }
    return l;
  }

  private stop(id: string) {
    const l = this.live.get(id);
    const flow = l?.flow;
    if (!l || !flow) return;
    l.flow = undefined;
    flow.stop();
    l.state = { ...l.state, status: l.state.who ? 'ok' : 'none', pending: undefined };
  }

  /** The account's CODEX_HOME, made on first use: Codex keeps the sign-in in a file there, never a keyring the office can't see. */
  private dir(id: string): string {
    const dir = path.join(this.homeOf(id), 'codex');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const config = path.join(dir, 'config.toml');
    if (!existsSync(config)) {
      try {
        writeFileSync(config, '# Written by Agent Office: Codex for this account, with its sign-in kept in auth.json here.\ncli_auth_credentials_store = "file"\n', { mode: 0o600 });
      } catch (err) {
        console.error(`agent-office: couldn't write ${config}: ${(err as Error).message}`);
      }
    }
    return dir;
  }

  private authFile(id: string): string {
    return path.join(this.homeOf(id), 'codex', 'auth.json');
  }

  /** The environment for `codex` run as `id`'s own: none of the office's OpenAI credentials. */
  private env(id: string): Record<string, string> {
    const env = this.base();
    for (const k of CODEX_VARS) delete env[k];
    env.CODEX_HOME = this.dir(id);
    return env;
  }

  /** Folders the office's own Codex trusts, the account's trusts too: they're the same projects. */
  private trust(home: string, dirs: string[]) {
    const base = this.base();
    let office: string;
    try {
      office = readFileSync(path.join(base.CODEX_HOME || path.join(base.HOME || os.homedir(), '.codex'), 'config.toml'), 'utf8');
    } catch {
      return;
    }
    const file = path.join(home, 'config.toml');
    let mine = '';
    try {
      mine = readFileSync(file, 'utf8');
    } catch {
      // new
    }
    const add = dirs.filter((d) => codexTrusts(office, d) && !codexTrusts(mine, d));
    if (!add.length) return;
    const tables = add.map((d) => `\n[projects.${tomlString(d)}]\ntrust_level = "trusted"\n`).join('');
    try {
      writeFileSync(file, `${mine.replace(/\n*$/, '\n')}${tables}`, { mode: 0o600 });
    } catch (err) {
      console.error(`agent-office: couldn't write ${file}: ${(err as Error).message}`);
    }
  }

  private load(id: string): Saved {
    try {
      const s = JSON.parse(readFileSync(path.join(this.homeOf(id), 'codex.json'), 'utf8')) as Saved;
      return s && typeof s === 'object' ? s : {};
    } catch {
      return {};
    }
  }

  private save(id: string, s: Saved) {
    try {
      writeFileSync(path.join(this.homeOf(id), 'codex.json'), JSON.stringify(s, null, 2), { mode: 0o600 });
    } catch (err) {
      console.error(`agent-office: couldn't save ${id}'s Codex sign-in: ${(err as Error).message}`);
    }
  }
}
