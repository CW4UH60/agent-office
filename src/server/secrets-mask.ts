// Hiding the values ☰ → Secrets keeps (see secrets.ts) wherever a worker's terminal would show them.

/** Shorter than this, a value is too likely to be an ordinary word to blank out wherever it shows. */
const MASK_MIN = 6;
const MASK_MIN_LINE = 12;
const MASK = '•';
/** How long the end of a chunk that could be the start of a value waits for the rest of it. */
const MASK_HOLD_MS = 60;

/** The strings to blank out for a value: the value itself, or each telling line of one with several. */
export function needlesOf(value: string): string[] {
  const text = value.trim();
  if (!text.includes('\n')) return text.length >= MASK_MIN ? [text] : [];
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= MASK_MIN_LINE && !l.startsWith('-----'))
    .slice(0, 400);
}

export interface Masker {
  /** Takes what the terminal printed; what may be shown comes out of `emit`. */
  write(data: string): void;
  /** Lets out what's still held back. */
  flush(): void;
}

/** `text` with every one of `needles` (longest first) blanked out, dot for character, so nothing on a screen moves. */
export function maskText(text: string, needles: string[]): string {
  if (!needles.length || !text) return text;
  let out = text;
  for (const n of needles) if (out.includes(n)) out = out.split(n).join(MASK.repeat([...n].length));
  return out;
}

/**
 * Blanks values out of a terminal's output as it streams. A value can arrive split over two
 * chunks, so the end of a chunk that could be the start of one waits a moment for the rest.
 */
export function streamMasker(needlesNow: () => string[], emit: (data: string) => void): Masker {
  let held = '';
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!held) return;
    const out = held;
    held = '';
    emit(out);
  };
  return {
    flush,
    write: (data) => {
      const needles = needlesNow();
      if (!needles.length) {
        flush();
        if (data) emit(data);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = undefined;
      let text = maskText(held + data, needles);
      held = '';
      // The longest tail of the text that some value starts with.
      let keep = 0;
      for (const n of needles) {
        for (let k = Math.min(n.length - 1, text.length); k > keep; k--) {
          if (text.charCodeAt(text.length - k) === n.charCodeAt(0) && text.endsWith(n.slice(0, k))) {
            keep = k;
            break;
          }
        }
      }
      if (keep) {
        held = text.slice(text.length - keep);
        text = text.slice(0, text.length - keep);
        timer = setTimeout(flush, MASK_HOLD_MS);
        timer.unref?.();
      }
      if (text) emit(text);
    },
  };
}
