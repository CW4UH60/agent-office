// The pill of a worker that's watching or waiting on something (see shared/paused.ts), in the Workers
// panel and the 2D view.
import type { WorkerInfo } from '../../shared/protocol';
import { pausedOf } from '../shared/paused';
import { h } from './dom';
import './paused.css';

/** What its pill says in a list in place of done, else nothing: its own status does. */
export function pausedPill(w: WorkerInfo): HTMLElement | null {
  const p = pausedOf(w);
  return !p ? null : h('span.pill.paused', { title: `${p.line}. It carries on by itself.` }, `${p.icon} ${p.words}`);
}
