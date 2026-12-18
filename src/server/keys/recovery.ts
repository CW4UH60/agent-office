// keys-open.json: what it takes to revoke every key the office has out at a provider, kept apart from
// keys.json so that deleting that one, or its records of keys, doesn't let a key run on. For each key: its
// request, its token's id, and the root credential it was made with, sealed as that credential.
//
// It's signed, but never trusted for anything but revoking: a key in it that the office has no trusted
// record of being out is revoked. Even an older copy put back only has keys revoked that were out once.
import type { KeyProvider } from '../../shared/protocol.js';
import type { Sealed, SigningSealer } from '../secrets-seal.js';
import { readOwn, writeOwn } from './file.js';
import { openText } from './signing.js';

export interface OpenKey {
  request: string;
  credential: string;
  provider: KeyProvider;
  account: string;
  /** The root credential's value, sealed as that credential (see sealedFor). */
  enc: Sealed;
  tokenId: string;
}

const isOpenKey = (o: unknown): o is OpenKey => {
  const k = o as OpenKey;
  return !!k && typeof k === 'object' && [k.request, k.credential, k.provider, k.account, k.tokenId].every((x) => typeof x === 'string') && !!k.enc && typeof k.enc === 'object';
};

export class Recovery {
  /** The file was there, whatever was in it. */
  found = false;

  constructor(
    private file: string,
    private sealer: SigningSealer,
  ) {}

  /** The keys it lists, if it's one the office signed; none otherwise. */
  read(): OpenKey[] {
    try {
      const raw = JSON.parse(readOwn(this.file).text) as { open?: unknown; mac?: unknown } | null;
      this.found = true;
      return raw && Array.isArray(raw.open) && this.sealer.signed(openText(raw.open), raw.mac) ? raw.open.filter(isOpenKey) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.found = true;
      return [];
    }
  }

  /** Throws what the system says. */
  write(open: OpenKey[]): void {
    writeOwn(this.file, JSON.stringify({ open, mac: this.sealer.sign(openText(open)) }, null, 2));
  }
}
