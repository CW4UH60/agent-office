import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { writeFileAtomic } from './atomic.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { REFUSED_ADDRESS, imageRefuses, pinnedLookup, refusedHost, type Refuses, type Resolve } from './outbound.js';
import type { Session } from './auth.js';
import { MAX_DECOR, checkImageUrl, sanitizePlacement, type Decoration } from '../shared/decor.js';

/** The pictures on the office walls, saved in .agent-office/decor.json. */
export class Decor {
  private items: Decoration[] = [];
  private file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'decor.json');
    this.load();
  }

  list(): Decoration[] {
    return this.items;
  }

  add(input: unknown, by: string): Decoration | string {
    if (this.items.length >= MAX_DECOR) return `The walls are full (${MAX_DECOR} pictures). Take one down first.`;
    const p = sanitizePlacement(input);
    if (typeof p === 'string') return p;
    const d: Decoration = { ...p, id: randomBytes(5).toString('hex'), by, at: Date.now() };
    this.items.push(d);
    this.save();
    return d;
  }

  /** Changes any part of a picture's placement; what the patch leaves out stays as it was. */
  update(id: string, patch: unknown): Decoration | string {
    const i = this.items.findIndex((d) => d.id === id);
    if (i < 0) return 'Someone already took that picture down';
    const { id: _, by, at, ...placement } = this.items[i];
    const p = sanitizePlacement({ ...placement, ...(patch && typeof patch === 'object' ? patch : {}) });
    if (typeof p === 'string') return p;
    this.items[i] = { ...p, id, by, at };
    this.save();
    return this.items[i];
  }

  remove(id: string): Decoration | undefined {
    const i = this.items.findIndex((d) => d.id === id);
    if (i < 0) return undefined;
    const [d] = this.items.splice(i, 1);
    this.save();
    return d;
  }

  private load() {
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Decoration>[];
      for (const s of Array.isArray(saved) ? saved : []) {
        const p = sanitizePlacement(s);
        if (typeof p === 'string' || typeof s.id !== 'string') continue;
        this.items.push({ ...p, id: s.id, by: typeof s.by === 'string' ? s.by : '?', at: typeof s.at === 'number' ? s.at : Date.now() });
      }
    } catch {
      // a broken file just means bare walls
    }
  }

  private save() {
    try {
      writeFileAtomic(this.file, JSON.stringify(this.items, null, 2));
    } catch {
      // disk issues shouldn't take the office down
    }
  }
}

// ---- Image proxy ------------------------------------------------------------------------------
// Browsers only let WebGL draw an image from another site when that site sends CORS headers, and
// most don't. So the office fetches pictures itself and serves them from its own origin, for
// signed-in people only, and only when the office's own page asks (see the route in files.ts): a
// link on another site can't make a visitor's browser ask for one.
//
// Only public addresses are fetched (outbound.ts), checked at every redirect and again at the moment
// of connecting, so a name can't pass the check and then point somewhere private.

export type ImageResult = { type: string; body: Buffer } | { status: number; error: string };

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const CACHE_BYTES = 96 * 1024 * 1024;
const CACHE_MS = 30 * 60_000;
const TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 5;
const HEADERS = {
  // No compression: the body is read as it comes.
  'accept-encoding': 'identity',
  accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
  'user-agent': 'Mozilla/5.0 (compatible; agent-office; +https://github.com/AgentSystemLabs/agent-office)',
};

/** Recognizes common image formats from their first bytes, for hosts that don't say. */
function sniff(b: Buffer): string | undefined {
  const at = (i: number, s: string) => b.subarray(i, i + s.length).toString('latin1') === s;
  if (at(0, '\x89PNG')) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(4, 'ftypavif') || at(4, 'ftypavis')) return 'image/avif';
  if (at(0, 'BM')) return 'image/bmp';
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-icon';
  const head = b.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return undefined;
}

/** Where the proxy may connect: which addresses it refuses, and how it looks names up (tests stand in for DNS). */
export interface ImagePolicy {
  refuses?: Refuses;
  resolve?: Resolve;
}

export class ImageProxy {
  private cache = new Map<string, { type: string; body: Buffer; at: number }>();
  private bytes = 0;
  private inflight = new Map<string, Promise<ImageResult>>();
  private readonly refuses: Refuses;
  private readonly lookup: LookupFunction;
  /** Signs the nonce the office's page sends with every picture request (see nonce()). */
  private readonly key = randomBytes(32);

  /** By default, public addresses plus AGENT_OFFICE_IMAGE_ALLOW (see outbound.ts). */
  constructor(policy: ImagePolicy = {}) {
    this.refuses = policy.refuses ?? imageRefuses();
    this.lookup = pinnedLookup(this.refuses, policy.resolve);
  }

  /**
   * The value the office's page puts in its picture requests' X-Office-Image header: bound to who is
   * signed in, and to this run of the office. Another site can't read it, and a link or a form can't
   * send a header at all, so a request without it didn't come from the office's page.
   */
  nonce(session: Session): string {
    return createHmac('sha256', this.key).update(`image\0${session.account?.id ?? ''}`).digest('base64url');
  }

  nonceMatches(session: Session, given: string | undefined): boolean {
    const want = Buffer.from(this.nonce(session));
    const got = Buffer.from(given ?? '');
    return got.length === want.length && timingSafeEqual(got, want);
  }

  get(raw: string): Promise<ImageResult> {
    const checked = checkImageUrl(raw);
    if ('error' in checked) return Promise.resolve({ status: 400, error: checked.error });
    const url = checked.url;
    const hit = this.cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      // Most recently used goes to the back, so eviction takes the stalest first.
      this.cache.delete(url);
      this.cache.set(url, hit);
      return Promise.resolve(hit);
    }
    let p = this.inflight.get(url);
    if (!p) {
      p = this.fetch(url).finally(() => this.inflight.delete(url));
      this.inflight.set(url, p);
    }
    return p;
  }

  /** One GET, connected only to addresses the policy allows. */
  private request(at: string, signal: AbortSignal): Promise<http.IncomingMessage> {
    const u = new URL(at);
    const get = u.protocol === 'https:' ? https.get : http.get;
    return new Promise((resolve, reject) => {
      // No proxy agent and no keep-alive: each connection goes through this lookup.
      const req = get(u, { headers: HEADERS, lookup: this.lookup, signal, agent: false }, resolve);
      req.on('error', reject);
    });
  }

  private async fetch(url: string): Promise<ImageResult> {
    let host = new URL(url).host;
    let res: http.IncomingMessage;
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      // Redirects are followed by hand, so each stop is checked like the first.
      let at = url;
      for (let hops = 0; ; hops++) {
        // An address written out skips the lookup, so it's checked here; a name is checked as it's connected to.
        const refused = refusedHost(new URL(at).hostname, this.refuses);
        if (refused) return { status: 400, error: refused };
        res = await this.request(at, signal);
        const status = res.statusCode ?? 0;
        const to = status >= 300 && status < 400 ? res.headers.location : undefined;
        if (!to) break;
        res.destroy();
        const next = checkImageUrl(new URL(to, at).href);
        if (hops >= MAX_REDIRECTS || 'error' in next) return { status: 502, error: `${host} sent the office in circles` };
        at = next.url;
        host = new URL(at).host;
      }
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (signal.aborted) return { status: 504, error: `${host} took too long to answer` };
      if (e.code === REFUSED_ADDRESS) return { status: 400, error: `The office doesn't fetch from ${new URL(`http://${host}`).hostname}: that address is this machine or a private network` };
      if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return { status: 400, error: `Couldn't find ${new URL(`http://${host}`).hostname}` };
      return { status: 502, error: `Couldn't reach ${host}${e.code ? ` (${e.code})` : ''}` };
    }
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      res.destroy();
      return { status: 502, error: `${host} answered ${status}${res.statusMessage ? ` ${res.statusMessage}` : ''}` };
    }
    const header = (name: string) => {
      const v = res.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    let type = (header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      res.destroy();
      return { status: 415, error: 'That link is a web page, not an image. Right-click the picture and choose “Copy image address”.' };
    }
    if (Number(header('content-length')) > MAX_IMAGE_BYTES) {
      res.destroy();
      return { status: 413, error: 'That image is over 15 MB. Try a smaller one.' };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const value of res as AsyncIterable<Buffer>) {
        size += value.length;
        if (size > MAX_IMAGE_BYTES) {
          res.destroy();
          return { status: 413, error: 'That image is over 15 MB. Try a smaller one.' };
        }
        chunks.push(value);
      }
    } catch {
      if (signal.aborted) return { status: 504, error: `${host} took too long to answer` };
      return { status: 502, error: `${host} stopped sending the image halfway` };
    }
    const body = Buffer.concat(chunks);
    if (!type.startsWith('image/')) {
      const sniffed = sniff(body);
      if (!sniffed) return { status: 415, error: `That link isn't an image${type ? ` (it's ${type})` : ''}` };
      type = sniffed;
    }
    const entry = { type, body, at: Date.now() };
    const old = this.cache.get(url);
    if (old) this.bytes -= old.body.length;
    this.cache.delete(url);
    this.cache.set(url, entry);
    this.bytes += body.length;
    for (const [k, v] of this.cache) {
      if (this.bytes <= CACHE_BYTES) break;
      this.cache.delete(k);
      this.bytes -= v.body.length;
    }
    return entry;
  }
}
