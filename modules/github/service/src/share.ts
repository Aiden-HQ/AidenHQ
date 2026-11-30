// A shared module's pure pieces (docs/design/sharing.md): the digest the owner's preview binds his save to (computed the same as kernel/src/module-share.ts) and the destination's marketplace.json listing the module from its folder.
import { createHash } from "node:crypto";

export const digestOf = (source: string, files: Record<string, string>) =>
  createHash("sha256").update(JSON.stringify({ source, files: Object.keys(files).sort().map((p) => [p, files[p]]) })).digest("hex");

/** marketplace.json with `module` listed from `./<module>`: added when absent, kept when present. Undefined text: a new file. Throws when the file isn't a marketplace or lists the module from another source (someone else's entry is never overwritten). */
export function upsertMarketplace(text: string | undefined, module: string): string {
  const doc = text === undefined ? { plugins: [] } : JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray(doc.plugins)) throw new Error("marketplace.json has no plugins list");
  const own = `./${module}`;
  const entry = doc.plugins.find((p: { name?: unknown }) => p?.name === module);
  if (entry && String(entry.source).replace(/\/+$/, "") !== own) throw new Error(`marketplace.json lists ${module} from another source`);
  if (entry) return text!;
  doc.plugins.push({ name: module, source: own });
  return `${JSON.stringify(doc, null, 2)}\n`;
}
