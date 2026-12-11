// Writes a crash leaves either whole or absent.
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export function fsyncPath(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Temp file, fsync, rename, fsync of the directory: a reader sees the old file or the new one, never half. `exclusive`: a fresh
 *  temp name made exclusively, for a folder another user owns (a fixed name there could be a symlink this root process follows). */
export function writeWhole(path: string, text: string, o: { mode?: number; exclusive?: boolean } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = o.exclusive ? `${path}.${randomBytes(6).toString("hex")}.tmp` : `${path}.tmp`;
  const fd = openSync(tmp, o.exclusive ? "wx" : "w", o.mode ?? 0o644);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncPath(dirname(path));
}
