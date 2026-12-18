/**
 * Thumb controls for the 3D office on a big touch screen: a folding phone opened up, or a tablet.
 * Where they go is in layout.ts, and the stick's sums in stick.ts.
 *
 * - **Left thumb:** put it down anywhere in the lower left and push: it walks, and pushed to the rim
 *   it runs. The stick appears where the thumb lands, so it suits any grip.
 * - **Two fingers:** pinch the view to zoom (the mouse wheel's zoom, see pinch.ts).
 * - **Right thumb:** drag on the view to look around (the office's own drag-to-look), tap it to use
 *   what's under the crosshair, and the buttons in the lower right: **Use** (E), **Jump** (Space),
 *   **Chat** (T), **☰** (Tab) and **⋯**, a sheet of every other key the office has.
 *
 * Every control presses the office's own keys (it sends the key events a keyboard would), so each
 * feature works under a thumb as it does under a keyboard, holding a key included (E winds up a shot,
 * Space a throw). They go away while a window is open or you're typing, and when the screen changes
 * to one they don't suit (a folding phone closed).
 */
import type { Ctx } from '../../core/context';
import { isTyping } from '../../player';
import { h, modalOpen, onModalChange } from '../../ui/dom';
import { touchLayout, type Rect, type Screen, type TouchLayout } from './layout';
import { keyOf, knobAt, stickKeys, STICK_RADIUS } from './stick';
import { pinchToZoom } from './pinch';
import './ui.css';

/** A button: the key it presses, what it shows, and what it's called for a screen reader. */
interface Pad {
  code: string;
  face: string;
  label: string;
  cls: string;
}

/** The right thumb's buttons, largest (and nearest the corner) first. */
const PADS: readonly Pad[] = [
  { code: 'KeyE', face: 'Use', label: 'Use what you face (E)', cls: 'tb-use' },
  { code: 'Space', face: '⤒', label: 'Jump (Space)', cls: 'tb-jump' },
  { code: 'KeyT', face: '💬', label: 'Chat (T)', cls: 'tb-chat' },
  { code: 'Tab', face: '☰', label: 'Menu (Tab)', cls: 'tb-menu' },
];

/** The keys on the ⋯ sheet: the rest of the office's single keys (see docs/controls.md). */
const MORE: readonly (readonly [string, string, string])[] = [
  ['KeyP', 'P', 'Prompt'],
  ['KeyC', 'C', 'Changes'],
  ['KeyO', 'O', 'Pull request'],
  ['KeyR', 'R', 'Resume'],
  ['KeyB', 'B', 'Shell'],
  ['KeyX', 'X', 'Send home'],
  ['KeyL', 'L', 'Sign'],
  ['KeyN', 'N', 'Next waiting'],
  ['KeyQ', 'Q', 'Put down'],
  ['KeyF', 'F', 'Picture'],
  ['KeyK', 'K', 'The Hand'],
  ['KeyH', 'H', 'Help / honk'],
  ['KeyV', 'V', 'Voice'],
  ['KeyM', 'M', 'Mute'],
  ['Digit1', '👋', 'Wave'],
  ['Digit2', '👍', 'Thumbs up'],
  ['Digit3', '👏', 'Clap'],
  ['Digit4', '💃', 'Dance'],
  ['Digit5', '👉', 'Point'],
  ['Digit6', '🤦', 'Facepalm'],
];

/** The screen as layout.ts reads it. */
function screenNow(): Screen {
  const vp = (window as { viewport?: { segments?: readonly DOMRect[] | null } }).viewport;
  const segments = vp?.segments?.map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })) ?? null;
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    coarse: matchMedia('(pointer: coarse)').matches,
    fine: matchMedia('(any-pointer: fine)').matches,
    segments,
  };
}

/** Whether this screen gets thumb controls (it isn't a phone held shut): the 2D view needn't be offered. */
export function thumbsFit(): boolean {
  return touchLayout(screenNow()) !== null;
}

export function installTouch(ctx: Ctx) {
  pinchToZoom(ctx.canvas, () => document.body.classList.contains('touch-on'));
  /** The keys the controls are holding down, so each goes up again. */
  const held = new Set<string>();
  /** Down, or (as a held key on a keyboard does) down again, which also puts back a walk a bound key cleared. */
  function press(code: string, repeat = false) {
    if (held.has(code) && !repeat) return;
    repeat = held.has(code);
    held.add(code);
    window.dispatchEvent(new KeyboardEvent('keydown', { code, key: keyOf(code), repeat, bubbles: true, cancelable: true }));
  }
  function release(code: string) {
    if (!held.delete(code)) return;
    window.dispatchEvent(new KeyboardEvent('keyup', { code, key: keyOf(code), bubbles: true, cancelable: true }));
  }
  const releaseAll = () => [...held].forEach(release);
  const tap = (code: string) => {
    press(code);
    release(code);
  };

  /** Keeps a finger on the controls from also reaching the view, which would turn it or click. */
  function own(el: HTMLElement) {
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click'] as const) {
      el.addEventListener(t, (e) => {
        e.stopPropagation();
        if (t === 'pointerdown') e.preventDefault();
      });
    }
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---- The stick ----
  const knob = h('div.touch-knob');
  const base = h('div.touch-base', { 'aria-hidden': 'true' }, knob);
  const stickZone = h('div.touch-stick', { role: 'application', 'aria-label': 'Walk: put your thumb down and push' }, base);
  let thumb: { id: number; x: number; y: number } | null = null;
  function walk(keys: Set<string>) {
    for (const k of [...held]) if (/^(Key[WASD]|ShiftLeft)$/.test(k) && !keys.has(k)) release(k);
    for (const k of keys) press(k, true);
  }
  function letGoOfStick() {
    thumb = null;
    base.classList.remove('on');
    // Back to resting where a thumb would land, as a hint that it's there.
    Object.assign(base.style, { left: '', top: '' });
    knob.style.transform = '';
    walk(new Set());
  }
  stickZone.addEventListener('pointerdown', (e) => {
    if (thumb) return;
    thumb = { id: e.pointerId, x: e.clientX, y: e.clientY };
    stickZone.setPointerCapture(e.pointerId);
    const r = stickZone.getBoundingClientRect();
    base.style.left = `${e.clientX - r.left}px`;
    base.style.top = `${e.clientY - r.top}px`;
    base.classList.add('on');
  });
  stickZone.addEventListener('pointermove', (e) => {
    if (!thumb || e.pointerId !== thumb.id) return;
    const dx = e.clientX - thumb.x;
    const dy = e.clientY - thumb.y;
    const at = knobAt(dx, dy);
    knob.style.transform = `translate(${at.x}px, ${at.y}px)`;
    walk(stickKeys(dx, dy));
  });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    stickZone.addEventListener(t, (e) => thumb && e.pointerId === thumb.id && letGoOfStick());
  }
  own(stickZone);

  // ---- The buttons ----
  const sheet = h('div.touch-sheet.hidden', { role: 'menu', 'aria-label': 'More keys' });
  for (const [code, face, label] of MORE) {
    const b = h('button.touch-key', { type: 'button', role: 'menuitem', 'aria-label': `${label} (${face})` }, h('b', {}, face), h('span', {}, label));
    b.addEventListener('pointerup', () => {
      sheet.classList.add('hidden');
      tap(code);
    });
    own(b);
    sheet.append(b);
  }
  own(sheet);
  const more = h('button.touch-btn.tb-more', { type: 'button', 'aria-label': 'More keys', 'aria-expanded': 'false' }, '⋯');
  more.addEventListener('pointerup', () => {
    const open = sheet.classList.toggle('hidden') === false;
    more.setAttribute('aria-expanded', String(open));
  });
  own(more);

  const pad = h('div.touch-pad', {}, sheet, more);
  for (const p of PADS) {
    const b = h(`button.touch-btn.${p.cls}`, { type: 'button', 'aria-label': p.label }, p.face);
    // Held as long as the finger is: a hold is part of some keys (E winds up a shot).
    b.addEventListener('pointerdown', (e) => {
      b.setPointerCapture(e.pointerId);
      b.classList.add('down');
      sheet.classList.add('hidden');
      press(p.code);
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      b.addEventListener(t, () => {
        b.classList.remove('down');
        release(p.code);
      });
    }
    own(b);
    pad.append(b);
  }

  const root = h('div.touch.hidden', { id: 'touch' }, stickZone, pad);
  // Under the HUD, so its panels and the chat box still take a finger.
  const hud = document.getElementById('hud');
  if (hud?.parentElement) hud.parentElement.insertBefore(root, hud);
  else document.body.append(root);

  // ---- Where they go, and when they show ----
  let layout: TouchLayout | null = null;
  const place = (el: HTMLElement, r: Rect) => Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
  function relayout() {
    layout = touchLayout(screenNow());
    document.body.classList.toggle('touch-on', !!layout);
    if (!layout) return refresh();
    root.dataset.posture = layout.posture;
    place(stickZone, layout.stick);
    place(pad, layout.pad);
    root.style.setProperty('--stick', `${STICK_RADIUS}px`);
    refresh();
  }
  /** Shown only with a layout, no window open and nothing being typed in. */
  function refresh() {
    const show = !!layout && !modalOpen() && !isTyping();
    root.classList.toggle('hidden', !show);
    if (!show) {
      letGoOfStick();
      releaseAll();
      sheet.classList.add('hidden');
    }
  }
  window.addEventListener('resize', relayout);
  // A folding phone opened or shut, or turned.
  (window as { viewport?: EventTarget }).viewport?.addEventListener?.('segmentschange', relayout);
  onModalChange(refresh);
  document.addEventListener('focusin', refresh);
  document.addEventListener('focusout', () => setTimeout(refresh));
  window.addEventListener('blur', () => {
    letGoOfStick();
    releaseAll();
  });
  relayout();
}
