// The key vault's history (keys-audit.jsonl): who did what, and how much of it is kept.
import { appendFileSync, readFileSync } from 'node:fs';
import type { KeyAudit, KeyAuditEvent } from '../../shared/protocol.js';
import { writeFileAtomic } from '../atomic.js';

type Kind = 'admin' | 'security' | 'manager' | 'policy' | 'office' | 'refused' | 'worker' | 'legacy';

/**
 * How many lines of each kind are kept, so that none can push out another: a worker can ask for keys, be
 * refused, have keys made by a policy that approves them by itself and give them back, all day. What an
 * admin did (to policies, credentials and keys) isn't cut. Each other kind has a limit of its own: what says
 * something is wrong (tampering found at a start, a key revoked that had no record, a provider that won't
 * revoke), the key manager's answers, a policy's own approvals, the rest of what the office does by itself
 * (making keys, letting them run out), what workers do, refused requests, and lines from before lines said
 * whose doing they were, which can't be told apart.
 */
export const KEPT: Record<Kind, number> = { admin: Infinity, security: 500, manager: 1000, policy: 1000, office: 1000, refused: 250, worker: 1000, legacy: 1000 };
/** The file is written again without what's no longer kept once it has this many such lines. */
export const SPARE = 1000;

const SECURITY: readonly KeyAuditEvent[] = ['policy.signed', 'policy.tampered', 'policy.unconfirmed', 'key.tampered', 'key.stray-revoked', 'key.revoke-failed'];
const DECISIONS: readonly KeyAuditEvent[] = ['key.approved', 'key.denied'];
export const kindOf = (a: KeyAudit): Kind => {
  if (SECURITY.includes(a.event)) return 'security';
  if (a.event === 'key.refused') return 'refused';
  if (!a.from) return 'legacy';
  if (a.from === 'admin' || a.from === 'manager' || a.from === 'worker') return a.from;
  return DECISIONS.includes(a.event) ? 'policy' : 'office';
};

/** The latest of each kind, in the order they were. */
function latest(audit: KeyAudit[], most: Record<Kind, number>): KeyAudit[] {
  const left = { ...most };
  return [...audit].reverse().filter((a) => left[kindOf(a)]-- > 0).reverse();
}

export class KeyHistory {
  /** Oldest first. */
  private entries: KeyAudit[] = [];
  private lines = 0;

  constructor(private file: string) {
    try {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      this.entries = latest(
        lines.flatMap((l) => {
          try {
            const a = JSON.parse(l) as KeyAudit | null;
            return a && typeof a === 'object' ? [a] : [];
          } catch {
            return [];
          }
        }),
        KEPT,
      );
      this.lines = lines.length;
      this.trim();
    } catch {
      // no history yet
    }
  }

  add(entry: KeyAudit): void {
    this.entries = latest([...this.entries, entry], KEPT);
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      this.lines++;
      this.trim();
    } catch (err) {
      console.error(`agent-office: couldn't add to ${this.file}: ${(err as Error).message}`);
    }
  }

  private trim() {
    if (this.lines <= this.entries.length + SPARE) return;
    try {
      writeFileAtomic(this.file, this.entries.map((a) => `${JSON.stringify(a)}\n`).join(''));
      this.lines = this.entries.length;
    } catch (err) {
      console.error(`agent-office: couldn't trim ${this.file}: ${(err as Error).message}`);
    }
  }

  /** Whether there's any history at all: an office that has none has never had keys. */
  any(): boolean {
    return this.entries.length > 0;
  }

  /** The latest, newest first: about the keys, and beside them what was done to the policies and credentials. */
  shown(): KeyAudit[] {
    return latest(this.entries, { admin: 50, security: 20, manager: 30, policy: 20, office: 30, refused: 20, worker: 30, legacy: 20 }).reverse();
  }
}
