import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { offeredCore } from "../../src/loop/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Every tool a handbook, a skill or a routine of the real core/modules names is one its agent is offered: a name the
// core never serves (a retired legacy tool) or one the agent holds no grant for fails here, so a ported routine can't
// tell its agent to call a tool that does not exist.

const real = new URL("../../modules/", import.meta.url).pathname;

// The legacy tasks bridge's tools (modules/tasks `paperclip_tasks`): names a ported text may still carry.
const LEGACY = [
  "task_current", "task_team", "task_comments", "task_files", "task_file_read", "task_approvals", "fleet_costs", "fleet_catalog", "handbook_list",
  "handbook_read", "memory_read", "memory_rewrite", "routine_events", "self_change", "coach_record", "task_delegate", "task_route", "task_join",
  "task_schedule", "task_stale", "task_recurring", "task_merge", "task_update", "task_pass_on", "task_handoff", "task_file_upload", "task_finish",
  "task_wait", "task_block", "task_cancel", "task_relay_owner_words", "chat_open", "app_request_from_owner", "fleet_control", "notify_owner",
  "fleet_stale_followups", "fleet_followup_snooze",
];

// Names another module's port still owes, each with why: none is a task tool, and each line goes when its port lands.
const OWED: Record<string, string> = {
  "app-maintainer handbook: app_api": "the apps platform's agent tools are still being ported",
  "app-maintainer handbook: app_build_update": "the apps platform's agent tools are still being ported",
  "app-maintainer handbook: app_check": "the apps platform's agent tools are still being ported",
  "app-maintainer handbook: app_view": "the apps platform's agent tools are still being ported",
  "app-maintainer handbook: warehouse_query": "the apps platform's agent tools are still being ported",
  "app-maintainer handbook: primer_create_document": "the apps platform's agent tools are still being ported",
  "app-maintainer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "architect skill agent-builder.agent-definition: app_api": "the apps platform's agent tools are still being ported",
  "architect skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "engineer skill engineering.fleet-change: app_api": "the apps platform's agent tools are still being ported",
  "engineer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  // A shared skill naming the review tools only Engineers hold (as in legacy).
  "app-maintainer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "app-maintainer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "app-maintainer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "ui-reviewer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "ui-designer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "engineer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "ui-designer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "ui-reviewer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  // The standards skill carries docs/conventions-core.md, which names core tools as code.
  "app-maintainer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "architect skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "engineer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "ui-designer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "ui-reviewer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "app-maintainer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "architect skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "engineer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "ui-designer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "ui-reviewer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  // The shared Google skills name every Gmail and Drive write; each agent holds the ones legacy granted it.
  "aria skill google.gmail-writes: gmail_archive": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_label": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_mark_read": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_restore_to_inbox": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_trash": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_untrash": "Aria sends and drafts only (legacy granted the same)",
  "assistant skill google.gmail-writes: gmail_label": "legacy never granted it to the Researcher",
  "assistant skill google.docs-writes: drive_create_file": "legacy never granted it to the Researcher",
  "assistant routine inbox-zero.inbox-zero: routine_events": "paused until phase 4 serves the event routine reads",
  "assistant skill chief-of-staff.research-tools: meeting_note_correct": "ops_mcp (the meeting notes) is not ported",
  "assistant skill chief-of-staff.task-replies: meeting_note_correct": "ops_mcp (the meeting notes) is not ported",
  "fleet-steward skill fleet-steward.fleet-check: github_product_issue": "the Fleet Steward's port is in flight",
  "reviewer-manager handbook: code_review_dismiss": "dismissing a finding is the owner's on the board",
};

let h: HostWorld | undefined;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: real } });
}, 120_000);
afterAll(async () => {
  await h?.close();
});

const skillText = (id: string): string => {
  const [module, name] = id.split(".");
  const dir = join(real, module ?? "", "skills", name ?? "");
  if (!existsSync(join(dir, "SKILL.md"))) return "";
  const refs = join(dir, "references");
  return [readFileSync(join(dir, "SKILL.md"), "utf8"), ...(existsSync(refs) ? readdirSync(refs).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(refs, f), "utf8")) : [])].join("\n");
};
// A model-facing name (`core__task_get`) names the same tool as the plain one.
const named = (text: string, vocabulary: Set<string>): string[] => {
  const plain = text.replace(/\b[a-z0-9_]+__(?=[a-z])/g, " ");
  return [...vocabulary].filter((n) => new RegExp(`(?<![A-Za-z0-9_.-])${n}(?![A-Za-z0-9_-])`).test(plain));
};

test("every tool a skill, handbook or routine names is offered to that agent", async () => {
  const w = h;
  if (!w) throw new Error("no world");
  const Row = z.object({ connection: z.string(), tool: z.string() });
  const tools = (await w.q("select distinct connection, tool from core.tools where workspace_id = $1", [w.ws])).map((r) => Row.parse(r));
  const always = (settler: boolean) => offeredCore(settler).map((t) => `core.${t}`);
  const vocabulary = new Set([...tools.map((t) => t.tool), ...always(true).map((t) => t.slice(5)), ...LEGACY].filter((n) => n.includes("_")));
  const agents = z
    .array(z.object({ id: z.string(), key: z.string(), handbook: z.string(), skills: z.array(z.string()), settler: z.boolean() }))
    .parse(await w.q("select id, key, handbook, skills, settler from core.agents where workspace_id = $1 order by key", [w.ws]));
  const missing: string[] = [];
  for (const a of agents) {
    const granted = (await w.q("select connection, tool from core.grants where workspace_id = $1 and agent_id = $2", [w.ws, a.id])).map((r) => Row.parse(r));
    const offered = new Set([...granted.map((g) => `${g.connection}.${g.tool}`), ...always(a.settler)]);
    const has = (n: string, within: Set<string>) => [...within].some((o) => o.endsWith(`.${n}`));
    const check = (where: string, text: string, within: Set<string>) => {
      for (const n of named(text, vocabulary)) if (!has(n, within)) missing.push(`${a.key} ${where}: ${n}`);
    };
    check("handbook", a.handbook, offered);
    for (const s of a.skills) check(`skill ${s}`, skillText(s), offered);
    const routines = z
      .array(z.object({ key: z.string().nullable(), task_template: z.object({ title: z.string(), body: z.string().optional(), tools: z.array(z.string()).optional() }).loose() }))
      .parse(await w.q("select key, task_template from core.schedules where workspace_id = $1 and agent_id = $2", [w.ws, a.id]));
    for (const r of routines) {
      // A scoped routine run is offered what its scope names (plus its outcome tools), whatever the agent holds.
      const scope = r.task_template.tools ? new Set([...r.task_template.tools, "core.report", "core.task_close"]) : offered;
      check(`routine ${r.key ?? r.task_template.title}`, `${r.task_template.title}\n${r.task_template.body ?? ""}`, scope);
    }
  }
  expect(missing.filter((m) => !OWED[m]).sort()).toEqual([]);
}, 120_000);
