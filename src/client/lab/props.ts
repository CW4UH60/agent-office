// The props lab, for checking a Blender-made prop by eye (Vite dev only, it isn't built:
// http://localhost:5173/lab/props.html). Each prop is built by the office's own code, so what it shows
// is what the office shows. Query params:
//   show=<name>        just that prop, close up (one of SHOW's names); without it, all of them in a row
//   view=<radians>     where the camera looks from, round the prop (0 looks from +z, the way models face;
//                      the default is three-quarters for one prop, nearly head-on for the row)
//   height=<m>         how high the camera is over the middle of the prop (default a little above)
//   dist=<m>           how far back the camera is (default: far enough to fit it)
//   t=<seconds>        steps the prop's update (if it has one) at 60 fps up to t, then draws one frame
//   floor=0            no floor, only its grid, to see what goes under it
// Once it has drawn, window.__ready holds each prop's size, triangles, draw calls and material names.

import * as THREE from 'three';
import { DESKS } from '../../shared/layout';
import type { WorkerInfo, WorkerPause, WorkerStatus } from '../../shared/protocol';
import type { WorkerPr } from '../../shared/status';
import { buildCabinet } from '../features/cabinet/world';
import { supercar } from '../features/cars/world';
import { buildGong } from '../features/gong/world';
import { SIGN_HEIGHT, tableText, teamSign } from '../features/team-tables';
import { buildJukebox } from '../features/jukebox/world';
import { pausedCard } from '../features/workers/paused';
import { awayView } from '../shared/away';
import { Worker } from '../world/character';
import { buildKitchen } from '../world/kitchen';
import { preloadModels } from '../world/models';
import { DESK_BOOKS, FLOOR_PLANTS, buildDesk, coffeeTable, deskBooks, deskMug, loungeCouch, plant, pouf } from '../world/office';
import { toon } from '../world/toon';
import { ready, stage } from './stage';

/** A prop as the lab shows it: what goes in the scene, and what moves it every frame, if anything. */
interface Shown {
  object: THREE.Object3D;
  update?: (dt: number, t: number) => void;
}

/** Every prop, built the way the office builds it. Add yours here. */
const SHOW: Record<string, () => Shown> = {
  jukebox: () => {
    const j = buildJukebox();
    j.show(true, 'Lab tune');
    return { object: j.group, update: (dt, t) => j.update(t, dt, Math.max(0, 1 - ((t * 2) % 1) * 4)) };
  },
  gong: () => {
    const g = buildGong();
    g.strike(1);
    return { object: g.group, update: (dt) => g.update(dt) };
  },
  cabinet: () => ({ object: buildCabinet().group }),
  kitchen: () => ({ object: buildKitchen().group }),
  plants: () => {
    // The floor plants at scale 1 side by side, then the desk succulent, to compare them. A param of
    // its own: plant=<species> keeps just that one.
    const object = new THREE.Group();
    const at = [0, 1.15, 2.25, 3];
    [...FLOOR_PLANTS, 'succulent' as const].forEach((species, i) => {
      if (!q.has('plant') || q.get('plant') === species) object.add(plant(species).translateX(at[i]));
    });
    return { object };
  },
  desk_props: () => {
    // The mug (in the first chair's color) and every arrangement of books side by side. desks=1 puts them
    // on real desks instead, built by buildDesk: the first desk, which has the mug, and the first three
    // with books, one of each arrangement.
    const object = new THREE.Group();
    if (q.get('desks') === '1') {
      [0, 2, 5, 8].forEach((index, i) => {
        const desk = buildDesk({ ...DESKS[index], x: i * 2.5, z: 0, rotY: 0 }, index, toon('#e8a87c'));
        desk.vacancy.visible = false;
        object.add(desk.group);
      });
    } else {
      [deskMug('#ff8a5b'), ...DESK_BOOKS.map((_, i) => deskBooks(i))].forEach((p, i) => object.add(p.translateX(i * 0.36)));
    }
    return { object };
  },
  lounge: () => {
    // The lounge's pieces side by side, as the office paints them: the sofa with its two pillows, the coffee
    // table, and a pouf in each of its colors.
    const object = new THREE.Group();
    const at = [0, 3.5, 5.3, 6.6];
    [loungeCouch(), coffeeTable(), pouf('#06d6a0'), pouf('#ffd166')].forEach((o, i) => object.add(o.translateX(at[i])));
    return { object };
  },
  away: () => {
    // Workers out of tokens: one daydreaming under its bubble, one on vacation under its task card.
    const object = new THREE.Group();
    const hour = 60 * 60_000;
    const workers = (['daydream', 'vacation'] as const).map((away, i) => {
      const w = new Worker(away === 'daydream' ? 'Nibble' : 'Pixel', away === 'daydream' ? '#ff8a5b' : '#4cc9f0');
      w.setStatus('done', true);
      if (i) w.setTask({ name: 'Claude Code · Fix login redirect', summary: 'Following the redirect through the session middleware.' });
      w.setAway(awayView({ away, window: i ? 'Week' : '5h session', until: Date.now() + (i ? 70 : 2) * hour }));
      object.add(w.root.translateX(i * 1.8));
      return w;
    });
    return { object, update: (dt, t) => workers.forEach((w) => w.update(dt, t)) };
  },
  paused: () => {
    // Workers that ended their turn but carry on by themselves: one watching something, one waiting on a
    // job (nobody has looked yet), one that wakes later with a pull request open, and one with no task card.
    const object = new THREE.Group();
    const rows: [string, string, WorkerPause, boolean][] = [
      ['Nibble', '#ff8a5b', { kind: 'watching', what: 'The staging deploy’s logs for errors', more: 1 }, false],
      ['Pixel', '#4cc9f0', { kind: 'waiting', what: 'Wait for the merge request’s pipeline to finish' }, true],
      ['Byte', '#b388ff', { kind: 'scheduled', what: 'Check the deploy', until: Date.now() + 25 * 60_000 }, false],
      ['Mochi', '#06d6a0', { kind: 'waiting', what: 'Wait for the pipeline' }, false],
    ];
    const workers = rows.map(([name, color, pausedOn, unseen], i) => {
      const w = new Worker(name, color);
      w.setStatus('done', unseen);
      w.setTask(pausedCard({ status: 'done', pausedOn } as WorkerInfo, i < 3 ? { name: 'Claude Code · Fix login redirect', summary: 'Opened a pull request with the fix and its test.' } : undefined));
      if (i === 2) w.setPr({ number: 7, state: 'open' });
      object.add(w.root.translateX(i * 2.4));
      return w;
    });
    return { object, update: (dt, t) => workers.forEach((w) => w.update(dt, t)) };
  },
  tucked: () => {
    // Workers at rest: one that's done and nobody has looked at yet, then three someone has, each with
    // its card put away (no pull request, one open, one merged), one of those with you standing next
    // to it, and one ready and one asleep with a card from earlier, put away too.
    const object = new THREE.Group();
    const open: WorkerPr = { number: 7, state: 'open' };
    const merged: WorkerPr = { number: 18, state: 'merged' };
    const rows: [string, string, WorkerStatus, WorkerPr | undefined][] = [
      ['Nibble', '#ff8a5b', 'done', undefined],
      ['Pixel', '#4cc9f0', 'done', undefined],
      ['Byte', '#b388ff', 'done', open],
      ['Mochi', '#06d6a0', 'done', merged],
      ['Gizmo', '#ffd166', 'done', merged],
      ['Bolt', '#ef476f', 'idle', merged],
      ['Cosmo', '#8ecae6', 'offline', open],
    ];
    const workers = rows.map(([name, color, status, pr], i) => {
      const w = new Worker(name, color);
      w.held = i === 4;
      w.setStatus(status, i === 0);
      w.setTask({ name: 'Claude Code · Fix login redirect', summary: 'Opened a pull request with the fix and its test.' });
      w.setPr(pr);
      object.add(w.root.translateX(i * 2.4));
      return w;
    });
    return { object, update: (dt, t) => workers.forEach((w) => w.update(dt, t)) };
  },
  leaving: () => {
    // Workers sent home: one waving goodbye, one walking off (turn=<radians> turns them round, to see
    // the backpack), and one marched off glum, as a map's send-home script has it.
    const object = new THREE.Group();
    const workers = ['👋 see you soon!', '😄 back tomorrow!', '📦 welp'].map((farewell, i) => {
      const w = new Worker(['Nibble', 'Pixel', 'Byte'][i], ['#ff8a5b', '#4cc9f0', '#b388ff'][i]);
      w.leave(farewell, i === 2);
      w.walking = i > 0;
      w.root.rotation.y = Number(q.get('turn') ?? 0);
      object.add(w.root.translateX(i * 1.3));
      return w;
    });
    return { object, update: (dt, t) => workers.forEach((w) => w.update(dt, t)) };
  },
  team_table: () => {
    // A pod of four desks, as the office has the first one, with a team's sign over it (see features/team-tables).
    const object = new THREE.Group();
    const pod = DESKS.slice(0, 4);
    const cx = pod.reduce((s, d) => s + d.x, 0) / pod.length;
    const cz = pod.reduce((s, d) => s + d.z, 0) / pod.length;
    pod.forEach((d, i) => object.add(buildDesk({ ...d, x: d.x - cx, z: d.z - cz }, i, toon('#e8a87c')).group));
    const sign = teamSign({ color: '#ef476f', pattern: 'stripes' }, tableText({ name: 'Team Mochi' }, 'Fix Login Redirect'));
    sign.position.y = SIGN_HEIGHT;
    object.add(sign);
    return { object };
  },
  lambo: () => ({ object: supercar('lambo', '#ffd166').root }),
  ferrari: () => ({ object: supercar('ferrari', '#ef476f').root }),
};

const q = new URLSearchParams(location.search);
const only = q.get('show');
const names = only ? [only] : Object.keys(SHOW);
const stepTo = q.has('t') ? Number(q.get('t')) : null;
const { scene, camera, renderer, render } = stage(document.getElementById('c') as HTMLCanvasElement, q.get('floor') !== '0');

await preloadModels();
const shown = names.map((name) => {
  const make = SHOW[name];
  if (!make) throw new Error(`No prop called ${name} (there's ${Object.keys(SHOW).join(', ')})`);
  return { name, ...make() };
});

// Side by side along x, each as wide as it is plus a gap, centred front to back.
const boxes = shown.map((s) => new THREE.Box3().setFromObject(s.object));
let x = 0;
shown.forEach((s, i) => {
  const size = boxes[i].getSize(new THREE.Vector3());
  s.object.position.x += x - boxes[i].min.x;
  s.object.position.z -= (boxes[i].min.z + boxes[i].max.z) / 2;
  x += size.x + 0.8;
  scene.add(s.object);
});
const all = new THREE.Box3();
for (const s of shown) all.expandByObject(s.object);
const middle = all.getCenter(new THREE.Vector3());
const extent = all.getSize(new THREE.Vector3());

/** Round the props from `view`, far enough back to fit them all across and up. */
function aim() {
  const view = Number(q.get('view') ?? (only ? 0.6 : 0.15));
  const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const fit = Math.max(extent.y / 2 / tan, extent.x / 2 / (tan * camera.aspect)) * 1.25 + extent.z / 2;
  const d = q.has('dist') ? Number(q.get('dist')) : fit;
  const up = q.has('height') ? Number(q.get('height')) : d * 0.25;
  camera.position.set(middle.x + Math.sin(view) * d, middle.y + up, middle.z + Math.cos(view) * d);
  camera.lookAt(middle);
  camera.updateProjectionMatrix();
}
aim();
addEventListener('resize', () => aim());

function facts() {
  const out: Record<string, unknown> = {};
  shown.forEach((s, i) => {
    const materials = new Set<string>();
    let tris = 0;
    let draws = 0;
    s.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.visible) return;
      draws += Array.isArray(m.material) ? m.material.length : 1;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) materials.add(mat.name || (mat as THREE.MeshToonMaterial).color?.getHexString?.() || mat.type);
      const g = m.geometry;
      tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    });
    const size = boxes[i].getSize(new THREE.Vector3());
    out[s.name] = { size: size.toArray().map((v) => +v.toFixed(3)), tris, draws, materials: [...materials] };
  });
  return out;
}

let t = 0;
const step = (dt: number) => {
  t += dt;
  for (const s of shown) s.update?.(dt, t);
};
if (stepTo !== null) {
  for (let i = 0; i < Math.round(stepTo * 60); i++) step(1 / 60);
  render();
  ready({ props: facts(), calls: renderer.info.render.calls });
} else {
  let last = performance.now();
  const frame = (now: number) => {
    step(Math.min((now - last) / 1000, 0.1));
    last = now;
    render();
    requestAnimationFrame(frame);
  };
  frame(last);
  ready({ props: facts(), calls: renderer.info.render.calls });
}
