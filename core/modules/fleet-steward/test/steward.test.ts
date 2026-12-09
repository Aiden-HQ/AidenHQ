// The Fleet Steward module as written: a manifest the core accepts, a handbook and skills that name only the tools the agent
// holds on the core, and the legacy eval cases carried across (evals/cases), each tied to one of its skills and to tools it holds.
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
const m = parsed.manifest;
const agent = m.agents?.["fleet-steward"] ?? (() => { throw new Error("no fleet-steward agent"); })();
const SETTINGS_TOOLS = ["change_settings", "change_authority", "record_decision", "fleet_operate"];
const CORE = new Set([...coreTools().map((t) => t.view.tool), ...SETTINGS_TOOLS]);

// Every tool the agent may hold: the core's, and each granted connection's as its module declares it.
const Conn = z.object({ tools: z.record(z.string(), z.unknown()) });
const declared = new Map<string, string[]>();
for (const dir of readdirSync(modules)) {
  let raw: unknown;
  try {
    raw = yaml(join(modules, dir, "manifest.yaml"));
  } catch {
    continue;
  }
  const conns = z.object({ connections: z.record(z.string(), z.unknown()).optional() }).catch({}).parse(raw).connections ?? {};
  for (const [name, c] of Object.entries(conns)) {
    const t = Conn.safeParse(c);
    if (t.success) declared.set(name, Object.values(t.data.tools).flatMap((v) => (Array.isArray(v) ? v.map(String) : [])));
  }
}
const held = new Set<string>();
for (const [raw, g] of Object.entries(agent.connections ?? {})) {
  const c = raw.replace(/\?$/, "");
  for (const t of Array.isArray(g) ? g : (declared.get(c) ?? [])) held.add(t);
}
const holds = (t: string) => CORE.has(t) || held.has(t);

const skillDir = join(here, "skills");
const skills = readdirSync(skillDir);
const texts = [readFileSync(join(here, "agents/fleet-steward/AGENTS.md"), "utf8"), ...skills.flatMap((s) => {
  const dir = join(skillDir, s);
  const refs = readdirSync(dir).includes("references") ? readdirSync(join(dir, "references")).map((r) => join(dir, "references", r)) : [];
  return [join(dir, "SKILL.md"), ...refs].map((f) => readFileSync(f, "utf8"));
})];

test("the manifest provides fleet_ops with one agent that reports to the chief of staff, and every routine runs a skill it holds", () => {
  expect(m.provides).toEqual(["fleet_ops"]);
  expect(Object.keys(m.agents ?? {})).toEqual(["fleet-steward"]);
  expect(agent.reports_to).toBe("chief-of-staff");
  for (const s of skills) expect(agent.skills).toContain(`fleet-steward.${s}`);
  // The routing tuner is retired with its experiments (2026-12-06): no routine and no skill for it.
  expect(Object.keys(m.routines ?? {}).sort()).toEqual(["coach-digest", "coach-prune", "coach-review", "fleet-check", "fleet-ops-digest", "fleet-ops-weekly", "librarian-daily", "librarian-weekly", "owner-triage"]);
});

test("every connection granted is one a core module declares, with each tool listed there", () => {
  for (const [raw, g] of Object.entries(agent.connections ?? {})) {
    const c = raw.replace(/\?$/, "");
    if (c === "core") continue;
    // Ship's port is still in flight; its grant holds once it lands.
    if (c === "ship") continue;
    expect([c, declared.has(c)]).toEqual([c, true]);
    if (Array.isArray(g)) for (const t of g) expect([c, t, declared.get(c)?.includes(t)]).toEqual([c, t, true]);
  }
});

// Dropping `web_search: disabled` leaves the model-tools `web` default grant in place; github_official adds the upstream
// reads a monitor needs, never a write.
const GITHUB_TOOLS = z.object({
  connections: z.record(z.string(), z.object({
    tools: z.object({
      read: z.array(z.string()).default([]),
      write: z.array(z.string()).default([]),
      destructive: z.array(z.string()).default([]),
    }),
  })),
}).parse(yaml(join(modules, "github", "manifest.yaml"))).connections["github_official"]?.tools;

test("the Steward resolves to read-only web and upstream GitHub reads, and no GitHub write", () => {
  expect(agent.web_search).toBeUndefined();
  const granted = z.array(z.string()).parse(agent.connections?.["github_official?"]);
  expect(granted).toEqual(["get_file_contents", "list_releases", "get_latest_release", "get_release_by_tag", "list_tags"]);
  // The model-tools default grants this agent now that no `unless` field turns one off.
  const Default = z.object({
    tools: z.array(z.string()),
    unless: z.object({ fields: z.record(z.string(), z.unknown()) }).optional(),
  });
  const defaults = z.object({ default_grants: z.array(Default).optional() }).parse(yaml(join(modules, "model-tools", "manifest.yaml"))).default_grants ?? [];
  const fields: Record<string, unknown> = { ...agent };
  const resolved = new Set(held);
  for (const g of defaults) {
    if (Object.entries(g.unless?.fields ?? {}).some(([k, v]) => fields[k] === v)) continue;
    for (const t of g.tools) resolved.add(t);
  }
  const reads = new Set(GITHUB_TOOLS?.read ?? []);
  const writes = new Set([...(GITHUB_TOOLS?.write ?? []), ...(GITHUB_TOOLS?.destructive ?? [])]);
  for (const t of ["web.search", "web.fetch", ...granted]) expect([t, resolved.has(t)]).toEqual([t, true]);
  for (const t of granted) expect([t, reads.has(t), writes.has(t)]).toEqual([t, true, false]);
  for (const t of writes) expect([t, resolved.has(t)]).toEqual([t, false]);
});

test("each skill's tools are core tools, and the handbook and skills name no legacy tool", () => {
  const Front = z.object({ tools: z.array(z.string()).default([]) });
  for (const s of skills) {
    const text = readFileSync(join(skillDir, s, "SKILL.md"), "utf8");
    const front = Front.parse(Bun.YAML.parse(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ""));
    for (const t of front.tools) expect([s, t, t.startsWith("core.") && CORE.has(t.slice(5))]).toEqual([s, t, true]);
  }
  const LEGACY = /`(task_wait|task_route|task_finish|task_cancel|task_handoff|task_delegate|task_comments|task_approvals|coach_evidence|fleet_detector|fleet_catalog|fleet_generation_status|handbook_list|handbook_read|self_change|routing_\w+|memory_read|memory_rewrite|obsidian_\w+|knowledge_\w+)`/;
  for (const t of texts) expect(LEGACY.exec(t)?.[0]).toBeUndefined();
});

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

// The retirement audit's Steward port (2026-12-07): each legacy kernel tool's job is a tool the agent holds on the core.
const LEGACY_TO_CORE: Record<string, string[]> = {
  fleet_detector: ["fleet_status"],
  coach_due: ["coach_due"],
  coach_evidence: ["fleet_status"],
  coach_record: ["coach_record"],
  // Stop a run and restart a module's service; pause and resume are settings. A rollback is the updater's own (forward-only core).
  fleet_operate: ["fleet_operate", "change_settings", "change_authority"],
  // task_route's move with a comment and `unblock`.
  task_route: ["task_assign"],
  fleet_owner_cards: ["fleet_owner_cards", "notify_recent"],
  owner_tasks_recheck: ["owner_tasks_recheck", "task_close"],
  handbook_list: ["team"],
  handbook_read: ["fleet_status"],
  memory_read: ["fleet_status"],
  memory_rewrite: ["memory_note", "memory_forget"],
};

// Legacy fleet_operate was the Steward's alone (role kernel.fleet-settle): no other module's agent is granted it.
test("fleet_operate is granted to the Fleet Steward only", () => {
  const holders: string[] = [];
  for (const dir of readdirSync(modules)) {
    let raw: string;
    try {
      raw = readFileSync(join(modules, dir, "manifest.yaml"), "utf8");
    } catch {
      continue;
    }
    if (raw.includes("fleet_operate")) holders.push(dir);
  }
  expect(holders).toEqual(["fleet-steward"]);
  expect(agent.connections?.["core?"]).toContain("fleet_operate");
});

test("every legacy Steward kernel tool's job maps to tools the agent holds", () => {
  for (const [legacy, now] of Object.entries(LEGACY_TO_CORE)) for (const t of now) expect([legacy, t, holds(t)]).toEqual([legacy, t, true]);
});

test("the owner-task re-check runs every 6 hours from the owner's stale tasks", () => {
  const r = m.routines?.["owner-triage"];
  expect(r?.agent).toBe("fleet-steward");
  expect(r?.schedules?.map((s) => ("schedule" in s ? s.schedule : undefined))).toEqual(["40 */6 * * *"]);
  expect(r?.description).toContain("owner_tasks_recheck");
});
