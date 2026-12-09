import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect } from "bun:test";
import { z } from "zod";
import { importLegacy } from "../src/cutover/index.ts";
import { buildLegacyMini, paperclipSnapshot } from "./fixtures/legacy-mini/index.ts";
import { fixtures, hostWorld, type HostWorld } from "./modhost-world.ts";

// The upgrade matrix (owner, 2026-12-09: "make sure other users upgrading will not face these issues"): our instance is one
// config among many. Each part boots a different set of the product's real core/modules (the loader is the authority on
// what loads), then moves a synthetic legacy install of that set through the cutover's settings, grants and schedules steps.
// The install is what legacy's own declarations (modules/<m>/module.yaml) let an owner hold: their settings at the shapes
// legacy took, their agents' grants, their routines, some paused and some at the owner's own times. A part fails on
// - a module of the set refused at load (an optional module it names is off);
// - a legacy setting a loaded module declares that the import refused, dropped or changed, or one no module declares;
// - a grant the loader gave that the import took away (legacy never narrowed it);
// - a routine whose paused state or owner-set times did not carry.
// `OWED` lists what main still gets wrong, each with the issue or PR that fixes it; an owed line that no longer fails is
// printed so it is removed, never a failure (the fixing PR may land first).

const CORE = new URL("../modules/", import.meta.url).pathname;
const LEGACY = new URL("../../modules/", import.meta.url).pathname;
const KERNEL = "data/kernel/kernel.db";
/** The owner's own times for a routine, as instance.yaml `overrides.routines.<key>.schedules` holds them. */
const OWN_CRON = "17 3 * * *";

const yaml = (file: string): unknown => (existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : undefined);
export const BUNDLE = z.object({ bundle: z.array(z.string()) }).parse(JSON.parse(readFileSync(join(CORE, "defaults.json"), "utf8"))).bundle;

const CoreManifest = z.object({ requires: z.array(z.string()).default([]), settings: z.record(z.string(), z.object({ type: z.string().optional(), default: z.unknown().optional() }).loose()).default({}) }).loose();
const coreOf = (m: string) => CoreManifest.parse(yaml(join(CORE, m, "manifest.yaml")) ?? {});
/** `picks` and every module they require, transitively. */
function closure(picks: string[]): string[] {
  const out = new Set<string>();
  const add = (m: string) => {
    if (out.has(m)) return;
    out.add(m);
    for (const r of coreOf(m).requires) add(r.replace(/\?$/, ""));
  };
  for (const m of picks) add(m);
  return [...out].sort();
}
/** Part `k` of `n`: the bundle's modules at index k mod n, with what they require; every module boots with most others off. */
export const part = (k: number, n: number) => closure(BUNDLE.filter((_, i) => i % n === k));

const Grant = z.union([z.literal("read"), z.literal("write"), z.array(z.string())]);
const LegacyModule = z.object({
  settings: z.record(z.string(), z.object({ default: z.unknown().optional() }).loose()).default({}),
  agents: z.record(z.string(), z.object({ connections: z.record(z.string(), Grant).default({}) }).loose()).default({}),
  routines: z.record(z.string(), z.object({ schedules: z.array(z.unknown()).optional() }).loose()).default({}),
}).loose();
const legacyOf = (m: string) => LegacyModule.parse(yaml(join(LEGACY, m, "module.yaml")) ?? {});

const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
const shape = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
const TEXT = ["string", "url", "timezone"];

/**
 * The legacy settings an install of `mods` holds, at the shape legacy took: each legacy default that is set and, where it
 * is empty, a sample of legacy's shape when the new core declares another (a list legacy took that the core keeps as text).
 */
function legacySettings(mods: string[]): Record<string, unknown> {
  const core = new Map(mods.flatMap((m) => Object.entries(coreOf(m).settings)));
  const out: Record<string, unknown> = {};
  for (const m of mods) {
    for (const [key, s] of Object.entries(legacyOf(m).settings)) {
      if (typeof s.default === "string" && s.default.includes("${")) continue;
      if (!empty(s.default)) {
        out[key] = s.default;
        continue;
      }
      const c = core.get(key);
      const was = shape(s.default ?? "");
      const now = c?.type ?? (c?.default === undefined ? "string" : shape(c.default));
      if (!c || was === "null" || was === now || (was === "string" && TEXT.includes(now))) continue;
      out[key] = was === "array" ? ["AB", "CD"] : was === "object" ? { sample: "x" } : "sample";
    }
  }
  return out;
}

/** A value as the core may hold what legacy had: itself, a list as comma text, a scalar as a one-item list. */
const carried = (was: unknown, now: unknown) =>
  JSON.stringify(was) === JSON.stringify(now) || (Array.isArray(was) && typeof now === "string" && [",", ", "].some((j) => was.join(j) === now)) || (!Array.isArray(was) && Array.isArray(now) && JSON.stringify([was]) === JSON.stringify(now));

type Routine = { legacy: string; core: string; paused: boolean; own: boolean };

async function grantsOf(h: HostWorld): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  for (const r of await h.q("select a.key, g.connection, g.tool from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id")) {
    const k = String(r.key);
    out.set(k, (out.get(k) ?? new Set()).add(`${String(r.connection)}.${String(r.tool)}`));
  }
  return out;
}

/** Boots `mods` (plus `local`, synthetic local modules), imports a legacy install of them and answers how it fell short. */
export async function runPart(mods: string[], o: { local?: string[] } = {}): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-upgrade-"));
  for (const m of mods) cpSync(join(CORE, m), join(dir, m), { recursive: true, filter: (p) => !p.includes("node_modules") });
  const localDir = mkdtempSync(join(tmpdir(), "ahq-upgrade-local-"));
  for (const m of o.local ?? []) cpSync(join(fixtures, "local", m), join(localDir, m), { recursive: true });
  const h = await hostWorld({ dirs: { official: dir, local: localDir } });
  try {
    return await importCheck(h, mods);
  } finally {
    await h.close();
  }
}

/** On a core that booted `mods`: what failed to load, and how importing a legacy install of `mods` fell short of legacy. */
export async function importCheck(h: HostWorld, mods: string[]): Promise<string[]> {
  const mini = buildLegacyMini({ stores: [KERNEL] });
  try {
    const failures: string[] = [];
    const loaded = new Set<string>();
    for (const r of await h.q("select name, state, why from core.modules")) {
      if (r.state === "loaded") loaded.add(String(r.name));
      else failures.push(`module ${String(r.name)}: ${String(r.why)}`);
    }
    const before = await grantsOf(h);

    // The legacy install: its settings and routine times, its modules (the rest of the bundle off), grants and routines.
    const root = mini.root;
    const file = (rel: string, text: string) => (mkdirSync(dirname(join(root, rel)), { recursive: true }), writeFileSync(join(root, rel), text));
    const inst = mkdtempSync(join(tmpdir(), "ahq-upgrade-inst-"));
    file(".env", `AIDENHQ_INSTANCE_DIR=${inst}\n`);
    const settings = legacySettings(mods);
    // Every legacy routine, every other one paused; every third one on a clock runs at the owner's own times.
    const routines: Routine[] = mods
      .flatMap((m) => Object.entries(legacyOf(m).routines).map(([name, r]) => ({ legacy: name, core: `${m}.${name}`, timed: (r.schedules ?? []).length > 0 })))
      .map(({ timed, ...r }, i) => ({ ...r, paused: i % 2 === 1, own: timed && i % 3 === 0 }));
    const overrides = Object.fromEntries(routines.filter((r) => r.own).map((r) => [r.legacy, { schedules: [{ schedule: OWN_CRON, timezone: "UTC", label: "own" }] }]));
    writeFileSync(join(inst, "instance.yaml"), Bun.YAML.stringify({ settings, overrides: { routines: overrides } }));
    file("config/modules.json", JSON.stringify(BUNDLE.map((name) => ({ name, enabled: mods.includes(name) }))));
    const agents: Record<string, { key: string; tools: Record<string, string[]> }> = {};
    for (const m of mods) {
      for (const [key, a] of Object.entries(legacyOf(m).agents)) {
        const tools: Record<string, string[]> = {};
        // `read`/`write` compiled to every such tool of the connection: what the loader gave the agent there.
        for (const [c, g] of Object.entries(a.connections)) tools[c.replace(/\?$/, "")] = Array.isArray(g) ? g : [...(before.get(key) ?? [])].filter((t) => t.startsWith(`${c.replace(/\?$/, "")}.`)).map((t) => t.slice(t.indexOf(".") + 1));
        agents[randomUUID()] = { key, tools };
      }
    }
    const ids = new Map(routines.map((r) => [r.legacy, randomUUID()]));
    file("config/grants/grants.json", JSON.stringify({ agents, routine_keys: Object.fromEntries([...ids].map(([k, id]) => [id, k])) }));
    await h.db.owner.tx(async (tx) => {
      await paperclipSnapshot(tx, "cutover_pc");
      for (const r of routines) await tx.query("insert into cutover_pc.routines (id, title, status) values ($1, $2, $3)", [ids.get(r.legacy), r.legacy, r.paused ? "paused" : "active"]);
    });
    const report = await importLegacy(h.core.store, h.db.owner, { root, pcSchema: "cutover_pc", warehouseUrl: h.db.url }, "final", { now: () => new Date(), settings: h.core.settings, only: ["settings", "grants", "schedules"] });

    // Settings: what a loaded module declares holds legacy's value; a key no module declares is a drop.
    const declaredBy = new Map(mods.flatMap((m) => Object.keys(coreOf(m).settings).map((k) => [k, m] as const)));
    const listed = new Map(report.listed.filter((l) => l.kind === "setting").map((l) => [l.ref, l.why]));
    for (const [key, was] of Object.entries(settings)) {
      // A setting of a module refused at load is that refusal's, listed above.
      const module = declaredBy.get(key);
      if (module && !loaded.has(module)) continue;
      const why = listed.get(key);
      if (why) failures.push(`setting ${key}: ${why}`);
      else if (module) {
        const now = (await h.core.settings.read(h.ws, [{ kind: "setting", key }]))[0]?.value;
        if (!carried(was, now)) failures.push(`setting ${key}: legacy ${JSON.stringify(was)}, now ${JSON.stringify(now)}`);
      }
    }
    // Grants: an install that never narrowed a grant keeps every one the loader gave.
    const after = await grantsOf(h);
    for (const [agent, tools] of before) for (const t of tools) if (!after.get(agent)?.has(t)) failures.push(`grant ${agent}: ${t} taken away`);
    // Routines: paused stays paused, running stays running, the owner's own times carry.
    const now = new Map((await h.q("select key, paused, cron from core.schedules where key is not null")).map((r) => [String(r.key), { paused: r.paused === true, cron: String(r.cron) }]));
    for (const r of routines) {
      const s = now.get(r.core);
      if (!s) {
        if (loaded.has(r.core.split(".")[0] ?? "")) failures.push(`routine ${r.core}: no schedule of this key after the import`);
        continue;
      }
      if (s.paused !== r.paused) failures.push(`routine ${r.core}: legacy ${r.paused ? "paused" : "running"}, now ${s.paused ? "paused" : "running"}`);
      if (r.own && s.cron !== OWN_CRON) failures.push(`routine ${r.core}: the owner's times ${OWN_CRON} did not carry (now ${s.cron})`);
    }
    return [...new Set(failures)].sort();
  } finally {
    mini.close();
  }
}

// What main still gets wrong, by the start of the failure line, each with what fixes it.
const OWED: Record<string, string> = {
  "grant app-maintainer: apps.app_deploy_stateful taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant app-maintainer: apps.app_incident taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant app-maintainer: apps.app_run_result taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant app-maintainer: github.github_issue_read taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant app-maintainer: github.github_wait taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant app-maintainer: github.pr_note_put taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: apps.app_check taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: apps.app_request_from_owner taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_issue_read taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_job_log taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_pr_files taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_pr_threads taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_search_issues taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_wait taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.github_whoami taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.pr_state taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant chief-of-staff: github.workflow_run taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_close taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_hold taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_merge taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_open taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_state taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.pr_update taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant engineer: github.repo_create taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant fleet-steward: github.github_wait taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant fleet-steward: security.scan_status taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant inbox-agent: intake.intake_rule_learn taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant maintainer: github.github_maintained_repos taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant maintainer: github.github_wait taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant maintainer: maintainer.maintainer_config taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant meetings: google_workspace.drive_list_meeting_documents taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant red-teamer: security.security_report taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_audit taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_available taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_catalog taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_findings taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_gate taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_report taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_resolve taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: code_review.code_review_run_detail taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: github.github_issue_read taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: github.github_pr_files taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant reviewer-manager: github.setup_pending taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant security-watch: security.finding_verdict taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant security-watch: security.security_app_audit taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant security-watch: security.security_audit_started taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: code_review.code_review_run taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: code_review.code_review_runs taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.branch_delete taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.branch_sweep taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_apply_repair taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_assign taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_close taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_merge taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_note taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_repair_plan taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_rerun taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_resolve_thread taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_retarget taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_state taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_update taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.pr_update_branch taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.repo_permission taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ship: github.workflow_run taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ui-designer: github.github_wait taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "grant ui-reviewer: design.design_evidence_attach taken away": "#3586 / #3619: an import keeps the grants the new manifests give",
  "module agent-builder: agent architect lists skill engineering.supply-chain": "lane loadfix: a module loads with an optional module off",
  "module apps-platform: agent app-maintainer reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module aria: agent aria reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module chief-of-staff: agent assistant lists skill microsoft.outlook-writes": "lane loadfix: a module loads with an optional module off",
  "module chief-of-staff: agent chief-of-staff lists skill tasks.delegate-work": "lane loadfix: a module loads with an optional module off",
  "module code-review: agent reviewer-manager lists skill tasks.delegate-work": "lane loadfix: a module loads with an optional module off",
  "module design: agent ui-designer lists skill apps-platform.design-system": "lane loadfix: a module loads with an optional module off",
  "module doc-summaries: needs google": "lane loadfix: a module loads with an optional module off",
  "module engineering: agent engineer lists skill apps-platform.design-system": "lane loadfix: a module loads with an optional module off",
  "module fleet-steward: agent fleet-steward reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module grading: agent grader reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module intake: agent inbox-agent lists skill tasks.delegate-work": "lane loadfix: a module loads with an optional module off",
  "module library-hub: routine advisories-daily runs as agent chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module maintainer: agent maintainer lists skill tasks.delegate-work": "lane loadfix: a module loads with an optional module off",
  "module meetings: agent meetings reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module security: agent security-watch reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "module ship: agent ship reports to chief-of-staff": "lane loadfix: a module loads with an optional module off",
  "routine apps-platform.app-request: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine aria.calendar-replies: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine aria.optimize-calendar: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine chief-of-staff.daily-brief: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.coach-digest: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.coach-prune: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine fleet-steward.fleet-ops-weekly: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.fleet-ops-weekly: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine fleet-steward.librarian-daily: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.librarian-weekly: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.librarian-weekly: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine fleet-steward.owner-triage: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine fleet-steward.routing-review: no schedule": "not ported: the Fleet Steward's daily routing review has no routine in the new core (port it or retire it with a reason)",
  "routine intake.inbox-day0: no schedule": "renamed in the new core: Intake's day 0 and judgment are one routine, intake.intake-work (the cutover maps neither legacy key)",
  "routine intake.intake-judgment: no schedule": "renamed in the new core: Intake's day 0 and judgment are one routine, intake.intake-work (the cutover maps neither legacy key)",
  "routine intake.primer-digest: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine maintainer.maintainer-triage: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine meetings.meeting-actions: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine meetings.meeting-scan: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine meetings.meeting-scan: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine platform.fork-switchback: no schedule": "retired: the new core runs no forks",
  "routine security.red-team-new: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "routine security.red-team-new: the owner's times": "#3622: instance.yaml overrides.routines carry",
  "routine security.security-scan: legacy": "#3586 + #3622: module-keyed routine lookup and routine state both ways",
  "setting history_projects:": "#3622: list to comma text by declared type",
  "setting maintainer_repos:": "#3606: the legacy maintainer_repos list into { repos }",
  "setting whatsapp_decide:": "no carry yet: the new core's whatsapp module declares no whatsapp_decide (a carry or a retirement reason)",
};

/** Fails on every line `OWED` does not cover. */
export function expectOnlyOwed(failures: string[]): void {
  expect(failures.filter((f) => !Object.keys(OWED).some((p) => f.startsWith(p)))).toEqual([]);
}
