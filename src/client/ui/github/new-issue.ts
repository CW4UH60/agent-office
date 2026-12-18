import './windows.css';
import type { GhLabel } from '../../../shared/protocol';
import { GH_TITLE_MAX } from '../../../shared/protocol';
import type { Net } from '../../net';
import { h, openModal } from '../dom';
import { forgeText } from '../forge';
import { askId, getJson, issueMakers } from './api';
import { labelChip } from './labels';
import { openNewLabel } from './new-label';

// ---- New issue ----------------------------------------------------------------------------------

/** Opens an issue from the issues board: a title, a description in Markdown, and labels from the repo's own. */
export function openNewIssue(net: Net) {
  const id = askId();
  const on = new Set<string>();
  let repo: GhLabel[] | null = null;
  let labelsError = '';
  let busy = false;
  let timer = 0;

  const title = h('input', { type: 'text', placeholder: 'Title', 'aria-label': 'Issue title', maxlength: String(GH_TITLE_MAX), autocomplete: 'off' }) as HTMLInputElement;
  const body = h('textarea', { rows: 8, placeholder: 'What needs doing? Markdown works. (optional)', 'aria-label': 'Issue description' }) as HTMLTextAreaElement;
  const labels = h('div.gh-new-labels');
  const result = h('div.gh-merge-result.hidden');
  const cancel = h('button.btn', { type: 'button' }, 'Cancel');
  const go = h('button.btn.primary', { type: 'button' }, '📌 Create issue');
  const el = h(
    'div.modal.gh-merge.gh-new-issue',
    { role: 'dialog', 'aria-label': 'New issue' },
    h('header', {}, h('h2', {}, '📌 New issue')),
    h('div.body', {}, h('label', {}, 'Title'), title, h('label', {}, 'Description'), body, h('label', {}, 'Labels'), labels, result),
    h('footer', {}, h('span.grow'), cancel, go),
  );

  const sync = () => {
    go.disabled = busy || !title.value.trim();
    go.textContent = busy ? 'Creating…' : '📌 Create issue';
  };
  const newLabel = () =>
    openNewLabel(net, {
      onCreated: (l) => {
        repo = [...(repo ?? []).filter((x) => x.name !== l.name), l];
        on.add(l.name);
        renderLabels();
      },
    });
  const renderLabels = () => {
    const add = h('button.btn.gh-label-edit', { type: 'button', onclick: newLabel }, '➕ New label');
    if (labelsError) return labels.replaceChildren(h('small', {}, `${forgeText("Couldn't load the labels from GitHub")}: ${labelsError} `), h('button.btn.gh-label-edit', { type: 'button', onclick: load }, 'Try again'));
    if (!repo) return labels.replaceChildren(h('small', {}, "Loading the repo's labels…"));
    const sorted = [...repo].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    labels.replaceChildren(
      ...sorted.map((l) => {
        const picked = on.has(l.name);
        const toggle = () => {
          if (picked) on.delete(l.name);
          else on.add(l.name);
          renderLabels();
          labels.querySelector<HTMLElement>(`[data-label="${CSS.escape(l.name)}"]`)?.focus();
        };
        return h('button.label-pick', { type: 'button', 'aria-pressed': String(picked), 'data-label': l.name, title: l.description ?? '', onclick: toggle }, labelChip(l));
      }),
      ...(sorted.length ? [] : [h('small', {}, 'This repository has no labels yet.')]),
      add,
    );
  };
  const load = () => {
    labelsError = '';
    repo = null;
    renderLabels();
    getJson<GhLabel[]>('/api/gh/labels')
      .then((l) => (repo = l))
      .catch((err) => (labelsError = (err as Error).message))
      .finally(renderLabels);
  };

  const settle = () => {
    issueMakers.delete(id);
    clearTimeout(timer);
    busy = false;
  };
  const fail = (text: string) => {
    result.className = 'gh-merge-result error';
    result.replaceChildren(text);
    sync();
  };
  const submit = () => {
    if (busy || !title.value.trim()) return;
    busy = true;
    result.className = 'gh-merge-result';
    result.replaceChildren(h('span.spinner'), forgeText('Opening the issue on GitHub…'));
    sync();
    issueMakers.set(id, (msg) => {
      settle();
      if (!msg.number) return fail(msg.error ?? forgeText('GitHub did not open the issue'));
      modal.close();
    });
    // The office drops messages while it's disconnected, and then no answer comes.
    timer = window.setTimeout(() => {
      settle();
      fail('No answer from the office. Look at the board to see whether the issue was opened before trying again.');
    }, 45_000);
    net.send({ t: 'gh.newIssue', id, title: title.value.trim(), body: body.value.trim(), labels: [...on] });
  };

  title.addEventListener('input', sync);
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    // Enter in the title, or ⌘/Ctrl+Enter anywhere, creates it; Enter in the description is a new line.
    if (!(e.metaKey || e.ctrlKey) && e.target !== title) return;
    e.preventDefault();
    submit();
  });
  const modal = openModal(el, { onClose: settle });
  cancel.addEventListener('click', () => modal.close());
  go.addEventListener('click', submit);
  load();
  sync();
  setTimeout(() => title.focus(), 30);
}
