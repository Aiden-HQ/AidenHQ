import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { close, comment, stop } from "../../../src/work/index.ts";
import { gradingWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
const fresh = sharedWorld(() => gradingWorld());
let h: HostWorld;

async function tool(x: HostWorld, name: string, args: unknown, agent = false) {
  const ref = agent ? { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("grading", `tool:grading.${name}`, args, 20_000, { bound: { connection: "grading", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}

const numberOf = async (x: HostWorld, task: string) => Number((await x.q("select number from core.tasks where id = $1", [task]))[0]?.number);
const graderInputs = async (x: HostWorld) => (await x.q("select i.body from core.inputs i join core.agents a on a.id = i.agent_id where a.key = 'grader'")).map((r) => r.body as { body?: { number?: number } });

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

test("the grader can only record a grade", async () => {
  h = await fresh();
  const granted = (await h.db.owner.pool.query("select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'grader'")).rows.map((r) => r.tool);
  expect(granted).toEqual(["grading_record"]);
});

test("the facts decide first: a task closed on a run that did not finish is unmet in code, and only a finished, reported one reaches the grader", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  // The run stopped before finishing and closed its task: graded unmet with why, and the grader is not woken for it.
  x.bodies.set(worker, async () => ({ close: "done", unfinished: { why: "stopped for making no progress", code: "failed" as const, cause: "failed" } }));
  const stopped = await x.task(worker, { title: "Check in" });
  await x.settled(stopped);
  const n1 = await numberOf(x, stopped);
  await until("the facts' grade", async () => (await tool(x, "grading_line", { task: n1 })).ok !== null);
  expect(await tool(x, "grading_line", { task: n1 })).toEqual({ ok: expect.objectContaining({ verdict: "unmet", reason: "The agent's last run on it did not finish: stopped for making no progress" }) });
  // A finished run that reported: the grader's routine gets it to judge.
  x.bodies.set(worker, async () => ({ reply: "Deployed and checked.", close: "done" }));
  // A routine's own run is not graded, however it ended.
  const routine = await x.task(worker, { title: "Hourly check", by: { kind: "schedule", schedule: randomUUID() } });
  await x.settled(routine);
  const done = await x.task(worker, { title: "Deploy" });
  await x.settled(done);
  const n2 = await numberOf(x, done);
  const n3 = await numberOf(x, routine);
  await until("the grader's input", async () => (await graderInputs(x)).some((b) => b.body?.number === n2));
  expect((await graderInputs(x)).some((b) => b.body?.number === n3)).toBe(false);
  expect((await graderInputs(x)).some((b) => b.body?.number === n1)).toBe(false);
  // A run that closed silently left no report: nothing to read, so nobody grades it.
  x.bodies.set(worker, async () => ({ close: "done" }));
  const silent = await x.task(worker, { title: "Tidy" });
  await x.settled(silent);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [silent]);
  expect(ev?.body).toEqual({ number: await numberOf(x, silent), data: { scheduled: false, holds_write: false, reported: false, last_run: "done", last_why: null }, labels: [], filings: [] });
});

test("a reported task closed while a later run is active is graded on the finished run", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  // The first run finishes done and leaves a report while the task stays open.
  x.bodies.set(worker, async () => ({ reply: "Deployed and checked." }));
  const task = await x.task(worker, { title: "Deploy" });
  await x.settled(task);
  expect((await x.attempts(task)).map((r) => r.state)).toEqual(["done"]);
  expect((await x.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("open");
  // A follow-up run starts and blocks, then the task closes while it is active.
  const inside = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  x.bodies.set(worker, async () => {
    inside.resolve();
    await hold.promise;
    return {};
  });
  await x.tx((w) => comment(w, task, { body: "Check the rollout.", by: x.owner }));
  await inside.promise;
  await until("the follow-up run is active", async () => (await x.attempts(task)).some((r) => r.state === "running"));
  await x.tx((w) => close(w, task, "done", x.owner));
  hold.resolve();
  const taskNumber = await numberOf(x, task);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [task]);
  expect(ev?.body).toMatchObject({ number: taskNumber, data: { holds_write: false, reported: true, last_run: "done", last_why: null } });
  // The grader's routine gets the reported task to judge.
  await x.core.pass();
  await until("the grader's input", async () => (await graderInputs(x)).some((b) => b.body?.number === taskNumber));
});

test("a task whose only run is superseded by the close stays superseded and is not graded", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  const inside = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  x.bodies.set(worker, async () => {
    inside.resolve();
    await hold.promise;
    return {};
  });
  const task = await x.task(worker, { title: "In flight" });
  await inside.promise;
  await until("the run is active", async () => (await x.attempts(task)).some((r) => r.state === "running"));
  await x.tx((w) => close(w, task, "done", x.owner));
  hold.resolve();
  await x.settled(task);
  const taskNumber = await numberOf(x, task);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [task]);
  expect(ev?.body).toMatchObject({ number: taskNumber, data: { holds_write: false, reported: false, last_run: "superseded" } });
  // No finished run means nothing to grade: neither the facts' hand nor the grader's routine acts.
  await x.core.pass();
  expect((await graderInputs(x)).some((b) => b.body?.number === taskNumber)).toBe(false);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_grading.grades where task = $1", [taskNumber])).rows[0]?.n).toBe(0);
});

test("a follow-up run the owner stopped stays the latest outcome when the task closes", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  // The first run finishes done and leaves a report while the task stays open.
  x.bodies.set(worker, async () => ({ reply: "Deployed and checked." }));
  const task = await x.task(worker, { title: "Deploy" });
  await x.settled(task);
  // A follow-up run starts, and the owner stops it before the task closes.
  const inside = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  x.bodies.set(worker, async () => {
    inside.resolve();
    await hold.promise;
    return {};
  });
  await x.tx((w) => comment(w, task, { body: "Check the rollout.", by: x.owner }));
  await inside.promise;
  await until("the follow-up run is active", async () => (await x.attempts(task)).some((r) => r.state === "running"));
  expect(await x.tx((w) => stop(w, task, x.owner))).toBe(true);
  hold.resolve();
  // The task closes later with no live run: the stopped follow-up is its latest outcome, not the older report.
  await x.tx((w) => close(w, task, "done", x.owner));
  const taskNumber = await numberOf(x, task);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [task]);
  expect(ev?.body).toMatchObject({ number: taskNumber, data: { holds_write: false, reported: true, last_run: "superseded" } });
  await x.core.pass();
  expect((await graderInputs(x)).some((b) => b.body?.number === taskNumber)).toBe(false);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_grading.grades where task = $1", [taskNumber])).rows[0]?.n).toBe(0);
});

test("closing while a new run is active skips only that run, not an earlier stopped one", async () => {
  h = await fresh();
  const x = h;
  const worker = await x.agent("worker");
  // The first run finishes done and leaves a report while the task stays open.
  x.bodies.set(worker, async () => ({ reply: "Deployed and checked." }));
  const task = await x.task(worker, { title: "Deploy" });
  await x.settled(task);
  // A follow-up run starts, and the owner stops it.
  const first = Promise.withResolvers<void>();
  const holdFirst = Promise.withResolvers<void>();
  x.bodies.set(worker, async () => {
    first.resolve();
    await holdFirst.promise;
    return {};
  });
  await x.tx((w) => comment(w, task, { body: "Check the rollout.", by: x.owner }));
  await first.promise;
  await until("the follow-up run is active", async () => (await x.attempts(task)).some((r) => r.state === "running"));
  expect(await x.tx((w) => stop(w, task, x.owner))).toBe(true);
  holdFirst.resolve();
  // A new run starts and blocks, and the task closes while it is active.
  const second = Promise.withResolvers<void>();
  const holdSecond = Promise.withResolvers<void>();
  x.bodies.set(worker, async () => {
    second.resolve();
    await holdSecond.promise;
    return {};
  });
  await x.tx((w) => comment(w, task, { body: "One more look.", by: x.owner }));
  await second.promise;
  await until("the new run is active", async () => (await x.attempts(task)).some((r) => r.state === "running"));
  await x.tx((w) => close(w, task, "done", x.owner));
  holdSecond.resolve();
  const taskNumber = await numberOf(x, task);
  const [ev] = await x.q("select body from events.log where kind = 'task.done' and task_id = $1", [task]);
  // The close skipped only its own run; the stopped run is the latest remaining attempt, not the older report.
  expect(ev?.body).toMatchObject({ number: taskNumber, data: { holds_write: false, reported: true, last_run: "superseded" } });
  await x.core.pass();
  expect((await graderInputs(x)).some((b) => b.body?.number === taskNumber)).toBe(false);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_grading.grades where task = $1", [taskNumber])).rows[0]?.n).toBe(0);
});

test("grading's one line is declared for the task drawer over its own read tool", () => {
  const r = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const [line] = r.manifest.contributes?.["board.task_lines?"] ?? [];
  expect(line).toEqual({ id: "grade", label: "Check", connection: "grading", tool: "grading_line" });
  expect(r.manifest.connections?.grading?.tools?.read).toContain("grading_line");
});
