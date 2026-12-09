import { createHash } from "node:crypto";

/** A tool catalog's digest and size: its names, deduplicated and sorted, hashed, so any add, remove or swap differs. */
export const catalogDigest = (names: readonly string[]): { hash: string; count: number } => {
  const list = [...new Set(names)].sort();
  return { hash: createHash("sha256").update(JSON.stringify(list)).digest("hex"), count: list.length };
};
