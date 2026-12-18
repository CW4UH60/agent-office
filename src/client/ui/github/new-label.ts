import './windows.css';
import type { GhLabel } from '../../../shared/protocol';
import { GH_LABEL_COLOR, GH_LABEL_DESCRIPTION_MAX } from '../../../shared/protocol';
import type { Net } from '../../net';
import { h, openModal } from '../dom';
import { forgeText } from '../forge';
import { askId, labelMakers } from './api';
import { labelChip } from './labels';

// ---- New label ----------------------------------------------------------------------------------

/** The colors offered for a new label; any other goes in the box beside them. */
const SWATCHES = ['#d73a4a', '#e99695', '#f9d0c4', '#fbca04', '#fef2c0', '#0e8a16', '#c2e0c6', '#006b75', '#1d76db', '#a2eeef', '#5319e7', '#d4c5f9', '#6e7781', '#cfd3d7'];

/**
 * Makes a label in the repository: its name, a color and what it's for. `onCreated` hears the label
 * as the repository has it (the label picker ticks it, the new issue dialog puts it on the issue).
 */
export function openNewLabel(net: Net, opts: { name?: string; onCreated?: (label: GhLabel) => void } = {}) {
  const id = askId();
  let busy = false;
  let timer = 0;
  let color = SWATCHES[Math.floor(Math.random() * SWATCHES.length)];

  const name = h('input', { type: 'text', value: opts.name ?? '', placeholder: 'bug, needs design, good first issue…', 'aria-label': 'Label name', maxlength: '50', spellcheck: 'false', autocomplete: 'off' }) as HTMLInputElement;
  const about = h('input', { type: 'text', placeholder: "What it's for (optional)", 'aria-label': 'Label description', maxlength: String(GH_LABEL_DESCRIPTION_MAX) }) as HTMLInputElement;
  const hex = h('input.gh-hex', { type: 'text', value: color, 'aria-label': 'Label color, as six hex digits', maxlength: '7', spellcheck: 'false', autocomplete: 'off' }) as HTMLInputElement;
  const swatches = h('div.gh-swatches', { role: 'group', 'aria-label': 'Label color' });
  const preview = h('span.gh-label-preview');
  const result = h('div.gh-merge-result.hidden');
  const cancel = h('button.btn', { type: 'button' }, 'Cancel');
  const go = h('button.btn.primary', { type: 'button' }, '🏷️ Create label');
  const el = h(
    'div.modal.gh-merge.gh-new-label',
    { role: 'dialog', 'aria-label': 'New label' },
    h('header', {}, h('h2', {}, '🏷️ New label')),
    h('div.body', {}, h('label', {}, 'Name'), name, h('label', {}, 'Color'), h('div.gh-color', {}, swatches, hex), h('label', {}, 'Description'), about, h('div.gh-label-preview-row', {}, 'It will look like', preview), result),
    h('footer', {}, h('span.grow'), cancel, go),
  );

  const valid = () => GH_LABEL_COLOR.test(hex.value.trim());
  const sync = () => {
    if (valid()) color = `#${hex.value.trim().replace(/^#/, '').toLowerCase()}`;
    hex.classList.toggle('bad', !valid());
    for (const b of swatches.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.color === color));
    preview.replaceChildren(labelChip({ name: name.value.trim() || 'label', color }));
    go.disabled = busy || !name.value.trim() || !valid();
    go.textContent = busy ? 'Creating…' : '🏷️ Create label';
  };
  for (const c of SWATCHES) {
    swatches.append(h('button.gh-swatch', { type: 'button', style: `background:${c}`, 'data-color': c, title: c, 'aria-label': c, onclick: () => ((hex.value = c), sync()) }));
  }

  const settle = () => {
    labelMakers.delete(id);
    clearTimeout(timer);
    busy = false;
  };
  const fail = (text: string) => {
    result.className = 'gh-merge-result error';
    result.replaceChildren(text);
    sync();
  };
  const submit = () => {
    if (busy || !name.value.trim() || !valid()) return;
    busy = true;
    result.className = 'gh-merge-result';
    result.replaceChildren(h('span.spinner'), forgeText('Making the label on GitHub…'));
    sync();
    labelMakers.set(id, (msg) => {
      settle();
      if (!msg.label) return fail(msg.error ?? forgeText('GitHub did not make the label'));
      modal.close();
      opts.onCreated?.(msg.label);
    });
    // The office drops messages while it's disconnected, and then no answer comes.
    timer = window.setTimeout(() => {
      settle();
      fail('No answer from the office. Look at the labels to see whether it was made before trying again.');
    }, 45_000);
    net.send({ t: 'gh.newLabel', id, name: name.value.trim(), color, description: about.value.trim() || undefined });
  };

  for (const box of [name, about, hex]) box.addEventListener('input', sync);
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    submit();
  });
  const modal = openModal(el, { onClose: settle });
  cancel.addEventListener('click', () => modal.close());
  go.addEventListener('click', submit);
  sync();
  setTimeout(() => name.focus(), 30);
}
