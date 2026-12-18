// Key policies in the Keys window: who may have keys from a credential, to do what, for how long, and
// whether the key manager has a say.
import { KEY_STATIC_SCOPE, type KeyApproval, type KeyCredentialInfo, type KeyPolicyInfo, type KeysState, type KeyTargets, type KeyWho } from '../../../shared/protocol';
import { store } from '../../state';
import { h } from '../dom';
import { confirmDialog } from '../prompt';
import { UNIT_MS, durationProblem, durationText, namesSomeone, splitDuration, whoText, type DurationUnit } from './format';
import { ago, button, field, scopeTags, tag, type Editor, type KeysWindow } from './pieces';
import { scopePicker } from './scopes';

const APPROVAL: Record<KeyApproval, { label: string; says: string }> = {
  manager: { label: 'Key manager approves each', says: 'The request waits until the key manager, or an admin here, says yes.' },
  auto: { label: 'Automatic', says: 'A request inside this policy gets its key at once. Nobody looks at it first.' },
};

/** The parts of a policy that say who: a row of pickers each, any of which is enough. */
function whoPicker(start: KeyWho[], t: KeyTargets) {
  const rows: { who: KeyWho; el: HTMLElement; first: HTMLSelectElement }[] = [];
  const list = h('div');
  const addRow = (w: KeyWho): (typeof rows)[number] => {
    const who = { ...w };
    const says = h('p.rule-says', { 'aria-live': 'polite' });
    const draw = () => (says.textContent = `→ ${whoText(who, t)}`);
    const pick = (part: keyof KeyWho, label: string, any: string, options: { id: string; name: string }[]) => {
      const now = who[part];
      const known = !now || options.some((o) => o.id === now);
      const sel = h('select', { 'aria-label': label }, h('option', { value: '' }, any), ...options.map((o) => h('option', { value: o.id }, o.name)), known ? null : h('option', { value: now! }, '(gone)')) as HTMLSelectElement;
      sel.value = now ?? '';
      sel.addEventListener('change', () => {
        if (sel.value) who[part] = sel.value;
        else delete who[part];
        draw();
      });
      return sel;
    };
    const first = pick('account', 'Hired by', 'Hired by anyone', t.accounts);
    const drop = h('button.btn', { type: 'button', title: 'Take this line away', 'aria-label': 'Remove' }, '✕');
    const row = {
      who,
      first,
      el: h(
        'div.who',
        {},
        h(
          'div.rule',
          {},
          first,
          pick('agent', 'Agent', 'Any agent', t.agents.map((a) => ({ id: a.id, name: a.label }))),
          pick('floor', 'Floor', 'Any floor', t.floors),
          pick('worker', 'Worker', 'Any worker', t.workers.map((x) => ({ id: x.id, name: `${x.name} (${t.floors.find((f) => f.id === x.floor)?.name ?? '?'})` }))),
          drop,
        ),
        says,
      ),
    };
    drop.addEventListener('click', () => {
      rows.splice(rows.indexOf(row), 1);
      row.el.remove();
      more.focus();
    });
    draw();
    rows.push(row);
    list.append(row.el);
    return row;
  };
  const more = h('button.btn', { type: 'button' }, '+ Or someone else');
  more.addEventListener('click', () => addRow({}).first.focus());
  for (const w of start.length ? start : [{}]) addRow(w);
  return {
    el: h('div', {}, list, more),
    focus: () => (rows[0]?.first ?? more).focus(),
    value: () => rows.map((r) => r.who),
    /** What's missing, having put the keyboard there. */
    problem(): string | undefined {
      if (!rows.length) {
        more.focus();
        return 'Say who may have keys';
      }
      const blank = rows.find((r) => !namesSomeone(r.who));
      blank?.first.focus();
      return blank && 'Pick at least one of account, agent, floor or worker in each line';
    },
  };
}

/** The form for a new policy for `c`, or for one it has. */
export function policyEditor(win: KeysWindow, c: KeyCredentialInfo, t: KeyTargets, p?: KeyPolicyInfo): Editor {
  const who = whoPicker(p?.who ?? [], t);
  const scopes = c.provider === 'static' ? null : scopePicker(win, c.id, p?.scopes ?? []);
  const start = splitDuration(p?.maxMs ?? 3_600_000);
  const n = h('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal' }) as HTMLInputElement;
  n.value = String(start.n);
  const unit = h('select', { 'aria-label': 'Minutes, hours or days' }, ...(Object.keys(UNIT_MS) as DurationUnit[]).map((u) => h('option', { value: u }, u))) as HTMLSelectElement;
  unit.value = start.unit;
  /** The longest as typed, or exactly as it was if it wasn't touched. */
  const maxMs = () => (p && n.value === String(start.n) && unit.value === start.unit ? p.maxMs : n.value.trim() ? Math.round(Number(n.value) * UNIT_MS[unit.value as DurationUnit]) : NaN);
  const approval = h('select', {}, ...(['manager', 'auto'] as const).map((a) => h('option', { value: a }, APPROVAL[a].label))) as HTMLSelectElement;
  approval.value = p?.approval ?? 'manager';
  const approvalSays = h('p.note');
  const drawApproval = () => (approvalSays.textContent = APPROVAL[approval.value as KeyApproval].says);
  approval.addEventListener('change', drawApproval);
  drawApproval();
  const note = h('input', { type: 'text', maxlength: 200, placeholder: 'What it’s for (optional)', autocomplete: 'off' }) as HTMLInputElement;
  note.value = p?.note ?? '';
  const error = h('p.team-status.error', { role: 'alert', hidden: true });
  const save = h('button.btn.primary', { type: 'submit' }, p?.tampered || p?.unconfirmed ? 'Confirm' : p ? 'Save' : 'Add it');
  const says = save.textContent;
  const cancel = h('button.btn', { type: 'button' }, 'Cancel');
  const loose = !!p?.tampered || !!p?.unconfirmed;
  const title = loose ? `Confirm a policy for ${c.label}` : p ? `Change a policy for ${c.label}` : `New policy for ${c.label}`;
  const longest = field('Longest a key may last', n);
  const max = h('div.max');
  n.before(max);
  max.append(n, unit);

  const form = h(
    'form.editor',
    { 'aria-label': title, novalidate: true },
    h('h5', {}, title),
    loose ? h('p.note', {}, 'The office can’t tell who wrote this one. Check who it’s for, every scope and how long, as if you were adding it.') : null,
    h('div.field', { role: 'group', 'aria-label': 'Who may have keys' }, h('span.legend', {}, 'Who may have keys'), who.el),
    scopes?.el ?? h('p.note', {}, 'A stored value is lent whole: there are no scopes to pick.'),
    h('div.pair', {}, longest, field('Approval', approval, approvalSays)),
    field('Note', note),
    error,
    h('div.editor-foot', {}, cancel, save),
  );
  const fail = (why: string, at?: HTMLElement) => {
    error.textContent = why;
    error.hidden = false;
    at?.focus();
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (save.disabled) return;
    const missing = who.problem() ?? scopes?.problem();
    if (missing) return fail(missing);
    const ms = maxMs();
    const wrong = durationProblem(ms);
    if (wrong) return fail(wrong, n);
    error.hidden = true;
    save.disabled = cancel.disabled = true;
    save.textContent = 'Saving…';
    win.save({ t: 'keys.policy.save', draft: { id: p?.id, credentialId: c.id, who: who.value(), scopes: scopes?.value() ?? [KEY_STATIC_SCOPE], maxMs: ms, approval: approval.value as KeyApproval, note: note.value.trim() || undefined } }, (why) => {
      save.disabled = cancel.disabled = false;
      save.textContent = says;
      if (why) return fail(why);
      win.close(p ? '✅ Policy saved.' : '✅ Policy added.');
    });
  });
  cancel.addEventListener('click', () => win.close());
  return { el: form, focus: who.focus, wipe: () => {} };
}

/** A policy under its credential. */
export function policyCard(win: KeysWindow, p: KeyPolicyInfo, c: KeyCredentialInfo, s: KeysState): HTMLElement {
  const off = !!c.deleting;
  const remove = () => confirmDialog('Delete this policy?', `For ${p.who.map((w) => whoText(w, s.targets)).join('; ') || 'nobody'}. Keys given under it are revoked too.`, 'Delete and revoke', () => win.act(del, { t: 'keys.policy.delete', id: p.id }));
  const del = button(`delete ${p.id}`, 'Delete', remove, { class: 'danger', disabled: off });
  // The names as they are when it's opened, not when this was drawn.
  // One nobody stands for is looked at first, with its scopes under the provider's names for them.
  const loose = !!p.tampered || !!p.unconfirmed;
  const edit = button(`edit ${p.id}`, loose ? 'Check and confirm' : 'Edit', () => win.open(() => policyEditor(win, c, store.keys?.targets ?? s.targets, p)), { disabled: off || !!c.unconfirmed });
  return h(
    'li.policy',
    { 'data-id': p.id },
    h(
      'div.secret-top',
      {},
      p.tampered ? tag('tampered', 'bad', 'Not as the office saved it, so it gives nothing. Check it and confirm it, or delete it') : null,
      p.unconfirmed ? tag('unconfirmed', 'warn', 'Not signed, or it may be an older one put back, so it gives nothing until you’ve checked it') : null,
      tag(p.approval === 'auto' ? 'automatic' : 'key manager approves', p.approval === 'auto' ? 'good' : ''),
      h('span.upto', {}, `up to ${durationText(p.maxMs)}`),
      h('span.acts', {}, edit, del),
    ),
    h('p', {}, p.who.length ? `For ${p.who.map((w) => whoText(w, s.targets)).join('; ')}.` : 'For nobody.'),
    scopeTags(p.scopes),
    p.note ? h('p', {}, p.note) : null,
    h('p.meta', {}, `Added by ${p.createdBy} `, ago(p.createdAt), p.changedAt ? h('span', {}, ` · changed by ${p.changedBy ?? 'someone'} `, ago(p.changedAt)) : null),
  );
}
