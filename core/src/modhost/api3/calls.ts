import { isMap } from "yaml";
import { columnOf, entrySpan, indentBlock, nodeAt, replaceNode, textOf, type Transform, valueAt } from "./edit.ts";

// Module API 3: `calls` is `{ as, paused_by, migrate_from, tools: { <connection>: [tool, ...] } }`; its connection lists move under `tools`.
const ONE = new Set(["as", "paused_by", "migrate_from"]);
export const callsTools: Transform = {
  id: "calls-tools",
  does: "move calls' connection lists under calls.tools",
  run(src) {
    const calls = valueAt(src, ["calls"]);
    if (!calls || typeof calls !== "object" || Array.isArray(calls)) return src;
    const keys = Object.keys(calls);
    // A `tools:` holding a list is an old-form connection named tools; a map is the new form's.
    const isNewTools = (k: string) => k === "tools" && !Array.isArray(valueAt(src, ["calls", k]));
    const lists = keys.filter((k) => !ONE.has(k) && !isNewTools(k));
    if (!lists.length) return src;
    if (keys.some(isNewTools)) throw new Error("calls has both a tools map and connection lists beside it: move them under tools by hand");
    const node = nodeAt(src, ["calls"]);
    if (isMap(node) && node.flow) {
      const one = keys.filter((k) => ONE.has(k)).map((k) => `${k}: ${textOf(src, ["calls", k])}`);
      const tools = lists.map((k) => `${k}: ${textOf(src, ["calls", k])}`);
      return replaceNode(src, ["calls"], `{ ${[...one, `tools: { ${tools.join(", ")} }`].join(", ")} }`);
    }
    // Each entry's lines (comments above it, blank lines after it), moved whole: the scalars first, then the lists under `tools:`.
    const spans = keys.map((k) => entrySpan(src, ["calls", k]));
    const from = spans[0]?.[0] ?? 0;
    const to = spans.at(-1)?.[1] ?? 0;
    const part = (i: number) => src.slice(spans[i]?.[0] ?? 0, i + 1 < spans.length ? (spans[i + 1]?.[0] ?? 0) : to);
    const col = columnOf(src, ["calls", keys[0] ?? ""]);
    const one = keys.flatMap((k, i) => (ONE.has(k) ? [part(i)] : []));
    const tools = keys.flatMap((k, i) => (ONE.has(k) ? [] : [indentBlock(part(i), 2)]));
    return src.slice(0, from) + one.join("") + `${" ".repeat(col)}tools:\n` + tools.join("") + src.slice(to);
  },
};
