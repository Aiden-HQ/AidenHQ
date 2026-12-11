import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// The modules as they ship, as the replayed agent runs: its handbook and skills, and every module's prompts.

const AgentDecl = z.looseObject({ skills: z.array(z.string()).optional() });
const ModuleManifest = z.looseObject({
  name: z.string().optional(),
  agents: z.record(z.string(), AgentDecl).optional(),
  agent_skills: z.record(z.string(), z.array(z.string())).optional(),
  prompts: z.array(z.looseObject({ id: z.string(), file: z.string().optional(), text: z.string().optional(), order: z.string().optional(), when: z.unknown().optional(), unless: z.unknown().optional() })).optional(),
});
const manifests = (modulesDir: string) =>
  readdirSync(modulesDir).flatMap((m) => {
    const file = join(modulesDir, m, "manifest.yaml");
    if (!existsSync(file)) return [];
    const parsed = ModuleManifest.safeParse(Bun.YAML.parse(readFileSync(file, "utf8")));
    return parsed.success ? [{ name: parsed.data.name ?? m, dir: join(modulesDir, m), manifest: parsed.data }] : [];
  });

/** An agent as its module ships it: the module's handbook (`agents/<key>/AGENTS.md`) and the instance's rules for it, and its skills (its own list, then those other modules add to it by key). */
export type ShippedAgent = { module: string; handbook: string; skills: string[] };
export function shippedAgent(modulesDir: string, key: string, instanceDir?: string): ShippedAgent | undefined {
  const all = manifests(modulesDir);
  const own = all.find((m) => m.manifest.agents?.[key]);
  const decl = own?.manifest.agents?.[key];
  if (!own || !decl) return undefined;
  const file = join(own.dir, "agents", key, "AGENTS.md");
  const rulesFile = instanceDir ? join(instanceDir, "agents", `${key}.md`) : undefined;
  const rules = rulesFile && existsSync(rulesFile) ? readFileSync(rulesFile, "utf8").trim() : "";
  const handbook = [existsSync(file) ? readFileSync(file, "utf8").trim() : "", rules].filter(Boolean).join("\n\n");
  const skills = [...new Set([...(decl.skills ?? []), ...all.flatMap((m) => m.manifest.agent_skills?.[key] ?? [])])];
  return { module: own.name, handbook, skills };
}

/** Every module's prompts, as the module host loads them into `core.module_prompts`. */
export function shippedPrompts(modulesDir: string): { module: string; id: string; text: string; applies: Record<string, unknown>; first: boolean }[] {
  return manifests(modulesDir).flatMap((m) =>
    (m.manifest.prompts ?? []).flatMap((p) => {
      const text = p.text ?? (p.file && existsSync(join(m.dir, p.file)) ? readFileSync(join(m.dir, p.file), "utf8").trim() : undefined);
      return text ? [{ module: m.name, id: p.id, text, applies: { ...(p.when ? { when: p.when } : {}), ...(p.unless ? { unless: p.unless } : {}) }, first: p.order === "first" }] : [];
    }),
  );
}

/** The loaded modules' names, for prompts' `modules` selector. */
export const moduleNames = (modulesDir: string) => manifests(modulesDir).map((m) => m.name);
