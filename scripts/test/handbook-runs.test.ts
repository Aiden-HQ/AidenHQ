// A handbook per kind of run: a section tagged `<!-- runs: … -->` stays out of the other runs' handbooks (scripts/handbook.ts forRun).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { forRun } from "../handbook.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (f: string) => readFileSync(join(product, f), "utf8");

test("the chief of staff's chat and brief sections stay out of a heartbeat, the heartbeat's out of a chat", () => {
  const book = ["modules/chief-of-staff/agents/chief-of-staff/AGENTS.md", "modules/chief-of-staff/prompts/replying.md", "modules/chief-of-staff/prompts/heartbeat.md"].map(read).join("\n\n");
  const heading = (t: string, h: string) => t.includes(`\n## ${h}\n`);
  const task = forRun(book, "task"), routine = forRun(book, "routine"), heartbeat = forRun(book, "heartbeat"), all = forRun(book);
  assert.ok(heading(task, "Chat with the owner") && heading(task, "Delegating") && heading(task, "Replying") && !heading(task, "Heartbeats") && !heading(task, "Daily brief"));
  assert.ok(heading(routine, "Daily brief") && heading(routine, "Replying") && !heading(routine, "Heartbeats"));
  assert.ok(heading(heartbeat, "Heartbeats") && heading(heartbeat, "Security rules (non-negotiable)") && !heading(heartbeat, "Chat with the owner") && !heading(heartbeat, "Daily brief") && !heading(heartbeat, "Replying"));
  assert.ok(heading(all, "Heartbeats") && heading(all, "Daily brief"));
  assert.ok(![task, routine, heartbeat, all].some((t) => t.includes("<!-- runs:")), "the tag never reaches an agent");
});
