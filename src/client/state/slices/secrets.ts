import type { SecretsState } from '../../../shared/protocol';
import type { Slice } from '../store';

declare module '../store' {
  interface Store {
    /** The office's secrets, without their values; only admins get these. */
    secrets: SecretsState | null;
  }
  interface Topics {
    secrets: true;
  }
}

export const secrets: Slice = {
  init(s) {
    s.secrets = null;
  },
  on: {
    secrets(s, m) {
      s.secrets = m.state;
      return ['secrets'];
    },
  },
};
