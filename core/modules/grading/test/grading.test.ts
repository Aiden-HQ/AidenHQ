import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { gradingWorld } from "./world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function tool(x: HostWorld, name: string, args: unknown, agent = false) {
  const ref = agent ? { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("grading", `tool:grading.${name}`, args, 20_000, { bound: { connection: "grading", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}

test("a closed task is graded once and its line shows", async () => {
  h = await gradingWorld();
  expect(await tool(h, "grading_line", { task: 7 })).toEqual({ ok: null });
  expect(await tool(h, "grading_record", { task: 7, verdict: "unmet", reason: "The report says the migration was skipped." }, true)).toEqual({ ok: { task: 7, recorded: true } });
  // A replayed run, even with another verdict, changes nothing.
  expect(await tool(h, "grading_record", { task: 7, verdict: "met", reason: "Done." }, true)).toEqual({ ok: { task: 7, recorded: false } });
  expect(await tool(h, "grading_line", { task: 7 })).toEqual({ ok: { text: "Not met: The report says the migration was skipped.", tone: "bad", verdict: "unmet", reason: "The report says the migration was skipped.", at: expect.any(String) } });
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_grading.grades")).rows[0]?.n).toBe(1);
});

test("a grade needs a number, a verdict and a short reason", async () => {
  h = await gradingWorld();
  expect(await tool(h, "grading_record", { task: 0, verdict: "met", reason: "x" })).toEqual({ error: expect.stringContaining("task is") });
  expect(await tool(h, "grading_record", { task: 1, verdict: "held", reason: "x" })).toEqual({ error: expect.stringContaining("met or unmet") });
  expect(await tool(h, "grading_record", { task: 1, verdict: "met", reason: "" })).toEqual({ error: expect.stringContaining("reason") });
});

test("the grader's routine reads closed tasks and nothing is held or sent back", async () => {
  h = await gradingWorld();
  const rows = (await h.db.owner.pool.query("select key, task_template from core.schedules where key like 'grading.%'")).rows;
  expect(rows.map((r) => r.key)).toContain("grading.grade");
  const granted = (await h.db.owner.pool.query("select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'grader'")).rows.map((r) => r.tool);
  expect(granted).toEqual(["grading_record"]);
});

test("grading's one line is declared for the task drawer over its own read tool", () => {
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const [line] = r.manifest.contributes?.["board.task_lines?"] ?? [];
  expect(line).toEqual({ id: "grade", label: "Check", connection: "grading", tool: "grading_line" });
  expect(r.manifest.connections?.grading?.tools?.read).toContain("grading_line");
});
