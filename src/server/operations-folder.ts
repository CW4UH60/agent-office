// The Operations floor's folder: a git repository of the office's own with nothing behind it. It's
// with the office user's other state ($XDG_STATE_HOME/agent-office/<office>/operations), or wherever
// --operations says: not in a project, whose workers would have it in their checkout, and not a level
// below the office's keys, secrets and tokens. It's made whole off to the side and put in place in
// one step, with a mark in its .git that says whose it is: a folder that only has the name isn't touched.
//
// It was in the data folder first (<data>/operations), then beside it. Whichever there is is moved
// here, as it is when --operations changes, and the mark says how far the move got, so an office
// stopped halfway carries on from there. A symlink is never followed, in either place.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { cp, lstat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KEY_MANAGER } from '../shared/roles.js';
import { writeFileAtomic } from './atomic.js';
import { PtyHost } from './ptys.js';
import { WORKTREES_DIR } from './worktrees.js';

/** Its name when it was beside the data folder. */
export const BESIDE_DATA = 'agent-office-operations';
/** In the data folder: where this office's was when it last opened. */
const LAST = 'operations-folder.json';
/** In its .git: that it's the office's, what's left of moving it in, and (on a second line) the data folder of the office it's for. */
const MARK = path.join('.git', 'agent-office-operations');
/** 'moved': its workers are still as the old folder had them. 'worktrees': git has yet to hear where its worktrees are. 'ready': nothing. */
type Mark = 'moved' | 'worktrees' | 'ready';

/** Where it goes unless --operations says otherwise. Each office has its own, named after its data folder as its terminals' socket is. */
export function operationsHome(dataDir: string): string {
  const given = process.env.XDG_STATE_HOME;
  // As the XDG rules have it, one that isn't a full path doesn't count.
  const state = given && path.isAbsolute(given) ? given : path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'agent-office', createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 16), 'operations');
}

const git = (dir: string, args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
const mark = (dir: string, at: Mark, dataDir: string) => writeFileAtomic(path.join(dir, MARK), `${at}\n${dataDir}\n`);

/** What's at `p` itself, a symlink not followed. */
function at(p: string): 'nothing' | 'folder' | 'symlink' | 'file' {
  const s = lstatSync(p, { throwIfNoEntry: false });
  return !s ? 'nothing' : s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'folder' : 'file';
}

/** Where `p` really is: its deepest folder that's there with symlinks followed, and the rest as it's written. */
function realOf(p: string): string {
  const up = path.dirname(p);
  try {
    return realpathSync(p);
  } catch {
    return up === p ? p : path.join(realOf(up), path.basename(p));
  }
}

/** Whether `dir` is `data` or in it, by their paths or by where they really are. */
function withinData(dir: string, data: string): boolean {
  const within = (d: string, root: string) => {
    const rel = path.relative(root, d);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  return within(dir, data) || within(realOf(dir), realOf(data));
}

/** The symlink that stands for `dir`, or for a part of it the office writes to, if there is one. */
const symlinkIn = (dir: string): string | undefined => [dir, path.join(dir, '.git'), path.join(dir, '.agent-office')].find((p) => at(p) === 'symlink');

function markOf(dir: string): { at: Mark; office?: string } | undefined {
  try {
    const [at, office] = readFileSync(path.join(dir, MARK), 'utf8').split('\n');
    return { at: at === 'moved' || at === 'worktrees' ? at : 'ready', office: office || undefined };
  } catch {
    return undefined;
  }
}

/** The other office `dir` is for, when there still is one: this office may be a copy of it. One that has moved left nothing behind. */
function otherOffice(dir: string, dataDir: string): string | undefined {
  const office = markOf(dir)?.office;
  return office && office !== dataDir && existsSync(path.join(office, 'config.json')) ? office : undefined;
}

function hasCommit(dir: string): boolean {
  try {
    git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return true;
  } catch {
    return false;
  }
}

/** Makes `dir` a repository with a commit, which worktrees need, if it isn't one. */
function makeRepository(dir: string): void {
  if (existsSync(path.join(dir, '.git', 'HEAD')) && hasCommit(dir)) return;
  git(dir, ['init', '--quiet']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  // As the office, whatever git is (or isn't) set up with on this machine.
  git(dir, ['-c', 'user.name=Agent Office', '-c', 'user.email=agent-office@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'The Operations floor']);
}

/** Has `fill` make the folder off to the side, and puts it in place once it's whole. */
async function putInPlace(dir: string, fill: (aside: string) => void | Promise<void>): Promise<void> {
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const aside = mkdtempSync(`${dir}-new-`);
  try {
    await fill(aside);
    if (existsSync(dir)) rmdirSync(dir); // empty: see operationsFolder
    renameSync(aside, dir);
  } catch (err) {
    rmSync(aside, { recursive: true, force: true });
    throw err;
  }
}

/** Deletes a folder that has been copied. Its .git goes first: while that's there, the worktrees in the copy belong to it. */
async function discard(old: string): Promise<void> {
  try {
    for (const p of [path.join(old, '.git'), old]) await rm(p, { recursive: true, force: true });
  } catch (err) {
    console.error(`agent-office: Operations was copied out of ${old}, but that folder couldn't be deleted, so delete it yourself: ${(err as Error).message}`);
  }
}

/**
 * Moves the folder from where it was. Its terminals end first, while their host still answers where
 * it was started: they have the old folder in their environment, and their workers start again here.
 * Nothing else of it changes until it has moved, so a move that fails leaves it as it was. To another
 * disk it's copied, and the old one goes once the copy is in place.
 */
async function moveIn(old: string, dir: string, dataDir: string): Promise<void> {
  await new PtyHost(path.join(old, '.agent-office'), () => {}).stopLeft();
  mark(old, 'moved', dataDir);
  try {
    mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    if (existsSync(dir)) rmdirSync(dir); // empty: see operationsFolder
    try {
      renameSync(old, dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      // A socket a crashed host left can't be copied, and nothing needs it.
      const filter = async (p: string) => ((s) => s.isFile() || s.isDirectory() || s.isSymbolicLink())(await lstat(p));
      await putInPlace(dir, (aside) => cp(old, aside, { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true, filter }));
      await discard(old);
    }
  } catch (err) {
    throw new Error(`it couldn't be moved to ${dir} from ${old} (${(err as Error).message}). Its files are as they were: move that folder yourself while the office is stopped`);
  }
}

/**
 * Does what's left of a move. A key manager loses its place: an agent can't carry on a conversation
 * from another folder, and one starting over wouldn't be told its job, so the floor offers to hire
 * one again.
 */
function settle(dir: string, dataDir: string): void {
  if (markOf(dir)?.at === 'moved') {
    makeRepository(dir); // in case the first version was stopped while it made it
    const file = path.join(dir, '.agent-office', 'workers.json');
    let saved: { role?: unknown; pty?: unknown }[] | undefined;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // None, or unreadable: the floor says so when it reads it, and keeps a copy.
    }
    if (Array.isArray(saved)) {
      const kept = saved.filter((w) => w?.role !== KEY_MANAGER);
      for (const w of kept) if (w) delete w.pty;
      writeFileAtomic(file, JSON.stringify(kept, null, 2));
      if (kept.length < saved.length) console.log(`  Operations has moved to ${dir}: hire its key manager again`);
    }
    mark(dir, 'worktrees', dataDir);
  }
  if (markOf(dir)?.at !== 'worktrees') return;
  // Git keeps full paths between a repository and its worktrees (the office keeps them from the folder).
  const home = path.join(dir, WORKTREES_DIR);
  const trees = existsSync(home) ? readdirSync(home).map((t) => path.join(home, t)).filter((t) => existsSync(path.join(t, '.git'))) : [];
  try {
    if (trees.length) git(dir, ['worktree', 'repair', ...trees]);
    mark(dir, 'ready', dataDir);
  } catch (err) {
    console.error(`agent-office: not every worktree on Operations could be moved along, so the office tries again when it next starts: ${(err as Error).message}`);
  }
}

function lastFolder(dataDir: string): string | undefined {
  try {
    const { dir } = JSON.parse(readFileSync(path.join(dataDir, LAST), 'utf8'));
    return typeof dir === 'string' && path.isAbsolute(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The folder, made or moved in if it isn't there yet. Throws when it can't be, saying why. `wanted`
 * is --operations. Without it the folder stays where it last was, so an office started by hand, with
 * another XDG_STATE_HOME than its service has, still finds it.
 */
export async function operationsFolder(dataDir: string, wanted?: string): Promise<string> {
  const last = lastFolder(dataDir);
  // One that has become a symlink is still the answer, and refused below.
  const usable = last && (symlinkIn(last) || (markOf(last) && !otherOffice(last, dataDir))) ? last : undefined;
  const dir = wanted ?? usable ?? operationsHome(dataDir);
  const cant = (why: string) => new Error(`${dir} ${why}`);

  // Workers there would start a level below the office's keys, secrets and tokens.
  if (withinData(dir, dataDir)) throw cant(`can't be used, as it's in the office's data folder (${dataDir}): name one outside it with --operations`);
  const link = symlinkIn(dir);
  if (link) throw cant(`can't be used, as ${link} is a symlink: put a real folder there, or name one with --operations`);
  const ours = markOf(dir) !== undefined;
  if (at(dir) === 'file' || (!ours && at(dir) === 'folder' && readdirSync(dir).length)) throw cant("can't be used, as something else is there already and the office didn't make it: move it away, or name another folder with --operations");
  const other = otherOffice(dir, dataDir);
  if (other) throw cant(`is the Operations folder of another office (${other}): name one of this office's own with --operations`);

  // The newest place first. Beside the data only a marked one counts: a project may have a folder by that name.
  const beside = path.join(path.dirname(dataDir), BESIDE_DATA);
  const inData = path.join(dataDir, 'operations');
  const before = [...new Set([usable, beside, inData])].filter((p): p is string => p !== undefined && p !== dir);
  let here = ours;
  for (const old of before) {
    const was = symlinkIn(old);
    if (was) {
      console.error(`agent-office: ${was} is a symlink, so the office didn't look there for Operations`);
      continue;
    }
    if (old === inData ? !existsSync(path.join(old, '.git')) : !markOf(old)) continue;
    if (otherOffice(old, dataDir)) continue;
    if (!here) {
      await moveIn(old, dir, dataDir);
      here = true;
    } else if (ours && markOf(dir)?.at === 'moved' && markOf(old)?.at === 'moved') {
      // Copied from another disk, by an office that stopped before it deleted this one.
      await discard(old);
    } else console.error(`agent-office: Operations is in ${dir} now. ${old} is from before and isn't used: look through it and delete it`);
  }
  if (!here) {
    await putInPlace(dir, (aside) => {
      makeRepository(aside);
      mark(aside, 'ready', dataDir);
    });
  }
  settle(dir, dataDir);
  const m = markOf(dir);
  if (m && m.office !== dataDir) mark(dir, m.at, dataDir); // the office has moved since
  if (last !== dir) writeFileAtomic(path.join(dataDir, LAST), JSON.stringify({ dir }, null, 2));
  return dir;
}
