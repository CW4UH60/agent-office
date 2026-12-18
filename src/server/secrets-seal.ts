// How ☰ → Secrets keeps values on disk: sealed with AES-256-GCM under the office's key (see secrets.ts).
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/** A sealed value, each part base64. */
export interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

/** Seals `text`. What it's `about` isn't kept in it, but it only opens for the same. */
export function seal(key: Buffer, text: string, about = ''): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  if (about) c.setAAD(Buffer.from(about, 'utf8'));
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function unseal(keys: Buffer[], enc: Sealed, about = ''): string | undefined {
  for (const key of keys) {
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
      if (about) d.setAAD(Buffer.from(about, 'utf8'));
      d.setAuthTag(Buffer.from(enc.tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8');
    } catch {
      // not this key
    }
  }
  return undefined;
}

/** Seals and signs for one part of the office, with keys of its own made from the office's. */
export interface SigningSealer {
  /** Seals a value for one thing (`about`): it doesn't open for any other. */
  seal(text: string, about: string): Sealed;
  unseal(enc: Sealed, about: string): string | undefined;
  /** Opens what was sealed with the office's key itself, before that part had its own. */
  unsealOld(enc: Sealed): string | undefined;
  /** A signature (HMAC-SHA256) only the office can make. */
  sign(text: string): string;
  signed(text: string, mac: unknown): boolean;
}

/**
 * A SigningSealer for `purpose`, out of the office's keys, the one in use first. The others only open
 * values: a signature made with one doesn't count. The key file stays in the data folder when
 * AGENT_OFFICE_SECRETS_KEY takes over, so anyone who can read or write there could sign with it.
 */
export function signingSealer(keys: Buffer[], purpose: string): SigningSealer {
  const sub = (key: Buffer, use: string) => Buffer.from(hkdfSync('sha256', key, '', `agent-office/${purpose}/${use}`, 32));
  const sealKeys = keys.map((k) => sub(k, 'seal'));
  const signKey = sub(keys[0], 'sign');
  const mac = (text: string) => createHmac('sha256', signKey).update(text, 'utf8').digest();
  return {
    seal: (text, about) => seal(sealKeys[0], text, about),
    unseal: (enc, about) => unseal(sealKeys, enc, about),
    unsealOld: (enc) => unseal(keys, enc),
    sign: (text) => mac(text).toString('base64'),
    signed(text, given) {
      const want = mac(text);
      const got = typeof given === 'string' ? Buffer.from(given, 'base64') : Buffer.alloc(0);
      return got.length === want.length && timingSafeEqual(got, want);
    },
  };
}

/** A 32-byte key as 64 hex characters or base64, or nothing when it's neither. */
export function parseKey(raw: string | undefined): Buffer | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  const b = Buffer.from(text, 'base64');
  return b.length === 32 ? b : undefined;
}
