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

/** The core tools an agent's module grants it (`connections: core:` or `core?:`), as its manifest names them: the replay offers it the same. */
export function agentCoreTools(modulesDir: string, agent: string): string[] {
  for (const m of readdirSync(modulesDir)) {
    const manifest = join(modulesDir, m, "manifest.yaml");
    if (!existsSync(manifest)) continue;
    const parsed = AgentConnections.safeParse(parse(readFileSync(manifest, "utf8")));
    const connections = parsed.data?.agents?.[agent]?.connections;
    if (!connections) continue;
    return z.array(z.string()).catch([]).parse(connections["core"] ?? connections["core?"]);
  }
  return [];
}
