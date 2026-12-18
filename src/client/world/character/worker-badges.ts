import type * as THREE from 'three';
import type { WorkerStatus, WorkerTask } from '../../../shared/protocol';
import { isAsleep, type WorkerPr } from '../../../shared/status';
import type { Away } from '../../shared/away';
import { forgeText } from '../../ui/forge';
import { cardSprite, textSprite } from '../toon';

// What a worker shows of how it's getting on: its status light, and the bubble or task card over its head.

export const STATUS_BULB: Record<string, string> = {
  starting: '#adb5bd',
  idle: '#8ecae6',
  working: '#ffd166',
  needs_input: '#ef476f',
  done: '#06d6a0',
  exited: '#6c757d',
  offline: '#6c757d',
};

/** A worker that needs you: its bubble is the red of its light, in white capitals, and its card is outlined in it (unless a pull request's color is). */
const NEEDS_YOU = { text: '🙋 NEEDS YOU', bg: STATUS_BULB.needs_input, color: '#ffffff', size: 46, card: '#ffc2d1' };

/** Status pill on a worker's task card: [text, background, text color]. */
const TASK_CHIP: Record<string, [string, string, string]> = {
  starting: ['⏳ STARTING', STATUS_BULB.starting, '#2b2d42'],
  idle: ['💬 READY', STATUS_BULB.idle, '#2b2d42'],
  working: ['⌨️ WORKING', STATUS_BULB.working, '#2b2d42'],
  needs_input: [NEEDS_YOU.text, STATUS_BULB.needs_input, '#ffffff'],
  done: ['✅ DONE', STATUS_BULB.done, '#2b2d42'],
  exited: ['💤 ASLEEP', STATUS_BULB.exited, '#ffffff'],
  offline: ['💤 ASLEEP', STATUS_BULB.offline, '#ffffff'],
};

/** A worker's task card, which may say what it's at in place of ready or done (a boss supervising its people, one watching or waiting on something): the pill's text and its color. */
export type TaskCard = WorkerTask & {
  chip?: { text: string; bg: string };
  /** It says something still going on (a meeting's turn), so it stays up over a worker that's done and looked at. */
  pinned?: boolean;
};

/** A worker that's out of tokens (see shared/away.ts): its chip, and its card or bubble, in the lavender of its light. */
const AWAY_INK = '#b8a9ff';
const AWAY_CARD = '#efeaff';

/** The chip (or bubble) of a worker whose worktree was deleted outside the office. */
const LOST_CHIP: [string, string, string] = ['🌿 WORKTREE DELETED', '#ffb703', '#2b2d42'];

/** The outline of a worker's bubble, and its pill, once it has a pull request: GitHub's open green, or the PR board's merged purple. */
const PR_INK: Record<WorkerPr['state'], string> = { open: '#2da44e', merged: '#9d4edd' };
const PR_ICON: Record<WorkerPr['state'], string> = { open: '🔀', merged: '🎉' };

/** How a resting worker stands, in a word, to go before its pull request. */
const REST: Partial<Record<WorkerStatus, string>> = { done: '✅ done', idle: '💬 ready', exited: '💤 asleep', offline: '💤 asleep' };

/**
 * What a worker that isn't working, starting or asking says when it has a pull request: how it
 * stands and where its pull request does ("✅ done · 🎉 PR #18 merged"), so a merged one still says
 * it's done. Undefined when it has none, or is busy: then its status alone is what matters.
 */
export function restLabel(status: WorkerStatus, pr: WorkerPr | undefined): string | undefined {
  const rest = REST[status];
  return pr && rest ? forgeText(`${rest} · ${PR_ICON[pr.state]} PR #${pr.number} ${pr.state}`) : undefined;
}

/** A resting worker's card, folded away: how it stands, in a mark. */
const TUCKED: Partial<Record<WorkerStatus, string>> = { done: '✅', idle: '💬', exited: '💤', offline: '💤' };

/**
 * What a resting worker shows from across the room once nobody is waiting on it or for it: done and
 * someone has looked (it isn't `bounce`ing for anyone any more), or ready or asleep with a card left
 * over from what it did (one that was done when the office restarted comes back ready). A small
 * mark, with its pull request's icon when it has one, in place of its card or bubble, which is back
 * while you're `near` enough to read it. Undefined when it shows the whole thing: it's at work or
 * asking, nobody has looked yet, you're near, it has no card to put away, or it has something else
 * to say (its worktree is gone, it's out of tokens, it's supervising, it's watching or waiting on something, it's in a meeting).
 */
export function tuckedLabel(status: WorkerStatus, bounce: boolean, near: boolean, task: TaskCard | undefined, pr: WorkerPr | undefined, lost: boolean, away?: Away): string | undefined {
  const mark = TUCKED[status];
  if (!mark || bounce || near || lost || away || task?.chip || task?.pinned) return undefined;
  // Ready or asleep with nothing over its head but that: as it always was (nothing, or 💤).
  if (status !== 'done' && !task && !pr) return undefined;
  return pr ? `${mark} ${PR_ICON[pr.state]}` : mark;
}

/**
 * The bubble (or the task card) over a worker's head, whether it's a card, and a key that changes whenever it would look
 * different: `draw` makes it, or null for none.
 */
export function bubbleFor(status: WorkerStatus, bounce: boolean, task: TaskCard | undefined, pr: WorkerPr | undefined, lost: boolean, away?: Away, near = true): { key: string; card: boolean; draw(): THREE.Sprite | null } {
  const tucked = tuckedLabel(status, bounce, near, task, pr, lost, away);
  if (tucked) {
    const border = pr && PR_INK[pr.state];
    return { key: `tucked|${tucked}|${border}`, card: false, draw: () => textSprite(tucked, { bg: '#fffaf3', size: 30, border }) };
  }
  // Out of tokens: it says where its head is and when it's back, in place of working, done or its pull request.
  if (away && !lost) {
    const border = pr && PR_INK[pr.state];
    const key = `away|${away.kind}|${away.back}|${border}|${task?.name}`;
    const chip = { text: `${away.icon} ${away.words.toUpperCase()}`, bg: AWAY_INK, color: '#2b2d42' };
    return {
      key,
      card: !!task,
      draw: () =>
        task
          ? cardSprite({ chip, title: task.name, body: `${away.line}.`, bg: AWAY_CARD, border })
          : textSprite(`${away.icon} ${away.words} · ${away.card}`, { bg: AWAY_CARD, size: 38, border }),
    };
  }
  const hot = status === 'needs_input' || (status === 'done' && bounce);
  const asking = status === 'needs_input' && !lost;
  const bg = hot ? (status === 'done' ? '#caffbf' : NEEDS_YOU.card) : status === 'working' ? '#ffec99' : '#fffaf3';
  const border = pr ? PR_INK[pr.state] : asking ? NEEDS_YOU.bg : undefined;
  // Not working on or waiting for something more: its pull request too, after done, ready or asleep.
  const prLabel = restLabel(status, pr);
  const bubble = lost
    ? '🌿 worktree deleted'
    : prLabel ?? (status === 'needs_input' ? NEEDS_YOU.text : status === 'done' && bounce ? '✅ done!' : status === 'working' ? '⌨️ working' : isAsleep(status) ? '💤' : '');
  const key = `${lost}|${border}|${prLabel}|${task ? `${status}|${bounce}|${task.name}|${task.summary}|${task.chip?.text}|${task.chip?.bg}` : bubble}`;
  return {
    key,
    card: !!task,
    draw: () => {
      if (task) {
        // Its own chip is for while it rests: at work or asking, that's what it says.
        const own = task.chip && (status === 'done' || status === 'idle') ? [task.chip.text, task.chip.bg, '#ffffff'] : undefined;
        const [text, chipBg, color] = lost ? LOST_CHIP : (own ?? (prLabel ? [prLabel.toUpperCase(), border!, '#ffffff'] : (TASK_CHIP[status] ?? TASK_CHIP.idle)));
        return cardSprite({ chip: { text, bg: chipBg, color }, title: task.name, body: task.summary, bg: isAsleep(status) ? '#e9ecef' : bg, border });
      }
      if (asking) return textSprite(bubble, { bg: NEEDS_YOU.bg, color: NEEDS_YOU.color, size: NEEDS_YOU.size, border: pr && border });
      return bubble ? textSprite(bubble, { bg: lost ? LOST_CHIP[1] : bg, size: 38, border }) : null;
    },
  };
}
