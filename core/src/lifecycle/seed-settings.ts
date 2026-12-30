// `aidenhq settings seed`: a hosted install's first settings, given by its platform (the chart's values), saved once with the
// install's authority. Each is saved on its own against revision 0, so a setting anyone has saved since (the owner's later edit)
// is kept, never overwritten. With `login: oidc` it also makes the owner (`owner_email`). The official modules' declarations come from the image's own manifests (a module's setting such as
// `primer_platform_domain` is seeded before the kernel ever loads it); a key nobody declares fails loudly.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, type Manifest } from "@aidenhq/core-sdk";
import { WorkspaceId } from "../kinds/index.ts";
import { createSettings, manifestFacts, NO_MODULES, type ModuleFacts } from "../settings/index.ts";
import { openStore } from "../store/index.ts";

/** The release's bundled module directory (the kernel's own default when the topology names none). */
export const modulesDir = (env: Record<string, string | undefined>): string => env.AIDENHQ_MODULES_DIR ?? new URL("../../modules/", import.meta.url).pathname;

/** Every bundled module's manifest, by name; one that does not parse is named in `refused`. */
export function bundledManifests(dir: string): { manifests: Map<string, Manifest>; refused: string[] } {
  const manifests = new Map<string, Manifest>();
  const refused: string[] = [];
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const file = join(dir, name, "manifest.yaml");
    if (!existsSync(file)) continue;
    const p = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
    if (p.ok) manifests.set(p.manifest.name, p.manifest);
    else refused.push(`${name}: ${p.errors.join("; ")}`);
  }
  return { manifests, refused };
}

type Env = Record<string, string | undefined>;

/** Each bundled official module's declared settings, as the settings catalog reads a loaded one's. */
function officialFacts(env: Env): ModuleFacts[] {
  return [...bundledManifests(modulesDir(env)).manifests.values()].map((m) => ({
    name: m.name,
    tier: "official",
    ...manifestFacts(m),
    foreign: false,
    validates: false,
    secrets: {},
  }));
}

/** Returns each key and whether it was `saved` now or `kept` (saved before). */
export async function seedSettings(env: Env, values: Record<string, unknown>): Promise<Record<string, "saved" | "kept">> {
  const store = openStore(env.DATABASE_URL ?? "", { role: "owner" });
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
    // An OIDC install has no first run to make its owner: the person the platform names is it, bound to the provider's subject at their
    // first sign-in.
    await store.pool.query(
      `insert into core.users (workspace_id, email, name, role)
       select e.workspace_id, lower(e.value #>> '{}'), split_part(e.value #>> '{}', '@', 1), 'owner' from core.settings e
       join core.settings l on l.workspace_id = e.workspace_id and l.key = 'login' and l.value #>> '{}' = 'oidc'
       where e.workspace_id = $1 and e.key = 'owner_email' and e.value #>> '{}' <> ''
         and not exists (select 1 from core.users u where u.workspace_id = e.workspace_id and u.role = 'owner')`,
      [ws],
    );
    return out;
  } finally {
    await store.close();
  }
}
