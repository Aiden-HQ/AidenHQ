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
export type Grant = z.infer<typeof Grant>;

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

/**
 * The tools a replay offers: those the agent was seen to call that its module still grants it, plus the declared ones it
 * grants that the store never saw. A tool its module no longer grants (a retired connection) is not offered, as in the core.
 */
export function offeredTools(seen: ReadonlyMap<string, unknown[]>, grants: ReadonlyMap<string, Grant> | undefined, declared: ReadonlyMap<string, ModuleTool>, writes: (tool: string) => boolean): Map<string, unknown[]> {
  if (!grants) return new Map(seen);
  const granted = (name: string) => {
    const dot = name.indexOf(".");
    const g = grants.get(name.slice(0, dot));
    const tool = name.slice(dot + 1);
    return g === "write" || (g === "read" && !writes(tool)) || (Array.isArray(g) && g.includes(tool));
  };
  const out = new Map([...seen].filter(([name]) => name.slice(0, name.indexOf(".")) !== "core" && granted(name)));
  for (const name of declared.keys()) if (!out.has(name) && granted(name)) out.set(name, []);
  return out;
}
