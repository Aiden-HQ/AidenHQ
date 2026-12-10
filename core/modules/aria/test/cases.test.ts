// Aria's eval cases (evals/cases): each is one owner correction as a replayable ask, tied to one of her skills and checking
// only tools she holds.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { coreTools } from "../../../src/loop/index.ts";

const here = join(import.meta.dir, "..");
const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(here, "manifest.yaml"), "utf8")), "official");
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const agent = parsed.manifest.agents?.aria ?? (() => { throw new Error("no aria agent"); })();
const granted = (agent.connections?.google_workspace ?? []) as string[];
const CORE = new Set(coreTools().map((t) => t.view.tool));
const Check = z.object({ tool: z.string(), text: z.string().optional(), marker: z.string().optional(), title_re: z.string().optional(), status: z.string().optional(), count: z.number().optional() });
const Case = z.object({ name: z.string(), why: z.string(), routine: z.string(), input: z.string().min(1), expect: z.array(Check), forbid: z.array(Check) });
const dir = join(here, "evals/cases");

test("each eval case runs one of Aria's skills and checks only tools she holds", () => {
  const files = readdirSync(dir);
  expect(files.length).toBe(2);
  for (const f of files) {
    const c = Case.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
    expect(c.name).toBe(f.replace(/\.json$/, ""));
    expect(agent.skills).toContain(`aria.${c.routine}`);
    for (const x of [...c.expect, ...c.forbid]) expect([c.name, x.tool, granted.includes(x.tool) || CORE.has(x.tool)]).toEqual([c.name, x.tool, true]);
    expect(c.expect.length + c.forbid.length).toBeGreaterThan(0);
  }
});
