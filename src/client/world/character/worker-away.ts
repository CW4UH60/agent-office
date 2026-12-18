import * as THREE from 'three';
import { mesh, toon } from '../toon';
import { popIn } from './curves';
import type { WorkerRig } from './rig';
import type { Act } from './worker-stance';

// A worker that's out of tokens: daydreaming of one (a thought cloud with a gold token in it) while a
// 5-hour session is spent, or on vacation in sunglasses while it's the week. See shared/away.ts.

/** Its light while it's away: a dim lavender, neither working nor waiting on anyone. */
export const AWAY_BULB = '#b8a9ff';

export interface AwayKit {
  shades: THREE.Group;
  cloud: THREE.Group;
  puffs: THREE.Mesh[];
  token: THREE.Mesh;
}

/** The sunglasses and the thought cloud, on its body and hidden until it's away. */
function kit(rig: WorkerRig): AwayKit {
  const dark = toon('#1d1d1d');
  const shades = new THREE.Group();
  for (const sx of [-1, 1]) {
    const lens = mesh(new THREE.SphereGeometry(0.105, 12, 10), dark, sx * 0.11, 0.7, 0.27, false);
    lens.scale.set(1, 0.8, 0.35);
    shades.add(lens);
    // The arms, back to where its headset sits.
    const arm = mesh(new THREE.BoxGeometry(0.014, 0.014, 0.26), dark, sx * 0.24, 0.72, 0.14, false);
    arm.rotation.y = sx * 0.35;
    shades.add(arm);
  }
  shades.add(mesh(new THREE.BoxGeometry(0.08, 0.02, 0.02), dark, 0, 0.72, 0.3, false));

  // Three puffs climbing from its head, the biggest with what it's dreaming of in it.
  const cloud = new THREE.Group();
  const white = toon('#ffffff', { emissive: '#8d99ae' });
  const puffs = [
    mesh(new THREE.SphereGeometry(0.04, 10, 8), white, 0.3, 0.98, 0.05, false),
    mesh(new THREE.SphereGeometry(0.065, 10, 8), white, 0.42, 1.1, 0.05, false),
    mesh(new THREE.SphereGeometry(0.15, 14, 10), white, 0.62, 1.3, 0.05, false),
  ];
  puffs[2].scale.set(1.25, 0.95, 0.7);
  const token = mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.02, 18), toon('#ffd166', { emissive: '#7a5b00' }), 0.62, 1.3, 0.17, false);
  token.rotation.x = Math.PI / 2;
  cloud.add(...puffs, token);

  for (const part of [shades, cloud]) {
    part.visible = false;
    rig.body.add(part);
    // With the papers and the globe: put away when it dances, packs up or is locked up.
    rig.props.push(part);
  }
  return { shades, cloud, puffs, token };
}

/**
 * Shows the sunglasses while it's on vacation and the thought cloud while it daydreams, each coming
 * and going with how much of that act is in its stance. Makes them the first time they're needed.
 */
export function awayProps(rig: WorkerRig, k: AwayKit | null, acts: Map<Act, number>, t: number): AwayKit | null {
  const vacation = acts.get('vacation') ?? 0;
  const dream = acts.get('daydream') ?? 0;
  if (!k) {
    if (vacation < 0.02 && dream < 0.02) return null;
    k = kit(rig);
  }
  k.shades.visible = vacation > 0.5;
  k.cloud.visible = dream > 0.02;
  if (k.cloud.visible) {
    const grown = Math.max(0.001, popIn(dream));
    // Each puff swells a beat after the one under it, and the token turns over in the last.
    k.puffs.forEach((p, i) => {
      const s = grown * (1 + Math.sin(t * 2.2 - i * 0.9) * 0.1);
      if (i === 2) p.scale.set(1.25 * s, 0.95 * s, 0.7 * s);
      else p.scale.setScalar(s);
    });
    k.token.scale.setScalar(grown);
    k.token.rotation.z = t * 1.6;
    k.cloud.position.y = Math.sin(t * 1.3) * 0.02;
  }
  return k;
}
