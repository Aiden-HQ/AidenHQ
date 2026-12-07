import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parseManifest } from "@aidenhq/core-sdk";

// The phase 3b completeness gate. Every legacy module folder (and every local module of the instance repo) has a row
// here: ported to a protocol 2 manifest (3b), owned by another phase, or retired onto the phase 9 deletion list. A new
// legacy module with no row fails CI, so a module can never fall between phases.

type Disposition = "3b" | "owned:2" | "owned:3a" | "owned:4" | "owned:6" | "retired";
type Row = { dispositions: Disposition[]; task: string };
const row = (task: string, ...dispositions: Disposition[]): Row => ({ dispositions, task });
const recipe = row("Task 2", "3b");

/** The plan's module inventory, keyed by folder. Graduation is not a module and has no folder, so it has no row. */
const INVENTORY: Record<string, Row> = {
  "chief-of-staff": row("Task 2", "3b"),
  "open-loops": row("Task 2", "3b"),
  engineering: row("Task 2", "3b"),
  "agent-builder": row("Task 2", "3b"),
  memory: row("Task 2", "3b"),
  "model-tools": row("Task 2", "3b"),
  board: row("Task 2", "3b"),
  platform: row("Task 2", "3b"),
  "calendar-guard": recipe,
  "end-of-day-wrap": recipe,
  "follow-up-chaser": recipe,
  "inbox-zero": recipe,
  "jira-sprint-pulse": recipe,
  "meeting-prep": recipe,
  "one-on-one-prep": recipe,
  "overdue-tasks-nudge": recipe,
  "pr-digest": recipe,
  "release-notes-draft": recipe,
  "slack-catchup": recipe,
  "stale-pr-nudge": recipe,
  "standup-draft": recipe,
  "topic-watch": recipe,
  "weekly-review": recipe,
  intake: row("Task 3", "3b"),
  meetings: row("Task 4", "3b"),
  aria: row("Task 4", "3b"),
  google: row("Task 4", "owned:3a", "3b"),
  github: row("Task 5", "owned:3a", "3b"),
  "codehost-local": row("Task 5", "3b"),
  "ai-reviewer": row("Task 6", "owned:2", "3b"),
  "code-review": row("Task 6", "3b"),
  ship: row("Task 7", "3b"),
  maintainer: row("Task 7", "3b"),
  grading: row("Task 7", "3b"),
  design: row("Task 7", "3b"),
  security: row("Task 8", "3b"),
  ci: row("Task 8", "3b"),
  monitoring: row("Task 8", "3b"),
  // Reversed from retired by the owner (2026-12-07): the Steward stays an agent.
  "fleet-steward": row("owner 2026-12-07", "3b"),
  "server-manager": row("Task 8", "3b"),
  "apps-platform": row("Task 9", "3b"),
  voice: row("Task 10", "3b"),
  "channel-push": row("Task 14", "owned:3a", "3b"),
  slack: row("Task 14", "owned:3a", "3b"),
  library: row("Task 13", "3b"),
  "roadmap-feedback": row("Task 13", "3b"),
  "roadmap-keeper": row("Task 13", "3b"),
  velocity: row("Task 13", "3b"),
  connections: row("3a", "owned:3a"),
  grafana: row("3a", "owned:3a"),
  hubspot: row("3a", "owned:3a"),
  jira: row("3a", "owned:3a"),
  lightdash: row("3a", "owned:3a"),
  linear: row("3a", "owned:3a"),
  notion: row("3a", "owned:3a"),
  primer: row("3a", "owned:3a"),
  glean: row("3a", "owned:3a"),
  clickhouse: row("3a", "owned:3a"),
  microsoft: row("3a", "owned:3a"),
  telegram: row("3a", "owned:3a"),
  whatsapp: row("3a", "owned:3a"),
  "channel-telegram": row("3a", "owned:3a"),
  "models-openrouter": row("phase 2", "owned:2"),
  "models-chatgpt": row("phase 2", "owned:2"),
  "models-claude": row("phase 2", "owned:2"),
  tasks: row("phase 2", "owned:2", "3b"),
  "engine-codex": row("phase 6", "owned:6"),
  "engine-claude": row("phase 6", "owned:6"),
  dispatch: row("roadmap", "retired"),
  "chat-lane": row("roadmap", "retired"),
  "owner-channel": row("roadmap", "retired"),
  "engine-opencode": row("owner decision 1", "retired"),
  sessions: row("owner decision 1", "retired"),
  warehouse: row("spec 11.5", "retired"),
};

/** Modules with no legacy folder: new official modules the plan adds. */
const NEW_MODULES: Record<string, Row> = { "library-hub": row("Tasks 11 and 12", "3b"), "doc-summaries": row("Task 11", "owned:3a") };

/** The 3b rows whose port has landed: each is checked for a manifest that loads. A port adds its module here in the PR that adds its manifest; at phase 3b's exit every 3b row is here. */
const LANDED = new Set<string>([
  // Task 3
  "intake",
  // phase 2
  "tasks",
  // Task 2
  "chief-of-staff",
  "open-loops",
  "engineering",
  "agent-builder",
  "memory",
  "model-tools",
  "board",
  "platform",
  "calendar-guard",
  "end-of-day-wrap",
  "follow-up-chaser",
  "inbox-zero",
  "jira-sprint-pulse",
  "meeting-prep",
  "one-on-one-prep",
  "overdue-tasks-nudge",
  "pr-digest",
  "release-notes-draft",
  "slack-catchup",
  "stale-pr-nudge",
  "standup-draft",
  "topic-watch",
  "weekly-review",
  // Task 4
  "aria",
  "meetings",
  // Task 5
  "codehost-local",
  // Task 6
  "ai-reviewer",
  "code-review",
  // Task 8
  "security",
  "ci",
  "monitoring",
  "server-manager",
  // Task 10
  "voice",
  // Task 11
  "library-hub",
  // Task 7
  "ship",
  "maintainer",
  "grading",
  "design",
  // Task 9 (the run path; its other tools land in later PRs)
  "apps-platform",
  // owner 2026-12-07
  "fleet-steward",
]);
const pending = (m: string): boolean => !LANDED.has(m);

/** The phase 9 deletion list's module folders: every retired row is on it. */
const PHASE_9_FOLDERS = new Set(["engine-opencode", "sessions", "dispatch", "chat-lane", "owner-channel", "warehouse"]);

const product = join(import.meta.dir, "../../..");
const folders = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "module.yaml"))).map((e) => e.name).sort() : [];

/** What is wrong between the folders found and the rows: a folder with no row, a row with no folder. */
function inventoryProblems(found: string[], inventory: Record<string, Row> = INVENTORY): string[] {
  const problems: string[] = [];
  for (const m of found) {
    if (!(m in inventory) && !(m in NEW_MODULES)) {
      problems.push(`${m} has no row: add it to INVENTORY in core/test/gate/modules-complete.test.ts as 3b (with its port task), owned:<phase> or retired`);
    }
  }
  for (const m of Object.keys(inventory)) {
    if (!found.includes(m)) problems.push(`the row ${m} names no folder: delete the row, or restore modules/${m}/module.yaml (or the instance's modules/${m}/)`);
  }
  return problems;
}

const manifestOf = (m: string): string => join(product, "core/modules", m, "manifest.yaml");
const instanceFolders = (): string[] => {
  const dirs = [join(import.meta.dir, "../fixtures/instance")];
  const live = process.env.AIDENHQ_INSTANCE_DIR;
  if (live) dirs.push(live);
  return [...new Set(dirs.flatMap((d) => folders(join(d, "modules"))))];
};

describe("phase 3b completeness gate", () => {
  test("every legacy module is ported, owned or retired", () => {
    const found = [...new Set([...folders(join(product, "modules")), ...instanceFolders()])];
    expect(inventoryProblems(found)).toEqual([]);
  });

  test("a module with no row fails and says how to fix it", () => {
    const problems = inventoryProblems([...folders(join(product, "modules")), ...instanceFolders(), "zzz"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("zzz has no row");
    expect(problems[0]).toContain("add it to INVENTORY");
  });

  test("a row naming a folder that is gone fails", () => {
    const found = [...folders(join(product, "modules")), ...instanceFolders()];
    const problems = inventoryProblems(found, { ...INVENTORY, ghost: row("Task 2", "3b") });
    expect(problems).toEqual([expect.stringContaining("the row ghost names no folder")]);
  });

  test("every row has an owner that exists", () => {
    for (const [m, r] of Object.entries(INVENTORY)) {
      expect(r.dispositions.length).toBeGreaterThan(0);
      if (r.dispositions.includes("retired")) {
        expect(PHASE_9_FOLDERS.has(m)).toBe(true);
        expect(r.dispositions).toEqual(["retired"]);
      }
    }
    for (const m of PHASE_9_FOLDERS) expect(INVENTORY[m]?.dispositions).toEqual(["retired"]);
  });

  test("every landed name is a 3b row", () => {
    for (const m of LANDED) expect({ ...INVENTORY, ...NEW_MODULES }[m]?.dispositions).toContain("3b");
  });

  test("a landed row has a loading manifest and a pending row has none", () => {
    for (const [m, r] of Object.entries({ ...INVENTORY, ...NEW_MODULES })) {
      if (!r.dispositions.includes("3b")) continue;
      const file = manifestOf(m);
      if (pending(m)) {
        // A row owned by 3a too may have its 3a manifest before the 3b part lands.
        if (r.dispositions.length === 1 && existsSync(file)) throw new Error(`${m} has a manifest: add it to LANDED in core/test/gate/modules-complete.test.ts (${r.task} landed)`);
        continue;
      }
      if (!existsSync(file)) throw new Error(`${m} is in LANDED but has no core/modules/${m}/manifest.yaml: run bun core/scripts/port-module.ts ${m}`);
      const parsed = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
      expect(parsed.ok ? [] : parsed.errors).toEqual([]);
      // The registry builds the worker entry, so a manifest naming a file that is not there would be refused at load.
      const entry = parsed.ok ? parsed.manifest.worker?.entry : undefined;
      if (entry !== undefined) {
        const at = join(product, "core/modules", m, entry);
        expect(relative(join(product, "core/modules", m), at).startsWith("..") || !existsSync(at)).toBe(false);
      }
    }
  });

  test("dev fleet is on by default and server-manager is not", () => {
    const parsed: unknown = JSON.parse(readFileSync(join(product, "core/modules/defaults.json"), "utf8"));
    const bundle = typeof parsed === "object" && parsed !== null && "bundle" in parsed && Array.isArray(parsed.bundle) ? parsed.bundle.map(String) : [];
    for (const m of ["code-review", "codehost-local", "security", "library-hub", "ship", "maintainer", "grading", "design"]) expect(bundle).toContain(m);
    for (const m of bundle) expect(existsSync(manifestOf(m))).toBe(true);
    expect(bundle).not.toContain("server-manager");
    for (const m of ["ci", "monitoring", "voice"]) expect(bundle).not.toContain(m);
    for (const m of bundle) {
      expect(m in INVENTORY || m in NEW_MODULES).toBe(true);
      expect((INVENTORY[m] ?? NEW_MODULES[m])?.dispositions).not.toContain("retired");
    }
    expect(new Set(bundle).size).toBe(bundle.length);
  });

  test("core never imports a module", async () => {
    const config: unknown = (await import(pathToFileURL(join(product, ".dependency-cruiser.mjs")).href)).default;
    const forbidden = typeof config === "object" && config !== null && "forbidden" in config && Array.isArray(config.forbidden) ? config.forbidden : [];
    const rule = forbidden.find((r) => typeof r === "object" && r !== null && "name" in r && r.name === "core-not-modules");
    expect(rule).toBeDefined();
    const regex = (side: string): RegExp => new RegExp(rule[side].path);
    // The scratch import: any file of core/src reaching a module's file is what the rule forbids, and nothing else.
    expect(regex("from").test("core/src/loop/render.ts")).toBe(true);
    expect(regex("to").test("core/modules/ship/src/worker.ts")).toBe(true);
    expect(regex("from").test("core/modules/ship/src/worker.ts")).toBe(false);
    expect(regex("to").test("core/src/loop/index.ts")).toBe(false);
    expect(rule.severity).toBe("error");
    expect(rule.comment).toContain("Fix");
  });
});
