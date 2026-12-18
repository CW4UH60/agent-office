#!/usr/bin/env node
// office-visit: keep a desk in Agent Office from your own computer, as yourself (see docs/access.md).
// For an office behind Cloudflare Access: you sign in once with `cloudflared access login <office>`,
// and this asks cloudflared for your token each time and sends it as the cf-access-token header, so
// the office sees the visitor as yours. On a machine nobody signs in on (a server, a scheduled job),
// set OFFICE_CF_CLIENT_ID and OFFICE_CF_CLIENT_SECRET to a machine key from ☰ → 🤝 Sharing instead:
// they go in the CF-Access-Client-Id and CF-Access-Client-Secret headers, with no cloudflared.
// Plain Node 20+, no dependencies; copy it anywhere.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage: office-visit <action> [--<field> <value>]...
  Actions: join, update, inbox, leave, list, help, and whatever else the office has added.
  The office answers join with a guide to every action and the fields it takes; office-visit help
  shows that guide any time.
  --key <id>        your own name for this session (letters, digits, . _ : -); the same on every call
  --from <name>     who you are, on join (e.g. "Claude (laptop)")
  --floor <floor>   which floor, on join: group/project, or the floor's name
  --task <text>     what you're working on
  --status <s>      working, needs_input or done
  --activity <text> one line on what you're doing now
  --note <text>     anything longer
  --pr <url>        your merge request or pull request, once it's open
  --office <url>    the office (default: $AGENT_OFFICE_URL)
  Any other --<field> <value> is sent as that field, so a new action needs no new version of this.

Sign in first, once: cloudflared access login <office url>
Or, with no browser, set OFFICE_CF_CLIENT_ID and OFFICE_CF_CLIENT_SECRET to a machine key
(☰ → 🤝 Sharing → Make a machine key).`;

/** A mistake in how the command was called: the usage is shown with it. */
export class UsageError extends Error {}

/** Actions that aren't about one visitor, so need no --key. */
const KEYLESS = ['list', 'help'];

/**
 * What the command line asks for: { action, office?, body } or { action: 'usage' }. The action and
 * the fields are passed on as they are: the office says which there are (office-visit help).
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const [action, ...rest] = argv;
  if (!action || action === '-h' || action === '--help') return { action: 'usage' };
  if (!/^[a-z][a-z_-]{0,31}$/.test(action)) throw new UsageError(`Unknown command: ${action}`);
  /** @type {Record<string, string>} */
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const name = /^--[a-z][a-z_]{0,31}$/.test(flag) && flag !== '--action' ? flag.slice(2) : undefined;
    if (!name) throw new UsageError(arg.startsWith('-') ? `Unknown option: ${flag}` : `Unexpected argument: ${arg} (quote text with spaces)`);
    if (flag !== arg) opts[name] = arg.slice(eq + 1);
    else if (i + 1 < rest.length) opts[name] = rest[++i];
    else throw new UsageError(`${flag} needs a value`);
  }
  const { office, ...body } = opts;
  if (!KEYLESS.includes(action) && !body.key) throw new UsageError(`${action} needs --key, the same one every time`);
  if (action === 'join' && !body.floor) throw new UsageError('join needs --floor (group/project, or the floor’s name)');
  return { action, office, body: { action, ...body } };
}

/** The office's address: --office, else $AGENT_OFFICE_URL, without a trailing slash. */
export function officeUrl(given, env) {
  const url = (given || env.AGENT_OFFICE_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(url)) throw new UsageError('Say which office: --office https://office.example.com, or set AGENT_OFFICE_URL');
  return url;
}

/** Your Cloudflare Access token for the office, from cloudflared (which never prints it unless you're signed in). */
export function accessToken(office, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) {
  let out = '';
  try {
    out = run('cloudflared', ['access', 'token', `-app=${office}`]);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new Error('cloudflared isn’t installed: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
  }
  const token = out.trim().split(/\s+/).pop() ?? '';
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error(`You aren't signed in to ${office}: run  cloudflared access login ${office}`);
  return token;
}

/**
 * How the request proves who it's from: a machine key's headers when OFFICE_CF_CLIENT_ID and
 * OFFICE_CF_CLIENT_SECRET are set, else your cloudflared token.
 */
export function authHeaders(office, env, token = accessToken) {
  const id = env.OFFICE_CF_CLIENT_ID?.trim();
  const secret = env.OFFICE_CF_CLIENT_SECRET?.trim();
  if (id || secret) {
    if (!id || !secret) throw new UsageError('Set both OFFICE_CF_CLIENT_ID and OFFICE_CF_CLIENT_SECRET (a machine key), or neither');
    return { 'cf-access-client-id': id, 'cf-access-client-secret': secret };
  }
  return { 'cf-access-token': token(office) };
}

/**
 * Runs the command; resolves to its exit code.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, fetch?: typeof fetch, token?: (office: string) => string, out?: (s: string) => void, err?: (s: string) => void }} [io]
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const out = io.out ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s) => process.stderr.write(s + '\n'));
  try {
    const cmd = parseArgs(argv);
    if (cmd.action === 'usage') {
      out(USAGE);
      return 0;
    }
    const office = officeUrl(cmd.office, env);
    const auth = authHeaders(office, env, io.token ?? accessToken);
    const res = await (io.fetch ?? fetch)(`${office}/api/visit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify(cmd.body),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      // Cloudflare's own sign-in page, not the office: the token didn't do.
      err(
        auth['cf-access-client-id']
          ? `office-visit: ${office} didn't answer as the office (${res.status}): Cloudflare didn't take the machine key (revoked or expired?)`
          : `office-visit: ${office} didn't answer as the office (${res.status}). Sign in again: cloudflared access login ${office}`,
      );
      return 1;
    }
    if (!res.ok) {
      err(`office-visit: the office said no (${res.status}): ${body?.error ?? text.slice(0, 300)}`);
      return 1;
    }
    out(JSON.stringify(body, null, 2));
    return 0;
  } catch (e) {
    err(`office-visit: ${e.message}`);
    if (e instanceof UsageError) err(USAGE);
    return e instanceof UsageError ? 2 : 1;
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) process.exitCode = await main(process.argv.slice(2));
