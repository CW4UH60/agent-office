// Addresses the office won't fetch for someone. A link pasted in a browser is fetched by the office
// itself (a picture for the wall), so "http://127.0.0.1:5173/…" would reach what only this machine
// can: the workers' own servers, the hook server, a cloud's metadata service at 169.254.169.254.
// This machine and link-local addresses are refused; the rest of a private network isn't, since a
// picture on the team's own wiki or NAS is a fair thing to hang.
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const inside = new BlockList();
inside.addSubnet('127.0.0.0', 8, 'ipv4');
inside.addSubnet('0.0.0.0', 8, 'ipv4');
inside.addSubnet('169.254.0.0', 16, 'ipv4');
inside.addAddress('::1', 'ipv6');
inside.addAddress('::', 'ipv6');
inside.addSubnet('fe80::', 10, 'ipv6');

/** Whether `address` (an IP) is this machine or link-local. An IPv4 address written as IPv6 counts as the IPv4 one. */
export function isInsideAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return inside.check(mapped[1], 'ipv4');
  const family = isIP(address);
  return family === 0 || inside.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Why the office won't fetch `url`, or undefined when it may: every address its host has must be
 * outside this machine. (A name could still answer differently a moment later; this keeps the
 * honest mistakes and the easy tricks out, and the fetch itself follows no redirect unchecked.)
 */
export async function refusedOutbound(url: string, resolve: Resolve = resolveAll): Promise<string | undefined> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const refused = `The office doesn't fetch from ${host}: that address is this machine or its own network link`;
  if (isIP(host)) return isInsideAddress(host) ? refused : undefined;
  if (/(^|\.)localhost$/i.test(host)) return refused;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return `Couldn't find ${host}`;
  }
  return addresses.length && !addresses.some(isInsideAddress) ? undefined : refused;
}
