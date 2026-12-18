// ☰ → 🗝️ Keys, for admins: the root credentials the office makes short-lived keys with, who may have
// which, the requests waiting for an answer, the keys that are out, and the history (see
// server/keys/ and docs/keys.md). The office decides and makes the keys; this only asks it to.
import '../secrets.css';
import '../team.css';
import './keys.css';
import type { KeyAudit, KeyScopeOption, ServerMsg } from '../../../shared/protocol';
import type { Net } from '../../net';
import { store } from '../../state';
import { h, openModal } from '../dom';
import { confirmDialog } from '../prompt';
import { credentialsSection } from './credentials';
import { auditText } from './format';
import { ago, startTicking, type Editor, type KeysWindow } from './pieces';
import { leasesSection, pastList, pendingSection } from './requests';

const AWAY = 'The office is out of reach. Try again once you’re back in.';

/** The open window's ear for what the office answers it alone. */
let onAnswer: ((msg: ServerMsg) => void) | null = null;

export function routeKeysMessage(msg: ServerMsg) {
  if (msg.t === 'keys.saved' || msg.t === 'keys.scopes' || msg.t === 'toast' || msg.t === 'welcome') onAnswer?.(msg);
}

function historyList() {
  const list = h('ul.history');
  const el = h('details', {}, h('summary', {}, 'History'), list);
  let drawn = '';
  return {
    el,
    update(audit: KeyAudit[]) {
      el.hidden = !audit.length;
      const is = JSON.stringify(audit);
      if (is === drawn) return;
      drawn = is;
      list.replaceChildren(...audit.map((a) => h('li', {}, ago(a.at), ' ', h('b', {}, a.by), ` ${auditText(a)}`)));
    },
  };
}

export function openKeys(net: Net) {
  let editor: Editor | null = null;
  /** Whether anything was typed or picked in the open form. */
  let dirty = false;
  let saving: { what: 'credential' | 'policy'; id?: string; done: (error?: string) => void } | null = null;
  /** The last button pressed, for a few seconds: if the office refuses, it's by a toast, which this window hides. */
  let acting: { btn: HTMLButtonElement; until: number } | null = null;
  let asking: { credentialId: string; done: (scopes: KeyScopeOption[], error?: string) => void } | null = null;

  const said = h('p.team-status.ok', { role: 'status', hidden: true });
  const slot = h('div');
  const put = (next: Editor | null) => {
    editor?.wipe();
    editor = next;
    dirty = false;
    slot.replaceChildren(...(next ? [next.el] : []));
  };
  const touched = () => (dirty = true);
  slot.addEventListener('input', touched);
  slot.addEventListener('change', touched);

  /** Says in the button's own card why it didn't work. */
  const refused = (btn: HTMLButtonElement, why: string) => {
    const card = btn.closest('li');
    card?.querySelector('.refused')?.remove();
    card?.append(h('p.team-status.error.refused', { role: 'alert' }, why));
    btn.disabled = false;
  };

  const win: KeysWindow = {
    act(btn, msg) {
      if (!net.send(msg)) return refused(btn, AWAY);
      // The card is drawn again once it's done. If it couldn't be, it says why, and the button comes back.
      btn.disabled = true;
      acting = { btn, until: Date.now() + 15_000 };
      setTimeout(() => (btn.disabled = false), 4000);
    },
    save(msg, done) {
      if (!net.send(msg)) return done(AWAY);
      saving = { what: msg.t === 'keys.credential.save' ? 'credential' : 'policy', id: msg.draft.id, done };
    },
    scopes(credentialId, done) {
      if (!net.send({ t: 'keys.scopes', credentialId })) return done([], AWAY);
      asking = { credentialId, done };
    },
    open(make) {
      // One at a time, and not while the office is still answering the last.
      if (saving) return;
      const show = () => {
        said.hidden = true;
        put(null);
        // Before the form's made, not after: it may ask for its scopes straight away.
        asking = null;
        put(make());
        editor!.el.scrollIntoView({ block: 'start' });
        editor!.focus();
      };
      if (editor && dirty) confirmDialog('Throw away what you typed?', 'The form that’s open hasn’t been saved.', 'Throw it away', show);
      else show();
    },
    close(text) {
      put(null);
      asking = null;
      said.hidden = !text;
      said.textContent = text ?? '';
      credentials.el.querySelector<HTMLElement>('h4')!.focus({ preventScroll: true });
      if (text) said.scrollIntoView({ block: 'nearest' });
    },
  };

  const pending = pendingSection(win);
  const leases = leasesSection(win);
  const past = pastList();
  const credentials = credentialsSection(win);
  const history = historyList();
  credentials.before.before(said, slot);

  const loading = h('p.empty', {}, 'Loading…');
  const broken = h('p.team-status.error', { role: 'alert', hidden: true }, 'The office’s keys file can’t be read, so it gives out no keys and saves nothing here until that’s fixed on the machine.');
  const alarm = h('p.team-status.error', { role: 'alert', hidden: true });
  const all = h('div', { hidden: true }, pending.el, leases.el, past.el, credentials.el, history.el);
  const close = h('button.btn.close', { type: 'button', 'aria-label': 'Close' }, '✕');
  const body = h(
    'div.body.team.secrets.keys',
    {},
    h('p.note', { style: 'margin-top:0' }, 'Workers ask the office for a key when they need one. If a policy here covers it, the office makes a key that only lasts a while and gives it to that worker alone, then takes it back. A worker no policy covers gets none.'),
    broken,
    alarm,
    loading,
    all,
  );
  const el = h(
    'div.modal',
    { role: 'dialog', 'aria-label': 'Keys', style: 'width:min(760px,100%)' },
    h('header', {}, h('h2', {}, '🗝️ Keys'), close),
    body,
    h('footer', {}, h('span.grow', {}, 'Root credentials are encrypted and never shown again. A key is shown to nobody but the worker it’s for.')),
  );

  const render = () => {
    const s = store.keys;
    loading.hidden = !!s;
    all.hidden = !s;
    if (!s) return;
    broken.hidden = !s.unreadable;
    alarm.hidden = !s.alarm;
    alarm.textContent = s.alarm ? `⚠️ ${s.alarm}` : '';
    pending.update(s.pending, s);
    leases.update(s.leases, s);
    past.update(s.past, s);
    credentials.update(s.credentials, s);
    history.update(s.audit);
  };

  onAnswer = (msg) => {
    if (msg.t === 'keys.saved') {
      // Not the answer to this one: another save's, for something else.
      if (!saving || saving.what !== msg.what || (saving.id && msg.id && saving.id !== msg.id)) return;
      const { done } = saving;
      saving = null;
      done(msg.error);
    } else if (msg.t === 'keys.scopes') {
      if (asking?.credentialId !== msg.credentialId) return;
      const { done } = asking;
      asking = null;
      done(msg.scopes ?? [], msg.error);
    } else if (msg.t === 'toast') {
      if (msg.level === 'info' || !acting || Date.now() > acting.until) return;
      refused(acting.btn, msg.text);
      acting = null;
    } else if (msg.t === 'welcome') {
      // Back after the connection dropped: whatever was asked then won't be answered.
      const [s, a] = [saving, asking];
      saving = asking = null;
      s?.done('The connection dropped while saving. Check below whether it went through before you save again.');
      if (a) win.scopes(a.credentialId, a.done);
      net.send({ t: 'keys.get' });
    }
  };
  const stopTicking = startTicking();
  const unsubs = [store.on('keys', render), store.on('me', () => void (store.me.admin || modal.close()))];
  const modal = openModal(el, {
    // A click beside the window shouldn't throw away a half-typed credential.
    backdropCloses: false,
    onClose: () => {
      unsubs.forEach((u) => u());
      stopTicking();
      put(null);
      onAnswer = null;
    },
  });
  close.addEventListener('click', () => modal.close());
  render();
  net.send({ t: 'keys.get' });
}
