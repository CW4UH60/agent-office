// Which of Cloudflare's permission groups a key may have. Only the ones listed here: what Cloudflare adds
// or renames isn't given out until somebody has looked at it.
//
// A group is on the list when nothing it can call, in Cloudflare's API schema, makes or shows a credential
// that lasts (an API token, a signing key, a tunnel's or a stream's), says who may sign in or sends mail or
// logs elsewhere. Passing tokens for a preview or an upload to the same product don't count. That leaves out some that only read: Account Settings Read shows Turnstile's and webhooks'
// secrets, Images Read its signing keys, Stream Read the keys to stream with. Nor is one given out whose effect
// outlives the key: Logs Read opens Instant Logs sessions of their own (up to an hour), Workers Tail Read tail
// sessions, and Workers Scripts Write and Pages Write deploy code that keeps running with the secrets bound to it. (DNS Read and Write list a zone's DNSSEC keys, but
// the private one only encrypted under a key of Cloudflare's own: `kek`.) Not being a credential
// doesn't make a group harmless: see docs/keys.md for what Workers Scripts Write and DNS Write can do.
//
// The names are the API's, from https://developers.cloudflare.com/fundamentals/api/reference/permissions/
// and the `x-api-token-group`s of https://github.com/cloudflare/api-schemas, read in December 2026.

/** Both `<name> Read` and `<name> Write`. */
const READ_AND_WRITE = [
  // Zones, and what's in front of them
  'DNS', 'DNS Firewall', 'DNS View', 'Account DNS Settings', 'Zone DNS Settings', 'Zone', 'Zone Settings', 'Zone Versioning',
  'Cache Settings', 'Cloud Connector', 'Config Settings', 'Custom Errors', 'Account Custom Error Rules', 'Custom Pages', 'Account Custom Pages', 'Dynamic URL Redirects', 'Mass URL Redirects',
  'Managed headers', 'Origin', 'Page Rules', 'Response Compression', 'Snippets', 'Transform Rules', 'Zone Transform Rules', 'Waiting Rooms', 'Web3 Hostnames',
  'Health Checks', 'Load Balancers', 'Load Balancers Account', 'Load Balancing: Monitors and Pools',
  // Firewalls
  'Account Firewall Access Rules', 'Account Rule Lists', 'Account Rulesets', 'Account WAF', 'Zone WAF', 'Firewall Services', 'Bot Management', 'DDoS Protection', 'HTTP DDoS Managed Ruleset', 'L4 DDoS Managed Ruleset',
  // Workers, and where they keep things
  'Workers Routes', 'Workers KV Storage', 'Workers R2 Storage', 'Workers AI', 'D1', 'Queues', 'Vectorize', 'Browser Run', 'URL Scanner',
];

const OTHERS = [
  'Workers Scripts Read',
  'Pages Read',
  'Account Analytics Read', 'Account Filter Lists Edit', 'Account Filter Lists Read', 'Analytics Read', 'Billing Read', 'Cache Purge', 'D1 Metadata Read', 'Domain Page Shield', 'Domain Page Shield Read',
  'Email Routing Addresses Read', 'Email Routing Rules Read', 'Page Shield', 'Page Shield Read', 'Pages Metadata Read', 'Queues Metadata Read', 'Radar Read', 'Workers AI Metadata Read',
  'Workers KV Storage Metadata Read', 'Workers Observability Read', 'Workers R2 SQL Read', 'Workers R2 Storage Metadata Read',
];

const key = (name: string) => name.trim().toLowerCase();
const GIVEN = new Set([...READ_AND_WRITE.flatMap((n) => [`${n} Read`, `${n} Write`]), ...OTHERS].map(key));

/** Why, for the ones people are likely to look for. */
const BECAUSE: readonly [RegExp, string][] = [
  [/\bAPI Tokens\b/i, 'it’s about API tokens, and a key mustn’t make others'],
  [/^Logs Read$/i, 'it opens Instant Logs sessions, which go on after the key is revoked'],
  [/^Workers Tail Read$/i, 'it opens tail sessions, which go on after the key is revoked'],
  [/^Pages Write$/i, 'a Pages deployment it makes keeps running, with the secrets bound to it, after the key is revoked'],
  [/^Workers Scripts Write$/i, 'a Worker it deploys keeps running, with the secrets bound to it, after the key is revoked'],
  [/^(Account Settings|Memberships|User Details|SCIM Provisioning|SSO Connector)\b/i, 'it’s about who is in the account, or shows secrets kept there'],
  [/^OAuth Client\b/i, 'it’s about OAuth clients, which have secrets of their own'],
  [/^Access:|^Zero Trust\b|^MCP Portals\b/i, 'it’s about who Cloudflare Access lets in, and with which credentials'],
  [/^Cloudflare (Tunnel|One Connectors?)\b/i, 'it’s about tunnels, whose tokens don’t run out'],
  [/^Magic (WAN|Transit)\b/i, 'it’s about the tunnels into the network, and their keys'],
  [/\bSSL and Certificates\b/i, 'it’s about certificates, client certificates among them'],
];

/** Why the office doesn't give out a group; nothing when it does. */
export function neverGiven(name: string): string | undefined {
  if (GIVEN.has(key(name))) return undefined;
  return BECAUSE.find(([re]) => re.test(name.trim()))?.[1] ?? 'it isn’t on the office’s list of permissions that neither make nor show credentials';
}
