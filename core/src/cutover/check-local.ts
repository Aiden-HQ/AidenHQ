import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, type Manifest } from "@aidenhq/core-sdk";

// Checks an instance's local modules (`<instance>/modules/<name>/manifest.yaml`) against the product's official ones
// (`core/modules/`), as product CI checks the synthetic look-alikes in core/test/fixtures/modules/local: each manifest
// loads as a local module; every agent's skills exist; every app's owner and api callers are agents some module
// declares; every source an app reads is one some module declares. No instance content enters the product: the
// instance's files are read in place. The cutover runs it on its ported copy (local-modules.ts); the CLI is
// core/scripts/check-local-modules.ts <instance dir>.

type Loaded = { name: string; dir: string; manifest: Manifest };

function load(dir: string, tier: "official" | "local", problems: string[]): Loaded[] {
  if (!existsSync(dir)) return [];
  const out: Loaded[] = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "manifest.yaml");
    if (!existsSync(file)) {
      if (tier === "local" && existsSync(join(dir, name, "module.yaml"))) problems.push(`${name}: has a legacy module.yaml and no manifest.yaml: port it (the cutover does, or core/scripts/port-module.ts)`);
      continue;
    }
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(readFileSync(file, "utf8"));
    } catch (e) {
      problems.push(`${name}: manifest.yaml is not YAML (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    const parsed = parseManifest(raw, tier);
    if (!parsed.ok) {
      for (const e of parsed.errors) problems.push(`${name}: ${e}`);
      continue;
    }
    if (parsed.manifest.name !== name) {
      problems.push(`${name}: its manifest names module ${parsed.manifest.name}: the folder and the name must match`);
      continue;
    }
    out.push({ name, dir: join(dir, name), manifest: parsed.manifest });
  }
  return out;
}

/** Every problem with the local modules in `localDir`, read beside the official modules in `officialDir`; empty when they pass. */
export function checkLocalModules(localDir: string, officialDir: string): { modules: string[]; apps: string[]; problems: string[] } {
  const problems: string[] = [];
  const official = load(officialDir, "official", []);
  const local = load(localDir, "local", problems);
  const all = [...official, ...local];
  const agents = new Set(all.flatMap((m) => Object.keys(m.manifest.agents ?? {})));
  const sources = new Set(all.flatMap((m) => Object.keys(m.manifest.sources ?? {})));
  const skills = new Set(all.flatMap((m) => (existsSync(join(m.dir, "skills")) ? readdirSync(join(m.dir, "skills")).filter((s) => existsSync(join(m.dir, "skills", s, "SKILL.md"))).map((s) => `${m.name}.${s}`) : [])));
  // An app name is claimed by one module only: the loader refuses a second module declaring it.
  const appOwner = new Map<string, string>();
  for (const m of all) {
    for (const a of m.manifest.apps ?? []) {
      const first = appOwner.get(a.name);
      if (first && first !== m.name) problems.push(`${m.name}: app ${a.name} is already module ${first}'s: give it another name`);
      else appOwner.set(a.name, m.name);
    }
  }
  for (const m of local) {
    for (const [key, a] of Object.entries(m.manifest.agents ?? {})) {
      if (!existsSync(join(m.dir, "agents", key, "AGENTS.md"))) problems.push(`${m.name}: agent ${key} has no agents/${key}/AGENTS.md`);
      for (const s of a.skills ?? []) if (!skills.has(s)) problems.push(`${m.name}: agent ${key} lists skill ${s}, which no module has`);
    }
    for (const app of m.manifest.apps ?? []) {
      if (!agents.has(app.owner)) problems.push(`${m.name}: app ${app.name}'s owner ${app.owner} is no module's agent`);
      for (const c of app.api?.callers ?? []) {
        const agent = typeof c === "string" ? c : c.agent;
        if (!agents.has(agent)) problems.push(`${m.name}: app ${app.name}'s api caller ${agent} is no module's agent`);
      }
      for (const s of app.sources ?? []) if (!sources.has(s)) problems.push(`${m.name}: app ${app.name} reads source ${s}, which no module declares`);
    }
  }
  return { modules: local.map((m) => m.name), apps: local.flatMap((m) => (m.manifest.apps ?? []).map((a) => `${m.name}/${a.name}`)), problems };
}
