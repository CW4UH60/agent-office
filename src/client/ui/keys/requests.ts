// Requests and keys in the Keys window: what's waiting for a yes or a no, the keys that are out, and the
// ones that are over. The reasons are the agents' own words: only ever put in as text.
import type { KeyRequestInfo, KeysState } from '../../../shared/protocol';
import { h } from '../dom';
import { confirmDialog } from '../prompt';
import { STATUS, countdown, durationText, holderText } from './format';
import { ago, button, now, scopeTags, section, tag, ticking, type KeysWindow } from './pieces';

/** Who asked, set apart so a name with odd writing in it can't run into what's beside it. */
const asker = (r: KeyRequestInfo) => h('bdi.asker', {}, r.worker.name);
const reason = (r: KeyRequestInfo) => h('blockquote.reason', { dir: 'auto' }, r.reason || 'No reason given');
const from = (r: KeyRequestInfo) => h('p', {}, h('b', {}, r.credential), r.account ? ` · ${r.account}` : '');
const sign = (r: KeyRequestInfo, s: KeysState) => [r, holderText(r.worker, s.targets)];

export function pendingSection(win: KeysWindow) {
  return section<KeyRequestInfo>('Waiting for an answer', 'Nobody is waiting for a key.', {
    sign,
    build(r, s) {
      const why = h('input', { type: 'text', maxlength: 300, placeholder: 'Why not (optional): the worker reads this', 'aria-label': `Why ${r.worker.name} can’t have it`, autocomplete: 'off' }) as HTMLInputElement;
      const deny = h('button.btn.danger', { type: 'submit' }, 'Deny it');
      const form = h('form.deny', { hidden: true }, why, button('back', 'Back', () => ask(false)), deny);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!deny.disabled) win.act(deny, { t: 'keys.deny', id: r.id, why: why.value.trim() || undefined });
      });
      const answers = h('div.answers', {}, button('deny', 'Deny…', () => ask(true)), button('approve', 'Approve', (btn) => win.act(btn, { t: 'keys.approve', id: r.id }), { class: 'primary' }));
      const ask = (on: boolean) => {
        form.hidden = !on;
        answers.hidden = on;
        (on ? why : answers.querySelector('button')!).focus();
      };
      return h(
        'li.secret.pending',
        { 'data-id': r.id },
        h('div.secret-top', {}, asker(r), h('span.where', {}, holderText(r.worker, s.targets)), h('span.spacer'), h('span.meta', {}, 'asked ', ago(r.requestedAt))),
        h('p', {}, 'Wants ', h('b', {}, r.credential), r.account ? ` · ${r.account}` : '', ' for ', h('b', {}, durationText(r.durationMs)), ', to:'),
        scopeTags(r.scopes),
        reason(r),
        answers,
        form,
      );
    },
  });
}

/** What's left of it, red in its last five minutes. */
const left = (expiresAt: number) =>
  ticking('span', { class: 'left', title: `Runs out ${new Date(expiresAt).toLocaleString()}` }, (el) => {
    const ms = expiresAt - now();
    el.classList.toggle('soon', ms < 300_000);
    return countdown(ms);
  });

export function leasesSection(win: KeysWindow) {
  return section<KeyRequestInfo>('Active keys', 'No keys are out.', {
    sign,
    build(r, s) {
      const st = STATUS[r.status];
      const revoke = button(
        'revoke',
        'Revoke',
        () =>
          confirmDialog(
            `Revoke ${r.worker.name}’s key?`,
            r.provider === 'static'
              ? `${r.credential} is marked as given back, and asks for a new value. ${r.worker.name} may still know this one: only changing it where it’s used stops it working.`
              : `The office deletes it at the provider, and whatever ${r.worker.name} is doing with it stops working.`,
            'Revoke',
            () => win.act(revoke, { t: 'keys.revoke', id: r.id }),
          ),
        { class: 'danger' },
      );
      return h(
        'li.secret',
        { 'data-id': r.id },
        h(
          'div.secret-top',
          {},
          asker(r),
          tag(st.text, st.tone),
          r.last4 ? h('span.secret-hint', { title: 'The end of the key, to tell it from another' }, `…${r.last4}`) : null,
          r.status === 'revoking' ? null : h('span.acts', {}, r.expiresAt ? left(r.expiresAt) : null, revoke),
        ),
        h('p.meta', {}, holderText(r.worker, s.targets)),
        from(r),
        scopeTags(r.scopes),
        r.why ? h('p.why', {}, `⚠️ ${r.why}`) : null,
        reason(r),
        h('p.meta', {}, r.createdAt ? h('span', {}, 'Made ', ago(r.createdAt)) : h('span', {}, 'Asked ', ago(r.requestedAt)), ` for ${durationText(r.durationMs)}`, approvedBy(r)),
      );
    },
  });
}

const approvedBy = (r: KeyRequestInfo) => (!r.decidedBy || r.status === 'denied' ? '' : r.decidedBy === 'policy' ? ' · approved by its policy' : ` · approved by ${r.decidedBy}`);

/** The ones that are over, folded away. */
export function pastList() {
  const n = h('span.count');
  const list = h('ul.history.past');
  const el = h('details', {}, h('summary', {}, 'Past keys and requests ', n), list);
  let drawn = '';
  return {
    el,
    update(items: KeyRequestInfo[], s: KeysState) {
      el.hidden = !items.length;
      const is = JSON.stringify(items.map((r) => sign(r, s)));
      if (is === drawn) return;
      drawn = is;
      n.textContent = String(items.length);
      list.replaceChildren(
        ...items.map((r) => {
          const st = STATUS[r.status];
          return h(
            'li',
            {},
            ago(r.endedAt ?? r.decidedAt ?? r.requestedAt),
            asker(r),
            ' ',
            tag(st.text, st.tone),
            ` ${r.credential}${r.last4 ? ` …${r.last4}` : ''} · ${r.scopes.length} scope${r.scopes.length === 1 ? '' : 's'} · ${durationText(r.durationMs)}`,
            r.endedBy ? ` · ended by ${r.endedBy}` : r.status === 'denied' && r.decidedBy ? ` · denied by ${r.decidedBy}` : '',
            r.why ? h('div.why', {}, r.why) : null,
          );
        }),
      );
    },
  };
}
