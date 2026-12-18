// Addresses the office won't fetch for someone. A link pasted in a browser is fetched by the office
// itself (a picture for the wall), so "http://127.0.0.1:5173/…" would reach what only this machine
// can: the workers' own servers, the hook server, a cloud's metadata service at 169.254.169.254.
//
// Two rules:
// - `isInsideAddress`: this machine and link-local. Never fetched for anyone, allowlist or not. The
//   team webhook, which only the office's own settings can point anywhere, is held to this one.
// - `publicOnly`: anything that isn't a globally routable unicast address is refused too: private
//   networks (10/8, 172.16/12, 192.168/16, fc00::/7), carrier-grade NAT, benchmarking and
//   documentation nets, multicast, and the IPv6 forms that carry an IPv4 address inside. The
//   picture fetcher is held to this one, since a link can be put in front of a signed-in browser by
//   anyone. An administrator can open named private ranges to it (AGENT_OFFICE_IMAGE_ALLOW).
//
// A name is checked by every address it resolves to, and `pinnedLookup` checks them again at the
// moment of connecting and hands the socket only those, so a name can't answer one address to the
// check and another to the connection (DNS rebinding).
import { lookup as lookupAsync } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const inside = new BlockList();
inside.addSubnet('127.0.0.0', 8, 'ipv4');
inside.addSubnet('0.0.0.0', 8, 'ipv4');
inside.addSubnet('169.254.0.0', 16, 'ipv4');
inside.addAddress('::1', 'ipv6');
inside.addAddress('::', 'ipv6');
inside.addSubnet('fe80::', 10, 'ipv6');

// Not globally reachable, from the IANA IPv4 and IPv6 special-purpose address registries.
const special = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT (and Tailscale)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and 255.255.255.255
] as const) special.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96], // unspecified, loopback, and the deprecated IPv4-compatible form
  ['64:ff9b:1::', 48], // local-use IPv4/IPv6 translation
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments, Teredo among them
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: an IPv4 address inside
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) special.addSubnet(net, bits, 'ipv6');

const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/** The eight 16-bit groups of an IPv6 address, or undefined when it isn't one. */
function groups(address: string): number[] | undefined {
  if (isIP(address) !== 6) return undefined;
  let a = address.toLowerCase().replace(/%.*$/, '');
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [b0, b1, b2, b3] = v4.slice(1).map(Number);
    a = a.slice(0, v4.index) + `${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head, tail] = a.split('::');
  const part = (s: string | undefined) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const h = part(head);
  const t = part(tail);
  return tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
}

/**
 * An address as the network sees it: an IPv4 address written as IPv6 is that IPv4 address. That is
 * ::ffff:a.b.c.d (mapped, in either notation), 64:ff9b::/96 (NAT64), and the two `legacy` forms:
 * ::a.b.c.d (IPv4-compatible, ::/96, deprecated) and ::ffff:0:a.b.c.d (SIIT, ::ffff:0:0/96).
 * Undefined when it isn't an IP.
 */
function plain(address: string): { address: string; family: 'ipv4' | 'ipv6'; legacy?: boolean } | undefined {
  const family = isIP(address);
  if (family === 4) return { address, family: 'ipv4' };
  const g = groups(address);
  if (!g) return undefined;
  const zero = (n: number) => g.slice(0, n).every((x) => x === 0);
  const mapped = zero(5) && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  // :: and ::1 come out as 0.0.0.0 and 0.0.0.1, both in 0.0.0.0/8, so still this machine.
  const compatible = zero(6);
  const siit = zero(4) && g[4] === 0xffff && g[5] === 0;
  const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (mapped || nat64) return { address: v4, family: 'ipv4' };
  if (compatible || siit) return { address: v4, family: 'ipv4', legacy: true };
  return { address: address.replace(/%.*$/, ''), family: 'ipv6' };
}

/** Whether `address` (an IP) is this machine or link-local. An IPv4 address written as IPv6 counts as the IPv4 one. */
export function isInsideAddress(address: string): boolean {
  const p = plain(address);
  return !p || inside.check(p.address, p.family);
}

/** Whether `address` (an IP) is a globally routable unicast address. An IPv4 address written as IPv6 counts as the IPv4 one. */
export function isPublicAddress(address: string): boolean {
  const p = plain(address);
  // IPv6 outside 2000::/3 isn't handed out yet, so nothing public is there.
  // The legacy IPv4-in-IPv6 forms aren't routed on the internet, whatever IPv4 address they carry.
  return !!p && !p.legacy && !special.check(p.address, p.family) && (p.family === 'ipv4' || globalUnicast.check(p.address, 'ipv6'));
}

/** A test of one address: true when the office won't connect to it. */
export type Refuses = (address: string) => boolean;

/**
 * An administrator's allowlist, one list per family. Node's BlockList matches an IPv4 address
 * against IPv6 rules that cover ::ffff:0:0/96 (so `::/16` would open 10.0.0.1), and an IPv4-mapped
 * IPv6 address against IPv4 rules: each address is only ever checked against its own family's list.
 */
export interface Allowlist {
  ipv4: BlockList;
  ipv6: BlockList;
}

/**
 * Parses an administrator's allowlist: addresses and CIDR ranges ("10.20.0.0/16 192.168.1.20
 * fd00:1::/64"), separated by spaces or commas. Throws on anything else, so a typo is never quietly
 * read as "allow nothing" or "allow everything".
 */
export function parseAllowlist(text: string): Allowlist {
  const list: Allowlist = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const [net, bitsText, extra] = entry.split('/');
    const family = isIP(net);
    const max = family === 6 ? 128 : 32;
    const bits = bitsText === undefined ? max : Number(bitsText);
    if (!family || extra !== undefined || !/^\d+$/.test(bitsText ?? String(max)) || bits > max) throw new Error(`Not an address or CIDR range: ${entry}`);
    // A whole-internet range would undo the rule rather than make an exception to it.
    if (bits < (family === 6 ? 16 : 8)) throw new Error(`Too wide to allow: ${entry}`);
    const f = family === 6 ? 'ipv6' : 'ipv4';
    list[f].addSubnet(net, bits, f);
  }
  return list;
}

/**
 * Refuses every address that isn't public, except those `allow` names. This machine and
 * link-local addresses stay refused whatever `allow` says: there is never a picture worth a
 * worker's own server or the cloud metadata service. So do the legacy IPv4-compatible and SIIT
 * forms (see plain()): no intranet host is reached that way, so no allowlist entry opens them.
 */
export function publicOnly(allow?: Allowlist): Refuses {
  return (address) => {
    if (isInsideAddress(address)) return true;
    if (isPublicAddress(address)) return false;
    const p = plain(address)!;
    // Checked as what it carries: an IPv6 range in the list never opens an IPv4 address written inside IPv6.
    return !!p.legacy || !allow?.[p.family].check(p.address, p.family);
  };
}

/** The picture fetcher's rule: public addresses, plus what AGENT_OFFICE_IMAGE_ALLOW opens. */
export function imageRefuses(env: NodeJS.ProcessEnv = process.env): Refuses {
  const text = env.AGENT_OFFICE_IMAGE_ALLOW ?? '';
  try {
    return publicOnly(text.trim() ? parseAllowlist(text) : undefined);
  } catch (err) {
    // Fail closed: a broken allowlist opens nothing.
    console.error(`agent-office: ignoring AGENT_OFFICE_IMAGE_ALLOW: ${(err as Error).message}`);
    return publicOnly();
  }
}

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookupAsync(host, { all: true, verbatim: true })).map((a) => a.address);

const refusal = (host: string) => `The office doesn't fetch from ${host}: that address is this machine or a private network`;

/** Why `host` is refused before anything is looked up: an IP that `refuses`, or a *.localhost name. */
export function refusedHost(hostname: string, refuses: Refuses = isInsideAddress): string | undefined {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return refuses(host) ? refusal(host) : undefined;
  if (/(^|\.)localhost\.?$/i.test(host)) return refusal(host);
  return undefined;
}

/**
 * Why the office won't fetch `url`, or undefined when it may: every address its host has must pass
 * `refuses` (by default: be outside this machine).
 */
export async function refusedOutbound(url: string, resolve: Resolve = resolveAll, refuses: Refuses = isInsideAddress): Promise<string | undefined> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const early = refusedHost(host, refuses);
  if (early || isIP(host)) return early;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return `Couldn't find ${host}`;
  }
  return addresses.length && !addresses.some(refuses) ? undefined : refusal(host);
}

/** The error a pinned lookup fails with when a name resolves to a refused address. */
export const REFUSED_ADDRESS = 'EREFUSEDADDRESS';

/**
 * A `lookup` for http.request/net.connect that resolves the name itself, refuses the connection
 * when any address is one `refuses`, and otherwise gives the socket exactly the addresses it
 * checked. (A name written as an IP skips lookup altogether: check it with `refusedHost` first.)
 */
export function pinnedLookup(refuses: Refuses, resolve: Resolve = resolveAll): LookupFunction {
  return (hostname, options, callback) => {
    const done = callback as (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;
    resolve(hostname).then(
      (addresses) => {
        if (!addresses.length || addresses.some(refuses)) {
          const err: NodeJS.ErrnoException = new Error(`${hostname} resolves to an address the office doesn't fetch from`);
          err.code = REFUSED_ADDRESS;
          return done(err, '');
        }
        const want = options.family === 6 || options.family === 'IPv6' ? 6 : options.family === 4 || options.family === 'IPv4' ? 4 : 0;
        const list = addresses.map((address) => ({ address, family: isIP(address) })).filter((a) => !want || a.family === want);
        if (!list.length) {
          const err: NodeJS.ErrnoException = new Error(`${hostname} has no address of that family`);
          err.code = 'ENOTFOUND';
          return done(err, '');
        }
        if (options.all) done(null, list);
        else done(null, list[0].address, list[0].family);
      },
      (err: NodeJS.ErrnoException) => done(err, ''),
    );
  };
}
