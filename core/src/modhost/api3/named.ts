import { removeItems, type Transform, valueAt } from "./edit.ts";

// M35: a `tools.named` tool is a read tool, so it is listed once, under `named`.
export const namedImpliesRead: Transform = {
  id: "named-implies-read",
  does: "drop each tools.named tool from tools.read: named implies read",
  run(src) {
    let out = src;
    const connections = valueAt(out, ["connections"]);
    for (const c of Object.keys(connections && typeof connections === "object" ? connections : {})) {
      const named = valueAt(out, ["connections", c, "tools", "named"]);
      if (!Array.isArray(named) || !named.length) continue;
      out = removeItems(out, ["connections", c, "tools", "read"], (t) => named.includes(t));
    }
    return out;
  },
};
