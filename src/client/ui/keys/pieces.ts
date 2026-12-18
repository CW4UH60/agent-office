// What the parts of the Keys window share: the window as they see it, text that keeps time, and lists
// that only redraw what changed. The office sends the whole state again whenever any worker asks for a
// key, and that mustn't take away a reason being typed or the button you're on.
import type { ClientMsg, KeyScope, KeyScopeOption, KeysState } from '../../../shared/protocol';
import { store } from '../../state';
import { h, timeAgo } from '../dom';
import { scopeText } from './format';

/** A form that's open in the window, one at a time. */
export interface Editor {
  el: HTMLElement;
  focus(): void;
  /** Takes what's been typed out of the page, the value above all. */
  wipe(): void;
}

export interface KeysWindow {
  /** Sends it and holds the button for a moment, or says the office is out of reach. */
  act(btn: HTMLButtonElement, msg: ClientMsg): void;
  /** Sends a save; `done` hears how it went. */
  save(msg: Extract<ClientMsg, { t: 'keys.credential.save' | 'keys.policy.save' }>, done: (error?: string) => void): void;
  /** Asks what a credential's keys could be allowed to do. */
  scopes(credentialId: string, done: (scopes: KeyScopeOption[], error?: string) => void): void;
  /** Shows a form, once whatever is half-typed in another may go. */
  open(make: () => Editor): void;
  /** Puts the form away, with a word on how it went. */
  close(said?: string): void;
}

const live = new Map<HTMLElement, () => void>();

/** Text that keeps time: `say` is asked again every second for as long as it's on the page. */
export function ticking(tag: 'span' | 'time', attrs: Record<string, string>, say: (el: HTMLElement) => string): HTMLElement {
  const el = h(tag, attrs);
  const draw = () => {
    const text = say(el);
    if (el.textContent !== text) el.textContent = text;
  };
  draw();
  live.set(el, draw);
  return el;
}

export const ago = (at: number) => ticking('time', { datetime: new Date(at).toISOString(), title: new Date(at).toLocaleString() }, () => timeAgo(at));

/** Keeps the window's times going; call what it gives back when the window closes. */
export function startTicking(): () => void {
  const timer = setInterval(() => {
    for (const [el, draw] of live) {
      if (el.isConnected) draw();
      else live.delete(el);
    }
  }, 1000);
  return () => {
    clearInterval(timer);
    live.clear();
  };
}

/** The office's clock: what a key's expiry is on. */
export const now = () => store.officeNow();

export const tag = (text: string, tone = '', title?: string) => h('span.tag', { class: tone, title }, text);

export const scopeTags = (scopes: KeyScope[]) => h('ul.scope-tags', { 'aria-label': 'Scopes' }, ...scopes.map((s) => h('li', { title: s.id }, scopeText(s))));

/** A label and its control, tied together. */
let fieldId = 0;
export function field(label: string, control: HTMLElement, ...after: (HTMLElement | null)[]): HTMLElement {
  control.id ||= `keys-field-${++fieldId}`;
  return h('div.field', {}, h('label', { for: control.id }, label), control, ...after);
}

/** A button in a card. `act` names it, so the keyboard finds it again when the card is redrawn. */
export function button(act: string, text: string, run: (btn: HTMLButtonElement) => void, attrs: Record<string, string | boolean | undefined> = {}): HTMLButtonElement {
  const btn = h('button.btn', { type: 'button', 'data-act': act, ...attrs }, text) as HTMLButtonElement;
  btn.addEventListener('click', () => run(btn));
  return btn;
}

/**
 * A list whose items keep their elements until they change: `sign` is everything `build` draws from.
 * When the item the keyboard is in is redrawn, it stays on the same button; when it's gone, it goes to `fallback`.
 */
export function keyedList<T extends { id: string }>(list: HTMLElement, sign: (item: T) => unknown, build: (item: T) => HTMLElement, fallback: HTMLElement): (items: T[]) => void {
  const drawn = new Map<string, { sign: string; el: HTMLElement }>();
  return (items) => {
    const had = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement : null;
    const at = had && [...drawn].find(([, d]) => d.el.contains(had))?.[0];
    const keep = new Set(items.map((i) => i.id));
    for (const [id, d] of drawn) {
      if (keep.has(id)) continue;
      d.el.remove();
      drawn.delete(id);
    }
    items.forEach((item, i) => {
      const s = JSON.stringify(sign(item));
      const was = drawn.get(item.id);
      let el = was?.el;
      if (!el || was!.sign !== s) {
        const next = build(item);
        el?.replaceWith(next);
        el = next;
        drawn.set(item.id, { sign: s, el });
      }
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null);
    });
    if (!had || had.isConnected) return;
    const again = at ? drawn.get(at)?.el.querySelector<HTMLElement>(`[data-act="${CSS.escape(had.dataset.act ?? '')}"]:not(:disabled)`) : null;
    (again ?? fallback).focus({ preventScroll: true });
  };
}

/** A part of the window: its heading with a count, what it says when there's nothing, and its list. */
export function section<T extends { id: string }>(title: string, empty: string, opts: { sign(item: T, s: KeysState): unknown; build(item: T, s: KeysState): HTMLElement; extra?: HTMLElement }) {
  const n = h('span.count');
  const heading = h('h4', { tabindex: '-1' }, `${title} `, n);
  const none = h('p.note', {}, empty);
  const list = h('ul.secret-list');
  let state!: KeysState;
  const draw = keyedList<T>(list, (i) => opts.sign(i, state), (i) => opts.build(i, state), heading);
  return {
    el: h('section', { 'aria-label': title }, h('div.keys-head', {}, heading, opts.extra ?? null), none, list),
    /** Where a form about these goes: between the heading and the list. */
    before: none,
    update(items: T[], s: KeysState) {
      state = s;
      n.textContent = String(items.length);
      none.hidden = items.length > 0;
      draw(items);
    },
  };
}
