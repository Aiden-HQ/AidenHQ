import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The text agents read (core prompts, and each module's prompts, skills, handbooks and manifest): it names core tools only (a legacy
// tool name costs a refused call or a guess). The Steward's library skills (fleet-check, agent-review, handbook-prune) are among them.

const LEGACY = [
  "task_finish",
  "task_wait",
  "task_delegate",
  "task_comments",
  "task_cancel",
  "task_current",
  "task_team",
  "fleet_generation_status",
  "wake_at",
  "wake_list",
  "conversation_reply",
  "conversation_context",
  "chat_send",
  "related_markers",
  "dedupe_closed",
  "coach_record",
  "coach_due",
  "coach_evidence",
  "fleet_detector",
  "fleet_operate",
  "handbook_read",
  "handbook_list",
  // The rest of the legacy tools core serves under another name or not at all (the tool audit, 2026-12-08).
  "task_route",
  "task_relay_owner_words",
  "task_amend_rubric",
  "task_propose_rule",
  "task_rebind",
  "fleet_owner_cards",
  "owner_tasks_recheck",
  "flow_report",
  "fleet_stale_followups",
  "fleet_followup_snooze",
  "routing_evidence",
  "routing_replay",
  "routing_tune",
  "routing_judge",
  "obsidian_search",
  "obsidian_read",
  "obsidian_read_document_map",
  "obsidian_list",
  "knowledge_list",
  "knowledge_search",
  "knowledge_read",
  "knowledge_index",
  "transcripts_scan",
  "sync_cursor_get",
  "sync_cursor_set",
  "voice_note_read",
  "voice_note_add",
  "github_pr_list",
  "commit_status_set",
  "server_manager_patch",
  "server_manager_reboot",
  "code_review_run_detail",
  "code_review_report",
  "notify_owner",
];
const root = join(import.meta.dirname, "../..");
const read = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? read(p) : p.endsWith(".md") ? [p] : [];
  });

test("no prompt, skill or handbook an agent reads names a legacy tool", () => {
  const modules = join(root, "modules");
  const files = [
    ...read(join(root, "prompts")),
    ...readdirSync(modules).filter((n) => n.endsWith(".md")).map((n) => join(modules, n)),
    ...readdirSync(modules).flatMap((m) => ["prompts", "skills", "agents"].map((d) => join(modules, m, d)).filter((p) => existsSync(p)).flatMap(read)),
    // A manifest's routine descriptions and inline prompts are text agents read too.
    ...readdirSync(modules).map((m) => join(modules, m, "manifest.yaml")).filter((p) => existsSync(p)),
  ];
  expect(files.length).toBeGreaterThan(50);
  const found = files.flatMap((f) => {
    // A qualified name (`core__notify_owner`) counts as the bare one.
    const text = readFileSync(f, "utf8").replace(/\b[a-z][a-z0-9_]*?__(?=[a-z])/g, "");
    return [...LEGACY.filter((n) => new RegExp(`\\b${n}\\b`).test(text)), ...(/reopen:\s*true/.test(text) ? ["reopen: true"] : [])].map((n) => `${relative(root, f)}: ${n}`);
  });
  expect(found).toEqual([]);
});

