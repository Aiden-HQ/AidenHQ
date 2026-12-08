import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

// The tools the modules declare, with their real descriptions and input schemas, as the replayed agent should see them:
// each worker's `tools` hook (`<connection>` → `<tool>` → description, input_schema). A module with no such hook adds none.

export type ModuleTool = { description: string; schema: Record<string, unknown> };
const Declared = z.record(z.string(), z.record(z.string(), z.object({ description: z.string().default(""), input_schema: z.record(z.string(), z.unknown()).optional() })));

/** Every declared tool by `<connection>.<tool>`. A module whose worker fails to load is skipped: its tools fall back to inferred schemas. */
export async function moduleTools(modulesDir: string): Promise<Map<string, ModuleTool>> {
  const out = new Map<string, ModuleTool>();
  for (const m of readdirSync(modulesDir)) {
    const manifest = join(modulesDir, m, "manifest.yaml");
    // The worker's entry as the manifest names it (`worker:` → `entry:`), `src/worker.ts` when it names none.
    const entry = (existsSync(manifest) ? /^worker:\s*\n\s+entry:\s*(\S+)/m.exec(readFileSync(manifest, "utf8"))?.[1] : undefined) ?? "src/worker.ts";
    const file = join(modulesDir, m, entry);
    if (!existsSync(file)) continue;
    try {
      const hook = z.object({ default: z.object({ hooks: z.object({ tools: z.function().optional() }).optional() }) }).parse(await import(file)).default.hooks?.tools;
      if (!hook) continue;
      const declared = Declared.parse(await Reflect.apply(hook, undefined, [{}, {}]));
      for (const [connection, tools] of Object.entries(declared)) for (const [tool, d] of Object.entries(tools)) if (d.input_schema) out.set(`${connection}.${tool}`, { description: d.description, schema: d.input_schema });
    } catch {
      continue;
    }
  }
  return out;
}

const AgentConnections = z.looseObject({ agents: z.record(z.string(), z.looseObject({ connections: z.record(z.string(), z.unknown()).optional() })).optional() });
const Grant = z.union([z.enum(["read", "write"]), z.array(z.string())]);
type Grant = z.infer<typeof Grant>;

/** The connections an agent's module grants it (`<connection>[?]: read | write | [tools]`), or undefined when no module defines the agent. */
export function agentGrants(modulesDir: string, agent: string): Map<string, Grant> | undefined {
  for (const m of readdirSync(modulesDir)) {
    const manifest = join(modulesDir, m, "manifest.yaml");
    if (!existsSync(manifest)) continue;
    const connections = AgentConnections.safeParse(parse(readFileSync(manifest, "utf8"))).data?.agents?.[agent]?.connections;
    if (!connections) continue;
    return new Map(Object.entries(connections).flatMap(([name, g]) => {
      const grant = Grant.safeParse(g);
      return grant.success ? [[name.replace(/\?$/, ""), grant.data] as const] : [];
    }));
  }
  return undefined;
}

const ToolLists = z.looseObject({ read: z.array(z.string()).default([]), write: z.array(z.string()).default([]), destructive: z.array(z.string()).default([]), named: z.array(z.string()).default([]) });
const AgentDecl = z.looseObject({ skills: z.array(z.string()).optional(), connections: z.record(z.string(), z.unknown()).optional(), reports_to: z.string().optional() });
const ModuleManifest = z.looseObject({
  name: z.string().optional(),
  provides: z.array(z.string()).optional(),
  agents: z.record(z.string(), AgentDecl).optional(),
  agent_skills: z.record(z.string(), z.array(z.string())).optional(),
  connections: z.record(z.string(), z.looseObject({ tools: ToolLists.optional() })).optional(),
  default_grants: z.array(z.looseObject({ tools: z.array(z.string()), when: z.record(z.string(), z.unknown()).optional() })).optional(),
  routines: z.record(z.string(), z.looseObject({ title: z.string(), agent: z.string().optional(), description: z.string().default("") })).optional(),
  prompts: z.array(z.looseObject({ id: z.string(), file: z.string().optional(), text: z.string().optional(), order: z.string().optional(), when: z.unknown().optional(), unless: z.unknown().optional() })).optional(),
});
const manifests = (modulesDir: string) =>
  readdirSync(modulesDir).flatMap((m) => {
    const file = join(modulesDir, m, "manifest.yaml");
    if (!existsSync(file)) return [];
    const parsed = ModuleManifest.safeParse(parse(readFileSync(file, "utf8")));
    return parsed.success ? [{ name: parsed.data.name ?? m, dir: join(modulesDir, m), manifest: parsed.data }] : [];
  });

/** The fleet's shape as the modules declare it: whom each agent reports to, and the settler (`provides: [fleet_ops]`'s agent). */
export function fleetShape(modulesDir: string): { reportsTo: Map<string, string>; settler?: string } {
  const reportsTo = new Map<string, string>();
  let settler: string | undefined;
  for (const m of manifests(modulesDir)) {
    const keys = Object.keys(m.manifest.agents ?? {});
    for (const k of keys) {
      const to = m.manifest.agents?.[k]?.reports_to;
      if (to) reportsTo.set(k, to);
    }
    if (m.manifest.provides?.includes("fleet_ops") && keys.length === 1) settler = keys[0];
  }
  return { reportsTo, ...(settler ? { settler } : {}) };
}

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

/** An agent's check-in routine as its module declares it (`<key>-check-in` under `routines:`): what the core files at each run. */
export type CheckIn = { routine: string; title: string; description: string };
export function checkIns(modulesDir: string): Map<string, CheckIn> {
  const out = new Map<string, CheckIn>();
  for (const m of manifests(modulesDir)) {
    for (const [routine, r] of Object.entries(m.manifest.routines ?? {})) {
      const key = /^(.+)-check-in$/.exec(routine)?.[1];
      if (key && r.agent === key && m.manifest.agents?.[key]) out.set(key, { routine, title: r.title, description: r.description });
    }
  }
  return out;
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

/**
 * The tools (`<connection>.<tool>`) the modules' `default_grants` give an agent with these fields (every loop agent's
 * `profile` is `crew`): the loader grants them beside the agent's own module's. A grant with any other selector is left out.
 */
export function defaultGrants(modulesDir: string, fields: Record<string, unknown>): string[] {
  return manifests(modulesDir).flatMap((m) =>
    (m.manifest.default_grants ?? []).flatMap((g) => {
      // Only a grant selected by the agent's fields alone: one that also names a setting's list (`listed`), an `unless`, or
      // any other selector depends on what the replay can't establish, so it is left out.
      const when = g.when ?? {};
      const other = Object.keys(g).some((k) => !["id", "tools", "when"].includes(k)) || Object.keys(when).some((k) => k !== "fields");
      const want = z.record(z.string(), z.unknown()).catch({}).parse(when["fields"] ?? {});
      return !other && Object.entries(want).every(([k, v]) => fields[k] === v) ? g.tools : [];
    }),
  );
}

/** Each connection's tools as its module's manifest tags them (read, write, destructive; named ones come only by name). */
type TaggedTool = { tool: string; access: "read" | "write" | "destructive"; named: boolean };
export function connectionTools(modulesDir: string): Map<string, TaggedTool[]> {
  const out = new Map<string, TaggedTool[]>();
  for (const m of manifests(modulesDir))
    for (const [name, c] of Object.entries(m.manifest.connections ?? {})) {
      if (!c.tools) continue;
      const named = new Set(c.tools.named);
      const row = (access: TaggedTool["access"]) => (tool: string) => ({ tool, access, named: named.has(tool) });
      out.set(name, [...c.tools.read.map(row("read")), ...c.tools.write.map(row("write")), ...c.tools.destructive.map(row("destructive"))]);
    }
  return out;
}

/** The loaded modules' names, for prompts' `modules` selector. */
export const moduleNames = (modulesDir: string) => manifests(modulesDir).map((m) => m.name);
