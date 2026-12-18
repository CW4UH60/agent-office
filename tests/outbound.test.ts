// What the office fetches for someone (a picture for the wall) never reaches this machine's own addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ImageProxy } from '../src/server/decor.js';
import { isInsideAddress, refusedOutbound } from '../src/server/outbound.js';

test('this machine and link-local addresses are inside, the rest are not', () => {
  for (const a of ['127.0.0.1', '127.8.9.1', '0.0.0.0', '169.254.169.254', '::1', '::', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254']) assert.equal(isInsideAddress(a), true, a);
  for (const a of ['8.8.8.8', '192.168.1.20', '10.0.0.5', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isInsideAddress(a), false, a);
});

test('a URL is refused by what its host resolves to', async () => {
  const dns = (answers: Record<string, string[]>) => async (host: string) => {
    if (!answers[host]) throw new Error('ENOTFOUND');
    return answers[host];
  };
  const resolve = dns({ 'pics.example': ['93.184.216.34'], 'sneaky.example': ['93.184.216.34', '127.0.0.1'], 'meta.example': ['169.254.169.254'] });
  assert.equal(await refusedOutbound('https://pics.example/a.png', resolve), undefined);
  assert.match((await refusedOutbound('http://sneaky.example/a.png', resolve))!, /doesn't fetch from sneaky\.example/);
  assert.match((await refusedOutbound('http://meta.example/latest', resolve))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://nowhere.example/', resolve))!, /Couldn't find nowhere\.example/);
  // Written as an address, or as localhost, nothing is looked up.
  const never = async () => assert.fail('looked up');
  assert.match((await refusedOutbound('http://127.0.0.1:5173/x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://[::1]:5173/x', never))!, /doesn't fetch/);
  assert.match((await refusedOutbound('http://app.localhost:3000/x', never))!, /doesn't fetch/);
  assert.equal(await refusedOutbound('http://192.168.1.20/cat.png', never), undefined);
});

test('the image proxy checks every stop of a redirect, and refuses this machine by default', async (t) => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const server = http.createServer((req, res) => {
    if (req.url === '/hop') return void res.writeHead(302, { location: '/pic.png' }).end();
    if (req.url === '/bad') return void res.writeHead(302, { location: '/secret' }).end();
    if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const strict = await new ImageProxy().get(`${base}/pic.png`);
  assert.equal('error' in strict && strict.status, 400);

  const asked: string[] = [];
  const proxy = new ImageProxy(async (url) => {
    asked.push(new URL(url).pathname);
    return url.endsWith('/secret') ? 'not that one' : undefined;
  });
  const ok = await proxy.get(`${base}/hop`);
  assert.ok(!('error' in ok) && ok.body.equals(png));
  assert.deepEqual(asked, ['/hop', '/pic.png']);
  // Kept under the link that was asked for.
  await proxy.get(`${base}/hop`);
  assert.equal(asked.length, 2);

  const bad = await proxy.get(`${base}/bad`);
  assert.deepEqual(bad, { status: 400, error: 'not that one' });
  const loop = await proxy.get(`${base}/loop`);
  assert.equal('error' in loop && loop.status, 502);
});
