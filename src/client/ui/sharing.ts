// ☰ → 🤝 Sharing: a worker that runs as you is yours alone until you share it here, one worker at
// a time, with one person or with everyone, and with a limit on the tokens they may spend there if
// you like (see shared/access.ts). Also what other people share with you.
import './sharing.css';
import { tokenCount, useOf } from '../../shared/access';
import { isOperationsFloor } from '../../shared/floors';
import { EVERYONE, type WorkerAccess, type WorkerGrant, type WorkerInfo } from '../../shared/protocol';
import type { Net } from '../net';
import { store } from '../state';
import { h, openModal, timeAgo } from './dom';
import { confirmDialog } from './prompt';
import { copyButton } from './team';
import { connectAgent } from './office-access';

/** A limit as typed, in thousands of tokens: undefined for none, null when it isn't one. */
export function limitFrom(text: string): number | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  const k = Number(t);
  return Number.isFinite(k) && k >= 1 && k <= 1_000_000 ? Math.round(k * 1000) : null;
}

/** What someone has spent of what they may, in words. */
export function usedText(g: Pick<WorkerGrant, 'used' | 'limit'>): string {
  return g.limit !== undefined ? `${tokenCount(Math.min(g.used, g.limit))} of ${tokenCount(g.limit)} used` : g.used ? `${tokenCount(g.used)} used` : '';
}

export function openSharing(net: Net) {
  const body = h('div.body.team.sharing');
  // Behind Cloudflare Access: how an agent on your own computer checks in as you (empty elsewhere).
  const connect = connectAgent();
  const close = h('button.btn.close', { 'aria-label': 'Close' }, '✕');
  const el = h('div.modal', { role: 'dialog', 'aria-label': 'Sharing', style: 'width:min(640px,100%)' }, h('header', {}, h('h2', {}, '🤝 Sharing'), close), body);

  /** One person (or everyone) on one of your workers: a tick to share it, and a limit. */
  const row = (w: WorkerInfo, a: WorkerAccess, who: string, name: string) => {
    const g = a.grants.find((x) => x.who === who);
    const box = h('input', { type: 'checkbox', 'aria-label': `Share ${w.name} with ${name}`, ...(g ? { checked: 'checked' } : {}) }) as HTMLInputElement;
    const limit = h('input', { type: 'number', min: '1', step: '1', placeholder: 'no limit', title: 'The most tokens they may spend on it, in thousands. Empty: no limit.', 'aria-label': `Token limit for ${name} on ${w.name}, in thousands`, value: g?.limit !== undefined ? String(g.limit / 1000) : '' }) as HTMLInputElement;
    const send = () => {
      const n = limitFrom(limit.value);
      limit.classList.toggle('bad', n === null);
      if (n === null) return;
      net.send({ t: 'access.set', workerId: w.id, who, on: box.checked, ...(box.checked && n !== undefined ? { limit: n } : {}) });
    };
    box.addEventListener('change', send);
    // Typing a limit shares it too: nobody sets one for someone who can't use the worker.
    limit.addEventListener('change', () => {
      if (limit.value.trim()) box.checked = true;
      if (box.checked) send();
    });
    const spent = g?.limit !== undefined && g.used >= g.limit;
    return h('div.share-row', {}, box, h('span.who', { onclick: () => box.click() }, name), limit, h('span', {}, 'k tokens'), h('span.used', { class: spent ? 'spent' : '' }, g ? usedText(g) : ''));
  };

  /** Something shared on Operations before nothing could be: only to take back. */
  const takeBack = (w: WorkerInfo, g: WorkerGrant) => {
    const stop = h('button.btn', { type: 'button', 'aria-label': `Stop sharing ${w.name} with ${g.name}` }, 'Stop sharing');
    stop.addEventListener('click', () => net.send({ t: 'access.set', workerId: w.id, who: g.who, on: false }));
    return h('div.share-row', {}, h('span.who', {}, `${w.name}, with ${g.name}`), stop);
  };

  /** Your visitor code: what makes an agent that checks in from somewhere else yours. */
  const visitors = () => {
    const { made, code } = store.visitorCode;
    const make = h('button.btn', { type: 'button' }, made ? 'Make a new code' : 'Make a visitor code');
    make.addEventListener('click', () => {
      const go = () => net.send({ t: 'access.code', do: 'make' });
      if (!made) return go();
      confirmDialog('Make a new visitor code?', 'The one you have stops working: agents still using it can’t check in or report until you give them the new one.', 'Make a new one', go);
    });
    const drop = h('button.btn', { type: 'button' }, 'Take it away');
    drop.addEventListener('click', () => net.send({ t: 'access.code', do: 'drop' }));
    return [
      h('p.note', {}, 'An agent of yours working somewhere else (Claude in a chat, say) that checks in with your visitor code is yours, like a worker you hired: only you, and whoever you share it with on its floor, can type to its desk. Give the code to your own agents only, as VISIT_OWNER when they check in. Without one it’s turned away.'),
      ...(code ? [h('div.cmd', {}, h('pre', {}, code), copyButton('Copy', () => code)), h('p.note', {}, 'Copy it now: it isn’t shown again.')] : []),
      h('div.share-row', {}, h('span.who', {}, made ? `You have a code, made ${timeAgo(made)}.` : 'You have no visitor code.'), make, ...(made ? [drop] : [])),
    ];
  };

  const render = () => {
    // Not while a limit is being typed: what arrives then is painted when it's done.
    if (body.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT' && (document.activeElement as HTMLInputElement).type === 'number') return;
    const you = store.handoffs.you;
    const people = (store.handoffs.people ?? []).filter((p) => p.id !== you);
    const workers = [...store.workers.values()];
    // Workers on Operations work for the office: the server lets nobody share them.
    const ops = isOperationsFloor({ id: store.floor ?? '' });
    const mine = workers.filter((w) => store.workerAccess[w.id]?.owner === you);
    // What was shared there before that was so lets nobody in, but it's still yours to take back.
    const old = ops ? mine.flatMap((w) => store.workerAccess[w.id].grants.map((g) => ({ w, g }))) : [];
    const lent = workers.flatMap((w) => {
      const a = store.workerAccess[w.id];
      const use = a && a.owner !== you ? useOf(a, you) : undefined;
      return a && use?.grant ? [{ w, a, g: use.grant, ok: use.ok }] : [];
    });
    if (ops) {
      body.replaceChildren(
        h('p.note', {}, 'Workers on Operations work for the office, so they can’t be shared, and only admins use them: a worker you hired here is yours to use for as long as you’re an admin, and one hired on the shared office password is any admin’s. Everyone can still watch them. Only admins send one home.'),
        ...(old.length ? [h('label', {}, 'Shared before, which lets nobody in here'), ...old.map(({ w, g }) => takeBack(w, g))] : []),
        h('label', {}, 'Your visitors'),
        ...visitors(),
        connect,
      );
      return;
    }
    body.replaceChildren(
      h('p.note', {}, 'A worker you hired runs on your sign-ins and holds your secrets, so only you can prompt it, type in its terminal, wake it, or commit and open pull requests from its desk. Everyone can still watch it. Share one here to let someone else use it; a limit stops them once the worker has spent that many tokens (input, output and cache writes) while they were the one driving it.'),
      h('label', {}, 'Your workers on this floor'),
      ...(mine.length
        ? mine.map((w) => {
            const a = store.workerAccess[w.id];
            return h('div.share-worker', {}, h('h3', {}, w.name), row(w, a, EVERYONE, 'Everyone in the office'), ...people.map((p) => row(w, a, p.id, p.name)));
          })
        : [h('p.empty', {}, 'None of the workers on this floor are yours.')]),
      h('label', {}, 'Shared with you'),
      ...(lent.length
        ? lent.map(({ w, a, g, ok }) => h('div.share-row', {}, h('span.who', {}, `${w.name} (${a.ownerName}'s)`), h('span.used', { class: ok ? '' : 'spent' }, usedText(g) || 'no limit')))
        : [h('p.empty', {}, 'Nobody has shared a worker on this floor with you.')]),
      h('label', {}, 'Your visitors'),
      ...visitors(),
      connect,
      h('p.note', {}, 'Workers with no owner (hired on the shared office password, visitors that came without a code, building-wide hand-offs) are the office’s own: only admins use them, and anyone can send them home. Only its owner or an admin sends anyone else’s home. A limit can’t stop a turn that is already running, and agents whose tokens the office doesn’t meter aren’t counted.'),
    );
  };

  const unsubs = [store.on('workerAccess', render), store.on('workers', render), store.on('handoffs', render), store.on('me', () => (store.me.account ? render() : modal.close()))];
  const modal = openModal(el, {
    onClose: () => {
      unsubs.forEach((u) => u());
      store.visitorCode = { made: store.visitorCode.made }; // shown once
    },
  });
  close.addEventListener('click', () => modal.close());
  body.addEventListener('focusout', () => setTimeout(render, 0));
  render();
  net.send({ t: 'access.code', do: 'get' });
}
