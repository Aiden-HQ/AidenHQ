import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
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

// Walks root/rel refusing a link at any component; returns the path of a directory (or the file, when `file`).
function walk(root: string, rel: string, file: boolean) {
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) miss();
  const list = rel === "" ? [] : parts(rel);
  let at = root;
  list.forEach((p, i) => {
    at = join(at, p);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !(i === list.length - 1 && file ? st.isFile() : st.isDirectory())) miss();
  });
  if (realpathSync(at) !== join(realpathSync(root), ...list)) miss();
  return at;
}

export function openConfined(root: string, rel: string) {
  const path = walk(root, rel, true);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return miss();
  }
  if (!fstatSync(fd).isFile()) {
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
  try {
    return readdirSync(walk(root, rel, false));
  } catch {
    return [];
  }
}
