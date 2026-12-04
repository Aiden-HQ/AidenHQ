// Shared by the checks in this folder (run by run.ts via `bun run lint`): a check is a test body that records its failure
// instead of throwing, so a repeat text or shape check moves here from a suite with its assertions intact.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export { assert };
export const failures: string[] = [];
export const root = new URL("../../", import.meta.url);
// Bun's own YAML parser: the root lint install has no other dependency.
export const YAML = { parse: (text: string): any => (globalThis as any).Bun.YAML.parse(text) };
export const read = (path: string) => readFileSync(new URL(path, root), "utf8");
export function check(name: string, fn: () => void) {
  try { fn(); } catch (e) { failures.push(`${name}\n    ${String((e as Error).message).split("\n").join("\n    ")}`); }
}
