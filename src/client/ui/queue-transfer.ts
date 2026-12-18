// The queue window's 🛗 picker: moves a task that isn't running to another floor's queue, for one
// queued on the wrong floor (see server/queue-transfer.ts).
import type { QueueTask } from '../../shared/protocol';
import type { Net } from '../net';
import { store } from '../state';
import { h, toast } from './dom';

/** A picker of the other open floors that sends `t` to the one picked, or null when there's nowhere to send it. */
export function transferPicker(net: Net, t: QueueTask): HTMLElement | null {
  const others = store.floors.filter((f) => f.id !== store.floor && !f.cloning && !f.operations);
  if (!others.length) return null;
  const pick = h(
    'select.btn.queue-transfer',
    { title: 'Move this task to another floor’s queue', 'aria-label': 'Move to another floor' },
    h('option', { value: '' }, '🛗 Move to…'),
    ...others.map((f) => h('option', { value: f.id }, f.name)),
  ) as HTMLSelectElement;
  pick.addEventListener('change', () => {
    const floor = pick.value;
    pick.value = '';
    if (floor && !net.send({ t: 'queue.transfer', taskId: t.id, floor })) toast('Not connected: the task is still on this floor', 'warn');
  });
  return pick;
}
