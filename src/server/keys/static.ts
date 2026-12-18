// A password or token with no API to make short-lived ones: the office lends out the stored value itself
// and keeps track of who has it. Nothing can take it back, so once it was lent it needs a new value.
import { KEY_STATIC_SCOPE } from '../../shared/protocol.js';
import type { KeyAdapter } from './adapters.js';

export const staticKeys: KeyAdapter = {
  revocable: false,
  readAccount: (raw) => (raw ? { account: raw } : 'Say which account it’s for, like a user name or an email'),
  check: async () => undefined,
  scopes: async () => [{ id: KEY_STATIC_SCOPE, name: 'All of it' }],
  mint: async (root) => ({ value: root.value }),
  revoke: async () => undefined,
};
