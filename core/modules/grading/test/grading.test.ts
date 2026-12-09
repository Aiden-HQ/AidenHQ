import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { resetSettings, sharedWorld, truncateModules } from "../../../test/shared-world.ts";
import { gradingWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
const fresh = sharedWorld(() => gradingWorld(), async (w) => (await truncateModules(w, "grading"), await resetSettings(w)));
let h: HostWorld;

async function tool(x: HostWorld, name: string, args: unknown, agent = false) {
  const ref = agent ? { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("grading", `tool:grading.${name}`, args, 20_000, { bound: { connection: "grading", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}

test("a closed task is graded once and its line shows", async () => {
  h = await fresh();
  expect(await tool(h, "grading_line", { task: 7 })).toEqual({ ok: null });
  expect(await tool(h, "grading_record", { task: 7, verdict: "unmet", reason: "The report says the migration was skipped." }, true)).toEqual({ ok: { task: 7, recorded: true } });
  // A replayed run, even with another verdict, changes nothing.
  expect(await tool(h, "grading_record", { task: 7, verdict: "met", reason: "Done." }, true)).toEqual({ ok: { task: 7, recorded: false } });
  expect(await tool(h, "grading_line", { task: 7 })).toEqual({ ok: { text: "Not met: The report says the migration was skipped.", tone: "bad", verdict: "unmet", reason: "The report says the migration was skipped.", at: expect.any(String) } });
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_grading.grades")).rows[0]?.n).toBe(1);
});

test("a grade needs a number, a verdict and a short reason", async () => {
  h = await fresh();
  expect(await tool(h, "grading_record", { task: 0, verdict: "met", reason: "x" })).toEqual({ error: expect.stringContaining("task is") });
  expect(await tool(h, "grading_record", { task: 1, verdict: "held", reason: "x" })).toEqual({ error: expect.stringContaining("met or unmet") });
  expect(await tool(h, "grading_record", { task: 1, verdict: "met", reason: "" })).toEqual({ error: expect.stringContaining("reason") });
});

test("the grader's routine reads closed tasks and nothing is held or sent back", async () => {
  h = await fresh();
  const rows = (await h.db.owner.pool.query("select key, task_template from core.schedules where key like 'grading.%'")).rows;
  expect(rows.map((r) => r.key)).toContain("grading.grade");
  const granted = (await h.db.owner.pool.query("select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'grader'")).rows.map((r) => r.tool);
  expect(granted).toEqual(["grading_record"]);
});

test("the facts decide first: a task closed on a run that did not finish is unmet in code, and only a finished, reported one reaches the grader", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  const number = async (t: string) => Number((await x.q("select number from core.tasks where id = $1", [t]))[0]?.number);
  // The run stopped before finishing and closed its task: graded unmet with why, and the grader is not woken for it.
  x.bodies.set(worker, async () => ({ close: "done", unfinished: "stopped for making no progress" }));
  const stopped = await x.task(worker, { title: "Check in" });
  await x.settled(stopped);
  const n1 = await number(stopped);
  await until("the facts' grade", async () => (await tool(x, "grading_line", { task: n1 })).ok !== null);
  expect(await tool(x, "grading_line", { task: n1 })).toEqual({ ok: expect.objectContaining({ verdict: "unmet", reason: "The agent's last run on it did not finish: stopped for making no progress" }) });
  // A finished run that reported: the grader's routine gets it to judge.
  x.bodies.set(worker, async () => ({ reply: "Deployed and checked.", close: "done" }));
  const done = await x.task(worker, { title: "Deploy" });
  await x.settled(done);
  const n2 = await number(done);
  const graderInputs = async () => (await x.q("select i.body from core.inputs i join core.agents a on a.id = i.agent_id where a.key = 'grader'")).map((r) => r.body as { body?: { number?: number } });
  await until("the grader's input", async () => (await graderInputs()).some((b) => b.body?.number === n2));
  expect((await graderInputs()).some((b) => b.body?.number === n1)).toBe(false);
  // A run that closed silently left no report: nothing to read, so nobody grades it.
  x.bodies.set(worker, async () => ({ close: "done" }));
  const silent = await x.task(worker, { title: "Tidy" });
  await x.settled(silent);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [silent]);
  expect(ev?.body).toEqual({ number: await number(silent), data: { holds_write: false, reported: false, last_run: "done", last_why: null } });
});

test("grading's one line is declared for the task drawer over its own read tool", () => {
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const [line] = r.manifest.contributes?.["board.task_lines?"] ?? [];
  expect(line).toEqual({ id: "grade", label: "Check", connection: "grading", tool: "grading_line" });
  expect(r.manifest.connections?.grading?.tools?.read).toContain("grading_line");
});
