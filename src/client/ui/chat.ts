// The chat in the corner: the latest lines, each fading away a while after it came in.

import { store } from '../state';
import type { ChatLine } from '../../shared/protocol';
import { $, h } from './dom';

/** How long a chat line stays up before it fades away. Hovering the chat, or typing in it, brings them all back. */
const CHAT_LINGER = 12_000;
/**
 * When this page first showed each line, by what the line is: on reconnecting, the office sends the
 * backlog again as new objects, and lines that had already faded shouldn't all come back up.
 */
const chatSeen = new Map<string, number>();
const lineKey = (c: ChatLine) => `${c.at}\n${c.name}\n${c.text}`;

export function renderChat() {
  const log = $('chat-log');
  const now = performance.now();
  const lines = store.chat.slice(-60);
  const keys = new Set(lines.map(lineKey));
  for (const k of chatSeen.keys()) if (!keys.has(k)) chatSeen.delete(k);
  log.replaceChildren(
    ...lines.map((c) => {
      const seen = chatSeen.get(lineKey(c)) ?? now;
      chatSeen.set(lineKey(c), seen);
      // Older lines start their fade in the past, so they're already gone.
      return h(
        'li',
        { style: `animation-delay:${Math.round(CHAT_LINGER - (now - seen))}ms` },
        h('b', { style: `color:${c.color}`, title: c.account ? `${c.name}, signed in with their own account` : undefined }, c.name),
        c.account ? h('span.acct', {}, ' ✓') : null,
        ': ',
        c.text,
      );
    }),
  );
  log.scrollTop = log.scrollHeight;
}
