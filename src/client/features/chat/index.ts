/** The chat: T or Enter to type in it, Enter sends, Esc lets go; what's said shows in the chat log. */
import type { Ctx } from '../../core/context';
import { store } from '../../state';
import { $, toast } from '../../ui/dom';
import { renderChat } from '../../ui/chat';

/** Registers T and Enter, and what follows the chat (store 'chat'). */
export function installChat(ctx: Ctx) {
  ctx.keys.bind({
    code: ['KeyT', 'Enter'],
    preventDefault: true,
    run: () => {
      // With the chat turned off, it shows while you type.
      $('chat').classList.add('peek');
      $('chat-input').focus();
    },
  });
  const chatInput = $('chat-input') as HTMLInputElement;
  chatInput.addEventListener('keydown', (e) => {
    // Enter that picks an IME candidate isn't Enter to send.
    if (e.key === 'Enter' && !e.isComposing) {
      const text = chatInput.value.trim();
      e.preventDefault();
      // Not sent (the office is out of reach): the line stays in the box to send again.
      if (text && !ctx.net.send({ t: 'chat', text })) return void toast('Not connected: your message is still here to send again', 'warn');
      chatInput.value = '';
      chatInput.blur();
    } else if (e.key === 'Escape') chatInput.blur();
    e.stopPropagation();
  });
  chatInput.addEventListener('blur', () => $('chat').classList.remove('peek'));
  store.on('chat', renderChat);
}
