import { coreCovers, MODULE_API } from "@aidenhq/core-sdk";
import { insertAfter, nodeAt, replaceNode, type Transform, valueAt } from "./edit.ts";
import { authKind } from "./auth.ts";
import { callsTools } from "./calls.ts";
import { deadKeys } from "./dead-keys.ts";
import { namedImpliesRead } from "./named.ts";
import { recipeBlock } from "./recipe.ts";

const TRANSFORMS: Transform[] = [namedImpliesRead, deadKeys, authKind, callsTools, recipeBlock];

/** `core:` set to `range` (written after `protocol:` with `version: 1.0.0` when the manifest names neither). */
export function setCore(src: string, range: string): string {
  if (valueAt(src, ["core"]) === range) return src;
  if (nodeAt(src, ["core"])) return replaceNode(src, ["core"], range);
  if (nodeAt(src, ["version"])) return insertAfter(src, ["version"], `core: ${range}`);
  return insertAfter(src, ["protocol"], `version: 1.0.0\ncore: ${range}`);
}

/** A manifest's source moved to the current module API when its `core:` range misses it (unchanged when it covers it, or can't be read). */
export function currentManifest(src: string): string {
  try {
    const core = valueAt(src, ["core"]);
    if (typeof core === "string" && coreCovers(core)) return src;
    return migrate(src, `^${MODULE_API.split(".")[0]}.0.0`).src;
  } catch {
    // ignore: a layout the text edits don't handle stays as written; the loader reads it through its translation.
    return src;
  }
}

/** A manifest's source rewritten by every transform, then its `core:` range. */
export function migrate(src: string, range: string): { src: string; applied: string[] } {
  const applied: string[] = [];
  let out = src;
  for (const t of TRANSFORMS) {
    const next = t.run(out);
    if (next !== out) applied.push(t.id);
    out = next;
  }
  return { src: setCore(out, range), applied };
}
