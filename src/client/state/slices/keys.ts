import type { KeysState } from '../../../shared/protocol';
import type { Slice } from '../store';

declare module '../store' {
  interface Store {
    /** The office's root credentials, key policies, requests and keys, without any values; only admins get these. */
    keys: KeysState | null;
  }
  interface Topics {
    keys: true;
  }
}

export const keys: Slice = {
  init(s) {
    s.keys = null;
  },
  on: {
    keys(s, m) {
      s.keys = m.state;
      return ['keys'];
    },
  },
};
