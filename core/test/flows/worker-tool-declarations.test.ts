import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A worker's tool the manifest lists but its `hook:tools` leaves out reaches the model with no description and an empty
// schema (modhost/tools.ts refreshOne), so no agent knows what it does or what to pass. Every tool of a worker connection
// is declared, with a description and a schema.

const MODULES = join(import.meta.dir, "../../modules");
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

test("every tool a worker connection lists is declared with a description and a schema", async () => {
  const bare: string[] = [];
  let checked = 0;
  for (const mod of readdirSync(MODULES).sort()) {
    const file = join(MODULES, mod, "manifest.yaml");
    if (!existsSync(file)) continue;
    const manifest: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const entry = isObj(manifest) && isObj(manifest.worker) && typeof manifest.worker.entry === "string" ? manifest.worker.entry : undefined;
    if (!isObj(manifest) || !entry) continue;
    const worker: unknown = (await import(join(MODULES, mod, entry))).default;
    const hook = isObj(worker) && isObj(worker.hooks) && typeof worker.hooks.tools === "function" ? worker.hooks.tools : undefined;
    const declared: unknown = hook ? await hook({}, {}) : {};
    for (const [connection, c] of Object.entries(isObj(manifest.connections) ? manifest.connections : {})) {
      if (!isObj(c) || !isObj(c.transport) || c.transport.kind !== "worker") continue;
      const tools = isObj(c.tools) ? [...names(c.tools.read), ...names(c.tools.write), ...names(c.tools.destructive)] : [];
      const mine = isObj(declared) && isObj(declared[connection]) ? declared[connection] : {};
      for (const tool of tools) {
        checked++;
        const d = isObj(mine) ? mine[tool] : undefined;
        if (!isObj(d) || typeof d.description !== "string" || !d.description || !isObj(d.input_schema)) bare.push(`${mod} ${connection}.${tool}`);
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(bare).toEqual([]);
}, 60_000);
