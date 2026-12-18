/**
 * The thumbstick: how far the thumb has gone from where it landed, turned into the walking keys
 * the office already understands (W A S D, and Shift to run), so everything that reads them (the
 * walk, the ladder, the car, aiming at the bar) works under a thumb with no change.
 */

/** How far the thumb can push the stick, in CSS px (about 9 mm on an opened folding phone). */
export const STICK_RADIUS = 56;
/** Of the radius, how far it must go before it walks: a resting thumb mustn't. */
export const DEAD_ZONE = 0.22;
/** The share of the push's direction an axis needs to count: sin 22.5°, so there are eight ways to go. */
export const AXIS = 0.38;
/** Of the radius, pushed to the rim: run. */
export const RUN_AT = 0.92;

/** Where the knob is drawn: the thumb's offset, held inside the rim. */
export function knobAt(dx: number, dy: number, radius = STICK_RADIUS): { x: number; y: number } {
  const d = Math.hypot(dx, dy);
  if (d <= radius) return { x: dx, y: dy };
  return { x: (dx / d) * radius, y: (dy / d) * radius };
}

/** The keys a thumb `dx`, `dy` CSS px from where it landed holds down (screen y grows downwards). */
export function stickKeys(dx: number, dy: number, radius = STICK_RADIUS): Set<string> {
  const keys = new Set<string>();
  const dist = Math.hypot(dx, dy);
  const d = dist / radius;
  if (d < DEAD_ZONE) return keys;
  // Which way, apart from how far.
  const x = dx / dist;
  const y = dy / dist;
  if (y < -AXIS) keys.add('KeyW');
  if (y > AXIS) keys.add('KeyS');
  if (x < -AXIS) keys.add('KeyA');
  if (x > AXIS) keys.add('KeyD');
  if (d >= RUN_AT && keys.size) keys.add('ShiftLeft');
  return keys;
}

/** The `key` a keyboard would send with this `code`, for the listeners that read `key`. */
export function keyOf(code: string): string {
  if (code.startsWith('Key')) return code.slice(3).toLowerCase();
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'Space') return ' ';
  if (code.startsWith('Shift')) return 'Shift';
  return code;
}
