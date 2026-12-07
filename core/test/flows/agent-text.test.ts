import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The text agents read (core prompts, and each module's prompts, skills and handbooks): it names core tools only (a legacy
// tool name costs a refused call or a guess), and delegate-work keeps the rules legacy delegated by.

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
    ...readdirSync(modules).flatMap((m) => ["prompts", "skills", "agents"].map((d) => join(modules, m, d)).filter((p) => existsSync(p)).flatMap(read)),
  ];
  expect(files.length).toBeGreaterThan(50);
  const found = files.flatMap((f) => {
    const text = readFileSync(f, "utf8");
    return [...LEGACY.filter((n) => new RegExp(`\\b${n}\\b`).test(text)), ...(/reopen:\s*true/.test(text) ? ["reopen: true"] : [])].map((n) => `${relative(root, f)}: ${n}`);
  });
  expect(found).toEqual([]);
});

test("delegate-work keeps legacy's done and routing rules", () => {
  const text = readFileSync(join(root, "modules/tasks/skills/delegate-work/SKILL.md"), "utf8");
  expect(text).toContain("Done means merged and, for an app, deployed and healthy");
  expect(text).toContain("A new app is done when it is live and whoever asked has its link");
  expect(text).toMatch(/A bug in AidenHQ itself .* goes upstream as a product issue/);
  expect(text).toContain("Code goes to the Engineer (`engineer`)");
  expect(text).toContain("go to the UI/UX Designer (`ui-designer`) first");
});
