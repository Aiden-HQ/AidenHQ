// A small JSON state file a module keeps (settings, cursors, records): read whole, replaced whole by an atomic rename. Node built-ins only.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The file at `path`, `empty` when it doesn't exist. A file that doesn't parse throws, so durable records are never silently
 * lost; a cache passes `corrupt: "reset"` to start again from `empty` instead, logged through `warn`.
 */
export function jsonFile<T>(path: string, empty: T, o: { corrupt?: "throw" | "reset"; warn?: (msg: string, f?: Record<string, unknown>) => void } = {}) {
  const fresh = (): T => structuredClone(empty);
  const read = (): T => {
    if (!existsSync(path)) return fresh();
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch (e) {
      if (o.corrupt !== "reset") throw new Error(`${path} is not valid JSON: ${(e as Error).message}`);
      (o.warn ?? ((m, f) => console.warn(m, f)))("state file unreadable; starting empty", { path, err: String((e as Error).message).slice(0, 200) });
      return fresh();
    }
  };
  const write = (v: T): void => {
    mkdirSync(dirname(path), { recursive: true });
    // Its own temporary file per write: two overlapping writers each rename a whole file, never one the other is writing.
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(v));
    renameSync(tmp, path);
  };
  return {
    read,
    write,
    /** Reads, applies `fn` (which returns the new value, or changes the one it is given and returns nothing), writes and returns it. */
    update(fn: (v: T) => T | void): T {
      const v = read();
      const r = fn(v);
      const next = r === undefined ? v : r;
      write(next);
      return next;
    },
  };
}
export type JsonFile<T> = ReturnType<typeof jsonFile<T>>;
