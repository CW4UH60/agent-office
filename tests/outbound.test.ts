// What the office fetches for someone (a picture for the wall) reaches only public addresses, checked
// at every redirect and pinned at the moment of connecting; the webhook keeps off this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ImageProxy } from '../src/server/decor.js';
import { imageRefuses, isInsideAddress, isPublicAddress, parseAllowlist, pinnedLookup, publicOnly, refusedOutbound } from '../src/server/outbound.js';

const LOOPBACK_V4 = ['127.0.0.1', '127.8.9.1', '0.0.0.0', '::ffff:127.0.0.1', '::ffff:7f00:1'];
const PRIVATE = [
  '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.20', '100.64.0.1', '100.127.255.254', '169.254.169.254',
  '192.0.0.8', '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
  '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456:789a::1', 'fec0::1', 'ff02::1', '2001:db8::1', '2002:c0a8:101::1', '2001:0:4136:e378::1', '100::1',
  '::7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:c0a8:114', '::808:808', '4000::1', 'e000::1', '::ffff:10.0.0.5', '::ffff:a00:5', '::ffff:192.168.1.20', '::ffff:c0a8:114', '64:ff9b::a00:5', '64:ff9b::7f00:1', '64:ff9b:1::1',
];
const PUBLIC = ['8.8.8.8', '93.184.216.34', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8', '64:ff9b::808:808'];

test('this machine and link-local addresses are inside, the rest are not (the webhook rule)', () => {
  for (const a of [...LOOPBACK_V4, '169.254.169.254', '::1', '::', 'fe80::1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', 'not-an-ip']) assert.equal(isInsideAddress(a), true, a);
  for (const a of ['8.8.8.8', '192.168.1.20', '10.0.0.5', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isInsideAddress(a), false, a);
});

test('only globally routable unicast addresses are public, in every IPv4-in-IPv6 spelling', () => {
  for (const a of [...LOOPBACK_V4, ...PRIVATE, 'not-an-ip']) assert.equal(isPublicAddress(a), false, a);
  for (const a of PUBLIC) assert.equal(isPublicAddress(a), true, a);
});

test("an administrator's allowlist opens named private ranges, never this machine or link-local", () => {
  const refuses = publicOnly(parseAllowlist('192.168.1.0/24, 10.20.30.40 fd00:1::/64 127.0.0.0/8 169.254.0.0/16'));
  for (const a of ['192.168.1.20', '::ffff:192.168.1.20', '10.20.30.40', 'fd00:1::5', '8.8.8.8']) assert.equal(refuses(a), false, a);
  for (const a of ['192.168.2.1', '10.20.30.41', 'fd00:2::5', '127.0.0.1', '::1', '169.254.169.254', '::ffff:127.0.0.1']) assert.equal(refuses(a), true, a);
  for (const bad of ['192.168.1.0/33', 'intranet', '10.0.0.0/8/1', '0.0.0.0/0', '::/0', '10.0.0.0/x']) assert.throws(() => parseAllowlist(bad), bad);
});

test('no allowlist opens an IPv4 address written as IPv4-compatible or SIIT IPv6 (review of !75, finding 1)', () => {
  // ::/16 passes the width check and covers ::/96 and ::ffff:0:0/96.
  const wide = publicOnly(parseAllowlist('::/16'));
  for (const a of [
    '::7f00:1', '::127.0.0.1', '::a9fe:a9fe', '::169.254.169.254', '::ffff:0:a9fe:a9fe', '::ffff:0:169.254.169.254', '::ffff:0:7f00:1',
    '::a00:1', '::c0a8:114', '::ffff:0:a00:1', '::ffff:0:c0a8:114', '::808:808', '::ffff:0:808:808',
    // Mapped and NAT64 forms of private addresses aren't opened by an IPv6 range either.
    '::ffff:a00:1', '::ffff:7f00:1', '64:ff9b::a00:1', '64:ff9b::a9fe:a9fe',
  ]) assert.equal(wide(a), true, a);
  // An IPv6 range never opens an IPv4 address, written either way (Node's BlockList would match it).
  for (const a of ['10.0.0.1', '192.168.1.20', '100.64.0.1', '127.0.0.1', '169.254.169.254']) assert.equal(wide(a), true, a);
  assert.equal(publicOnly(parseAllowlist('::ffff:0:0/96'))('10.0.0.1'), true);
  assert.equal(publicOnly(parseAllowlist('::ffff:a00:0/104'))('::ffff:10.0.0.1'), true);
  // Nor by naming the IPv4 range they carry; this machine and metadata stay refused in every form.
  const v4 = publicOnly(parseAllowlist('10.0.0.0/8 192.168.1.0/24 127.0.0.0/8 169.254.0.0/16'));
  for (const a of ['::a00:1', '::ffff:0:a00:1', '::c0a8:114', '::ffff:0:c0a8:114', '::7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe']) assert.equal(v4(a), true, a);
  // The forms that are really used still follow the allowlist and the public rule.
  for (const a of ['10.0.0.1', '::ffff:10.0.0.1', '::ffff:a00:1', '64:ff9b::a00:1', '192.168.1.20', '::ffff:c0a8:114']) assert.equal(v4(a), false, a);
  for (const a of ['::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '8.8.8.8', '2606:4700::1111']) {
    assert.equal(wide(a), false, a);
    assert.equal(publicOnly()(a), false, a);
  }
  // The webhook's narrower rule sees them as this machine and link-local too.
  for (const a of ['::7f00:1', '::ffff:0:7f00:1', '::a9fe:a9fe', '::ffff:0:a9fe:a9fe']) assert.equal(isInsideAddress(a), true, a);
  assert.equal(isInsideAddress('::ffff:0:a00:1'), false);
});

test('AGENT_OFFICE_IMAGE_ALLOW is read once, and a broken one opens nothing', (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal(imageRefuses({})('192.168.1.20'), true);
  assert.equal(imageRefuses({})('8.8.8.8'), false);
  assert.equal(imageRefuses({ AGENT_OFFICE_IMAGE_ALLOW: '192.168.1.0/24' })('192.168.1.20'), false);
  assert.equal(imageRefuses({ AGENT_OFFICE_IMAGE_ALLOW: '192.168.1.0/24 oops' })('192.168.1.20'), true);
});

const dns = (answers: Record<string, string[] | (() => string[])>) => async (host: string) => {
  const a = answers[host];
  if (!a) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return typeof a === 'function' ? a() : a;
};

test('a URL is refused by what its host resolves to', async () => {
  const resolve = dns({ 'pics.example': ['93.184.216.34'], 'sneaky.example': ['93.184.216.34', '127.0.0.1'], 'meta.example': ['169.254.169.254'], 'nas.example': ['192.168.1.5'] });
  assert.equal(await refusedOutbound('https://pics.example/a.png', resolve), undefined);
  assert.match((await refusedOutbound('http://sneaky.example/a.png', resolve))!, /doesn't fetch from sneaky\.example/);
  assert.match((await refusedOutbound('http://meta.example/latest', resolve))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://nowhere.example/', resolve))!, /Couldn't find nowhere\.example/);
  // The webhook's rule lets a private network through; the picture rule doesn't.
  assert.equal(await refusedOutbound('http://nas.example/', resolve), undefined);
  assert.match((await refusedOutbound('http://nas.example/', resolve, publicOnly()))!, /doesn't fetch/);
  // Written as an address, or as localhost, nothing is looked up.
  const never = async () => assert.fail('looked up');
  assert.match((await refusedOutbound('http://127.0.0.1:5173/x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://[::1]:5173/x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://app.localhost:3000/x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://localhost./x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://192.168.1.20/cat.png', never, publicOnly()))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://[::ffff:c0a8:114]/cat.png', never, publicOnly()))!, /doesn't fetch/);
});

test('a pinned lookup hands the socket only the addresses it checked', async () => {
  const look = (host: string, opts: { all?: boolean; family?: number }) =>
    new Promise<unknown>((resolve, reject) =>
      pinnedLookup(publicOnly(), dns({ ok: ['93.184.216.34', '2606:4700::1111'], mixed: ['93.184.216.34', '10.0.0.1'] }))(host, opts as never, (err: unknown, a: unknown) => (err ? reject(err) : resolve(a))),
    );
  assert.deepEqual(await look('ok', { all: true }), [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700::1111', family: 6 }]);
  assert.equal(await look('ok', { family: 6 }), '2606:4700::1111');
  await assert.rejects(look('mixed', { all: true }), { code: 'EREFUSEDADDRESS' });
  await assert.rejects(look('nowhere', { all: true }), { code: 'ENOTFOUND' });
});

async function picServer(t: test.TestContext) {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.headers.host} ${req.url}`);
    const port = (server.address() as AddressInfo).port;
    const go = (location: string) => void res.writeHead(302, { location }).end();
    if (req.url === '/hop') return go('/pic.png');
    if (req.url === '/to-private-ip') return go('http://10.0.0.1/pic.png');
    if (req.url === '/to-mapped') return go(`http://[::ffff:a00:1]:${port}/pic.png`);
    if (req.url === '/to-private-name') return go(`http://nas.test:${port}/pic.png`);
    if (req.url === '/loop') return go('/loop');
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { png, hits, port: (server.address() as AddressInfo).port };
}

// The stand-in server is on 127.0.0.1, so these tests pretend that one address is public; every
// name below is one only the stand-in resolver knows, so a connection to it went where the
// resolver's checked answer said, and nowhere else.
const onlyStandIn = (a: string) => a !== '127.0.0.1';

test('the image proxy fetches a public picture, and checks every stop of a redirect', async (t) => {
  const { png, hits, port } = await picServer(t);
  const resolve = dns({ 'pics.test': ['127.0.0.1'], 'nas.test': ['10.0.0.9'] });
  const proxy = new ImageProxy({ refuses: onlyStandIn, resolve });
  const ok = await proxy.get(`http://pics.test:${port}/hop`);
  assert.ok(!('error' in ok) && ok.body.equals(png) && ok.type === 'image/png');
  assert.deepEqual(hits, [`pics.test:${port} /hop`, `pics.test:${port} /pic.png`]);
  // Kept under the link that was asked for.
  await proxy.get(`http://pics.test:${port}/hop`);
  assert.equal(hits.length, 2);

  for (const p of ['/to-private-ip', '/to-mapped', '/to-private-name']) {
    const before: number = hits.length;
    const r = await proxy.get(`http://pics.test:${port}${p}`);
    assert.equal('error' in r && r.status, 400, p);
    assert.match('error' in r ? r.error : '', /doesn't fetch from/, p);
    assert.equal(hits.length, before + 1, `${p}: only the redirect itself was fetched`);
  }
  const loop = await proxy.get(`http://pics.test:${port}/loop`);
  assert.equal('error' in loop && loop.status, 502);
  const nowhere = await proxy.get(`http://nowhere.test:${port}/pic.png`);
  assert.deepEqual(nowhere, { status: 400, error: "Couldn't find nowhere.test" });
});

test('by default the image proxy refuses this machine and private networks, even through a redirect', async (t) => {
  const { hits, port } = await picServer(t);
  for (const url of [`http://127.0.0.1:${port}/pic.png`, `http://[::ffff:127.0.0.1]:${port}/pic.png`, `http://localhost:${port}/pic.png`, 'http://10.0.0.1/a.png', 'http://192.168.1.1/a.png', 'http://[fd00::1]/a.png', 'http://169.254.169.254/latest/meta-data/']) {
    const r = await new ImageProxy({ refuses: publicOnly() }).get(url);
    assert.equal('error' in r && r.status, 400, url);
  }
  // A public name that answers with a private address is refused as it's connected to.
  const r = await new ImageProxy({ refuses: publicOnly(), resolve: dns({ 'intranet.example': ['10.1.2.3'] }) }).get('http://intranet.example/a.png');
  assert.equal('error' in r && r.status, 400);
  assert.equal(hits.length, 0);
});

test('a name that rebinds to a private address after passing is never connected to there', async (t) => {
  const { hits, port } = await picServer(t);
  // The first answer is the (pretend-public) stand-in, every later one a private address.
  let asked = 0;
  const rebinding = () => (asked++ === 0 ? ['127.0.0.1'] : ['10.0.0.9']);
  const proxy = new ImageProxy({ refuses: onlyStandIn, resolve: dns({ 'rebind.test': rebinding }) });
  const first = await proxy.get(`http://rebind.test:${port}/pic.png`);
  assert.ok(!('error' in first));
  // One lookup per connection: the address checked is the address connected to.
  assert.equal(asked, 1);
  const second = await proxy.get(`http://rebind.test:${port}/hop?again`);
  assert.equal('error' in second && second.status, 400);
  assert.equal(asked, 2);
  assert.equal(hits.length, 1);
});
