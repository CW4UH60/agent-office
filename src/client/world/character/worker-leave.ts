import * as THREE from 'three';
import { mesh, toon } from '../toon';
import { boxOfStuff } from './props';
import type { WorkerRig } from './rig';

// A worker sent home (see Worker.leave). The office's way: done for the day and back soon, a smile on
// its face, its backpack on and a wave for everyone on the way out. A map that marches its workers
// off somewhere worse (`glum`) has them pack their things into a box and trudge off with it.

/** Sent home: what it takes with it (its backpack, or the box of its things), and how far into its walk out it is. */
export interface Leaving {
  box: THREE.Group;
  boxT: number;
  stride: number;
  glum: boolean;
  /** Seconds since it was sent home. */
  t: number;
}

/** Seconds it keeps waving once it's walking, before its arms swing along. */
const WAVE = 1.6;

/** A little backpack, strapped on: its origin is the middle of the worker's back. */
function backpack(): THREE.Group {
  const g = new THREE.Group();
  const pack = mesh(new THREE.CapsuleGeometry(0.15, 0.14, 6, 12), toon('#2a9d8f'), 0, 0, -0.07, false);
  pack.scale.z = 0.6;
  g.add(pack);
  g.add(mesh(new THREE.BoxGeometry(0.2, 0.12, 0.05), toon('#e9c46a'), 0, -0.07, -0.16, false));
  // The straps, coming over its shoulders.
  for (const sx of [-1, 1]) {
    const strap = mesh(new THREE.CapsuleGeometry(0.018, 0.2, 4, 6), toon('#264653'), sx * 0.13, 0.13, 0.03, false);
    strap.rotation.x = 1.0;
    g.add(strap);
  }
  return g;
}

/**
 * Its things, ready to go. Happy to be off home, it smiles, its light glows warm and its backpack
 * pops on; `glum`, its face falls and its things pop into a box in its arms.
 */
export function packUp(rig: WorkerRig, glum: boolean): Leaving {
  if (glum) {
    // Looking down, brows up in the middle.
    for (const p of rig.pupils) p.position.y -= 0.035;
    for (const sx of [-1, 1]) {
      const brow = mesh(new THREE.CapsuleGeometry(0.014, 0.08, 4, 6), toon('#1d1d1d'), sx * 0.11, 0.83, 0.228, false);
      brow.rotation.z = Math.PI / 2 - sx * 0.4;
      rig.body.add(brow);
    }
  } else {
    // Bright-eyed, with a big smile.
    for (const p of rig.pupils) p.position.y += 0.012;
    const smile = mesh(new THREE.TorusGeometry(0.075, 0.013, 6, 14, Math.PI), toon('#1d1d1d'), 0, 0.6, 0.272, false);
    smile.rotation.z = Math.PI;
    rig.body.add(smile);
    rig.bulb.color.set('#ffd166');
    rig.bulb.emissive.set('#ffd166').multiplyScalar(0.55);
  }
  // The box hugged to its belly, the arms round the sides; the backpack on its back.
  const box = glum ? boxOfStuff() : backpack();
  if (glum) box.position.set(0, 0.22, 0.33);
  else box.position.set(0, 0.55, -0.24);
  box.scale.setScalar(0.001);
  rig.body.add(box);
  return { box, boxT: 0, stride: 0, glum, t: 0 };
}

/** On its way out, walking along while `walking`: waving and with a spring in its step, or (glum) head hung and the box in its arms. */
export function waddle(rig: WorkerRig, l: Leaving, walking: boolean, dt: number) {
  l.t += dt;
  // What it takes pops in, overshooting a little.
  l.boxT = Math.min(1, l.boxT + dt * 2.5);
  const u = l.boxT - 1;
  l.box.scale.setScalar(Math.max(0.001, 1 + 2.7 * u * u * u + 1.7 * u * u));
  const k = Math.min(1, dt * 10);
  if (walking) l.stride += dt * 9;
  const s = walking ? Math.sin(l.stride) : 0;
  const arm = (a: THREE.Object3D, x: number, z: number) => {
    a.rotation.x += (x - a.rotation.x) * k;
    a.rotation.z += (z - a.rotation.z) * k;
  };
  if (l.glum) {
    arm(rig.armL, -1, 0.12);
    arm(rig.armR, -1, -0.12);
  } else {
    // A big wave goodbye from its seat and for its first few steps (and all the way down under a
    // parachute), then its arms swing along.
    if (!walking) l.stride = 0;
    const waving = !walking || l.stride < WAVE * 9;
    arm(rig.armL, s * 0.7, -0.1);
    if (waving) arm(rig.armR, 0, 2.55 + Math.sin(l.t * 11) * 0.35);
    else arm(rig.armR, -s * 0.7, 0.1);
  }
  const spring = l.glum ? 0.05 : 0.1;
  rig.feet.forEach((f, i) => {
    const step = i ? -s : s;
    f.position.z = 0.05 + step * 0.08;
    f.position.y = 0.2 + Math.max(0, step) * spring;
  });
  rig.body.position.y = Math.abs(s) * spring;
  rig.body.rotation.z = s * 0.1;
  // Head hung, or chin up.
  rig.body.rotation.x += ((l.glum ? 0.15 : -0.04) - rig.body.rotation.x) * Math.min(1, dt * 4);
  rig.body.rotation.y += -rig.body.rotation.y * k;
  rig.body.scale.setScalar(1);
  rig.bulbMesh.scale.setScalar(1);
}
