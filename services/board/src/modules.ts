// The Modules tab and a module's page: the compiled catalog (config/modules.json, scripts/modules.ts) with how each module is on.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SettingDef } from "./settings.js";
type ModuleState = "core" | "on" | "dependency" | "off";

interface CatalogEntry {
  name: string;
  /** The display name (module.yaml `title`); absent for a module without one. */
  title?: string;
  description: string;
  enabled: boolean;
  /** Listed in instance.yaml `modules` (an enabled module that isn't chosen is there as a dependency). */
  chosen?: boolean;
  requires: string[];
  agents: string[];
  routines?: string[];
  connections?: string[];
  apps?: string[];
  settings?: Record<string, SettingDef>;
  revision?: string;
  source?: { url: string; path: string };
  setup?: string;
  /** The sha instance.yaml pins this module at (`modules: [{ name, sha }]`), when it does. */
  pinned?: string | null;
  builds?: string[];
  /** What it may write (kind and tier) and the secrets it needs, where the compile records them. */
  writes?: Record<string, { floor: number; panel?: boolean }>;
  secrets?: string[];
  /** Its handbook sections (id and file) and the start of its README. */
  prompts?: { id: string; file: string }[];
  readme?: string;
  /** Where it comes from and its computed tier (: official, verified, community, unlisted or local). */
  marketplace?: string;
  tier?: string;
  /** A third-party listing the instance doesn't install (compile's browse): shown as Available, turned on by its `id`. */
  browse?: boolean;
  /** A channel module (`providers.channel`): a Message channel; `transport` (it has somewhere to send) and `silent` (never rings the owner). */
  channel?: { transport?: boolean; silent?: boolean };
}

/** How a module change names a catalog module (D1): `name`, or `name@marketplace` for a third-party one. */
export const moduleId = (m: { name: string; marketplace?: string }) => (m.marketplace && m.marketplace !== "aidenhq" && m.marketplace !== "local" ? `${m.name}@${m.marketplace}` : m.name);

/**
 * `rebuilt`: rebuilt.json beside the generations mirror (kernel/src/local-images.ts): when each marketplace module's services
 * were last built again here from the source its owner saved (a builder update, a new host).
 */
export function moduleStates(catalogJson: string, rebuilt: Record<string, { at?: string; commit?: string }> = readRebuilt()) {
  const catalog = JSON.parse(catalogJson) as CatalogEntry[];
  return catalog.map((m) => ({
    name: m.name,
    id: moduleId(m),
    title: m.title ?? m.name,
    browse: Boolean(m.browse),
    description: m.description,
    agents: m.agents,
    requires: m.requires,
    /** The enabled modules that need this one (why a dependency is on). */
    neededBy: catalog.filter((o) => o.enabled && o.requires.includes(m.name)).map((o) => o.name),
    marketplace: m.marketplace ?? "aidenhq",
    tier: m.tier ?? "official",
    state: (m.name === "kernel" ? "core" : !m.enabled ? "off" : m.chosen ? "on" : "dependency") as ModuleState,
    connections: m.connections ?? [],
    routines: m.routines ?? [],
    apps: m.apps ?? [],
    settings: m.settings ?? {},
    revision: m.revision?.slice(0, 7) ?? null,
    pinned: m.pinned ? m.pinned.slice(0, 7) : null,
    /** Its services that build from its source: updated from the Library; `rebuilt`, when this host last built them again. */
    builds: m.enabled && m.builds?.length ? m.builds : [],
    // Only for the source it runs now: a notice from before an update or a rollback is another source's.
    rebuilt: (m.enabled && m.pinned && rebuilt[m.name]?.commit?.startsWith(m.pinned) && rebuilt[m.name]?.at) || null,
    source: m.source ?? null,
    setup: m.setup ?? null,
    ...(m.channel ? { channel: m.channel } : {}),
  }));
}

export type ModuleRow = ReturnType<typeof moduleStates>[number];

/** What a module may do, as far as the catalog says: its connections, the write kinds it declares and its secrets. */
export function moduleAuthority(catalogJson: string, row: { name: string; browse: boolean }) {
  // A browse listing declares nothing yet (it is read for browsing only); never the same-named installed module's.
  const m = row.browse ? undefined : (JSON.parse(catalogJson) as CatalogEntry[]).find((e) => e.name === row.name && !e.browse);
  return {
    connections: m?.connections ?? [],
    writes: Object.entries(m?.writes ?? {}).map(([kind, w]) => ({ kind, tier: w.floor, ...(w.panel ? { panel: true } : {}) })),
    secrets: m?.secrets ?? [],
    prompts: m?.prompts ?? [],
    readme: m?.readme ?? null,
  };
}

/** rebuilt.json (kernel/src/local-images.ts) in the board's read-only state folder; empty when there is none. */
function readRebuilt(file = join(dirname(process.env.AIDENHQ_GENERATIONS_FILE ?? "/generations/generations.jsonl"), "rebuilt.json")): Record<string, { at?: string; commit?: string }> {
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, { at?: string; commit?: string }>; } catch { return {}; }
}
