import { indentBlock, keyLines, nodeAt, removeKey, replaceEntry, type Transform, valueAt } from "./edit.ts";

// Module API 3: a recipe is the `recipe:` block (its presence makes one), holding the keys `kind: recipe` had at the top level.
const KEYS = ["needs", "uses", "web_search", "group", "sample"];
export const recipeBlock: Transform = {
  id: "recipe-block",
  does: "kind: recipe and its top-level needs, uses, web_search, group and sample become one recipe: block",
  run(src) {
    if (valueAt(src, ["kind"]) !== "recipe") return src;
    const present = KEYS.filter((k) => nodeAt(src, [k]) !== undefined);
    const texts = present.map((k) => keyLines(src, [k]) ?? "");
    let out = src;
    for (const k of present) out = removeKey(out, [k]);
    const body = texts.map((t) => indentBlock(t.endsWith("\n") ? t : `${t}\n`, 2)).join("");
    return replaceEntry(out, ["kind"], body ? `recipe:\n${body}` : "recipe: {}\n");
  },
};
