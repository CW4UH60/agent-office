// Whose a visitor is. A visitor checks in from outside (hooks/office-visitors.ts), so the office
// can't see who is behind it. An account makes itself a visitor code (☰ → 🤝 Sharing) and gives it to
// its own agents: a visitor that checks in with it belongs to that account, like a worker they hired,
// and every later report from it has to carry the code too. Only a hash of a code is kept.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { saveJson } from './atomic.js';

const hashOf = (code: string) => createHash('sha256').update(code).digest('hex');

/** A visitor code as given, when it could be one. */
export function readVisitorCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^vc_[\w-]{20,64}$/.test(value.trim()) ? value.trim() : undefined;
}

export class VisitorCodes {
  private file: string;
  /** By account id. */
  private codes: Record<string, { hash: string; made: number }> = {};

  constructor(dataDir: string, private now: () => number = Date.now) {
    this.file = path.join(dataDir, 'visitor-codes.json');
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [id, v] of Object.entries(saved as Record<string, { hash?: unknown; made?: unknown }>)) {
          if (v && typeof v.hash === 'string' && /^[0-9a-f]{64}$/.test(v.hash)) this.codes[id] = { hash: v.hash, made: typeof v.made === 'number' ? v.made : 0 };
        }
      }
    } catch {
      // none yet
    }
  }

  private save() {
    saveJson(this.file, this.codes);
  }

  /** A new code for an account, in place of the one it had: the only time it's ever shown. */
  make(owner: string): { code: string; made: number } {
    const code = `vc_${randomBytes(24).toString('base64url')}`;
    const made = this.now();
    this.codes[owner] = { hash: hashOf(code), made };
    this.save();
    return { code, made };
  }

  /** Takes an account's code away: nothing checks in as theirs until they make another. */
  drop(owner: string): boolean {
    if (!Object.hasOwn(this.codes, owner)) return false;
    delete this.codes[owner];
    this.save();
    return true;
  }

  /** When an account's code was made, if it has one. */
  madeAt(owner: string): number | undefined {
    return Object.hasOwn(this.codes, owner) ? this.codes[owner].made : undefined;
  }

  /** The account a code is, if it's anyone's. */
  ownerOf(code: unknown): string | undefined {
    const c = readVisitorCode(code);
    if (!c) return undefined;
    const hash = hashOf(c);
    return Object.keys(this.codes).find((id) => this.codes[id].hash === hash);
  }
}
