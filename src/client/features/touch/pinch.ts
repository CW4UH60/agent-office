/**
 * Pinch the view to zoom, as the mouse wheel does: two fingers on the scene send it the wheel events
 * a mouse would, so the camera zooms in third person by the same path (and first person, which has
 * no zoom, ignores them). The office's drag-to-look leaves a pinch alone (see player/pointer.ts).
 */

/** Wheel delta per CSS px the fingers spread or close: about 340 px takes the camera across its whole range. */
export const PINCH_WHEEL = 4;

/** The wheel `deltaY` for fingers that were `before` CSS px apart and are now `after`: spreading zooms in. */
export function pinchWheel(before: number, after: number): number {
  return (before - after) * PINCH_WHEEL;
}

/** Turns two-finger pinches on `scene` into wheel events on it, while `on()` (thumb controls are up). */
export function pinchToZoom(scene: HTMLElement, on: () => boolean) {
  const fingers = new Map<number, { x: number; y: number }>();
  let apart = 0;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  scene.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || !on()) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 2) apart = spread();
  });
  window.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    f.x = e.clientX;
    f.y = e.clientY;
    if (fingers.size !== 2) return;
    const now = spread();
    const deltaY = pinchWheel(apart, now);
    apart = now;
    if (deltaY) scene.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
  });
  const lift = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
    if (fingers.size === 2) apart = spread();
  };
  for (const t of ['pointerup', 'pointercancel'] as const) window.addEventListener(t, lift);
  window.addEventListener('blur', () => fingers.clear());
}
