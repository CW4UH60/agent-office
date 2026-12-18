// The Cursor CLI's hooks in the folder a worker runs in: what the office writes there, takes out again,
// and refuses to start a worker over (see cursor.ts for why its hooks have to go in that folder).
//
// Anything in a folder's hook files runs as the office's own user, and those files are the
// repository's to commit. So:
// - A folder whose .cursor/hooks.json holds anything but the office's own entries, or that the office
//   didn't write itself (a byte-for-byte record of what it last wrote is kept in its data dir), gets
//   no Cursor worker. Nor does one whose .claude/settings.json or settings.local.json has hooks:
//   Cursor imports Claude Code's project hooks too (its "third-party hooks").
// - Taking a worker's entries out touches only a file that is still exactly what the office last
//   wrote there, and only entries that run one of this office's own helpers.
// - Every one of those files is read without following a link and without blocking on a FIFO, and
//   .cursor/hooks.json is only ever replaced through a new file renamed over it.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { excludeFromGit } from './config.js';
import { CURSOR_HOOK_EVENTS, HOOK_FILE, HOOK_TIMEOUT_S, isRecord, shellQuote, type CursorHookName } from './cursor.js';

/** The office's own entry for one event: exactly what addCursorHooks writes, nothing else. */
interface OfficeEntry {
  command: string;
  timeout: number;
}

/** The only hooks.json the office writes or accepts: its own entries and nothing more. */
interface OfficeHooks {
  version: 1;
  hooks: Partial<Record<CursorHookName, OfficeEntry[]>>;
}

const MAX_FILE = 1024 * 1024;
/** What the office writes as a hook's command: each part single-quoted, none with a quote in it. */
const OFFICE_COMMAND = /^'([^']+)' '([^']+)' '([^']+)' '([A-Za-z0-9_-]+)'$/;
const WORKER_ID = /^[A-Za-z0-9_-]+$/;
/** Next to each helper: the hooks.json files the office wrote, and a hash of what it last wrote to each. */
const WRITTEN_FILE = 'cursor-hooks-written.json';
/** Claude Code's project settings, whose hooks Cursor imports. */
const CLAUDE_SETTINGS = ['settings.json', 'settings.local.json'];
const NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function officeCommand(hook: string, event: string, workerId: string): string {
  return [process.execPath, hook, event, workerId].map(shellQuote).join(' ');
}

/**
 * The worker an entry under `event` is the office's for, or undefined when it's anything else. It
 * must be exactly the command the office writes, run by this office's node and one of `hooks` (the
 * office's own helpers): naming a helper of the same name elsewhere doesn't make an entry the office's.
 */
function officeWorker(entry: unknown, event: string, hooks: ReadonlySet<string>): string | undefined {
  if (!isRecord(entry) || Object.keys(entry).some((key) => key !== 'command' && key !== 'timeout')) return undefined;
  if (entry.timeout !== HOOK_TIMEOUT_S || typeof entry.command !== 'string') return undefined;
  const parts = OFFICE_COMMAND.exec(entry.command);
  if (!parts || parts[1] !== process.execPath || !hooks.has(parts[2]) || parts[3] !== event) return undefined;
  return parts[4];
}

/** `text` as the office's own hooks.json, or undefined when anything in it isn't the office's. */
function officeHooks(text: string, hooks: ReadonlySet<string>): OfficeHooks | undefined {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return undefined; // Cursor may read what JSON.parse won't (comments): not the office's
  }
  if (!isRecord(config) || config.version !== 1 || !isRecord(config.hooks)) return undefined;
  if (Object.keys(config).some((key) => key !== 'version' && key !== 'hooks')) return undefined;
  for (const [event, entries] of Object.entries(config.hooks)) {
    if (!Object.hasOwn(CURSOR_HOOK_EVENTS, event) || !Array.isArray(entries)) return undefined;
    if (!entries.every((entry) => officeWorker(entry, event, hooks))) return undefined;
  }
  return config as unknown as OfficeHooks;
}

const hooksPath = (cwd: string) => path.join(cwd, '.cursor', 'hooks.json');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function lstatOrNone(file: string) {
  try {
    return lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Whether `<cwd>/<name>` is absent or a real folder: never a link the office would read or write through. */
function realDirOrNone(cwd: string, name: string): boolean {
  const stat = lstatOrNone(path.join(cwd, name));
  return !stat || (stat.isDirectory() && !stat.isSymbolicLink());
}

/**
 * A file in the folder, read without following a link or waiting on a FIFO: its text, 'none' when
 * there isn't one, or why it can't be read safely (a link, not a plain file, too big).
 */
function readSafe(file: string): { text: string } | 'none' | { refused: string } {
  const stat = lstatOrNone(file);
  if (!stat) return 'none';
  if (!stat.isFile()) return { refused: 'is a link or not a plain file' };
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return { refused: "can't be read" };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_FILE) return { refused: 'is not a plain file of a sane size' };
    const buf = Buffer.alloc(opened.size);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, read);
      if (!n) break;
      read += n;
    }
    return { text: buf.subarray(0, read).toString('utf8') };
  } catch {
    return { refused: "can't be read" };
  } finally {
    closeSync(fd);
  }
}

/** Replaces the folder's hooks.json with `text`, through a new file renamed over it: never through a link. */
function writeHooksFile(file: string, text: string) {
  const temp = path.join(path.dirname(file), `.hooks.json.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o644);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, file);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // already gone
    }
    throw err;
  }
}

/** The office's record, next to `hook`, of the hooks.json files it wrote: file → hash of what it last wrote. */
function written(hook: string): Record<string, string> {
  try {
    const record = JSON.parse(readFileSync(path.join(path.dirname(hook), WRITTEN_FILE), 'utf8')) as unknown;
    return isRecord(record) ? (Object.fromEntries(Object.entries(record).filter(([, v]) => typeof v === 'string')) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function setWritten(hook: string, file: string, text: string | undefined) {
  const record = written(hook);
  if (text === undefined) delete record[file];
  else record[file] = hash(text);
  writeFileSync(path.join(path.dirname(hook), WRITTEN_FILE), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

/** Why `<cwd>/.claude`'s project settings would have Cursor run hooks of the project's own, if they would. */
function claudeHooks(cwd: string): string | undefined {
  if (!realDirOrNone(cwd, '.claude')) return `${path.join(cwd, '.claude')} is a link or not a folder`;
  for (const name of CLAUDE_SETTINGS) {
    const file = path.join(cwd, '.claude', name);
    const found = readSafe(file);
    if (found === 'none') continue;
    if ('refused' in found) return `${file} ${found.refused}`;
    let settings: unknown;
    try {
      settings = JSON.parse(found.text);
    } catch {
      return `${file} can't be read as JSON, so whether it has hooks can't be told`;
    }
    const hooks = isRecord(settings) ? settings.hooks : undefined;
    const empty = hooks === undefined || hooks === null || (isRecord(hooks) && !Object.keys(hooks).length) || (Array.isArray(hooks) && !hooks.length);
    if (!empty) return `${file} has Claude Code hooks, which Cursor imports and runs`;
  }
  return undefined;
}

type Inspected = { refused: string } | { file: string; config: OfficeHooks; existed: boolean; text?: string };

/**
 * Whether a Cursor worker can start in `cwd` with `hook` as its helper, changing nothing: the
 * office's hooks.json as it is now (or a new one), or why not.
 */
function inspect(cwd: string, hook: string): Inspected {
  const file = hooksPath(cwd);
  const refuse = (what: string) => ({
    refused: `${what}. The office doesn't run a project's own Cursor hooks; take that out of this folder (or hire another agent) and start the worker again.`,
  });
  try {
    const claude = claudeHooks(cwd);
    if (claude) return refuse(claude);
    if (!realDirOrNone(cwd, '.cursor')) return refuse(`${file} is in a .cursor that is a link or not a folder`);
    const found = readSafe(file);
    if (found === 'none') return { file, config: { version: 1, hooks: {} }, existed: false };
    if ('refused' in found) return refuse(`${file} ${found.refused}`);
    // Only a file still exactly as the office last wrote it: an office-shaped one it didn't write is the project's.
    const config = written(hook)[file] === hash(found.text) ? officeHooks(found.text, new Set([hook])) : undefined;
    return config ? { file, config, existed: true, text: found.text } : refuse(`${file} has hooks the office didn't write`);
  } catch (err) {
    return refuse(`${file} can't be read (${(err as Error).message})`);
  }
}

/** Why a Cursor worker can't start in `cwd`, or undefined when it can. Changes nothing. */
export function cursorFolderRefused(cwd: string, hook: string): string | undefined {
  const found = inspect(cwd, hook);
  return 'refused' in found ? found.refused : undefined;
}

/**
 * Puts a worker's hook entries in the hooks.json of the folder it works in. Each entry names its
 * worker, and the helper only speaks for that one, so workers sharing a folder (the board agents, in
 * the project itself) don't report for each other. Says why not when it won't (see cursorFolderRefused):
 * nothing in the folder is changed then, and the worker mustn't start.
 */
export function addCursorHooks(cwd: string, hook: string, workerId: string): string | undefined {
  if (!WORKER_ID.test(workerId)) return `Cursor worker id ${JSON.stringify(workerId)} can't go on a hook's command line`;
  const found = inspect(cwd, hook);
  if ('refused' in found) return found.refused;
  const { file, config, existed } = found;
  const mine = new Set([hook]);
  for (const event of Object.keys(CURSOR_HOOK_EVENTS) as CursorHookName[]) {
    // Left behind by a run that was cut off: not doubled.
    const others = (config.hooks[event] ?? []).filter((entry) => officeWorker(entry, event, mine) !== workerId);
    config.hooks[event] = [...others, { command: officeCommand(hook, event, workerId), timeout: HOOK_TIMEOUT_S }];
  }
  const text = JSON.stringify(config, null, 2) + '\n';
  try {
    try {
      mkdirSync(path.dirname(file));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    // Made between the look and the write: still never written through.
    if (!realDirOrNone(cwd, '.cursor')) return `${file} is in a .cursor that is a link or not a folder`;
    // The record first: a file on disk the office has no record of would be refused, and never cleaned up.
    const before = found.text;
    setWritten(hook, file, text);
    try {
      writeHooksFile(file, text);
    } catch (err) {
      setWritten(hook, file, before);
      throw err;
    }
  } catch (err) {
    return `${file} can't be written (${(err as Error).message})`;
  }
  // A file the office made is no change of the worker's: git doesn't list it.
  if (!existed) excludeFromGit(cwd, '.cursor/hooks.json');
  return undefined;
}

/**
 * Takes a worker's hook entries out again, and the file with them when nothing else is in it. `hooks`
 * are the office's own helpers. Only a file that is still exactly what one of them last wrote there
 * is touched: one the project committed or changed, or the worker rewrote, stays as it is.
 */
export function removeCursorHooks(cwd: string, hooks: Iterable<string>, workerId: string) {
  const file = hooksPath(cwd);
  try {
    if (!realDirOrNone(cwd, '.cursor')) return;
    const found = readSafe(file);
    if (found === 'none' || 'refused' in found) return;
    const hook = [...hooks].find((h) => written(h)[file] === hash(found.text));
    const config = hook && officeHooks(found.text, new Set([hook]));
    if (!hook || !config) return;
    const mine = new Set([hook]);
    let changed = false;
    for (const event of Object.keys(config.hooks) as CursorHookName[]) {
      const entries = config.hooks[event] ?? [];
      const kept = entries.filter((entry) => officeWorker(entry, event, mine) !== workerId);
      if (kept.length === entries.length) continue;
      changed = true;
      if (kept.length) config.hooks[event] = kept;
      else delete config.hooks[event];
    }
    if (!changed) return;
    if (Object.keys(config.hooks).length) {
      const text = JSON.stringify(config, null, 2) + '\n';
      setWritten(hook, file, text);
      return writeHooksFile(file, text);
    }
    unlinkSync(file);
    setWritten(hook, file, undefined);
    try {
      rmdirSync(path.dirname(file)); // only when the office's file was all it held
    } catch {
      // the project has other things in .cursor
    }
  } catch {
    // The folder is gone (a worktree that was deleted), or can't be written: nothing to take out.
  }
}
