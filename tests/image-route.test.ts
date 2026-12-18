// GET /api/image answers only the office's own page: a link on another site, followed by a signed-in
// browser (SameSite=Lax sends it the cookie), can't make the office fetch anything for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Session } from '../src/server/auth.js';
import { ImageProxy } from '../src/server/decor.js';
import { publicOnly } from '../src/server/outbound.js';
import { IMAGE_NONCE_HEADER, fileRoutes } from '../src/server/http/routes/files.js';
import type { Ctx } from '../src/server/office/context.js';
import { fetchImage } from '../src/client/features/hanging/image-fetch.js';

const listen = async (t: test.TestContext, handler: http.RequestListener) => {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** An office with only the picture routes, where `session` is whoever is signed in, and a picture host it may reach. */
async function office(t: test.TestContext, images: ImageProxy, session: Session = {}) {
  const ctx = { images, cfg: { trustProxy: false } } as unknown as Ctx;
  const base = await listen(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const route = Object.values(fileRoutes).find((r) => 'path' in r && r.path === url.pathname);
    if (!route) return void res.writeHead(404).end();
    void (route.handle as (c: Ctx, a: object) => unknown)(ctx, { req, res, url, path: url.pathname, session });
  });
  // http.request, not fetch: fetch keeps Sec-Fetch-* for itself.
  const get = (p: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      http
        .get(base + p, { headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        })
        .on('error', reject);
    });
  return { get };
}

async function picHost(t: test.TestContext) {
  const hits: string[] = [];
  const base = await listen(t, (req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('89504e470d0a1a0a', 'hex'));
  });
  return { hits, port: new URL(base).port };
}

// The stand-in picture host is on 127.0.0.1; these offices treat it as a public host named pics.test.
const standIn = () => new ImageProxy({ refuses: (a) => a !== '127.0.0.1', resolve: async (h) => (h === 'pics.test' ? ['127.0.0.1'] : []) });

const PAGE = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

test("a link on another site can't make the office fetch a picture, even for a signed-in browser", async (t) => {
  const { hits, port } = await picHost(t);
  const images = standIn();
  const o = await office(t, images);
  const nonce = images.nonce({});
  const p = `/api/image?url=${encodeURIComponent(`http://pics.test:${port}/a.png`)}`;
  const navigation = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' };
  for (const headers of <Record<string, string>[]>[
    { ...navigation, 'sec-fetch-site': 'cross-site' },
    { ...navigation, 'sec-fetch-site': 'same-site' },
    // Opened from an email, a chat app or the address bar.
    { ...navigation, 'sec-fetch-site': 'none' },
    // Even the office's own page doesn't navigate to it.
    { ...navigation, 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
    // Another site that somehow had the nonce still can't send it from there.
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', [IMAGE_NONCE_HEADER]: nonce },
  ]) {
    const r = await o.get(p, headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(hits, []);
});

test('the office fetches only with the nonce its page got for who is signed in', async (t) => {
  const { hits, port } = await picHost(t);
  const images = standIn();
  const alice: Session = { account: { id: 'alice' } as Session['account'] };
  const o = await office(t, images, alice);
  const p = `/api/image?url=${encodeURIComponent(`http://pics.test:${port}/a.png`)}`;
  // An old browser without Fetch Metadata following a link sends no header at all.
  for (const headers of [{}, PAGE, { ...PAGE, [IMAGE_NONCE_HEADER]: 'guess' }, { ...PAGE, [IMAGE_NONCE_HEADER]: images.nonce({ account: { id: 'bob' } as Session['account'] }) }, { ...PAGE, [IMAGE_NONCE_HEADER]: new ImageProxy({ refuses: publicOnly() }).nonce(alice) }]) {
    const r = await o.get(p, headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(JSON.parse(r.body.toString()).nonce, 'stale');
  }
  assert.deepEqual(hits, []);

  const n = await o.get('/api/image/nonce', PAGE);
  assert.equal(n.status, 200);
  const { header, nonce } = JSON.parse(n.body.toString());
  assert.equal(header, IMAGE_NONCE_HEADER);
  const ok = await o.get(p, { ...PAGE, [header]: nonce });
  assert.equal(ok.status, 200);
  assert.deepEqual(hits, ['/a.png']);
  // A tool that isn't a browser (no Fetch Metadata) works with the nonce too.
  assert.equal((await o.get(p, { [header]: nonce })).status, 200);
  // The nonce itself isn't handed to another site's page or a navigation.
  assert.equal((await o.get('/api/image/nonce', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' })).status, 403);
  assert.equal((await o.get('/api/image/nonce', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' })).status, 403);
});

test('with the right nonce, a private address is still refused', async (t) => {
  const images = new ImageProxy({ refuses: publicOnly() });
  const o = await office(t, images);
  for (const target of ['http://192.168.1.10/cam.jpg', 'http://10.0.0.1/a.png', 'http://[fd00::1]/a.png', 'http://[::ffff:10.0.0.1]/a.png', 'http://169.254.169.254/latest/meta-data/']) {
    const r = await o.get(`/api/image?url=${encodeURIComponent(target)}`, { ...PAGE, [IMAGE_NONCE_HEADER]: images.nonce({}) });
    assert.equal(r.status, 400, target);
    assert.match(JSON.parse(r.body.toString()).error, /doesn't fetch from/);
  }
});

test("the page renews a nonce from before the office restarted, once", async () => {
  let nonce = 'old';
  const calls: string[] = [];
  const f = (async (input: string, init?: { headers?: Record<string, string> }) => {
    calls.push(`${input} ${init?.headers?.[IMAGE_NONCE_HEADER] ?? '-'}`);
    if (input === '/api/image/nonce') return Response.json({ header: IMAGE_NONCE_HEADER, nonce });
    if (init?.headers?.[IMAGE_NONCE_HEADER] !== 'new') return Response.json({ error: 'Reload', nonce: 'stale' }, { status: 403 });
    return new Response('img', { status: 200 });
  }) as typeof fetch;
  const first = fetchImage('https://pics.example/a.png', f);
  nonce = 'new';
  assert.equal((await first).status, 200);
  assert.deepEqual(calls, ['/api/image/nonce -', '/api/image?url=https%3A%2F%2Fpics.example%2Fa.png old', '/api/image/nonce -', '/api/image?url=https%3A%2F%2Fpics.example%2Fa.png new']);
  // Kept for the next picture.
  calls.length = 0;
  await fetchImage('https://pics.example/b.png', f);
  assert.equal(calls.length, 1);
});

test('the office answers the nonce route, ahead of the page fallback', async () => {
  const { routes } = await import('../src/server/http/routes/index.js');
  const i = routes.indexOf(fileRoutes.imageNonce);
  assert.ok(i >= 0 && i < routes.indexOf(fileRoutes.image));
});
