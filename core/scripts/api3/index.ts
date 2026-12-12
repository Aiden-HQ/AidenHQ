import { insertAfter, nodeAt, replaceNode, type Transform, valueAt } from "./edit.ts";
import { callsTools } from "./calls.ts";
import { namedImpliesRead } from "./named.ts";
import { recipeBlock } from "./recipe.ts";

export const TRANSFORMS: Transform[] = [namedImpliesRead, callsTools, recipeBlock];

/** `core:` set to `range` (written after `protocol:` with `version: 1.0.0` when the manifest names neither). */
export function setCore(src: string, range: string): string {
  if (valueAt(src, ["core"]) === range) return src;
  if (nodeAt(src, ["core"])) return replaceNode(src, ["core"], range);
  const head = valueAt(src, ["version"]) === undefined ? `version: 1.0.0\ncore: ${range}` : `core: ${range}`;
  return insertAfter(src, ["protocol"], head);
}

/** A manifest's source rewritten by every transform, then its `core:` range. */
export function migrate(src: string, range?: string): { src: string; applied: string[] } {
  const applied: string[] = [];
  let out = src;
  for (const t of TRANSFORMS) {
    const next = t.run(out);
    if (next !== out) applied.push(t.id);
    out = next;
  }
  return { src: range === undefined ? out : setCore(out, range), applied };
}
