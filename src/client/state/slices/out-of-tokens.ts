import type { OutOfTokensState } from '../../../shared/protocol';
import type { Slice } from '../store';

declare module '../store' {
  interface Store {
    /** The workers on your floor whose plan is spent: daydreaming, or on vacation, until it starts over. */
    outOfTokens: OutOfTokensState;
  }
}

/** Which workers are out of tokens. It changes how the workers look, so it fires their topic. */
export const outOfTokens: Slice = {
  init(s) {
    s.outOfTokens = {};
  },
  on: {
    outOfTokens(s, m) {
      s.outOfTokens = m.workers;
      return ['workers'];
    },
  },
  enter(s, v) {
    // The floor's workers arrive with it, and their own topic fires for both.
    s.outOfTokens = v.outOfTokens ?? {};
    return [];
  },
};
