import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";

// The owner meets an official agent as "Name · job" or not at all: every teammate has a name and a job, no two share a name, and the plumbing agents behind them declare no block, so Home's team,
// hiring and "@" never list them.
const MODULES = join(import.meta.dirname, "..", "..", "modules");
const agents = readdirSync(MODULES).sort().flatMap((module) => {
  const file = join(MODULES, module, "manifest.yaml");
  if (!existsSync(file)) return [];
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
  if (!parsed.ok) throw new Error(`${module}: ${JSON.stringify(parsed.errors)}`);
  return Object.entries(parsed.manifest.agents ?? {}).map(([key, a]) => ({ module, key, name: a.name ?? key, title: a.title ?? "", teammate: a.teammate }));
});

test("every official teammate has a valid name and a job, unique among teammates", () => {
  const names = agents.filter((x) => x.teammate).map((a) => a.name.replace(/\s+/g, "").toLowerCase());
  expect(new Set(names).size).toBe(names.length);
  for (const a of agents.filter((x) => x.teammate)) {
    expect([a.key, a.teammate!.job.length >= 1 && a.teammate!.job.length <= 40]).toEqual([a.key, true]);
    expect([a.key, /^[A-Za-z][A-Za-z0-9 -]{0,23}$/.test(a.name)]).toEqual([a.key, true]);
  }
});

test("the plumbing agents are hidden", () => {
  const hidden = new Set(agents.filter((a) => !a.teammate).map((a) => a.key));
  for (const key of ["fleet-steward", "inbox-agent", "engineer", "ui-designer", "ui-reviewer", "red-teamer", "grader", "approval-holds"]) expect([key, hidden.has(key)]).toEqual([key, true]);
});
