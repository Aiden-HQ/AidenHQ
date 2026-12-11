import type { Manifest } from "@aidenhq/core-sdk";
import { CORE_SETTINGS, CORE_WRITE_TOOLS } from "./core-settings.ts";
import { SECRET_LOOKING, SETTING_KEY, SettingDecl, type SecretShape, type Tier } from "./decide.ts";

/**
 * What settings needs to know about one loaded module. Phase 3a's `Registry` fills it from each validated manifest; until
 * then tests build it directly. `writeTools` are the module's write and destructive tools as `<connection>.<tool>`;
 * `safeguard` is true when the module declares a write check or the fleet's settler: the roles `review_gate`, `publish_facts` and `fleet_ops`.
 */
const SAFEGUARD_ROLES: readonly string[] = ["review_gate", "publish_facts", "fleet_ops"];

/** The facts every manifest gives alone: what a loaded module and a bundled one (the settings seed) share. */
export function manifestFacts(m: Manifest): Pick<ModuleFacts, "requires" | "settings" | "writeTools" | "safeguard"> {
  return {
    requires: m.requires ?? [],
    settings: m.settings ?? {},
    writeTools: Object.entries(m.connections ?? {}).flatMap(([c, d]) => [...d.tools.write, ...(d.tools.destructive ?? [])].map((t) => `${c}.${t}`)),
    safeguard: m.provides?.some((r) => SAFEGUARD_ROLES.includes(r)) === true,
  };
}

export type ModuleFacts = {
  name: string;
  tier: Tier;
  requires: string[];
  settings: Record<string, unknown>;
  writeTools: string[];
  safeguard: boolean;
  // Runs a foreign-runtime service, so turning it on or off is pushed to the updater.
  foreign: boolean;
  // The module's own settings its local or third-party services read (`${settings.<key>}` in their env), so saving one is
  // pushed to the updater too.
  serviceSettings?: string[];
  // An official adapter's environment from the module's settings (`adapter_env`): saving one is pushed to the updater, which puts the value in the adapter's container.
  adapterEnv?: Record<string, string>;
  // Declares `hook:validate`, the module's own check of its settings and secrets.
  validates: boolean;
  secrets: Record<string, { shape?: SecretShape }>;
};

export type Declared = { module: string; decl: SettingDecl };
export type Catalog = { decl(key: string): Declared | undefined; all(): [string, Declared][] };
type CatalogError = { module: string; why: string };

/**
 * Every declared setting: the core's, then each module's. A bad declaration, a secret-looking key, a writer tool its
 * module does not declare, or a key another module already declares is a load error naming the module (and the other
 * owner); that module's settings stay out, and the others load.
 */
export function catalogOf(modules: ModuleFacts[]): { catalog: Catalog; errors: CatalogError[] } {
  const keys = new Map<string, Declared>(Object.entries(CORE_SETTINGS).map(([k, decl]) => [k, { module: "core", decl }]));
  const errors: CatalogError[] = [];
  for (const m of modules) {
    const mine = new Map<string, Declared>();
    const problems: string[] = [];
    for (const [key, raw] of Object.entries(m.settings)) {
      const parsed = SettingDecl.safeParse(raw);
      if (!SETTING_KEY.test(key)) problems.push(`${key} isn't a setting key (lowercase letters, digits and _)`);
      else if (SECRET_LOOKING.test(key)) problems.push(`${key} looks like a secret: declare it under secrets, never settings`);
      else if (!parsed.success) problems.push(`${key}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "declaration"} ${i.message}`).join("; ")}`);
      else {
        const missing = (parsed.data.writers ?? []).filter((w) => w !== "owner" && !m.writeTools.includes(w));
        const taken = keys.get(key);
        if (parsed.data.apply === "host") problems.push(`${key} declares apply: host, which only the core's own host settings use`);
        else if (missing.length) problems.push(`${key} names writer tool ${missing.join(", ")}, which ${m.name} does not declare as a write tool`);
        else if (taken) problems.push(`${key} is declared by both ${taken.module} and ${m.name}`);
        else mine.set(key, { module: m.name, decl: parsed.data });
      }
    }
    if (problems.length) errors.push({ module: m.name, why: problems.join("; ") });
    else for (const [k, d] of mine) keys.set(k, d);
  }
  return { catalog: { decl: (key) => keys.get(key), all: () => [...keys] }, errors };
}

