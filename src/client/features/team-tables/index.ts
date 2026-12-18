/**
 * A team's table, labelled. Wherever a supervisor's people sit together (see shared/team-tables.ts,
 * which seats them so), a sign floats over the middle of their table with the team's name, what its
 * lead is on, and the team's color and pattern in a badge, as on their name tags: you can tell from
 * across the room which table is whose. It's worked out afresh from who sits where, so it comes down
 * once fewer than two of them are left there.
 */
import type * as THREE from 'three';
import { teamTables, type TeamTable } from '../../../shared/team-tables';
import type { Ctx } from '../../core/context';
import { store } from '../../state';
import { paintTeam, spotsNow } from '../../ui/ranks';
import { textSprite } from '../../world/toon';

/** How high the sign floats (m): over the desks' own signs and the workers' cards, under the ceiling. */
export const SIGN_HEIGHT = 4.3;
/** The longest the lead's task gets on it, in characters. */
const TASK_MAX = 28;
/** How much smaller than drawn it hangs, and the widest it gets (m): about a pod of desks across. */
const SIGN_SCALE = 0.6;
const MAX_WIDTH = 4.2;

/** What a team's sign says: its name, and what its lead is on. */
export function tableText(t: Pick<TeamTable, 'name'>, task: string | undefined): string {
  const flat = task?.replace(/\s+/g, ' ').trim();
  if (!flat) return t.name;
  const short = [...flat].length > TASK_MAX ? `${[...flat].slice(0, TASK_MAX - 1).join('').trimEnd()}…` : flat;
  return `${t.name} · ${short}`;
}

/** A team's sign: what it says, on the name tags' navy, edged in the team's color, with its badge. */
export function teamSign(t: Pick<TeamTable, 'color' | 'pattern'>, text: string): THREE.Sprite {
  const sprite = textSprite(text, { bg: '#2b2d42', color: '#fffaf3', size: 72, border: t.color, badge: (c, x, y, d) => paintTeam(c, t.color, t.pattern, x, y, d) });
  // Drawn big for sharp letters, hung no wider than a pod of desks.
  sprite.scale.multiplyScalar(Math.min(SIGN_SCALE, MAX_WIDTH / sprite.scale.x));
  return sprite;
}

export function installTeamTables(ctx: Ctx) {
  const hung = new Map<string, { sprite: THREE.Sprite; key: string }>();
  const drop = (key: string) => {
    const h = hung.get(key);
    if (!h) return;
    h.sprite.removeFromParent();
    h.sprite.material.map?.dispose();
    h.sprite.material.dispose();
    hung.delete(key);
  };

  function sync() {
    const plan = store.plan();
    const tables = teamTables(plan.desks, store.workers.values(), spotsNow());
    const y = Math.min(SIGN_HEIGHT, (plan.height ?? SIGN_HEIGHT + 1) - 0.7);
    const want = new Map<string, { t: TeamTable; text: string }>();
    for (const t of tables) want.set(t.desks[0], { t, text: tableText(t, store.workers.get(t.lead)?.task?.name) });
    for (const [id, h] of hung) {
      const w = want.get(id);
      if (!w || h.key !== `${w.text}|${w.t.color}|${w.t.pattern}|${w.t.x}|${w.t.z}|${y}`) drop(id);
    }
    for (const [id, { t, text }] of want) {
      if (hung.has(id)) continue;
      const sprite = teamSign(t, text);
      sprite.position.set(t.x, y, t.z);
      sprite.name = 'team-table';
      ctx.scene.add(sprite);
      hung.set(id, { sprite, key: `${text}|${t.color}|${t.pattern}|${t.x}|${t.z}|${y}` });
    }
  }
  store.on('workers', sync);
  store.on('map', sync);
  return { sync };
}
