import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";

// Everything under a run's out folder is written by the box, so nothing there is trusted: a symlink on any component makes the
// path a miss, and a file is opened without following links and checked on its descriptor.
export class Missing extends Error {}

const miss = (): never => {
  throw new Missing("not found");
};

function parts(rel: string) {
  const list = rel.split("/");
  if (list.some((p) => !p || p === "." || p === ".." || p.includes("\0") || p.includes("\\"))) miss();
  return list;
}

// On Linux the descriptor itself says where it landed, so a directory swapped for a link between the walk and the open (the
// open follows links above its last component) is caught: the path must be exactly where the walk found it. Elsewhere (a dev
// Mac) the walk and realpath check stand alone.
const linux = process.platform === "linux";
const landed = (fd: number, expected: string) => {
  if (!linux) return true;
  try {
    return readlinkSync(`/proc/self/fd/${fd}`) === expected;
  } catch {
    return false;
  }
};

// Walks root/rel refusing a link at any component; returns the path of a directory (or the file, when `file`) and where it really is.
function walk(root: string, rel: string, file: boolean) {
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) miss();
  const list = rel === "" ? [] : parts(rel);
  let at = root;
  list.forEach((p, i) => {
    at = join(at, p);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !(i === list.length - 1 && file ? st.isFile() : st.isDirectory())) miss();
  });
  const expected = join(realpathSync(root), ...list);
  if (realpathSync(at) !== expected) miss();
  return { path: at, expected };
}

export function openConfined(root: string, rel: string) {
  const { path, expected } = walk(root, rel, true);
  let fd: number;
  try {
    // Nonblocking: a box that swaps in a named pipe can't hang the launcher on open; fstat below refuses it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return miss();
  }
  if (!fstatSync(fd).isFile() || !landed(fd, expected)) {
    closeSync(fd);
    miss();
  }
  return fd;
}

// The first `max` bytes of a regular file; undefined when it is missing, linked or longer than `max`.
export function readConfined(root: string, rel: string, max: number) {
  try {
    const fd = openConfined(root, rel);
    try {
      const size = fstatSync(fd).size;
      if (size > max) return undefined;
      const buf = Buffer.alloc(size);
      let at = 0;
      while (at < size) {
        const n = readSync(fd, buf, at, size - at, at);
        if (n === 0) break;
        at += n;
      }
      return buf.subarray(0, at);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof Missing) return undefined;
    throw e;
  }
}

export function readConfinedJson(root: string, rel: string, max = 4 * 1024 * 1024): unknown {
  const buf = readConfined(root, rel, max);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

export function listConfined(root: string, rel: string) {
  let fd: number | undefined;
  try {
    const { path, expected } = walk(root, rel, false);
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    return landed(fd, expected) ? readdirSync(linux ? `/proc/self/fd/${fd}` : path) : [];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
