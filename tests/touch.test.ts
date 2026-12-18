// Thumb controls on a big touch screen (src/client/features/touch): where they go on a folding
// phone opened up, in each posture, and what the stick presses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EDGE, FOLD_BAND, postureOf, touchLayout, wantsTouchControls, type Rect } from '../src/client/features/touch/layout.js';
import { keyOf, knobAt, stickKeys, STICK_RADIUS } from '../src/client/features/touch/stick.js';
import { pinchWheel } from '../src/client/features/touch/pinch.js';

/** An opened iPhone Fold-class inner screen held book-style, in CSS px (about 7.8″, nearly square). */
const OPEN = { width: 1040, height: 760, coarse: true, fine: false, segments: null };
const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;

test('thumb controls come up on an opened folding phone or a tablet, not on a phone held shut or with a mouse', () => {
  assert.equal(wantsTouchControls(OPEN), true);
  assert.equal(wantsTouchControls({ ...OPEN, width: 760, height: 1040 }), true, 'turned upright');
  assert.equal(wantsTouchControls({ width: 744, height: 1133, coarse: true, fine: false }), true, 'iPad mini');
  assert.equal(wantsTouchControls({ width: 393, height: 852, coarse: true, fine: false }), false, 'a phone, or the fold shut');
  assert.equal(wantsTouchControls({ ...OPEN, fine: true }), false, 'a trackpad and keyboard are there');
  assert.equal(wantsTouchControls({ ...OPEN, coarse: false }), false, 'a desktop');
});

test('flat: the stick is under the left thumb, the buttons under the right, and the fold down the middle is kept clear', () => {
  const l = touchLayout(OPEN)!;
  assert.equal(l.posture, 'flat');
  assert.equal(l.stick.x, EDGE, 'kept off the left edge, where Safari swipes back');
  assert.equal(right(l.pad), OPEN.width - EDGE, 'and off the right, where it swipes forward');
  assert.equal(bottom(l.stick), OPEN.height);
  assert.equal(bottom(l.pad), OPEN.height);
  const band = OPEN.width * FOLD_BAND;
  assert.ok(right(l.stick) <= OPEN.width / 2 - band / 2 + 0.5, 'the stick stops short of the fold');
  assert.ok(l.pad.x >= OPEN.width / 2 + band / 2 - 0.5, 'the buttons start past it');
  assert.ok(l.stick.y > 0, 'the top of the screen is for the view and the HUD');
});

test('book: two segments side by side keep the controls each to its own, off the hinge', () => {
  const segments = [
    { x: 528, y: 0, width: 512, height: 760 },
    { x: 0, y: 0, width: 512, height: 760 },
  ];
  assert.equal(postureOf(segments), 'book');
  const l = touchLayout({ ...OPEN, segments })!;
  assert.equal(l.posture, 'book');
  assert.ok(right(l.stick) <= 512);
  assert.ok(l.pad.x >= 528);
  assert.equal(right(l.pad), 1040 - EDGE);
});

test('tabletop: half-folded, every control is on the bottom half and the top half is the view', () => {
  const segments = [
    { x: 0, y: 0, width: 1040, height: 372 },
    { x: 0, y: 388, width: 1040, height: 372 },
  ];
  assert.equal(postureOf(segments), 'tabletop');
  const l = touchLayout({ ...OPEN, segments })!;
  assert.equal(l.posture, 'tabletop');
  for (const r of [l.stick, l.pad]) {
    assert.ok(r.y >= 388, 'below the fold');
    assert.equal(bottom(r), 760);
  }
  assert.equal(right(l.stick), l.pad.x, 'the bottom half split between the thumbs');
});

test('one segment, or none reported, is flat', () => {
  assert.equal(postureOf(null), 'flat');
  assert.equal(postureOf([{ x: 0, y: 0, width: 1040, height: 760 }]), 'flat');
});

test('the stick walks the eight ways, runs at the rim, and a resting thumb does nothing', () => {
  const R = STICK_RADIUS;
  const keys = (dx: number, dy: number) => [...stickKeys(dx, dy)].sort();
  assert.deepEqual(keys(0, 0), []);
  assert.deepEqual(keys(R * 0.1, -R * 0.1), [], 'inside the dead zone');
  assert.deepEqual(keys(0, -R * 0.5), ['KeyW']);
  assert.deepEqual(keys(0, R * 0.5), ['KeyS']);
  assert.deepEqual(keys(-R * 0.5, 0), ['KeyA']);
  assert.deepEqual(keys(R * 0.5, 0), ['KeyD']);
  assert.deepEqual(keys(R * 0.4, -R * 0.4), ['KeyD', 'KeyW'], 'a diagonal holds both');
  assert.deepEqual(keys(R * 0.2, -R * 0.6), ['KeyW'], 'within 22.5° of ahead is ahead');
  assert.deepEqual(keys(0, -R), ['KeyW', 'ShiftLeft'], 'at the rim it runs');
  assert.deepEqual(keys(0, -R * 3), ['KeyW', 'ShiftLeft'], 'past it too');
});

test('the knob stays inside the rim', () => {
  assert.deepEqual(knobAt(10, 0), { x: 10, y: 0 });
  const k = knobAt(STICK_RADIUS * 2, 0);
  assert.equal(k.x, STICK_RADIUS);
  assert.equal(k.y, 0);
});

test('the keys it sends say what a keyboard would', () => {
  assert.equal(keyOf('KeyE'), 'e');
  assert.equal(keyOf('Digit3'), '3');
  assert.equal(keyOf('Space'), ' ');
  assert.equal(keyOf('ShiftLeft'), 'Shift');
  assert.equal(keyOf('Tab'), 'Tab');
});

test('in every posture the controls stay clear of the side edges, where the browser swipes back and forward', () => {
  const screens = [
    OPEN,
    { ...OPEN, segments: [{ x: 0, y: 0, width: 512, height: 760 }, { x: 528, y: 0, width: 512, height: 760 }] },
    { ...OPEN, segments: [{ x: 0, y: 0, width: 1040, height: 372 }, { x: 0, y: 388, width: 1040, height: 372 }] },
  ];
  for (const s of screens) {
    const l = touchLayout(s)!;
    for (const r of [l.stick, l.pad]) {
      assert.ok(r.x >= EDGE && right(r) <= s.width - EDGE, `${l.posture}: ${JSON.stringify(r)}`);
      assert.ok(r.width > 300, `${l.posture}: still room for a thumb`);
    }
  }
});

test('spreading two fingers zooms in, closing them zooms out, as the wheel does', () => {
  assert.ok(pinchWheel(100, 200) < 0, 'spread: wheel up, the camera comes closer');
  assert.ok(pinchWheel(200, 100) > 0, 'close: wheel down, it backs off');
  assert.equal(pinchWheel(150, 150), 0);
  // About one spread of a hand across the opened screen goes from as far as the camera goes to as near.
  assert.ok(Math.abs(pinchWheel(80, 420)) * 0.01 >= 16 - 2.5);
});
