import './secrets.css';
import type { SecretDraft, SecretInfo, SecretKind, SecretRule, SecretTargets, ServerMsg } from '../../shared/protocol';
import type { Net } from '../net';
import { store } from '../state';
import { h, openModal, timeAgo } from './dom';
import { confirmDialog } from './prompt';

const DAY = 86_400_000;
const KIND_LABEL: Record<SecretKind, string> = { env: 'Variable', file: 'File', gitlab: 'GitLab identity' };

let onSaved: ((msg: Extract<ServerMsg, { t: 'secrets.saved' }>) => void) | null = null;

export function routeSecretsMessage(msg: ServerMsg) {
  if (msg.t === 'secrets.saved') onSaved?.(msg);
}

/** Who a rule gives a secret to, in words. */
export function ruleText(r: SecretRule, t: SecretTargets): string {
  const agent = r.agent ? (t.agents.find((a) => a.id === r.agent)?.label ?? r.agent) : undefined;
  const floor = r.floor ? (t.floors.find((f) => f.id === r.floor)?.name ?? 'a floor that was taken off') : undefined;
  if (r.worker) {
    const w = t.workers.find((x) => x.id === r.worker);
    const who = w ? w.name : 'a worker who has left';
    return agent || floor ? `${who} (while ${[agent, floor && `on ${floor}`].filter(Boolean).join(' ')})` : who;
  }
  const kind = agent ? (r.agent === 'shell' ? 'shell' : `${agent} worker`) : undefined;
  if (kind && floor) return `every ${kind} on ${floor}`;
  if (kind) return `every ${kind}`;
  if (floor) return `everyone on ${floor}`;
  return 'every worker and shell';
}

/** A secret's expiry as a tag: nothing far off, a warning within a week, red once it's passed. */
export function expiryTag(expiresAt: number | undefined, now = Date.now()): { text: string; tone: '' | 'warn' | 'bad' } | undefined {
  if (!expiresAt) return undefined;
  const days = Math.ceil((expiresAt - now) / DAY);
  if (days <= 0) return { text: 'ran out', tone: 'bad' };
  if (days <= 7) return { text: days === 1 ? 'runs out tomorrow' : `runs out in ${days} days`, tone: 'warn' };
  return { text: `until ${new Date(expiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`, tone: '' };
}

const dateValue = (t: number | undefined) => {
  if (!t) return '';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** Whether `me` may open 🗝️ Secrets: admins (and the shared password), and anyone with an account, for their own. */
export const mayUseSecrets = (me: { admin: boolean; account?: unknown }) => me.admin || !!me.account;

/**
 * 🗝️ Secrets: add tokens and keys, say which workers get them, rotate and delete them. Admins manage
 * the office-wide ones; anyone with an account keeps their own too, which only their workers get.
 */
export function openSecrets(net: Net) {
  let status: HTMLElement | null = null;
  /** The form, while a secret is being added or changed. Kept across renders, so what's typed survives an update. */
  let editor: { el: HTMLElement; focus(): void } | null = null;
  const body = h('div.body.team.secrets');
  const close = h('button.btn.close', { 'aria-label': 'Close' }, '✕');
  const foot = h('span.grow');
  const el = h('div.modal', { role: 'dialog', 'aria-label': 'Secrets', style: 'width:min(720px,100%)' }, h('header', {}, h('h2', {}, '🗝️ Secrets'), close), body, h('footer', {}, foot));

  const targets = (): SecretTargets => store.secrets?.targets ?? { agents: [], floors: [], workers: [] };

  /** The form for a new secret (personal: one of your own), or for one there is (`s`); `rotate` starts in its value. */
  const edit = (s?: SecretInfo, rotate = false, personal = !store.me.admin) => {
    status = null;
    const mine = s ? !!s.personal : personal;
    const all = targets();
    // Your own secrets only ever reach your own workers, so those are the only ones to pick from.
    const t: SecretTargets = mine ? { ...all, workers: all.workers.filter((w) => w.mine) } : all;
    let kind: SecretKind = s?.kind ?? 'env';
    // A new secret goes to nobody until a rule says who: the admin picks, the form doesn't guess.
    const rules: SecretRule[] = s ? s.rules.map((r) => ({ ...r })) : [];

    const kindSel = h('select', { 'aria-label': 'Kind' }, ...(['env', 'file', 'gitlab'] as const).map((k) => h('option', { value: k }, KIND_LABEL[k]))) as HTMLSelectElement;
    kindSel.value = kind;
    const name = h('input', { type: 'text', maxlength: 64, placeholder: 'DEPLOY_TOKEN', 'aria-label': 'Name', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    name.value = s && s.kind !== 'gitlab' ? s.name : '';
    const host = h('input', { type: 'text', maxlength: 253, placeholder: 'gitlab.example.com', 'aria-label': 'GitLab host', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    host.value = s?.gitlab?.host ?? store.secrets?.secrets.find((x) => x.gitlab)?.gitlab?.host ?? '';
    const keep = s ? `Leave empty to keep the one it has${s.hint ? ` (${s.hint})` : ''}` : '';
    const line = h('input', { type: 'password', placeholder: keep || 'Paste the value', 'aria-label': 'Value', autocomplete: 'new-password', spellcheck: 'false' }) as HTMLInputElement;
    const block = h('textarea', { rows: 5, placeholder: keep || 'Paste the file’s contents', 'aria-label': 'Value', autocomplete: 'off', spellcheck: 'false' }) as HTMLTextAreaElement;
    const note = h('input', { type: 'text', maxlength: 200, placeholder: 'What it’s for (optional)', 'aria-label': 'Note', autocomplete: 'off' }) as HTMLInputElement;
    note.value = s?.note ?? '';
    const expires = h('input', { type: 'date', 'aria-label': 'Runs out on' }) as HTMLInputElement;
    expires.value = dateValue(s?.expiresAt);
    const boardsLabel = mine ? 'Board actions act as me' : 'Board actions act as this identity';
    const boards = h('input', { type: 'checkbox', 'aria-label': boardsLabel }) as HTMLInputElement;
    boards.checked = !!s?.boards;
    const saveBtn = h('button.btn.primary', { type: 'submit' }, s ? 'Save' : 'Add it');
    const cancel = h('button.btn', { type: 'button' }, 'Cancel');
    const fields = h('div');
    const rulesEl = h('div');

    const pick = (label: string, any: string, options: { id: string; name: string }[], value: string | undefined, set: (v: string | undefined) => void) => {
      const known = !value || options.some((o) => o.id === value);
      const sel = h('select', { 'aria-label': label }, h('option', { value: '' }, any), ...options.map((o) => h('option', { value: o.id }, o.name)), known ? null : h('option', { value: value! }, '(gone)')) as HTMLSelectElement;
      sel.value = value ?? '';
      sel.addEventListener('change', () => {
        set(sel.value || undefined);
        drawRules();
      });
      return sel;
    };
    const drawRules = () => {
      rulesEl.replaceChildren();
      rules.forEach((r, i) => {
        const drop = h('button.btn', { type: 'button', title: 'Take this rule away', 'aria-label': 'Remove rule' }, '✕');
        drop.addEventListener('click', () => {
          rules.splice(i, 1);
          drawRules();
        });
        rulesEl.append(
          h(
            'div.rule',
            {},
            pick('Agent', 'Any agent', t.agents.map((a) => ({ id: a.id, name: a.label })), r.agent, (v) => (r.agent = v)),
            pick('Floor', 'Any floor', t.floors, r.floor, (v) => (r.floor = v)),
            pick('Worker', 'Any worker', t.workers.map((w) => ({ id: w.id, name: `${w.name} (${t.floors.find((f) => f.id === w.floor)?.name ?? '?'})` })), r.worker, (v) => (r.worker = v)),
            drop,
          ),
          h('p.rule-says', {}, `→ ${ruleText(r, t)}`),
        );
      });
      if (!rules.length) rulesEl.append(h('p.rule-says', {}, mine ? 'None of your workers get it yet. Add a rule to say which of them do.' : 'Nobody gets it yet. Add a rule to say which agents, floors or workers do.'));
      const more = h('button.btn', { type: 'button' }, '+ Add a rule');
      more.addEventListener('click', () => {
        rules.push({});
        drawRules();
      });
      rulesEl.append(more);
    };
    const drawFields = () => {
      const value = kind === 'file' ? block : line;
      const parts: HTMLElement[] =
        kind === 'gitlab'
          ? [
              h('label', {}, 'GitLab host'),
              host,
              h('label', {}, 'Access token'),
              value,
              h('p.note', {}, mine ? 'With the api and write_repository scopes. Your workers who get it push, open merge requests and commit as you, in place of any office-wide identity for this GitLab.' : 'With the api and write_repository scopes. Workers who get it push, open merge requests and commit as the token’s user: glab and git are signed in for them.'),
              h('label', {}, boards, ` ${boardsLabel}`),
              h('p.note', {}, mine ? 'Comments, merges, labels, closing and assigning you do from the boards of this GitLab’s floors show as you. Without it they act as the identity an admin picked for everyone, if any.' : 'Comments, merges, labels, closing and assigning from the boards of this GitLab’s floors show as this user, for anyone who hasn’t ticked their own. Tick it on your own token, and grant that one to nobody. One per GitLab.'),
            ]
          : [h('label', {}, kind === 'file' ? 'Variable that holds the file’s path' : 'Environment variable'), name, h('label', {}, kind === 'file' ? 'File contents' : 'Value'), value];
      if (kind === 'file') parts.push(h('p.note', {}, 'Each worker who gets it finds a private copy of the file at the path in that variable.'));
      fields.replaceChildren(...parts);
    };
    kindSel.addEventListener('change', () => {
      kind = kindSel.value as SecretKind;
      drawFields();
    });

    const form = h(
      'form.editor',
      {},
      h('div.pair', {}, h('div', {}, h('label', {}, 'Kind'), s ? h('div', {}, h('span.tag.kind', {}, KIND_LABEL[kind])) : kindSel), h('div', {}, h('label', {}, 'Runs out on (optional)'), expires)),
      fields,
      h('label', {}, 'Note'),
      note,
      h('label', {}, 'Who gets it'),
      rulesEl,
      h('div.editor-foot', {}, cancel, saveBtn),
    ) as HTMLFormElement;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const draft: SecretDraft = {
        id: s?.id,
        kind,
        name: kind === 'gitlab' ? undefined : name.value.trim(),
        host: kind === 'gitlab' ? host.value.trim() : undefined,
        value: (kind === 'file' ? block.value : line.value) || undefined,
        note: note.value.trim() || undefined,
        expiresAt: expires.value ? new Date(`${expires.value}T23:59:59`).getTime() : undefined,
        rules,
        boards: kind === 'gitlab' ? boards.checked : undefined,
        personal: s ? undefined : mine,
      };
      saveBtn.disabled = true;
      net.send({ t: 'secrets.save', draft });
      onSaved = (msg) => {
        saveBtn.disabled = false;
        if (msg.error) {
          status = h('p.team-status.error', {}, msg.error);
          return render();
        }
        // The value has gone to the office: nothing of it stays in the page.
        line.value = '';
        block.value = '';
        editor = null;
        status = h('p.team-status.ok', {}, s ? (draft.value ? '✅ New value saved. Workers get it when they next start.' : '✅ Saved.') : rules.length ? '✅ Added. Workers it’s granted to get it when they next start.' : '✅ Added, but nobody gets it yet: press Edit and add a rule.');
        render();
      };
    });
    cancel.addEventListener('click', () => {
      line.value = '';
      block.value = '';
      editor = null;
      status = null;
      render();
    });
    drawFields();
    drawRules();
    const first = () => (s ? (rotate ? (kind === 'file' ? block : line) : note) : kind === 'gitlab' ? host : name);
    editor = { el: form, focus: () => first().focus() };
    render();
    setTimeout(() => editor?.focus(), 30);
  };

  const restart = (names: string[], id?: string) =>
    confirmDialog(
      `Restart ${names.length === 1 ? names[0] : `${names.length} workers`}?`,
      `${names.join(', ')} ${names.length === 1 ? 'stops and starts' : 'stop and start'} again on the same conversation, with the secrets ${names.length === 1 ? 'it is' : 'they are'} granted now. One in the middle of a turn is told to carry on.`,
      'Restart',
      () => net.send({ t: 'secrets.restart', id }),
    );

  const card = (s: SecretInfo, t: SecretTargets) => {
    const exp = expiryTag(s.expiresAt);
    const rotate = h('button.btn', { type: 'button', title: 'Paste a new value over this one' }, 'New value');
    rotate.addEventListener('click', () => edit(s, true));
    const change = h('button.btn', { type: 'button', title: 'Its note, expiry and who gets it' }, 'Edit');
    change.addEventListener('click', () => edit(s));
    const del = h('button.btn.danger', { type: 'button' }, 'Delete');
    const label = s.kind === 'gitlab' ? `the GitLab identity ${s.gitlab?.username ?? ''}` : s.name;
    del.addEventListener('click', () => confirmDialog(`Delete ${label}?`, 'The office forgets its value. Workers that were started with it keep it until they restart.', 'Delete', () => net.send({ t: 'secrets.delete', id: s.id })));
    const behind = s.holders.filter((x) => x.status !== 'current');
    const current = s.holders.length - behind.length;
    const li = h(
      'li.secret',
      {},
      h(
        'div.secret-top',
        {},
        h('span.secret-name', {}, s.kind === 'gitlab' ? `${s.gitlab?.username ?? '?'}@${s.gitlab?.host ?? '?'}` : s.name),
        h('span.tag.kind', {}, KIND_LABEL[s.kind]),
        s.hint ? h('span.secret-hint', { title: 'The end of its value, to tell it from another' }, s.hint) : null,
        exp ? h('span.tag', { class: exp.tone }, exp.text) : null,
        s.unreadable ? h('span.tag.bad', { title: 'The office’s key changed since it was saved' }, 'can’t be read: paste it again') : null,
        s.boards ? h('span.tag', { title: s.personal ? 'What you do on the boards of this GitLab’s floors shows as you' : 'People’s actions on the boards of this GitLab’s floors show as this user' }, s.personal ? 'Board actions as me' : 'Board actions') : null,
        h('span.spacer'),
        rotate,
        change,
        del,
      ),
      s.gitlab ? h('p', {}, `Signs in as ${s.gitlab.name} <${s.gitlab.email}>`) : null,
      s.note ? h('p', {}, s.note) : null,
      h('p', {}, s.rules.length ? `Goes to ${s.rules.map((r) => ruleText(r, t)).join('; ')}${s.personal ? ', of your workers' : ''}.` : 'Goes to nobody yet.', current ? ` ${current} running worker${current === 1 ? ' has' : 's have'} it.` : ''),
      h('p.meta', {}, `Added by ${s.createdBy} ${timeAgo(s.createdAt)}`, s.rotatedAt ? ` · new value from ${s.rotatedBy} ${timeAgo(s.rotatedAt)}` : ''),
    );
    if (behind.length) {
      const go = h('button.btn', { type: 'button' }, behind.length === 1 ? 'Restart it' : 'Restart them');
      go.addEventListener('click', () => restart(behind.map((b) => b.name), s.id));
      const why = (st: string) => (st === 'old' ? 'has the old value' : st === 'missing' ? 'started before it was granted' : 'still has it');
      li.append(h('div.behind', {}, h('span', {}, `⚠️ ${behind.map((b) => `${b.name} ${why(b.status)}`).join(', ')}. A restart sorts it out.`), go));
    }
    return li;
  };

  const render = () => {
    const s = store.secrets;
    foot.textContent = s ? `Values are encrypted with a key from ${s.keyFrom === 'env' ? 'the office’s own environment' : 'a file beside them'}, and never shown again.` : '';
    body.replaceChildren();
    if (!s) return body.append(h('p.empty', {}, 'Loading…'));
    body.append(
      h(
        'p.note',
        { style: 'margin-top:0' },
        store.me.admin
          ? 'Tokens and keys the office keeps for its workers. A worker gets what its rules grant it when it starts, as environment variables, and its terminal blanks the values out. '
          : 'Tokens and keys of your own, for your own workers. A worker of yours gets what its rules grant it when it starts, as environment variables, and its terminal blanks the values out. ',
        h('b', {}, 'Workers share one user on this machine, so this keeps secrets tidy and out of sight, not locked away from a worker that goes looking.'),
      ),
    );
    // Above the form, where it shows without scrolling: why a save didn't go through.
    if (status) body.append(status);
    if (editor) body.append(editor.el);

    const { admin, account } = store.me;
    /** One list, with its own add button while no form is open. */
    const section = (title: string, items: SecretInfo[], personal: boolean, empty: string) => {
      const head = h('h4', {}, `${title} `, h('span.count', {}, String(items.length)));
      if (!editor) {
        const add = h('button.btn', { type: 'button', style: 'margin-left:8px' }, personal ? '+ Add one of yours' : '+ Add a secret');
        add.addEventListener('click', () => edit(undefined, false, personal));
        head.append(add);
      }
      body.append(head);
      if (!items.length) return body.append(h('p.note', {}, empty));
      const list = h('ul.secret-list');
      for (const x of items) list.append(card(x, s.targets));
      body.append(list);
    };
    const yours = s.secrets.filter((x) => x.personal);
    const officeWide = s.secrets.filter((x) => !x.personal);
    if (admin) section(account ? 'Office-wide' : 'Secrets', officeWide, false, 'None yet. Add a token, then say which agents, floors or workers get it.');
    if (account) section(admin ? 'Yours' : 'Your secrets', yours, true, 'None yet. Add a token of your own, then say which of your workers get it. Nobody else sees it, and only your workers get it.');
    if (admin && s.othersPersonal) body.append(h('p.note', {}, `Other people keep ${s.othersPersonal} secret${s.othersPersonal === 1 ? '' : 's'} of their own, for their own workers. Only they see ${s.othersPersonal === 1 ? 'it' : 'them'}.`));

    if (s.audit.length) {
      const history = h('ul.history');
      for (const a of s.audit) history.append(h('li', {}, h('time', { title: new Date(a.at).toLocaleString() }, timeAgo(a.at)), h('b', {}, a.by), ` ${a.what}`));
      body.append(h('details', {}, h('summary', {}, 'History'), history));
    }
  };

  const unsubs = [store.on('secrets', render), store.on('me', () => (mayUseSecrets(store.me) ? render() : modal.close()))];
  const modal = openModal(el, {
    // A click beside the window shouldn't throw away a half-typed secret.
    backdropCloses: false,
    onClose: () => {
      unsubs.forEach((u) => u());
      onSaved = null;
    },
  });
  close.addEventListener('click', () => modal.close());
  render();
  net.send({ t: 'secrets.get' });
}
