import type { HandoffsState } from '../../../shared/protocol';
import type { Slice } from '../store';

declare module '../store' {
  interface Store {
    /** Who takes a worker's work from there once it opens a pull request or finishes, whom you trust, and what waits for your OK (⚙️ Settings). Your own view. */
    handoffs: HandoffsState;
  }
  interface Topics {
    handoffs: true;
  }
}

export const handoffs: Slice = {
  init(s) {
    s.handoffs = { rules: [], trust: [], pending: [], people: [] };
  },
  on: {
    welcome(s, m) {
      s.handoffs = m.handoffs ?? { rules: [], trust: [], pending: [], people: [] };
      return ['handoffs'];
    },
    handoffs(s, m) {
      s.handoffs = m.state;
      return ['handoffs'];
    },
  },
};
