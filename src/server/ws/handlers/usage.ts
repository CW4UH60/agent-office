// The Claude and Codex plan limits under the workers.
import type { UsageClientMsg } from '../../../shared/protocol.js';
import type { HandlerMap, ViewPieces } from './types.js';

/** The workers on a floor whose plan is spent (see out-of-tokens.ts). */
export const outOfTokensView: ViewPieces['outOfTokens'] = (ctx, floor) => (floor ? ctx.tokens.of(floor.workers.list()) : {});

export const usageHandlers = {
  'limits.refresh'(ctx, c) {
    ctx.limitsOf(c).refresh();
    ctx.codexLimits.refresh();
  },
} satisfies HandlerMap<UsageClientMsg>;
