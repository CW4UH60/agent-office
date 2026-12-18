// How the key vault writes and reads its files, so that what it signs is the very file it wrote. Every
// worker runs as the office's own user and may write in the data folder, so nothing here follows a link,
// and a file is known by what the system says of it: its device, inode and change time to the
// nanosecond. Those change whenever the file is linked, renamed, written or has its mode changed, and
// nobody but root can set them back.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';

/** Which file it is, as the system says: the same only for the very file, untouched since. */
export interface FileId {
  dev: string;
  ino: string;
  /** Change time, in nanoseconds. */
  ctime: string;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const idOf = (fd: number): FileId => {
  const s = fstatSync(fd, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino), ctime: String(s.ctimeNs) };
};

export const sameFile = (a: FileId | undefined, b: FileId | undefined): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.ctime === b.ctime;

const notAFile = () => Object.assign(new Error('it isn’t a plain file'), { code: 'ENOTFILE' });

/**
 * Writes `data` as `file`, all of it or none of it, and says which file that is now. It's written beside it
 * under a name nobody can have made ready (random, and only if nothing is there yet, never through a link),
 * then moved over it. Its identity is taken from that same open file once it's in place, so it's ours
 * whatever else is in the folder. Throws what the system says.
 */
export function writeOwn(file: string, data: string): FileId {
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(data, 'utf8');
    for (let at = 0; at < buf.length; ) at += writeSync(fd, buf, at);
    fsyncSync(fd);
    renameSync(tmp, file);
    // A move changes the change time: this is the file as it is in place.
    return idOf(fd);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads `file` if it's a plain file, never through a link, and says which file it was. Throws ENOENT when
 * there's none, and an error for anything else, a link among them.
 */
export function readOwn(file: string): { text: string; id: FileId } {
  if (!lstatSync(file).isFile()) throw notAFile();
  const fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw notAFile();
    return { id: idOf(fd), text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}
