// The workers' teams as you see them (see shared/ranks.ts): a team's color and pattern as a swatch in a
// list and as paint on a canvas (a name tag in the 3D office), and a worker's place in its team in words.
// The 3D office and the 2D view both use it.

import { isSupervising, ranksOf, spotLine, teamName, type Spot, type TeamPattern } from '../../shared/ranks';
import type { WorkerInfo } from '../../shared/protocol';
import { store } from '../state';
import { h } from './dom';
import './ranks.css';

/** What a pattern is drawn in over the team's color. */
const CREAM = '#fffaf3';
/** The pill of a boss whose people are still at it, in a list and on its card. */
export const SUPERVISING = '#3a86ff';

/** Everyone on your floor's place in their team, by worker id. */
export const spotsNow = (): Map<string, Spot> => ranksOf(store.workers.values());

/** A team's color in its pattern, as a CSS background. */
export function teamBackground(color: string, pattern: TeamPattern): string {
  switch (pattern) {
    case 'stripes':
      return `repeating-linear-gradient(45deg, ${color} 0 3px, ${CREAM} 3px 5px)`;
    case 'bars':
      return `repeating-linear-gradient(0deg, ${color} 0 3px, ${CREAM} 3px 5px)`;
    case 'dots':
      return `radial-gradient(${CREAM} 28%, transparent 32%) 0 0 / 5px 5px, ${color}`;
    case 'checks':
      return `conic-gradient(${CREAM} 25%, transparent 0 50%, ${CREAM} 0 75%, transparent 0) 0 0 / 8px 8px, ${color}`;
    default:
      return color;
  }
}

/** The same, painted into the `d`-pixel square at (x, y) of a canvas. */
export function paintTeam(ctx: CanvasRenderingContext2D, color: string, pattern: TeamPattern, x: number, y: number, d: number) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, d, d);
  ctx.fillStyle = CREAM;
  ctx.strokeStyle = CREAM;
  const step = d / 4;
  if (pattern === 'bars') for (let i = 0.5; i < 4; i++) ctx.fillRect(x, y + i * step, d, step * 0.4);
  if (pattern === 'stripes') {
    ctx.lineWidth = step * 0.4;
    for (let i = -4; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo(x + i * step, y + d);
      ctx.lineTo(x + i * step + d, y);
      ctx.stroke();
    }
  }
  if (pattern === 'dots') {
    for (let i = 0.5; i < 4; i++)
      for (let j = 0.5; j < 4; j++) {
        ctx.beginPath();
        ctx.arc(x + i * step, y + j * step, step * 0.24, 0, Math.PI * 2);
        ctx.fill();
      }
  }
  if (pattern === 'checks') for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if ((i + j) % 2) ctx.fillRect(x + i * step, y + j * step, step, step);
}

/** A team's swatch for a list: its color and pattern in a small square, saying whose team on hover. */
export function teamSwatch(spot: Spot): HTMLElement {
  return h('span.team-swatch', { style: `background:${teamBackground(spot.color, spot.pattern)}`, title: teamName(spot), role: 'img', 'aria-label': teamName(spot) });
}

/** What a worker's pill says in a list while it's supervising, else nothing: its own status does. */
export function supervisingPill(w: WorkerInfo, spot: Spot | undefined): HTMLElement | null {
  if (!isSupervising(spot, w.status) || w.lost) return null;
  return h('span.pill.supervising', { title: `${w.name} is supervising ${spot.supervising.join(', ')}` }, `supervising ${spot.supervising.length}`);
}

/** A worker's place in its team, in a line under its name. */
export const teamLine = (w: WorkerInfo, spot: Spot): string => `👥 ${spotLine(spot, w.status)}`;
