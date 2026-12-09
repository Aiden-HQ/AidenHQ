import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// A vendor MCP connection exists for agents to use: when an official module ships one that no official agent is granted, nobody
// can use it once the owner connects it (ClickHouse shipped that way: the Engineer's grant was lost in the port).
const modules = new URL("../../modules/", import.meta.url).pathname;
const Manifest = z
  .object({
    connections: z.record(z.string(), z.object({ transport: z.object({ kind: z.string() }).loose().optional() }).loose()).optional(),
    agents: z.record(z.string(), z.object({ connections: z.record(z.string(), z.unknown()).optional() }).loose()).optional(),
  })
  .loose();

test("every vendor MCP connection an official module ships is granted to at least one official agent", () => {
  const mcp = new Set<string>();
  const granted = new Set<string>();
  for (const m of readdirSync(modules)) {
    let text: string;
    try {
      text = readFileSync(join(modules, m, "manifest.yaml"), "utf8");
    } catch {
      continue;
    }
    const man = Manifest.parse(Bun.YAML.parse(text));
    for (const [name, def] of Object.entries(man.connections ?? {})) if (def.transport?.kind === "mcp") mcp.add(name);
    for (const agent of Object.values(man.agents ?? {})) for (const name of Object.keys(agent.connections ?? {})) granted.add(name.replace(/\?$/, ""));
  }
  expect(mcp.size).toBeGreaterThan(5);
  expect([...mcp].filter((c) => !granted.has(c))).toEqual([]);
});
