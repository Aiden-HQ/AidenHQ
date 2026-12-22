// Writes src/logos.json: the icons src/gallery.ts names, cut from the pinned @iconify-json sets (both CC0; each mark stays
// its owner's trademark). Run `bun scripts/logos.ts` after adding a logo to the gallery.
import { SERVICES } from "../src/gallery";

const out: Record<string, { w: number; h: number; body: string }> = {};
for (const id of [...new Set(SERVICES.flatMap((s) => s.logo ?? []))].sort()) {
  const [set = "", name = ""] = id.split(":");
  const { default: all } = await import(`@iconify-json/${set}/icons.json`);
  const icon = all.icons[name];
  if (!icon) throw new Error(`no icon ${id}`);
  out[id] = { w: icon.width ?? all.width ?? 16, h: icon.height ?? all.height ?? 16, body: icon.body };
}
await Bun.write(new URL("../src/logos.json", import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
