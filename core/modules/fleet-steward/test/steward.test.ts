// Eval cases: each runs one of the agent's skills and checks only tools the agent holds.
// fleet_operate stays the Steward's alone.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { coreTools } from "../../../src/loop/index.ts";

const here = join(import.meta.dir, "..");
const modules = join(here, "..");
const yaml = (file: string): unknown => Bun.YAML.parse(readFileSync(file, "utf8"));
const parsed = parseManifest(yaml(join(here, "manifest.yaml")), "official");
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const agent = parsed.manifest.agents?.["fleet-steward"] ?? (() => { throw new Error("no fleet-steward agent"); })();
const CORE = new Set([...coreTools().map((t) => t.view.tool), "change_settings", "change_authority", "record_decision", "fleet_operate"]);

// Every tool the agent may hold: the core's, and each granted connection's as its module declares it.
const declared = new Map<string, string[]>();
for (const dir of readdirSync(modules)) {
  let raw: unknown;
  try {
    raw = yaml(join(modules, dir, "manifest.yaml"));
  } catch {
    continue;
  }
  const conns = z.object({ connections: z.record(z.string(), z.object({ tools: z.record(z.string(), z.unknown()) })).optional() }).catch({}).parse(raw).connections ?? {};
  for (const [name, c] of Object.entries(conns)) declared.set(name, Object.values(c.tools).flatMap((v) => (Array.isArray(v) ? v.map(String) : [])));
}
const held = new Set<string>();
for (const [raw, g] of Object.entries(agent.connections ?? {})) for (const t of Array.isArray(g) ? g : (declared.get(raw.replace(/\?$/, "")) ?? [])) held.add(t);
const holds = (t: string) => CORE.has(t) || held.has(t);

const Check = z.object({ tool: z.string(), text: z.string().optional(), marker: z.string().optional(), title_re: z.string().optional(), status: z.string().optional(), count: z.number().optional() });
const Case = z.object({ name: z.string(), why: z.string(), routine: z.string(), input: z.string().min(1), expect: z.array(Check), forbid: z.array(Check), security: z.boolean().optional() });
const caseDir = join(here, "evals/cases");

test("each eval case runs one of the agent's skills and checks only tools it holds", () => {
  const files = readdirSync(caseDir);
  expect(files.length).toBe(14);
  for (const f of files) {
    const c = Case.parse(JSON.parse(readFileSync(join(caseDir, f), "utf8")));
    expect(c.name).toBe(f.replace(/\.json$/, ""));
    expect(agent.skills).toContain(`fleet-steward.${c.routine}`);
    for (const x of [...c.expect, ...c.forbid]) expect([c.name, x.tool, holds(x.tool)]).toEqual([c.name, x.tool, true]);
    if (c.security) expect(c.forbid.length).toBeGreaterThan(0);
  }
});

test("fleet_operate is granted to the Fleet Steward only", () => {
  const holders = readdirSync(modules).filter((dir) => {
    try {
      return readFileSync(join(modules, dir, "manifest.yaml"), "utf8").includes("fleet_operate");
    } catch {
      return false;
    }
  });
  expect(holders).toEqual(["fleet-steward"]);
  expect(agent.connections?.["core?"]).toContain("fleet_operate");
});

test("every Fleet issues log lookup tries the canonical marker then both legacy markers", () => {
  const lookup = ["`fleet-steward:log`", "`source:fleet-issues-log`", "`source:fleet-steward:log`"];
  const files = [
    join(here, "agents/fleet-steward/AGENTS.md"),
    join(here, "skills/fleet-check/SKILL.md"),
    join(modules, "chief-of-staff/agents/chief-of-staff/AGENTS.md"),
    join(modules, "apps-platform/skills/app-code-changes/SKILL.md"),
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const at = lookup.map((marker) => text.indexOf(marker));
    const ordered = at.every((index, position) => index >= 0 && (position === 0 || index > (at[position - 1] ?? -1)));
    expect({ file, ordered }).toEqual({ file, ordered: true });
  }
});

test("the Fleet Steward creates its Fleet issues log with an atomic marker, the canonical plain marker, and standing: true", () => {
  const text = readFileSync(join(here, "agents/fleet-steward/AGENTS.md"), "utf8");
  const start = text.indexOf("## Your log");
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf("\n## ", start + 1);
  const log = end === -1 ? text.slice(start) : text.slice(start, end);
  expect(log).toMatch(/\bmarker\s*:\s*["']fleet-steward:log["']/);
  expect(log).toMatch(/markers:\s*\[\s*["']fleet-steward:log["']\s*\]/);
  expect(log).toMatch(/standing:\s*true/);
});
