// `aidenhq settings seed`: a hosted install's first settings, given by its platform (the chart's values), saved once with the
// install's authority. Each is saved on its own against revision 0, so a setting anyone has saved since (the owner's later edit)
// is kept, never overwritten. The official modules' declarations come from the image's own manifests (a module's setting such as
// `primer_platform_domain` is seeded before the kernel ever loads it); a key nobody declares fails loudly.
import { loadConfig } from "../config/index.ts";
import { bundledManifests, modulesDir } from "../cutover/index.ts";
import { WorkspaceId } from "../kinds/index.ts";
import { createSettings, NO_MODULES, type ModuleFacts } from "../settings/index.ts";
import { openStore } from "../store/index.ts";

type Env = Record<string, string | undefined>;

/** Each bundled official module's declared settings, as the settings catalog reads a loaded one's. */
function officialFacts(env: Env): ModuleFacts[] {
  return [...bundledManifests(modulesDir(env)).manifests.values()].map((m) => ({
    name: m.name,
    tier: "official",
    requires: m.requires ?? [],
    settings: m.settings ?? {},
    writeTools: Object.entries(m.connections ?? {}).flatMap(([c, d]) => [...d.tools.write, ...(d.tools.destructive ?? [])].map((t) => `${c}.${t}`)),
    safeguard: m.provides !== undefined,
    foreign: false,
    validates: false,
    secrets: {},
  }));
}

/** Returns each key and whether it was `saved` now or `kept` (saved before). */
export async function seedSettings(env: Env, values: Record<string, unknown>): Promise<Record<string, "saved" | "kept">> {
  const store = openStore(loadConfig(env), { role: "owner" });
  try {
    const row = (await store.pool.query("select id from core.workspaces order by created_at limit 1")).rows[0];
    if (!row) throw new Error("this install has no workspace yet: run `aidenhq migrate` first");
    const ws = WorkspaceId.parse(row.id);
    const facts = officialFacts(env);
    const settings = createSettings(store, { ...NO_MODULES, modules: () => facts });
    const unknown = Object.keys(values).filter((key) => !settings.catalog(ws).decl(key));
    if (unknown.length) throw new Error(`settings seed: ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not a declared setting`);
    const out: Record<string, "saved" | "kept"> = {};
    for (const [key, value] of Object.entries(values)) {
      const r = await settings.save(ws, { changes: [{ subject: { kind: "setting", key }, value, base: 0 }], by: { kind: "system" }, authority: "owner", via: "updater" });
      if ("revision" in r) out[key] = "saved";
      else if (r.code === "stale_base") out[key] = "kept";
      else throw new Error(`settings seed: ${key}: ${r.why}`);
    }
    return out;
  } finally {
    await store.close();
  }
}
