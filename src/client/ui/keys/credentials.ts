// Root credentials in the Keys window: what the office makes keys with. The value only ever sits in the
// form's password box, and is gone from the page once it's saved.
import type { KeyCredentialDraft, KeyCredentialInfo, KeyProvider, KeysState } from '../../../shared/protocol';
import { h } from '../dom';
import { confirmDialog } from '../prompt';
import { whoText } from './format';
import { ago, button, field, section, tag, type Editor, type KeysWindow } from './pieces';
import { policyCard, policyEditor } from './policies';

export const PROVIDER_LABEL: Record<KeyProvider, string> = { cloudflare: 'Cloudflare', static: 'Stored password or token' };

const ABOUT: Record<KeyProvider, { account: string; hint: string; value: string; note: string }> = {
  cloudflare: {
    account: 'Cloudflare account id',
    hint: '32 letters and digits',
    value: 'API token that can create tokens',
    note: 'The office makes a new API token with it for every request, with only the scopes asked for and an expiry, and deletes that token at Cloudflare when it’s done with. This one never leaves the office.',
  },
  static: {
    account: 'Account it’s for',
    hint: 'deploy@registry.example.com',
    value: 'Password or token',
    note: 'The value itself is lent out, and nothing can take it back: revoking marks it returned and asks you for a new value.',
  },
};

/** The form for a new credential, or for one there is: its label, or with `rotate` its value. */
export function credentialEditor(win: KeysWindow, c?: KeyCredentialInfo, rotate = false): Editor {
  const label = h('input', { type: 'text', maxlength: 64, placeholder: 'Cloudflare, main account', autocomplete: 'off' }) as HTMLInputElement;
  label.value = c?.label ?? '';
  const provider = h('select', {}, ...(['cloudflare', 'static'] as const).map((p) => h('option', { value: p }, PROVIDER_LABEL[p]))) as HTMLSelectElement;
  const account = h('input', { type: 'text', maxlength: 200, autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
  const value = h('input', { type: 'password', autocomplete: 'new-password', spellcheck: 'false', placeholder: c ? `Leave empty to keep the one it has${c.last4 ? ` (…${c.last4})` : ''}` : 'Paste it here' }) as HTMLInputElement;
  const about = h('p.note');
  const error = h('p.team-status.error', { role: 'alert', hidden: true });
  const save = h('button.btn.primary', { type: 'submit' }, c ? 'Save' : 'Add it');
  const cancel = h('button.btn', { type: 'button' }, 'Cancel');
  const accountField = field('Account', account);
  const valueField = field('Value', value, about);
  const drawProvider = () => {
    const a = ABOUT[c?.provider ?? (provider.value as KeyProvider)];
    accountField.querySelector('label')!.textContent = a.account;
    account.placeholder = a.hint;
    valueField.querySelector('label')!.textContent = c ? `New value: ${a.value}` : a.value;
    about.textContent = a.note;
  };
  provider.addEventListener('change', drawProvider);
  drawProvider();

  const form = h(
    'form.editor',
    { 'aria-label': c ? `Change ${c.label}` : 'New root credential' },
    h('h5', {}, c ? `Change ${c.label}` : 'New root credential'),
    field('Label', label),
    c ? h('p.note', {}, `${PROVIDER_LABEL[c.provider]} · ${c.account}. To use another account, add another credential.`) : h('div.pair', {}, field('Where its keys come from', provider), accountField),
    valueField,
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
    if (!label.value.trim()) return fail('Give it a label, to tell it from the others', label);
    if (!c && !account.value.trim()) return fail('Say which account its keys are for', account);
    if (!c && !value.value) return fail('Paste its value', value);
    const draft: KeyCredentialDraft = c ? { id: c.id, label: label.value.trim() } : { label: label.value.trim(), provider: provider.value as KeyProvider, account: account.value.trim() };
    if (value.value) draft.value = value.value;
    const rotated = !!draft.value;
    error.hidden = true;
    save.disabled = cancel.disabled = true;
    // The office tries it at the provider first, which can take a while.
    save.textContent = 'Checking it…';
    win.save({ t: 'keys.credential.save', draft }, (why) => {
      save.disabled = cancel.disabled = false;
      save.textContent = c ? 'Save' : 'Add it';
      if (why) return fail(why);
      win.close(!c ? '✅ Added. No worker gets a key from it until you add a policy.' : rotated ? '✅ New value saved.' : '✅ Saved.');
    });
  });
  cancel.addEventListener('click', () => win.close());
  return { el: form, focus: () => (rotate ? value : label).focus(), wipe: () => (value.value = '') };
}

/** The keys out now that were made with it, for what deleting it says. */
const keysOut = (s: KeysState, c: KeyCredentialInfo) => s.leases.filter((l) => l.credentialId === c.id).length;

function card(win: KeysWindow, c: KeyCredentialInfo, s: KeysState): HTMLElement {
  const policies = s.policies.filter((p) => p.credentialId === c.id);
  const out = keysOut(s, c);
  const off = !!c.deleting;
  const remove = () =>
    confirmDialog(
      `Delete ${c.label}?`,
      `This revokes every key made with it${out ? ` (${out} out now)` : ''} and deletes its ${policies.length === 1 ? 'policy' : 'policies'}. The office forgets its value.${c.provider === 'static' ? ' Whoever was lent it may still know it, so change it where it’s used too.' : ''}`,
      'Delete and revoke',
      () => win.act(del, { t: 'keys.credential.delete', id: c.id }),
    );
  const confirm = c.unconfirmed ? button('confirm', 'Confirm', () => win.act(confirm!, { t: 'keys.credential.confirm', id: c.id })) : null;
  const del = button('delete', 'Delete', remove, { class: 'danger', disabled: off });
  return h(
    'li.secret',
    { 'data-id': c.id },
    h(
      'div.secret-top',
      {},
      h('span.cred-name', {}, c.label),
      tag(PROVIDER_LABEL[c.provider], 'kind'),
      c.last4 ? h('span.secret-hint', { title: 'The end of its value, to tell it from another' }, `…${c.last4}`) : null,
      c.deleting ? tag('being deleted', 'warn', 'It goes once every key made with it is revoked') : null,
      c.unreadable ? tag('can’t be read: paste it again', 'bad', 'The office’s key changed since it was saved') : null,
      c.unconfirmed ? tag('unconfirmed', 'warn', 'The office’s keys file isn’t the one it saved last') : null,
      c.needsRotation ? tag('needs a new value', 'warn') : null,
      h('span.acts', {}, confirm, button('rotate', 'New value', () => win.open(() => credentialEditor(win, c, true)), { disabled: off }), button('edit', 'Edit', () => win.open(() => credentialEditor(win, c)), { disabled: off }), del),
    ),
    h('p.mono', {}, c.account),
    c.unconfirmed ? h('p', {}, '⚠️ The office’s keys file was changed, put back or never signed, so no keys come from this one. If the account and the end of its value are right, confirm it. Then check each of its policies.') : null,
    c.needsRotation ? h('p', {}, `⚠️ ${c.needsRotation.holder} had it and gave it back `, ago(c.needsRotation.since), '. Change it where it’s used, then paste the new value here.') : null,
    h('p.meta', {}, `Added by ${c.addedBy} `, ago(c.addedAt), c.rotatedAt ? h('span', {}, ` · new value from ${c.rotatedBy ?? 'someone'} `, ago(c.rotatedAt)) : null, out ? ` · ${out} key${out === 1 ? '' : 's'} out now` : ''),
    h(
      'div.policies',
      {},
      h('h5', {}, 'Who may have keys from it'),
      policies.length ? h('ul', {}, ...policies.map((p) => policyCard(win, p, c, s))) : h('p.note', {}, 'Nobody yet. Add a policy to say who, for what and for how long.'),
      button('policy', '+ Add a policy', () => win.open(() => policyEditor(win, c, s.targets)), { disabled: off || !!c.unconfirmed }),
    ),
  );
}

export function credentialsSection(win: KeysWindow) {
  const add = button('add', '+ Add a credential', () => win.open(() => credentialEditor(win)));
  return section<KeyCredentialInfo>('Root credentials', 'None yet. Add one, then say which workers may have keys made from it.', {
    extra: add,
    // The policies' words too: they name accounts, floors and workers, which come and go.
    sign: (c, s) => [c, keysOut(s, c), s.policies.filter((p) => p.credentialId === c.id).map((p) => [p, p.who.map((w) => whoText(w, s.targets))])],
    build: (c, s) => card(win, c, s),
  });
}
