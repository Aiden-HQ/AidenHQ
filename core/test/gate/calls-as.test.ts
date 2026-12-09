import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A module's own calls outside an attempt run as its `calls.as` agent, which must be one of the module's own (authorizeAgent
// refuses another module's): every shipped module that names one declares it. The loader holds its grants to the calls.
const MODULES = join(import.meta.dir, "../../modules");

test("every shipped module's calls.as names an agent the module declares", () => {
  const wrong: string[] = [];
  for (const name of readdirSync(MODULES)) {
    const file = join(MODULES, name, "manifest.yaml");
    if (!existsSync(file)) continue;
    const m = Bun.YAML.parse(readFileSync(file, "utf8")) as { calls?: { as?: unknown }; agents?: Record<string, unknown> };
    const as = m.calls?.as;
    if (typeof as === "string" && !m.agents?.[as]) wrong.push(`${name}: calls.as ${as}`);
  }
  expect(wrong).toEqual([]);
});
