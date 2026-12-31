// The one place that writes to a file of the user (references/engine.md section 10): the file holds
// its old bytes or the new ones at every moment, and keeps its permissions and its links.
import { accessSync, closeSync, constants, fchmodSync, fchownSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PreconditionError } from '../unit.ts';

/** A file as it was read, to be replaced by its path with every link resolved. */
export interface Original {
  path: string;
  bytes: Buffer;
  mode: number;
  uid: number;
  gid: number;
}

export function readOriginal(path: string): Original {
  const real = realpathSync(path);
  const stat = statSync(real);
  if (!stat.isFile()) {
    throw new PreconditionError(`${path} is not a file`);
  }
  if (stat.nlink > 1) {
    throw new PreconditionError(`${path} has ${stat.nlink} hard links; replacing it would cut it off from the others`);
  }
  // Said before anything is written: a command that is refused leaves the unit folder as it was, too.
  accessSync(dirname(real), constants.W_OK);
  const user = process.getuid?.();
  if (user !== 0 && (stat.uid !== user || !process.getgroups?.().includes(stat.gid))) {
    throw new PreconditionError(`${path} belongs to another user or group, which could not be given back`);
  }
  return { path: real, bytes: readFileSync(real), mode: stat.mode & 0o7777, uid: stat.uid, gid: stat.gid };
}

function syncFolder(path: string): void {
  const folder = openSync(path, 'r');
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  return true;
}

/** Removes what a command that was killed while it replaced the file left beside it. */
function sweep(path: string): void {
  const prefix = `${basename(path)}.ts-repack-tmp-`;
  for (const name of readdirSync(dirname(path))) {
    const pid = name.startsWith(prefix) ? name.slice(prefix.length) : '';
    // This process has not made its own file yet.
    if (/^[1-9]\d*$/.test(pid) && (Number(pid) === process.pid || !isRunning(Number(pid)))) {
      rmSync(join(dirname(path), name), { force: true });
    }
  }
}

export function replaceOriginal(original: Original, bytes: Uint8Array): void {
  sweep(original.path);
  const temporary = `${original.path}.ts-repack-tmp-${process.pid}`;
  const file = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(file, bytes);
      if (original.uid !== process.getuid?.() || original.gid !== process.getgid?.()) {
        // Fails with EPERM when the owner cannot be given back, and then nothing is replaced.
        fchownSync(file, original.uid, original.gid);
      }
      // After the owner, whose change clears the set-id bits.
      fchmodSync(file, original.mode);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if (!readFileSync(original.path).equals(original.bytes)) {
      throw new PreconditionError(`${original.path} changed while it was being replaced`);
    }
    renameSync(temporary, original.path);
  } finally {
    rmSync(temporary, { force: true });
  }
  syncFolder(dirname(original.path));
}
