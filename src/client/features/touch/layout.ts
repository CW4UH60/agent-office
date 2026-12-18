/**
 * Where the touch controls go, worked out from the screen alone (no DOM), so it can be tested.
 *
 * They're made for a big folding phone opened up (an iPhone Fold-class inner screen, about 7.8″ and
 * nearly square) held in both hands, and they suit a tablet too. A closed phone is too small to
 * walk around with your thumbs: it gets no controls, and the 2D view at /lite is offered instead.
 *
 * Held open, your thumbs reach the two bottom corners and not much further, and the middle of the
 * screen is the fold. So the stick lives under the left thumb, the buttons under the right one, and
 * nothing you press sits on the fold. Where the browser says where the fold is (the Viewport
 * Segments API), the controls keep to the segments it gives:
 *
 * - `flat`: one segment, or the browser doesn't say. A band down the middle is kept clear.
 * - `book`: two segments side by side (the fold runs top to bottom). Stick on the left half,
 *   buttons on the right, nothing in the gap between them.
 * - `tabletop`: two segments one above the other (half-folded on a table, like a laptop). The top
 *   half is the view, and every control is on the bottom half, like a game pad.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Screen {
  width: number;
  height: number;
  /** A finger is a way to point here. */
  coarse: boolean;
  /** A mouse or trackpad is too: then there's a keyboard to hand as well, and no controls are needed. */
  fine: boolean;
  /** Where the screen is split by a fold, as the browser gives it (`viewport.segments`), or null. */
  segments: readonly Rect[] | null;
}

export type Posture = 'flat' | 'book' | 'tabletop';

export interface TouchLayout {
  posture: Posture;
  /** Where a left thumb that lands starts the stick. */
  stick: Rect;
  /** The box the buttons are laid out in, from its bottom-right corner. */
  pad: Rect;
}

/** The short side, in CSS px, below which it's a phone held shut: thumbs cover too much of the view. */
export const MIN_SHORT_SIDE = 600;
/**
 * How far in from the edges the controls sit, past any rounded corner or home bar. A thumb landing
 * nearer a side than this would start Safari's swipe back or forward instead of the stick.
 */
export const EDGE = 20;
/** Of the screen's width, kept clear down the middle where a flat one folds. */
export const FOLD_BAND = 0.14;
/** Of the height (or of the bottom segment's, half-folded), what a thumb comfortably reaches. */
export const REACH = 0.6;

/** Whether this screen is big enough, and touch-only enough, to walk the 3D office with thumbs. */
export function wantsTouchControls(s: Pick<Screen, 'width' | 'height' | 'coarse' | 'fine'>): boolean {
  return s.coarse && !s.fine && Math.min(s.width, s.height) >= MIN_SHORT_SIDE;
}

/** The posture the fold is in, from the segments the browser reports. */
export function postureOf(segments: readonly Rect[] | null): Posture {
  if (!segments || segments.length !== 2) return 'flat';
  const [a, b] = segments;
  // Side by side if they overlap more in height than in width.
  const sideBySide = Math.abs(a.y - b.y) < Math.abs(a.x - b.x);
  return sideBySide ? 'book' : 'tabletop';
}

/** Where the controls go on this screen, or null for none (see wantsTouchControls). */
export function touchLayout(s: Screen): TouchLayout | null {
  if (!wantsTouchControls(s)) return null;
  const posture = postureOf(s.segments);
  if (posture === 'book') {
    const [left, right] = [...s.segments!].sort((p, q) => p.x - q.x);
    return { posture, stick: offEdge(lowerPart(left, REACH), s.width), pad: offEdge(lowerPart(right, REACH), s.width) };
  }
  if (posture === 'tabletop') {
    const bottom = [...s.segments!].sort((p, q) => q.y - p.y)[0];
    const half = bottom.width / 2;
    return {
      posture,
      stick: offEdge({ x: bottom.x, y: bottom.y, width: half, height: bottom.height }, s.width),
      pad: offEdge({ x: bottom.x + half, y: bottom.y, width: bottom.width - half, height: bottom.height }, s.width),
    };
  }
  // One flat screen: each thumb gets its side, short of the band down the middle.
  const side = (s.width * (1 - FOLD_BAND)) / 2;
  const screen = { x: 0, y: 0, width: s.width, height: s.height };
  return {
    posture,
    stick: offEdge(lowerPart({ ...screen, width: side }, REACH), s.width),
    pad: offEdge(lowerPart({ ...screen, x: s.width - side, width: side }, REACH), s.width),
  };
}

/** A rect pulled in EDGE px from either side of the screen it touches, where the browser's own swipes start. */
function offEdge(r: Rect, width: number): Rect {
  const left = r.x < EDGE ? EDGE - r.x : 0;
  const right = r.x + r.width > width - EDGE ? r.x + r.width - (width - EDGE) : 0;
  return { ...r, x: r.x + left, width: r.width - left - right };
}

/** The bottom `share` of a rect, where a thumb holding that edge reaches. */
function lowerPart(r: Rect, share: number): Rect {
  const height = Math.round(r.height * share);
  return { x: r.x, y: r.y + r.height - height, width: r.width, height };
}
