// The checkpoint (docs/conventions-safety-delivery.md "Upgrades go through checkpoints"): kernel/checkpoint.json names the oldest
// release this product upgrades from, `{}` for none. The updater hops through it (kernel/src/updates.ts); compile refuses a jump past it.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Floor = { release: string; kernel: string };
export const FLOOR_FILE = "kernel/checkpoint.json";
const NAME = /^\d{4}\.\d{1,2}(\.\d+){0,2}$/, SHA = /^[0-9a-f]{40}$/;

/** The floor in a checkpoint file's text; null for `{}` (or a product from before the file: no text). Throws on anything else. */
export function parseFloor(text: string | null): Floor | null {
  if (text === null) return null;
  const f: unknown = JSON.parse(text);
  const keys = f && typeof f === "object" && !Array.isArray(f) ? Object.keys(f).sort().join() : null;
  if (keys === "") return null;
  const { release, kernel } = (f ?? {}) as Record<string, unknown>;
  if (keys !== "kernel,release" || typeof release !== "string" || !NAME.test(release) || typeof kernel !== "string" || !SHA.test(kernel)) {
    throw new Error(`${FLOOR_FILE} must be {} or { "release": <name>, "kernel": <its 40-hex kernel> }`);
  }
  return { release, kernel };
}

/** The product of the host's newest good apply generation (ops/lib/generations.sh); null without a ledger (a fresh install). */
export function goodProduct(stateDir = join(homedir(), ".local/state/aidenhq")): string | null {
  let text: string;
  try { text = readFileSync(join(stateDir, "generations.jsonl"), "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  const rows = text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as { health?: unknown; product?: unknown }; } catch { return {}; } });
  const good = rows.reverse().find((r) => r.health === "good" && typeof r.product === "string" && SHA.test(r.product));
  return good ? (good.product as string) : null;
}

/** The product the data dir was last applied with (`applied-product`, which a backup restore brings back too); null when none. */
export function appliedProduct(dataDir: string): string | null {
  try { const p = readFileSync(join(dataDir, "applied-product"), "utf8").trim(); return SHA.test(p) ? p : null; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}

/** Whether `a` is an ancestor of `b` in the repository `where` names (`["--git-dir", d]` or `["-C", d]`); false when `a` is missing there. */
export function descends(where: string[], a: string, b: string): boolean {
  if (spawnSync("git", [...where, "cat-file", "-e", `${a}^{commit}`]).status !== 0) return false;
  const r = spawnSync("git", [...where, "merge-base", "--is-ancestor", a, b], { encoding: "utf8" });
  if (r.status === 0 || r.status === 1) return r.status === 0;
  throw new Error(`git merge-base: ${String(r.stderr).trim().slice(0, 200)}`);
}

/** Why this product must not start on a host whose last good product is `ran`, or null. */
export function floorRefusal(floor: Floor | null, where: string[], ran: string | null): string | null {
  if (!floor || !ran || descends(where, floor.kernel, ran)) return null;
  return `this server runs ${ran.slice(0, 12)}, older than checkpoint ${floor.release}: it must install ${floor.release} first (its updater does that by itself)`;
}
