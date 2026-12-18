// Dragging the view (src/client/player/pointer.ts): the finger that started a drag turns the camera,
// a second one makes it a pinch, and a drag the browser cancels doesn't hang on to the view.
// PlayerInput runs here on stand-ins for the page: plain EventTargets for the window, the document
// and the scene, and pointer events made of plain Events.
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as any;
g.window ??= new EventTarget();
g.document ??= Object.assign(new EventTarget(), { pointerLockElement: null, activeElement: null });
const { PlayerInput } = await import('../src/client/player/pointer.js');

class Hands extends PlayerInput {}

function setup() {
  const scene = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }) });
  const hands = new Hands(scene as unknown as HTMLElement);
  hands.view = 'third';
  const clicks: unknown[] = [];
  hands.onClick = (ndc) => clicks.push(ndc);
  const fire = (on: EventTarget, type: string, id: number, x = 100, y = 100) => {
    const e = Object.assign(new Event(type), { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, button: 0, movementX: 0, movementY: 0 });
    // As in a page, the finger is on the scene, whoever listens (the window hears it bubble up).
    Object.defineProperty(e, 'target', { get: () => scene });
    on.dispatchEvent(e);
  };
  const down = (id: number, x?: number, y?: number) => fire(scene, 'pointerdown', id, x, y);
  const move = (id: number, x: number, y: number) => fire(g.window, 'pointermove', id, x, y);
  const up = (id: number, x?: number, y?: number) => fire(g.window, 'pointerup', id, x, y);
  const cancel = (id: number) => fire(g.window, 'pointercancel', id);
  return { hands, clicks, down, move, up, cancel };
}

test('one finger turns the view; a second makes it a pinch, which neither turns nor taps', () => {
  const { hands, clicks, down, move, up } = setup();
  const yaw = hands.camYaw;
  down(1);
  move(1, 150, 100);
  assert.notEqual(hands.camYaw, yaw, 'the first finger turns the camera');
  const turned = hands.camYaw;
  down(2, 400, 100);
  move(1, 200, 100);
  move(2, 500, 100);
  assert.equal(hands.camYaw, turned, 'a pinch turns nothing');
  up(2);
  up(1);
  assert.equal(clicks.length, 0, 'and taps nothing');
  down(3);
  up(3);
  assert.equal(clicks.length, 1, 'a tap afterwards is a tap');
});

test('a drag the browser cancels lets go, so the next touch turns the view and taps again', () => {
  const { hands, clicks, down, move, up, cancel } = setup();
  down(1);
  cancel(1);
  const yaw = hands.camYaw;
  down(2);
  move(2, 160, 100);
  assert.notEqual(hands.camYaw, yaw, "the next finger isn't taken for the second of a pinch");
  up(2);
  down(3);
  up(3);
  assert.equal(clicks.length, 1);
});

test('losing the window lets go of a drag too', () => {
  const { hands, down, move } = setup();
  down(1);
  g.window.dispatchEvent(new Event('blur'));
  const yaw = hands.camYaw;
  down(2);
  move(2, 160, 100);
  assert.notEqual(hands.camYaw, yaw);
});
