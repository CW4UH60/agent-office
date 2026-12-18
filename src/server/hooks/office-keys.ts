// Short-lived keys for the workers (see ../keys/ and docs/keys.md): what bin/office-keys.js, the
// command and MCP server, calls. The worker's own hook token says who's asking, as for /office/workers.
//
// Any worker: GET /office/keys says what it may ask for and what it has asked for (?id= for one),
// POST /request asks for a key, POST /collect hands a ready one over, once, and POST /revoke gives one
// back (or drops a request). /collect may name its `attempt`, and /revoke the same one: then only a key
// that attempt got is given back, so a command whose answer was lost cleans up after itself alone. The key manager alone: GET /pending, POST /approve and POST /deny. The
// vault checks the policies against whoever asked for the key, and a value is only ever in the
// answer to that worker's own /collect.
import type http from 'node:http';
import { isKeyManager } from '../key-manager.js';
import { keyGivenBack, keysSeen } from '../keys-nudge.js';
import { ATTEMPT_RE, KeyError, type KeyErrorCode } from '../keys/types.js';
import type { Ctx } from '../office/context.js';
import { str } from '../office/input.js';
import { readBody, send } from '../http/util.js';

const BODY_MAX = 64 * 1024;

const STATUS: Record<KeyErrorCode, number> = {
  'bad-request': 400,
  'not-covered': 403,
  'not-manager': 403,
  'own-request': 403,
  'not-found': 404,
  'not-ready': 409,
  'already-collected': 409,
  'not-this-attempt': 409,
  over: 410,
  gone: 410,
  'over-limit': 429,
  provider: 502,
  unavailable: 503,
};

const GETS = ['', '/pending'];
const POSTS = ['/request', '/collect', '/revoke', '/approve', '/deny'];
const MANAGERS = ['/pending', '/approve', '/deny'];

/** A request for a key, read from its JSON body; or what's wrong with it. What it may have is up to the vault. */
export function readKeyAsk(body: Record<string, unknown>): { credential: string; scopes: string[]; durationMs: number; reason: string } | string {
  const credential = str(body.credential, 200).trim();
  if (!credential) return 'Say which credential the key is from: credential, its id or label';
  const scopes = body.scopes ?? [];
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string' || !s.trim())) return 'scopes is a list of scope ids or names';
  const { durationMs } = body;
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs <= 0) return 'Say how long you need it: durationMs, in milliseconds';
  const reason = str(body.reason, 2000).trim();
  if (!reason) return 'Say what the key is for: reason';
  return { credential, scopes: scopes.map((s: string) => s.trim()), durationMs, reason };
}

export async function officeKeys(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const workerId = url.searchParams.get('worker') ?? '';
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const me = ctx.workerFloor(workerId)?.workers.authenticate(workerId, token);
  if (!me) return send(res, 401, { error: 'Send your own AGENT_OFFICE_WORKER_ID as ?worker= and AGENT_OFFICE_HOOK_TOKEN as the bearer token' });
  const fail = (err: KeyError) => send(res, STATUS[err.code], { error: err.message, code: err.code });
  const action = url.pathname.slice('/office/keys'.length);
  if (!(req.method === 'GET' ? GETS : req.method === 'POST' ? POSTS : []).includes(action)) {
    return send(res, 405, { error: 'GET /office/keys or /office/keys/pending, or POST to /office/keys/request, /collect, /revoke, /approve or /deny' });
  }
  const manager = isKeyManager(ctx, me.id);
  if (MANAGERS.includes(action) && !manager) return fail(new KeyError('Only the key manager on the Operations floor answers key requests', 'not-manager'));

  if (action === '/pending') return send(res, 200, { pending: ctx.keys.pendingFor(me.id) });
  if (!action) {
    const id = url.searchParams.get('id');
    const mine = ctx.keys.listFor(me.id);
    keysSeen(ctx, id === null ? mine : mine.filter((r) => r.id === id));
    // attempts: this office gives back only what one collection got (see /revoke), for a command to know it may ask.
    if (id === null) return send(res, 200, { offers: ctx.keys.offers(me.id), requests: mine, attempts: true, ...(manager ? { manager: true } : {}) });
    const request = mine.find((r) => r.id === id);
    return request ? send(res, 200, { request, attempts: true }) : fail(new KeyError('You have no such key request', 'not-found'));
  }

  let body: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse((await readBody(req, BODY_MAX)) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return send(res, 400, { error: 'Send a JSON object' });
    body = raw as Record<string, unknown>;
  } catch {
    return send(res, 400, { error: 'Send JSON' });
  }

  if (action === '/request') {
    const ask = readKeyAsk(body);
    if (typeof ask === 'string') return fail(new KeyError(ask, 'bad-request'));
    const r = await ctx.keys.request(me.id, ask);
    if (r instanceof KeyError) return fail(r);
    keysSeen(ctx, [r]);
    return send(res, 200, { request: r });
  }

  const id = str(body.id, 64).trim();
  if (!id) return fail(new KeyError('Say which request: id', 'bad-request'));
  const attempt = body.attempt === undefined ? undefined : typeof body.attempt === 'string' && ATTEMPT_RE.test(body.attempt) ? body.attempt : null;
  if (attempt === null) return fail(new KeyError('attempt is 16 to 64 letters, digits, - or _', 'bad-request'));
  if (action === '/collect') {
    const r = ctx.keys.collect(me.id, id, attempt);
    return r instanceof KeyError ? fail(r) : send(res, 200, { value: r.value, request: r.request });
  }
  if (action === '/revoke') {
    const mine = ctx.keys.listFor(me.id).find((r) => r.id === id);
    // Cleaning up after a collection that may have got nothing: what it didn't get is left as it is, and said how it is.
    if (mine && attempt && !ctx.keys.collectedBy(me.id, id, attempt)) {
      const left = new KeyError(mine.status === 'active' || mine.endedAt !== undefined ? 'That key wasn’t handed over to this command: it’s left as it is' : `It wasn’t handed over: it’s ${mine.status}, and left as it is`, 'not-this-attempt');
      return send(res, STATUS[left.code], { error: left.message, code: left.code, request: mine });
    }
    if (mine && mine.endedAt === undefined && mine.status !== 'revoking') keyGivenBack(ctx, mine);
    const err = await ctx.keys.revoke({ kind: 'holder', workerId: me.id, ...(attempt ? { attempt } : {}) }, id);
    return err ? fail(err) : send(res, 200, { ok: true, request: ctx.keys.listFor(me.id).find((r) => r.id === id) });
  }
  const actor = { kind: 'manager', workerId: me.id } as const;
  if (action === '/approve') {
    const r = await ctx.keys.approve(actor, id);
    return r instanceof KeyError ? fail(r) : send(res, 200, { request: r });
  }
  const reason = str(body.reason, 2000).trim();
  if (!reason) return fail(new KeyError('Say why, so it can ask for the right thing: reason', 'bad-request'));
  const err = ctx.keys.deny(actor, id, reason);
  return err ? fail(err) : send(res, 200, { ok: true });
}
