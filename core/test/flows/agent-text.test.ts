import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The text agents read (core prompts, and each module's prompts, skills and handbooks): it names core tools only (a legacy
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
  "fleet_catalog",
  "handbook_read",
  "handbook_list",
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
  ];
  expect(files.length).toBeGreaterThan(50);
  const found = files.flatMap((f) => {
    const text = readFileSync(f, "utf8");
    return [...LEGACY.filter((n) => new RegExp(`\\b${n}\\b`).test(text)), ...(/reopen:\s*true/.test(text) ? ["reopen: true"] : [])].map((n) => `${relative(root, f)}: ${n}`);
  });
  expect(found).toEqual([]);
});

