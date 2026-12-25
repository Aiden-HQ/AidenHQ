import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentId, DIRECT_TOOLS, SandboxId, WorkspaceId, type TaskId } from "../../src/kinds/index.ts";
import { PolicyRefused } from "../../src/policy/index.ts";
import { codeHostFor, gitCache, localCodeHost, type CodeHost, type PublishFacts } from "../../src/sandbox/index.ts";
import { agentReview, createTask, enqueue, itemOwner, resumeWait, startChat, startScheduler } from "../../src/work/index.ts";
import { sh } from "../box-world.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { stagedRef } from "../staged-ref.ts";
import { until } from "../until.ts";

// An agent box's MCP calls (ADR 0024) act as the attempt that holds its work item while that attempt waits: the loop's own
// tools, its grants and gates, every write detached, and what a call leaves for the finish kept on the box's row. An Engineer's
// `code.publish` is such a call: it pushes a branch its computer uploaded (a bundle the kernel stages per run and branch) through
// code.publish's write record, scope, publish rules, review and executor. No computer here: the world's stub launcher keeps every box
// launching. Real git, local bare remotes.

// How many identical calls in a row the run tolerates before refusing the next.
const REPEAT_MAX = 5;
let w: LoopWorld | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

// The agent box the run waits on (set by `onItsBox`).
let SBX: SandboxId;

// The agent box an attempt on `task` waits on, and the caller its MCP calls come from.
async function onItsBox(l: LoopWorld, task: TaskId) {
  const row = await until("the run waits on its box", async () => (await l.q("select s.id, s.wait, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  SBX = SandboxId.parse(row.id);
  const item = String(row.work_item);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const ac = l.core.agentCalls;
  const ref = owner.ref;
  if (!ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = (untrusted = false) => ({ ws: WorkspaceId.parse(l.ws), sandbox: SBX, gen: 1, kind: "session" as const, ref, item, untrusted, envelope: null });
  return { wait: String(row.wait), item, ac, caller };
}

// An agent whose attempt on a task waits on its agent box.
async function waiting(l: LoopWorld, more?: (agent: AgentId) => Promise<void>) {
  const agent = await l.agent("aiden");
  await l.tool(agent, "gh", "pr_read", { schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } });
  await l.tool(agent, "gh", "pr_comment", { access: "write", fenced: false });
  await more?.(agent);
  const task = await l.task(agent, { title: "Look into it" });
  const { wait, item, ac, caller } = await onItsBox(l, task);
  // The attempt lends a box its calls only while it waits on that box: `offBox` moves its wait elsewhere (a reply), `onBox` back.
  const setWait = (name: string) => l.q("update core.attempts set waiting = jsonb_set(waiting, '{name}', to_jsonb($2::text)) where task_id = $1 and state = 'running'", [task, name]);
  const onBox = () => setWait(wait);
  const offBox = () => setWait("reply");
  const state = async () => ((await l.q("select run_state from core.sandboxes where id = $1", [SBX]))[0]?.run_state ?? {}) as Record<string, unknown> & { calls: number; failing: number };
  return { agent, task, item, ac, caller, state, onBox, offBox };
}

test("a box's calls run the loop's tools as the attempt, detach writes, and keep the close for the finish", async () => {
  const sent: { tool: string; args: unknown }[] = [];
  w = await loopWorld({ manualBoxes: true, executor: { execute: async (x) => (sent.push({ tool: x.tool, args: x.args }), { outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, state, task, onBox, offBox } = await waiting(l);
  // An attempt waiting on anything but this box (here, a reply) lends it nothing.
  await offBox();
  expect(await ac.tools(caller())).toBeUndefined();
  expect((await ac.call(caller(), "core__task_comment", { body: "not yet" })).text).toContain("stale_authority");
  await onBox();

  const names = (await ac.tools(caller()))?.map((t) => t.name) ?? [];
  expect(names).toContain("gh__pr_read");
  expect(names).toContain("gh__pr_comment");
  expect(names).toContain("core__task_handoff");
  // `ask` never holds the call: it posts the question with its choices and the answer wakes the task. No coding tool.
  expect(names).toContain("core__ask");
  // Under the direct cap every tool is listed, and there is no tail.
  expect(names).not.toContain("core__tool_call");

  // A read, fenced as the loop fences it.
  const read = await ac.call(caller(), "gh__pr_read", { q: "x" });
  expect(read.isError).toBe(false);
  expect(read.text).toContain("read gh.pr_read");
  expect(read.text).toContain("<untrusted-data");
  // Arguments are checked against the tool's schema, as the loop checks them.
  const bad = await ac.call(caller(), "gh__pr_read", { q: 5 });
  expect(bad.isError).toBe(true);
  expect(bad.text).toStartWith("error: schema:");
  // A call whose arguments an upstream dropped (`{}`) names the missing field instead of running with none.
  const empty = await ac.call(caller(), "gh__pr_read", {});
  expect(empty.isError).toBe(true);
  expect(empty.text).toStartWith("error: schema:");
  expect(empty.text).toContain("q");
  const asked = await ac.call(caller(), "core__ask", { question: "Which venue?", questions: [{ question: "Which venue?", options: ["Hilltop", "Lakeside"] }] });
  expect(asked.isError).toBe(false);
  expect(asked.text).toContain("end your turn");
  expect((await l.comments(task as TaskId)).map((c) => c.body).join("\n")).toContain("aidenhq-questions");

  // A write goes through the write record and is sent, signed by the core's path.
  const wrote = await ac.call(caller(), "gh__pr_comment", { q: "hi" });
  expect(wrote.isError).toBe(false);
  expect(sent.map((s) => s.tool)).toEqual(["pr_comment"]);

  // A core tool acts as the attempt; a close of its own task is kept for the finish, with its note. A comment on its own task is
  // part of the run's one reply, kept for the finish too; a note is posted now.
  const own = await ac.call(caller(), "core__task_comment", { body: "progress so far" });
  expect([own.isError, own.text]).toEqual([false, expect.stringContaining("part of your one reply")]);
  expect((await l.comments(task as TaskId)).map((c) => c.body)).not.toContain("progress so far");
  expect((await ac.call(caller(), "core__task_comment", { body: "a line for the record", note: true })).isError).toBe(false);
  expect((await l.comments(task as TaskId)).map((c) => c.body)).toContain("a line for the record");
  const closed = await ac.call(caller(), "core__task_close", { status: "done", note: "All done." });
  expect(closed.text).toContain("closes as done");
  // The question asked above is armed: its answer wakes the task.
  // What it read and that it changed something are kept too, for a scheduled run's close note.
  expect(await state()).toMatchObject({ close: "done", closeNote: "All done.", reported: "progress so far", worked: true, armed: true, created: 0, advice: 0, reads: ["gh.pr_read"], wrote: true });
  // The advisor cap counts the whole run, across its calls: a run that used its five is refused the sixth.
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '5') where id = $1", [SBX]);
  const advice = await ac.call(caller(), "core__advisor_ask", { question: "Which way?", context: "x".repeat(400) });
  expect(advice.text).toContain("advisor_limit");
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '0') where id = $1", [SBX]);
  // The latest close stands whole: a later one with no note drops the earlier note.
  await ac.call(caller(), "core__task_close", { status: "cancelled" });
  expect(await state()).toMatchObject({ close: "cancelled", worked: true, armed: true, created: 0, advice: 0, reads: ["gh.pr_read"], wrote: true });
}, 30_000);

test("task_retry_later keeps a standing event snapshot unacked and reruns the same inputs until a run finishes", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const agent = await l.agent("biller");
  const note = "gmail_read_thread failed for invoice two";
  // With its subscription in one transaction, as the kernel files it: the scheduler closes a standing task no routine holds.
  const task = await l.tx(async (x) => {
    const id = await createTask(x, {
      title: "routine biller",
      body: "Triage every delivered invoice mail.",
      assignee: { agent },
      by: { kind: "schedule", schedule: "00000000-0000-4000-8000-000000000001", standing: true },
      authority: "owner",
      tools: ["slack.read", "core.task_comment"],
      quiet: true,
    });
    await x.tx.query("insert into core.subscriptions (workspace_id, agent_id, task_id, routine) values ($1, $2, $3, 'billing.invoices')", [l.ws, agent, id]);
    return id;
  });
  const event = (id: string, text: string) => ({
    sender: { kind: "connector" as const, connection: "attesting", externalId: id, attestedOwner: false },
    authority: "external" as const,
    body: { kind: "event", position: id.slice(1), source: "attesting", event: "message", body: { id, text } },
  });
  await l.tx(async (x) => {
    await enqueue(x, { agent, task, key: "event:1", tools: ["slack.read", "core.task_comment"], hold: true, input: event("i1", "invoice one") });
    await enqueue(x, { agent, task, key: "event:2", tools: ["slack.read", "core.task_comment"], input: event("i2", "invoice two") });
  });
  const Box = z.object({ id: z.string(), wait: z.string(), gen: z.number(), work_item: z.string(), spec: z.looseObject({ fullPrompt: z.string() }) });
  const boxes = async () => (await l.q("select id, wait, gen, work_item, spec || coalesce(texts, '{}'::jsonb) as spec from core.sandboxes where task_id = $1 and spec->>'mode' = 'agent' order by created_at", [task])).map((r) => Box.parse(r));
  const nextBox = (n: number) =>
    until(`box ${n} waits on its run`, async () => {
      const rows = await boxes();
      const box = rows[n - 1];
      if (rows.length !== n || !box) return undefined;
      const waiting = await l.q("select 1 from core.attempts where task_id = $1 and state = 'running' and waiting->>'name' = $2", [task, box.wait]);
      return waiting.length ? box : undefined;
    });
  const first = await nextBox(1);
  expect(first.spec.fullPrompt).toContain("invoice one");
  expect(first.spec.fullPrompt).toContain("invoice two");
  const ac = l.core.agentCalls;
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), first.work_item));
  if (!ac || !owner.ref) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(first.id), gen: first.gen, kind: "session" as const, ref: owner.ref, item: first.work_item, untrusted: false, envelope: null };
  const names = (await ac.tools(caller))?.map((t) => t.name) ?? [];
  expect(names).toContain("core__task_retry_later");
  expect(names).not.toContain("core__task_get");
  expect((await ac.call(caller, "core__task_retry_later", { note: "   " }, "retry-blank")).text).toStartWith("error: schema:");
  expect((await ac.call(caller, "core__task_comment", { body: "Holding the whole snapshot for a retry." }, "progress-1")).isError).toBe(false);
  expect(await l.comments(task)).toEqual([]);
  const retried = await ac.call(caller, "core__task_retry_later", { note }, "retry-1");
  expect(retried.isError).toBe(false);
  expect(retried.text).toContain("unfinished");
  expect(z.looseObject({ retryLater: z.string().optional(), close: z.string().optional() }).parse((await l.q("select run_state from core.sandboxes where id = $1", [first.id]))[0]?.run_state)).toMatchObject({ retryLater: note });
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("open");

  const finishBox = async (box: typeof first, result: Record<string, unknown>) =>
    l.tx(async (t) => {
      await t.tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1", [box.id, JSON.stringify(result)]);
      await resumeWait(t, box.wait, { exited: true });
    });
  await finishBox(first, { exit: "done", final: "NO_REPLY", harnessSession: "thread-1" });
  await l.settled(task, 1);
  const attempts = await l.q("select state, why, outcome->>'code' as code, work_item, handled from core.attempts where task_id = $1 order by started_at", [task]);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ state: "failed", why: note, code: "retry_later", work_item: first.work_item });
  expect(String(attempts[0]?.handled)).toBe("2");
  const pending = await l.pending(agent, task);
  expect(String(pending?.acked)).toBe("0");
  expect(pending?.item).toBe(first.work_item);
  expect(pending?.failed_rev).toBeNull();
  expect(pending?.live_run).toBeNull();
  const due = Number((await l.q("select extract(epoch from due_at) * 1000 as due from core.pending where agent_id = $1 and task_id = $2", [agent, task]))[0]?.due);
  expect(due).toBeGreaterThan(Date.now() + l.clock.offsetMs);
  const item = (await l.q("select to_rev from core.work_items where id = $1", [first.work_item]))[0];
  expect(String(item?.to_rev)).toBe("2");
  expect(await l.comments(task)).toEqual([expect.objectContaining({ body: "Holding the whole snapshot for a retry." })]);
  expect(await l.events("notice.owner")).toEqual([]);
  expect(await l.events("attempt.retry")).toEqual([]);

  // New immediate input extends the retained item without moving its retry deadline or spawning ahead of it; input due
  // at a later slot stays out of the retried snapshot until that slot.
  await l.tx((x) => enqueue(x, { agent, task, key: "event:3", tools: ["slack.read", "core.task_comment"], input: event("i3", "invoice three") }));
  const laterDue = new Date(Math.floor((due + 600_000) / 1000) * 1000);
  await l.tx((x) => enqueue(x, { agent, task, key: "event:4", due: laterDue, tools: ["slack.read", "core.task_comment"], input: event("i4", "invoice four") }));
  const extended = await l.pending(agent, task);
  expect(extended?.item).toBe(first.work_item);
  expect(String(extended?.revision)).toBe("4");
  expect(new Date(String(extended?.due_at)).getTime()).toBe(new Date(String(pending?.due_at)).getTime());
  expect(await l.attempts(task)).toHaveLength(1);

  l.clock.offsetMs += Math.max(0, due - (Date.now() + l.clock.offsetMs)) + 1_000;
  await l.core.pass();
  const second = await nextBox(2);
  expect(second.work_item).toBe(first.work_item);
  expect(second.spec.fullPrompt).toContain("invoice one");
  expect(second.spec.fullPrompt).toContain("invoice two");
  expect(second.spec.fullPrompt).toContain("invoice three");
  expect(second.spec.fullPrompt).not.toContain("invoice four");
  await finishBox(second, { exit: "done", final: "Done.", harnessSession: "thread-2" });
  await l.settled(task, 2);
  const doneAttempts = await l.q("select state, work_item, handled from core.attempts where task_id = $1 order by started_at", [task]);
  expect(doneAttempts.map((r) => r.state)).toEqual(["failed", "done"]);
  expect(doneAttempts[1]?.work_item).toBe(first.work_item);
  expect(String(doneAttempts[1]?.handled)).toBe("3");
  const waiting = await l.pending(agent, task);
  expect(String(waiting?.acked)).toBe("3");
  expect(String(waiting?.revision)).toBe("4");
  expect(waiting?.item).toBeNull();
  expect(waiting?.failed_rev).toBeNull();
  expect(new Date(String(waiting?.due_at)).getTime()).toBe(laterDue.getTime());
  expect(await l.attempts(task)).toHaveLength(2);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("open");

  // The later-scheduled event runs on its own at its slot, over only the unacknowledged input.
  l.clock.offsetMs += Math.max(0, laterDue.getTime() - (Date.now() + l.clock.offsetMs)) + 1_000;
  await l.core.pass();
  const third = await nextBox(3);
  expect(third.work_item).not.toBe(first.work_item);
  expect(third.spec.fullPrompt).toContain("invoice four");
  expect(third.spec.fullPrompt).not.toContain("invoice one");
  expect(third.spec.fullPrompt).not.toContain("invoice two");
  expect(third.spec.fullPrompt).not.toContain("invoice three");
  await finishBox(third, { exit: "done", final: "Done.", harnessSession: "thread-3" });
  await l.settled(task, 3);
  const after = await l.pending(agent, task);
  expect(String(after?.acked)).toBe("4");
  expect(after?.item).toBeNull();
  expect(after?.failed_rev).toBeNull();
  expect((await l.attempts(task)).length).toBe(3);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("open");
}, 30_000);

test("task_retry_later is not offered in an owner chat", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "Are you there?"));
  if ("code" in made) throw new Error(made.why);
  const row = await until("the chat box waits", async () => (await l.q("select s.id, s.wait, s.gen, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [made.task]))[0]);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), String(row.work_item)));
  const ac = l.core.agentCalls;
  if (!ac || !owner.ref) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(String(row.id)), gen: Number(row.gen), kind: "session" as const, ref: owner.ref, item: String(row.work_item), untrusted: false, envelope: null };
  expect((await ac.tools(caller))?.map((t) => t.name)).not.toContain("core__task_retry_later");
  expect((await ac.call(caller, "core__task_retry_later", { note: "wait" })).text).toContain("unknown_tool");
}, 30_000);

test("the same call answered the same way four times in a row is not run a fifth time and marks the run looped; failing calls are counted", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, state, task, onBox } = await waiting(l);
  await onBox();
  // Arguments dropped upstream: every call reached its tool as the same `{}` and got the same answer.
  for (let i = 1; i < REPEAT_MAX; i++) expect((await ac.call(caller(), "core__task_get", {})).isError).toBe(false);
  const fifth = await ac.call(caller(), "core__task_get", {});
  expect(fifth.isError).toBe(true);
  expect(fifth.text).toStartWith("error: repeated_call:");
  expect(await state()).toMatchObject({ calls: REPEAT_MAX, failing: 1, looped: `the same tool call got the same answer ${REPEAT_MAX - 1} times in a row and was made again` });
  // Not run again: a write repeated past the limit is not made a fifth time.
  let sent = 0;
  for (let i = 0; i < REPEAT_MAX; i++) if (!(await ac.call(caller(), "core__task_comment", { body: "same words", note: true })).isError) sent++;
  expect(sent).toBe(REPEAT_MAX - 1);
  expect((await l.comments(task as TaskId)).filter((c) => c.body === "same words")).toHaveLength(REPEAT_MAX - 1);
  // Another call answers as usual and ends the streak of failures; failing calls in a row are counted for the finish.
  expect((await ac.call(caller(), "gh__pr_read", { q: "x" })).isError).toBe(false);
  expect((await state()).failing).toBe(0);
  await ac.call(caller(), "gh__pr_read", {});
  await ac.call(caller(), "gh__nope", {});
  expect(await state()).toMatchObject({ calls: 2 * REPEAT_MAX + 3, failing: 2 });
}, 30_000);

test("a retried MCP request replays its first answer, not the handler against newer state", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, onBox } = await waiting(l);
  await onBox();
  // The run has spent its advisor slots: the first request is refused for it.
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '5') where id = $1", [SBX]);
  const first = await ac.call(caller(), "core__advisor_ask", { question: "Which way?", context: "x".repeat(400) }, "9");
  expect(first.text).toContain("advisor_limit");
  // The slot comes back (or the run state moves on) before the retry: the retried request still gets its first answer.
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '0') where id = $1", [SBX]);
  const retried = await ac.call(caller(), "core__advisor_ask", { question: "Which way?", context: "x".repeat(400) }, "9");
  expect(retried.isError).toBe(true);
  expect(retried.text).toBe(first.text);
}, 30_000);

test("an error that merely says no longer holds is not a lost task", async () => {
  w = await loopWorld({ manualBoxes: true, reads: () => { throw new Error("the cache no longer holds that page"); } });
  const l = w;
  const { ac, caller, onBox } = await waiting(l);
  await onBox();
  const r = await ac.call(caller(), "gh__pr_read", { q: "x" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("error: failed:");
  expect(r.text).not.toContain("stale_authority");
  // A tool that ran and failed is recorded as failed, not as the tool's own refusal.
  expect(await l.q("select failure from core.tool_calls where tool = 'pr_read'")).toEqual([{ failure: "failed" }]);
}, 30_000);

test("the advisor cap holds across the turns of one run", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, onBox } = await waiting(l);
  await onBox();
  // An earlier turn's box (a pause, a markup retry) of the same work item used the five: this turn's box starts from them.
  await l.db.owner.tx(async (t) => {
    await t.query("create temp table prev on commit drop as select * from core.sandboxes where id = $1", [SBX]);
    await t.query("update prev set id = 'sbx_earlier_turn', state = 'exited', run_state = '{\"advice\": 5}'::jsonb");
    await t.query("insert into core.sandboxes select * from prev");
  });
  const r = await ac.call(caller(), "core__advisor_ask", { question: "Which way?", context: "x".repeat(400) });
  expect(r.text).toContain("advisor_limit");
}, 30_000);

test("answers are journaled as rows: the newest 16 are readable, the last 200 steps stay applied, and a box from before the journal still replays", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, state, task, onBox } = await waiting(l);
  await onBox();
  const said = () => l.comments(task as TaskId).then((cs) => cs.filter((c) => c.body.startsWith("n")).length);
  for (let i = 0; i < 20; i++) await ac.call(caller(), "core__task_comment", { body: `n${i}`, note: true }, `a${i}`);
  expect(await said()).toBe(20);
  // The run's state carries no journal; the rows keep the newest 16 answers and every step.
  expect(await state()).toMatchObject({ calls: 20 });
  expect((await state()).answers).toBeUndefined();
  expect(await l.q("select count(*)::int as n from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 20 }]);
  // Past a block of 50 steps the text outside the window is dropped, the steps stay.
  for (let i = 20; i < 50; i++) await ac.call(caller(), "core__task_comment", { body: `n${i}`, note: true }, `a${i}`);
  expect(await l.q("select count(*)::int as n, count(text)::int as kept from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 50, kept: 16 }]);
  // A retry of the newest replays its answer; one past the window is still applied, so it does not run twice.
  await ac.call(caller(), "core__task_comment", { body: "n49", note: true }, "a49");
  await ac.call(caller(), "core__task_comment", { body: "n0", note: true }, "a0");
  expect(await said()).toBe(50);
  expect(await l.q("select count(*)::int as n from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 50 }]);

  // A box that journaled in its run state before the rows existed still replays and never applies a step twice.
  await ac.call(caller(), "core__task_comment", { body: "n20", note: true }, "old");
  const [row] = await l.q("select step, text, is_error from core.sandbox_answers where sandbox = $1 and step like '%:old:%'", [SBX]);
  await l.q("delete from core.sandbox_answers where sandbox = $1 and step = $2", [SBX, row?.step]);
  await l.q("update core.sandboxes set run_state = run_state || $2::jsonb where id = $1", [SBX, JSON.stringify({ applied: [row?.step], answers: { [String(row?.step)]: { text: row?.text, isError: row?.is_error } } })]);
  expect((await ac.call(caller(), "core__task_comment", { body: "n20", note: true }, "old")).text).toBe(row?.text);
  expect(await said()).toBe(51);
}, 30_000);

test("a retried MCP request is the same step: it files and says nothing a second time", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task, onBox } = await waiting(l);
  await onBox();
  const said = () => l.comments(task as TaskId).then((cs) => cs.filter((c) => c.body === "once").length);
  expect((await ac.call(caller(), "core__task_comment", { body: "once", note: true }, "7")).isError).toBe(false);
  expect((await ac.call(caller(), "core__task_comment", { body: "once", note: true }, "7")).isError).toBe(false);
  expect(await said()).toBe(1);
  // Another request, even with the same words, is another call.
  await ac.call(caller(), "core__task_comment", { body: "once", note: true }, "8");
  expect(await said()).toBe(2);
}, 30_000);

test("an untrusted run gets only the core's tools, and a run that lost its task acts on nothing", async () => {
  const sent: string[] = [];
  w = await loopWorld({ manualBoxes: true, executor: { execute: async (x) => (sent.push(x.tool), { outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task, agent, onBox } = await waiting(l);
  await onBox();
  const untrusted = (await ac.tools(caller(true)))?.map((t) => t.name) ?? [];
  expect(untrusted.every((n) => n.startsWith("core__"))).toBe(true);
  expect((await ac.call(caller(true), "gh__pr_read", { q: "x" })).text).toContain("unknown_tool");

  // A relaunch retires the box's old generation: a call it still makes writes nothing, though the attempt is unchanged.
  await l.q("update core.sandboxes set gen = 2 where id = $1", [SBX]);
  const retired = await ac.call(caller(), "core__task_comment", { body: "from a retired box" });
  expect(retired.isError).toBe(true);
  expect((await l.comments(task as TaskId)).map((x) => x.body)).not.toContain("from a retired box");
  expect((await ac.call(caller(), "gh__pr_comment", { q: "hi" })).isError).toBe(true);
  expect(sent).toEqual([]);
  // Reads too: a retired generation is offered nothing.
  expect(await ac.tools(caller())).toBeUndefined();
  await l.q("update core.sandboxes set gen = 1 where id = $1", [SBX]);

  // Reassigned away: the attempt no longer holds the task.
  const other = await l.agent("other");
  await l.q("update core.tasks set assignee_agent_id = $2 where id = $1", [task, AgentId.parse(other)]);
  const r = await ac.call(caller(), "gh__pr_comment", { q: "hi" });
  expect(r.isError).toBe(true);
  const c = await ac.call(caller(), "core__task_comment", { body: "late words" });
  expect(c.isError).toBe(true);
  expect((await l.comments(task as TaskId)).map((x) => x.body)).not.toContain("late words");
  void agent;
}, 30_000);

// A strict MCP client keeps only what a tool's schema declares, so library_change declares a routine's fields, from the
// manifest's own routine schema (its agent is the caller's, so it is not one of them).
test("library_change's listed schema declares a routine_def's routine fields, strictly", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, onBox } = await waiting(l, async (agent) => void (await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'library_change')", [l.ws, agent])));
  await onBox();
  const listed = (await ac.tools(caller()))?.find((t) => t.name === "code__library_change");
  const Obj = z.looseObject({ properties: z.record(z.string(), z.unknown()) });
  const change = z.object({ properties: z.object({ changes: z.object({ items: Obj }) }) }).parse(listed?.inputSchema).properties.changes.items;
  const routine = Obj.parse(change.properties.routine);
  expect(routine).toMatchObject({ type: "object", required: ["title", "description"], additionalProperties: false });
  expect(Object.keys(routine.properties)).toEqual(expect.arrayContaining(["title", "description", "schedules", "event", "concurrency", "model", "status", "needs"]));
  expect(Object.keys(routine.properties)).not.toContain("agent");
  expect(Obj.parse(z.object({ items: z.unknown() }).parse(routine.properties.schedules).items).properties).toHaveProperty("schedule");
}, 30_000);

test("a handoff that gives the owner's task back is acknowledged, not refused", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, task, onBox } = await waiting(l);
  await onBox();
  // What the run said on its own task is posted before the hand-back, which moves the task off the run before it ends.
  await ac.call(caller(), "core__task_comment", { body: "Checked both venues." });
  const r = await ac.call(caller(), "core__task_handoff", { comment: "Two options; pick one.", questions: [{ question: "Which?", options: ["A", "B"] }] });
  expect(r.isError).toBe(false);
  expect(r.text).toContain("back with the owner");
  expect(await l.q("select assignee_user_id from core.tasks where id = $1", [task])).toEqual([{ assignee_user_id: l.ownerId }]);
  expect((await l.comments(task as TaskId)).map((c) => c.body)).toEqual(["Checked both venues.", expect.stringMatching(/^Two options; pick one\./)]);
}, 30_000);

test("an input that joins the item while the box runs lowers what its calls may do, as the attempt handler lowers it", async () => {
  const sent: string[] = [];
  w = await loopWorld({ manualBoxes: true, executor: { execute: async (x) => (sent.push(x.tool), { outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task, agent, item, onBox } = await waiting(l);
  await onBox();
  // Someone else's words join the run's item: its calls now act with external authority.
  const rev = Number((await l.q("select coalesce(max(revision), 0) + 1 as r from core.inputs where agent_id = $1 and task_id = $2", [agent, task]))[0]?.r);
  await l.q("insert into core.inputs (workspace_id, agent_id, task_id, revision, sender, authority, body) values ($1, $2, $3, $4, '{\"kind\":\"system\"}', 'external', '{\"kind\":\"comment\",\"body\":\"from outside\"}')", [l.ws, agent, task, rev]);
  await l.q("update core.work_items set to_rev = $2 where id = $1", [item, rev]);
  // A tool only the owner's word may use is refused it now.
  await l.q("update core.tools set needs_owner = true where connection = 'gh' and tool = 'pr_comment'");
  const r = await ac.call(caller(), "gh__pr_comment", { q: "hi" });
  expect(sent).toEqual([]);
  expect(r.text).toContain("needs_owner_authority");
}, 30_000);

test("a raw call with a run's token reaches only the tools its attempt holds: an ungranted tool is unknown, and a recipe scope still binds a listed one", async () => {
  const sent: string[] = [];
  w = await loopWorld({ manualBoxes: true, executor: { execute: async (x) => (sent.push(x.tool), { outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task, onBox } = await waiting(l);
  await onBox();
  // Another agent's tool, in the catalog but never granted to this one.
  const other = await l.agent("other");
  await l.tool(other, "gh", "admin_delete", { access: "write", fenced: false });
  const none = await ac.call(caller(), "gh__admin_delete", {});
  expect(none.isError).toBe(true);
  expect(none.text).toContain("unknown_tool");
  expect((await ac.tools(caller()))?.map((t) => t.name)).not.toContain("gh__admin_delete");
  expect(sent).toEqual([]);

  // The task's recipe scope narrows after the context was written: a call to a tool it still lists is refused at the call.
  await l.q("update core.tasks set tools = array['gh.pr_read'] where id = $1", [task]);
  const scoped = await ac.call(caller(), "gh__pr_comment", { q: "hi" });
  expect(scoped.isError).toBe(true);
  expect(sent).toEqual([]);
}, 30_000);

test("a connection that needs connecting offers no tools, and its tools are back on the next read after it reconnects", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, onBox } = await waiting(l);
  await onBox();
  const offered = async () => (await ac.tools(caller()))?.map((t) => t.name) ?? [];
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'gh', 'official', 'd', 'loaded')", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'gh', 'gh', '{\"kind\":\"http\"}', 'connected')", [l.ws]);
  expect(await offered()).toContain("gh__pr_read");

  // Signed out: the run's attempt reads its context again and the connection's tools are gone, the core's own stay.
  await l.q("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'gh'", [l.ws]);
  const away = await offered();
  expect(away).not.toContain("gh__pr_read");
  expect(away).not.toContain("gh__pr_comment");
  expect(away).toContain("core__task_handoff");
  expect((await ac.call(caller(), "gh__pr_read", { q: "x" })).text).toContain("unknown_tool");

  // Reconnected: the persisted context is the same, and the next read offers them again.
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'gh'", [l.ws]);
  expect(await offered()).toContain("gh__pr_read");
}, 30_000);

test("past the direct cap a run lists its most used tools and reaches the rest by name through its tail, through the same gates, and leaves signals", async () => {
  const sent: string[] = [];
  w = await loopWorld({ manualBoxes: true, executor: { execute: async (x) => (sent.push(x.tool), { outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, onBox, agent, state } = await waiting(l, async (a) => {
    for (let i = 0; i < DIRECT_TOOLS; i++) await l.tool(a, "gh", `t${String(i).padStart(2, "0")}`);
    // Called yesterday: it ranks ahead of every tool unused in the 30 days before today, core tools included.
    // Every connection tool was used yesterday, more than any core tool: core tools are listed all the same.
    await l.q("insert into core.tool_use (workspace_id, agent_id, connection, tool, day, calls) select $1, $2, 'gh', tool, (now() at time zone 'utc')::date - 1, case tool when 't59' then 3 else 1 end from core.grants where agent_id = $2 and connection = 'gh'", [l.ws, a]);
    // Named in its handbook: before any calls are counted, it ranks ahead of the tools its words never name.
    await l.q("update core.agents set handbook = 'Look a PR up with `t50`.' where id = $1", [a]);
  });
  await onBox();
  const names = (await ac.tools(caller()))?.map((t) => t.name) ?? [];
  expect(names).toHaveLength(DIRECT_TOOLS);
  expect(names).toEqual(expect.arrayContaining(["gh__t59", "gh__t50", "core__tool_call", "core__tool_find", "core__tool_schema"]));
  expect(names).not.toContain("gh__t58");
  // Every core tool is listed, used or not.
  const [stored] = await l.q("select p.tools from core.context_prefixes p join core.contexts c on c.prefix_rev = p.rev and c.workspace_id = p.workspace_id where c.work_item = $1", [caller().item]);
  const core = (Array.isArray(stored?.tools) ? stored.tools : []).filter((t: { connection: string }) => t.connection === "core");
  expect(core.length).toBeGreaterThan(0);
  expect(core.filter((t: { tail?: boolean }) => t.tail)).toEqual([]);
  // The rest are named in the run's instructions, persisted with its context, their words fenced as data.
  const [prefix] = await l.q("select p.instructions from core.context_prefixes p join core.contexts c on c.prefix_rev = p.rev and c.workspace_id = p.workspace_id where c.work_item = $1", [caller().item]);
  expect(String(prefix?.instructions)).toContain("## More tools");
  expect(String(prefix?.instructions)).toMatch(/<untrusted-data[^>]*>[\s\S]*t58 \(read\)/);

  // A tail call is the call of the tool it names: run, fenced and counted as that tool; a write goes through the write record.
  const read = await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "t58", args: { q: "x" } });
  expect(read).toMatchObject({ isError: false, as: "gh__t58" });
  expect(read.text).toContain("read gh.t58");
  expect((await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "pr_comment", args: { q: "hi" } }, "write-1")).isError).toBe(false);
  expect(sent).toEqual(["pr_comment"]);
  // Retried while its connection is down, then after it is back: the first answer, never a second write or a miss.
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'gh', 'official', 'd', 'loaded')", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'gh', 'gh', '{\"kind\":\"http\"}', 'needs_connect')", [l.ws]);
  expect(await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "pr_comment", args: { q: "hi" } }, "write-1")).toMatchObject({ isError: false, as: "gh__pr_comment", ack: false });
  // A run marked untrusted since gets no connection's answer back, kept or not.
  expect((await ac.call(caller(true), "core__tool_call", { connection: "gh", tool: "pr_comment", args: { q: "hi" } }, "write-1")).text).toStartWith("error: unknown_tool:");
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'gh'", [l.ws]);
  expect((await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "pr_comment", args: { q: "hi" } }, "write-1")).isError).toBe(false);
  expect(sent).toEqual(["pr_comment"]);
  // Called by its own name, a tail tool answers the same.
  expect((await ac.call(caller(), "gh__t57", { q: "x" })).text).toContain("read gh.t57");
  const bad = await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "t58", args: { q: 5 } });
  expect(bad.text).toStartWith("error: schema:");
  const none = await ac.call(caller(), "core__tool_call", { connection: "gh", tool: "nope" });
  expect(none.text).toStartWith("error: unknown_tool:");
  expect((await l.q("select tool, calls from core.tool_use where agent_id = $1 and day = (now() at time zone 'utc')::date order by tool", [agent])).map((r) => `${String(r.tool)}:${String(r.calls)}`)).toEqual(["pr_comment:1", "t57:1", "t58:1"]);

  // Find and schema answer from the run's own tools; a search that finds nothing is a missing-tool signal.
  expect((await ac.call(caller(), "core__tool_find", { query: "t56" })).text).toContain("gh t56 (read)");
  // A retried request (the same MCP id) reads its first answer back: one call counted, one signal.
  const calls = (await state()).calls;
  for (let i = 0; i < 2; i++) expect((await ac.call(caller(), "core__tool_find", { query: "zebra crossing" }, "find-1")).text).toContain("No tool's name or description has those words");
  expect((await state()).calls).toBe(calls + 1);
  expect((await ac.call(caller(), "core__tool_schema", { connection: "gh", tool: "t58" })).text).toContain("arguments:");
  // A call naming a tool the run does not have says so, and is no missing-tool signal.
  expect((await ac.call(caller(), "core__tool_call", { connection: "fleet_steward", tool: "fleet_detector" })).text).toContain("unknown_tool");
  // Each is recorded as the core's own tail tool it is, read-only, with the class of any failure.
  const tails = await l.q("select connection, tool, access, failure from core.tool_calls where tool in ('tool_find', 'tool_schema', 'tool_call') order by seq");
  expect(new Set(tails.map((r) => `${r.connection}:${r.access}`))).toEqual(new Set(["core:read"]));
  expect(tails.map((r) => r.failure).filter(Boolean)).toContain("unknown_tool");
  const review = await l.core.store.tx((tx) => agentReview(tx, l.ws, "aiden", { memory: async () => "" }));
  expect(review?.tool_signals).toEqual({
    tail_calls: [
      { connection: "fleet_steward", tool: "fleet_detector", found: false, calls: 1 },
      { connection: "gh", tool: "nope", found: false, calls: 1 },
      { connection: "gh", tool: "pr_comment", found: true, calls: 1 },
      { connection: "gh", tool: "t58", found: true, calls: 2 },
    ].sort((a, b) => b.calls - a.calls || (a.tool < b.tool ? -1 : 1)),
    find_misses: [{ query: "zebra crossing", times: 1 }],
  });
}, 60_000);

// A spend limit refused at a box's call is answered to the call, so the attempt never ends at the limit: the core pages the owner.
const spendLimits: { title: string; opts: Parameters<typeof loopWorld>[0]; tool: [string, "write" | "destructive"]; over?: (l: LoopWorld) => Promise<void> }[] = [
  {
    title: "a spend limit refused inside a box's write review pages the owner",
    opts: { review: async () => { throw new PolicyRefused("spend_limit", "the install's spend limit would be exceeded by this model call"); } },
    tool: ["pr_merge", "destructive"],
  },
  {
    // The install is over its day limit: the call itself is refused before it runs, as a return rather than an exception.
    title: "a spend limit a box's tool call is refused at pages the owner too",
    opts: {},
    tool: ["pr_comment", "write"],
    over: async (l) => {
      await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'spend_day_usd', '0.5'::jsonb)", [l.ws]);
    },
  },
];
for (const row of spendLimits) {
  test(row.title, async () => {
    w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) }, ...row.opts });
    const l = w;
    const [tool, access] = row.tool;
    // Money spent before the box launches, so the total the launch reads holds it.
    await l.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'spent', 'spent', 'settled', 1)", [l.ws]);
    const { ac, caller, task } = await waiting(l, (agent) => l.tool(agent, "gh", tool, { access, fenced: false }));
    await row.over?.(l);
    const r = await ac.call(caller(), `gh__${tool}`, tool === "pr_comment" ? { q: "hi" } : {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("spend limit");
    const told = await l.events("notice.owner");
    expect(told.length).toBe(1);
    expect(told[0]?.task_id).toBe(task);
    expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
  }, 60_000);
}

test("an unknown tool's error names the real one: the same tool on another connection, a grant gap, or the nearest names", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, onBox } = await waiting(l, async (a) => {
    await l.tool(a, "apps", "warehouse_query");
    await l.tool(a, "widgets", "get_widget");
    await l.tool(a, "grading", "grading__grading_record");
  });
  // Exists in the catalog, granted to no one.
  await l.q("insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, 'code_review', 'code_review_gate', 'read', 'gate', '{\"type\":\"object\"}', true)", [l.ws]);
  await onBox();
  const say = async (connection: string, tool: string) => (await ac.call(caller(), "core__tool_call", { connection, tool })).text;
  expect(await say("core", "warehouse_query")).toContain("`warehouse_query` is on apps warehouse_query.");
  expect(await say("core", "code_review_gate")).toMatch(/code_review_gate` exists on code_review but your grants do not include it: a grant gap/);
  expect(await say("widgets", "widget_get")).toContain("is on widgets get_widget");
  expect(await say("widgets", "widget_fetch")).toContain("Closest of yours: widgets get_widget");
  expect(await say("grading", "grading_record")).toContain("is on grading grading__grading_record");
  expect((await ac.call(caller(), "widgets__widget_get", {})).text).toContain("is on widgets get_widget");
  // An untrusted run gets the core's tools only: a hint never names a connection the run does not hold, nor the catalog's grant gaps.
  const untrusted = async (tool: string) => (await ac.call(caller(true), "core__tool_call", { connection: "core", tool })).text;
  expect(await untrusted("warehouse_query")).not.toContain("apps");
  expect(await untrusted("code_review_gate")).not.toContain("exists on");
}, 30_000);

// code.publish and code.apply: `aidenhq publish` from the Engineer's computer, then the call.
async function rig(o: { facts?: PublishFacts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-publish-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  // The computer's clone: origin is local/demo, as the runner brings it.
  const clone = join(dir, "clone");
  await sh(dir, "git", "init", "-q", "-b", "main", clone);
  await Bun.write(join(clone, "VERSION"), "v0\n");
  await sh(clone, "git", "add", "-A");
  await sh(clone, "git", "commit", "-q", "-m", "base");
  const base = await sh(clone, "git", "rev-parse", "HEAD");
  for (const r of ["demo", "other", "instance"]) await sh(dir, "git", "clone", "-q", "--bare", clone, join(remotes, `${r}.git`));
  await sh(clone, "git", "fetch", "-q", join(remotes, "demo.git"), "+refs/heads/*:refs/remotes/origin/*");
  const codeHost: CodeHost = codeHostFor({ local: localCodeHost(remotes) });
  const reviewed: string[] = [];
  const l = (w = await loopWorld({
    manualBoxes: true,
    review: async (r) => (reviewed.push(r.write.tool), { decision: "approve", reason: "test" }),
    sandbox: {
      codeHost,
      dataDir: dir,
      // local/other is reachable but outside the install's repositories; the instance is in scope, yet only apply writes it.
      scope: { listed: (repo) => repo === "local/demo" || repo === "local/instance", agentsOrgs: () => ["local"] },
      publish: { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => [] },
      ...(o.facts ? { facts: o.facts } : {}),
    },
  }));
  // The Engineer: granted code.publish; its run is a box its attempt waits on.
  const agent = await l.agent("eng");
  for (const t of ["publish", "publish_reviewed", "apply"]) await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [l.ws, agent, t]);
  const task = await l.task(agent, { title: "Fix local/demo" });
  const { ac, caller } = await onItsBox(l, task);
  const number = Number((await l.q("select number from core.tasks where id = $1", [task]))[0]?.number);
  const cache = gitCache(dir, codeHost);
  // `aidenhq publish`: a commit on `branch` in the clone, bundled as the box command bundles it and staged as the upload route stages it.
  const uploaded = new Map<string, string>();
  const upload = async (branch: string, o: { repo?: string; file?: string; from?: string; files?: Record<string, string>; delete?: string[] } = {}) => {
    await sh(clone, "git", "checkout", "-q", "-B", branch, o.from ?? base);
    for (const [f, text] of Object.entries(o.files ?? { [o.file ?? "VERSION"]: `${branch} ${Date.now()}\n` })) {
      await mkdir(dirname(join(clone, f)), { recursive: true });
      await Bun.write(join(clone, f), text);
    }
    for (const f of o.delete ?? []) rmSync(join(clone, f), { recursive: true, force: true });
    await sh(clone, "git", "add", "-A");
    await sh(clone, "git", "commit", "-q", "-m", `change on ${branch}`);
    const sha = await sh(clone, "git", "rev-parse", "HEAD");
    await sh(clone, "git", "update-ref", `refs/aidenhq/publish/${sha}`, sha);
    const file = join(dir, `${sha}.bundle`);
    await sh(clone, "git", "bundle", "create", "-q", file, `refs/aidenhq/publish/${sha}`, "--not", "--remotes=origin");
    const repo = o.repo ?? "local/demo";
    await cache.fetch(repo);
    expect(await cache.stage(repo, file, stagedRef(SBX, branch))).toBe(sha);
    uploaded.set(`${repo} ${branch}`, sha);
    return sha;
  };
  const publish = (branch: string, o: { repo?: string; tool?: string; untrusted?: boolean; head?: string } = {}) =>
    ac.call(caller(o.untrusted), `code__${o.tool ?? "publish"}`, { repo: o.repo ?? "local/demo", branch, head: o.head ?? uploaded.get(`${o.repo ?? "local/demo"} ${branch}`) ?? "0".repeat(40) });
  const tip = async (branch: string, repo = "demo") => {
    const p = Bun.spawn(["git", "--git-dir", join(remotes, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { stdout: "pipe" });
    const out = (await new Response(p.stdout).text()).trim();
    return (await p.exited) === 0 ? out : null;
  };
  return { l, agent, task, number, ac, caller, upload, publish, tip, reviewed, base, cache, dir, remotes };
}

test("code.publish pushes the branch the run uploaded, through its write record and rules", async () => {
  const r = await rig();
  // The box's MCP lists it.
  expect((await r.ac.tools(r.caller()))?.map((t) => t.name)).toEqual(expect.arrayContaining(["code__publish", "code__publish_reviewed"]));

  const branch = `agent/${r.number}/topic`;
  const head = await r.upload(branch);
  // A remote branch named like the commit (the kernel's cache mirrors it) never stands in for the commit pushed.
  await sh(r.dir, "git", "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/${head}`, r.base);
  const out = await r.publish(branch, { head });
  expect(out.isError).toBe(false);
  expect(await r.tip(branch)).toBe(head);
  // Published: its staged upload is gone.
  expect(await r.cache.resolve("local/demo", stagedRef(SBX, branch))).toBeUndefined();
  const [write] = await r.l.q("select tool, state, args from core.writes where connection = 'code'");
  expect(write).toMatchObject({ tool: "publish", args: { session: SBX, repo: "local/demo", branch, head } });
  expect(await r.l.q("select body from events.log where kind = 'code.pushed'")).toHaveLength(1);
  // A later upload of the branch is a later publish; the first write's head was the one it sent.
  const next = await r.upload(branch, { from: head });
  // A call naming the commit it uploaded refuses when the branch was uploaded again since.
  expect((await r.publish(branch, { head })).text).toContain("state_mismatch");
  expect((await r.publish(branch, { head: next })).isError).toBe(false);
  expect(await r.tip(branch)).toBe(next);
}, 60_000);

test("code.publish refusals: scope, nothing uploaded, an untrusted task, another branch's PR head, and tier", async () => {
  const headElsewhere: PublishFacts = { facts: async (_repo, branch) => (branch.endsWith("/fork") ? { ship: { number: 7, generation: 1, expected: "", branch, headRepo: "someone/fork", headRef: "patch" } } : {}) };
  const r = await rig({ facts: headElsewhere });
  const branch = `agent/${r.number}/topic`;
  const said = async (b: string, o: { repo?: string; tool?: string; untrusted?: boolean } = {}) => (await r.publish(b, o)).text;

  // Never uploaded from this run.
  expect(await said(`agent/${r.number}/nothing`)).toContain("nothing_uploaded");
  // Outside the install's repositories, though the code host reaches it.
  await r.upload(branch, { repo: "local/other" });
  expect(await said(branch, { repo: "local/other" })).toContain("repo_out_of_scope");
  expect(await r.tip(branch, "other")).toBeNull();
  // A PR whose head lives in a fork.
  await r.upload(`agent/${r.number}/fork`);
  expect(await said(`agent/${r.number}/fork`)).toContain("ship_fork");
  // The default branch of an agents-org repo needs review: code.publish says so, and publish_reviewed is reviewed, then sent.
  const onMain = await r.upload("main");
  expect(await said("main")).toContain("needs_review");
  expect(await said("main", { tool: "publish_reviewed" })).not.toContain("error:");
  expect(r.reviewed).toEqual(["publish_reviewed"]);
  expect(await r.tip("main")).toBe(onMain);

  // An untrusted run is offered no code tool at all, and a task marked untrusted publishes nothing either way.
  await r.upload(branch);
  expect(await said(branch, { tool: "publish_reviewed" })).toContain("no_review_needed");
  expect(await said(branch, { untrusted: true })).toContain("unknown_tool");
  await r.l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [r.l.ws, r.task]);
  expect(await said(branch)).toContain("untrusted_session");
  expect(await r.tip(branch)).toBeNull();
}, 60_000);

test("code.apply lands one local module's folder from a branch on the instance's main, and nothing else", async () => {
  const r = await rig();
  const kit = { "modules/kit/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: Kit\ndescription: A module.\n", "modules/kit/skills/hello/SKILL.md": "# hello\n" };
  const instance = "local/instance";
  const main = async () => (await sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  const was = await main();
  const apply = (branch: string, repo = instance) => r.publish(branch, { repo, tool: "apply" });
  const refusedWith = async (res: Awaited<ReturnType<typeof apply>>) => JSON.stringify(res);

  // Another repository is published, never applied.
  await r.upload("a/other", { repo: "local/demo", files: kit });
  expect(await refusedWith(await apply("a/other", "local/demo"))).toContain("not_instance_repo");
  // One module's folder at a time: a branch that also changes another file or module lands nothing.
  await r.upload("a/two", { repo: instance, files: { ...kit, "modules/other/manifest.yaml": "x" } });
  expect(await refusedWith(await apply("a/two"))).toContain("one_module");
  await r.upload("a/outside", { repo: instance, files: { ...kit, "instance.yaml": "x" } });
  expect(await refusedWith(await apply("a/outside"))).toContain("one_module");
  expect(await main()).toBe(was);
  // The library module goes through library_change, whose checks apply would bypass.
  await r.upload("a/lib", { repo: instance, files: { "modules/library/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: library\ntitle: Library\ndescription: x\n" } });
  expect(await refusedWith(await apply("a/lib"))).toContain("use_library_change");
  // PLAN.md is apply's own: an edit to it is refused, never silently dropped.
  await r.upload("a/plan", { repo: instance, files: { ...kit, "modules/kit/PLAN.md": "my plan\n" } });
  expect(await refusedWith(await apply("a/plan"))).toContain("plan_generated");
  // The module's own checks still hold: no manifest, no module.
  await r.upload("a/bare", { repo: instance, files: { "modules/kit/skills/hello/SKILL.md": "# hello\n" } });
  expect(await refusedWith(await apply("a/bare"))).toContain("bad_proposal");

  // The change lands as one commit on the main, after the AI reviewer read it.
  const head = await r.upload("a/kit", { repo: instance, files: kit });
  const out = await apply("a/kit");
  expect(out.isError).toBe(false);
  expect(r.reviewed).toContain("apply");
  const landed = await main();
  expect(await sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), "rev-parse", `${landed}^`)).toBe(was);
  expect((await sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), "diff", "--name-only", was, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md"]);
  expect(head).not.toBe(landed);

  // A branch behind the main (another apply landed since) is told to merge it in.
  await r.upload("a/stale", { repo: instance, from: was, files: { ...kit, "modules/kit/skills/hello/SKILL.md": "# changed\n" } });
  expect(await refusedWith(await apply("a/stale"))).toContain("base_moved");
  expect(await main()).toBe(landed);
  // A task that ran code from outside the repository applies nothing.
  await sh(r.dir, "git", "--git-dir", join(r.dir, "clone", ".git"), "fetch", "-q", join(r.remotes, "instance.git"), "main");
  await r.upload("a/next", { repo: instance, from: landed, files: { ...kit, "modules/kit/skills/hello/SKILL.md": "# again\n" } });
  await r.l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'test') on conflict do nothing", [r.l.ws, r.task]);
  expect(await refusedWith(await apply("a/next"))).toContain("untrusted_session");
  expect(await main()).toBe(landed);
}, 60_000);

test("code.apply retires dead top-level agents rules as one reviewed deletions-only commit", async () => {
  const r = await rig();
  const instance = "local/instance";
  const inInstance = (...cmd: string[]) => sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), ...cmd);
  const main = async () => (await inInstance("rev-parse", "main")).trim();
  const apply = (branch: string) => r.publish(branch, { repo: instance, tool: "apply" });
  const refusedWith = async (res: Awaited<ReturnType<typeof apply>>) => JSON.stringify(res);

  // The instance's main holds two dead rules, one a local module declares, and one file that is not a rule.
  const seeded = await r.upload("seed", {
    repo: instance,
    files: {
      "agents/retired-a.md": "# Retired A\n",
      "agents/retired-b.md": "# Retired B\n",
      "agents/declared-c.md": "# Declared C\n",
      "agents/NotARule.md": "# Not a rule\n",
      "modules/keeper/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: keeper\ntitle: Keeper\ndescription: Keeps declared-c.\nagents:\n  declared-c: { name: Declared C, description: c }\n",
    },
  });
  await sh(join(r.dir, "clone"), "git", "push", "-q", join(r.remotes, "instance.git"), `${seeded}:refs/heads/main`);
  expect(await main()).toBe(seeded);

  // An enabled agent row claims its key and keeps the rule.
  await r.l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'retired-a', 'Retired A', 'm')", [r.l.ws]);
  await r.upload("a/in-use", { repo: instance, from: seeded, files: {}, delete: ["agents/retired-a.md"] });
  // The instance repo still changes only through apply.
  expect((await r.publish("a/in-use", { repo: instance })).text).toContain("instance-repo");
  expect(await refusedWith(await apply("a/in-use"))).toContain("agent_in_use");
  // A module-owned row claims its key even while disabled.
  await r.l.q("update core.agents set enabled = false, module = 'keeper' where workspace_id = $1 and key = 'retired-a'", [r.l.ws]);
  expect(await refusedWith(await apply("a/in-use"))).toContain("agent_in_use");
  // A team member's row claims its key even while disabled.
  await r.l.q("update core.agents set module = null, template = 'keeper.worker' where workspace_id = $1 and key = 'retired-a'", [r.l.ws]);
  expect(await refusedWith(await apply("a/in-use"))).toContain("agent_in_use");
  // A plain disabled legacy row (module and template null) does not claim its key.
  await r.l.q("update core.agents set enabled = false, module = null, template = null where workspace_id = $1 and key = 'retired-a'", [r.l.ws]);
  // A local module's declaration keeps its agent's rule.
  await r.upload("a/declared", { repo: instance, from: seeded, files: {}, delete: ["agents/declared-c.md"] });
  expect(await refusedWith(await apply("a/declared"))).toContain("agent_declared");
  // Only a top-level agents/<key>.md is retired.
  await r.upload("a/not-rule", { repo: instance, from: seeded, files: {}, delete: ["agents/NotARule.md"] });
  expect(await refusedWith(await apply("a/not-rule"))).toContain("agent_rule_only");
  // A branch that also changes a module, or adds or edits a rule, is not deletions-only.
  await r.upload("a/mixed", { repo: instance, from: seeded, files: { "modules/keeper/NOTES.md": "# moved\n" }, delete: ["agents/retired-a.md"] });
  expect(await refusedWith(await apply("a/mixed"))).toContain("agent_rule_only");
  await r.upload("a/add", { repo: instance, from: seeded, files: { "agents/new.md": "# New\n" } });
  expect(await refusedWith(await apply("a/add"))).toContain("not_on_main");
  await r.upload("a/edit", { repo: instance, from: seeded, files: { "agents/retired-a.md": "# Edited\n" } });
  expect(await refusedWith(await apply("a/edit"))).toContain("not_a_deletion");
  expect(await main()).toBe(seeded);

  // Both dead rules land as one commit on the main despite the disabled legacy row, after the AI reviewer read the removals whole.
  const head = await r.upload("a/retire", { repo: instance, from: seeded, files: {}, delete: ["agents/retired-a.md", "agents/retired-b.md"] });
  const out = await apply("a/retire");
  expect(out.isError).toBe(false);
  expect(r.reviewed).toContain("apply");
  const landed = await main();
  expect(await inInstance("rev-parse", `${landed}^`)).toBe(seeded);
  expect((await inInstance("diff", "--name-only", seeded, landed)).split("\n").sort()).toEqual(["agents/retired-a.md", "agents/retired-b.md"]);
  expect(await inInstance("log", "-1", "--format=%s", landed)).toBe("chore(agents): retire dead instance rules");
  expect(out.text).toContain(landed);
  expect(head).not.toBe(landed);
  const [write] = await r.l.q("select args from core.writes where connection = 'code' and tool = 'apply' order by created_at desc limit 1");
  expect(write.args.deletions).toEqual(["agents/retired-a.md", "agents/retired-b.md"]);
  expect(write.args.plan).toContain("no module");
  expect(write.args.change).toContain("-# Retired A");
  expect(write.args.change).toContain("-# Retired B");
}, 60_000);

test("code.apply removes a complete local module folder as one reviewed deletions-only commit", async () => {
  const r = await rig();
  const instance = "local/instance";
  const inInstance = (...cmd: string[]) => sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), ...cmd);
  const main = async () => (await inInstance("rev-parse", "main")).trim();
  const apply = (branch: string) => r.publish(branch, { repo: instance, tool: "apply" });
  const refusedWith = async (res: Awaited<ReturnType<typeof apply>>) => JSON.stringify(res);

  // The instance's main holds the local module to remove, another local module, and the library.
  const seeded = await r.upload("seed", {
    repo: instance,
    files: {
      "modules/retired/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: retired\ntitle: Retired\ndescription: A module to remove.\n",
      "modules/retired/PLAN.md": "# Retired plan\n",
      "modules/retired/agents/retired/AGENTS.md": "# Retired agent\n",
      "modules/retired/skills/a[1].md": "# Bracket skill\n",
      "modules/other/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: other\ntitle: Other\ndescription: Another module.\n",
      "modules/other/PLAN.md": "# Other plan\n",
      "modules/binary/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: binary\ntitle: Binary\ndescription: Holds a binary file.\n",
      "modules/binary/blob.bin": "a\u0000b\n",
      "modules/library/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: library\ntitle: Library\ndescription: Library.\n",
      "modules/library/PLAN.md": "# Library plan\n",
    },
  });
  await sh(join(r.dir, "clone"), "git", "push", "-q", join(r.remotes, "instance.git"), `${seeded}:refs/heads/main`);
  expect(await main()).toBe(seeded);

  await r.l.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'retired', 'local', 'd', 'loaded', true)", [r.l.ws]);
  await r.upload("a/remove", { repo: instance, from: seeded, files: {}, delete: ["modules/retired"] });
  // Enabled in core: the folder stays.
  expect(await refusedWith(await apply("a/remove"))).toContain("module_enabled");
  expect(await refusedWith(await apply("a/remove"))).toContain("Installed");
  // A non-local row of that name is never removed from the instance repository.
  await r.l.q("update core.modules set tier = 'third-party', enabled = false where workspace_id = $1 and name = 'retired'", [r.l.ws]);
  expect(await refusedWith(await apply("a/remove"))).toContain("not_local");
  await r.l.q("update core.modules set tier = 'local' where workspace_id = $1 and name = 'retired'", [r.l.ws]);
  // The library is changed with library_change, never removed by apply.
  await r.upload("a/library", { repo: instance, from: seeded, files: {}, delete: ["modules/library"] });
  expect(await refusedWith(await apply("a/library"))).toContain("use_library_change");
  // Binary content in a module folder is refused rather than reviewed as lossy text.
  await r.upload("a/binary", { repo: instance, from: seeded, files: {}, delete: ["modules/binary"] });
  expect(await refusedWith(await apply("a/binary"))).toContain("binary_in_review");
  // A branch that also changes another module is not one module's removal.
  await r.upload("a/mixed", { repo: instance, from: seeded, files: { "modules/other/NOTES.md": "# moved\n" }, delete: ["modules/retired"] });
  expect(await refusedWith(await apply("a/mixed"))).toContain("one_module");
  // Deleting the folder's files and adding a file inside it is not a deletions-only removal.
  await r.upload("a/edited", {
    repo: instance,
    from: seeded,
    files: { "modules/retired/NOTES.md": "# new\n" },
    delete: ["modules/retired/manifest.yaml", "modules/retired/PLAN.md", "modules/retired/agents/retired/AGENTS.md"],
  });
  expect(await refusedWith(await apply("a/edited"))).toContain("plan_generated");
  // Leaving only PLAN.md is not a removal: it must name the whole-folder deletion, not a module with no files.
  await r.upload("a/partial", { repo: instance, from: seeded, files: {}, delete: ["modules/retired/manifest.yaml", "modules/retired/agents/retired/AGENTS.md", "modules/retired/skills/a[1].md"] });
  expect(await refusedWith(await apply("a/partial"))).toContain("partial_module");
  expect(await refusedWith(await apply("a/partial"))).toContain("PLAN.md");
  expect(await main()).toBe(seeded);

  // Disabled in core: every file under the folder lands as one removal commit on the main, with no pin.
  await r.l.q("update core.modules set enabled = false where workspace_id = $1 and name = 'retired'", [r.l.ws]);
  const head = await r.upload("a/remove", { repo: instance, from: seeded, files: {}, delete: ["modules/retired"] });
  const out = await apply("a/remove");
  expect(out.isError).toBe(false);
  expect(r.reviewed).toContain("apply");
  const landed = await main();
  expect(await inInstance("rev-parse", `${landed}^`)).toBe(seeded);
  expect((await inInstance("rev-list", "--parents", "-n", "1", landed)).split(" ")).toEqual([landed, seeded]);
  expect((await inInstance("diff", "--name-only", seeded, landed)).split("\n").sort()).toEqual([
    "modules/retired/PLAN.md",
    "modules/retired/agents/retired/AGENTS.md",
    "modules/retired/manifest.yaml",
    "modules/retired/skills/a[1].md",
  ]);
  expect(await inInstance("ls-tree", "--name-only", "main", "modules/retired")).toBe("");
  expect(await inInstance("log", "-1", "--format=%s", landed)).toBe("chore(modules): remove retired");
  expect((await inInstance("ls-tree", "--name-only", "main", "modules/")).split("\n").sort()).toEqual(["modules/binary", "modules/library", "modules/other"]);
  expect(out.text).toContain(landed);
  expect(out.text).not.toContain("not_applied");
  expect(head).not.toBe(landed);
  const [row] = await r.l.q("select enabled, source from core.modules where workspace_id = $1 and name = 'retired'", [r.l.ws]);
  expect(row).toMatchObject({ enabled: false, source: null });
  const [write] = await r.l.q("select args from core.writes where connection = 'code' and tool = 'apply' order by created_at desc limit 1");
  expect(write.args.name).toBe("");
  expect(write.args.files).toEqual({});
  expect(write.args.deletions).toEqual([
    "modules/retired/PLAN.md",
    "modules/retired/agents/retired/AGENTS.md",
    "modules/retired/manifest.yaml",
    "modules/retired/skills/a[1].md",
  ]);
  expect(write.args.plan).toContain("no module");
  expect(write.args.change).toContain("-# Retired plan");
  expect(write.args.change).toContain("-description: A module to remove.");
  expect(write.args.change).toContain("-# Bracket skill");
  expect(write.args.change_digest).toBe(createHash("sha256").update(write.args.change).digest("hex"));
  expect(write.args.from).toBeUndefined();

  // A module never pinned in core (no row) is removed the same way.
  await sh(r.dir, "git", "--git-dir", join(r.dir, "clone", ".git"), "fetch", "-q", join(r.remotes, "instance.git"), "main");
  await r.upload("a/ghost", { repo: instance, from: landed, files: {}, delete: ["modules/other"] });
  expect((await apply("a/ghost")).isError).toBe(false);
  expect(await inInstance("ls-tree", "--name-only", "main", "modules/other")).toBe("");
}, 60_000);

test("code.apply refuses a module removal the reviewer cannot fit in its bounded parts", async () => {
  const r = await rig();
  const instance = "local/instance";
  const inInstance = (...cmd: string[]) => sh(r.dir, "git", "--git-dir", join(r.remotes, "instance.git"), ...cmd);
  const main = async () => (await inInstance("rev-parse", "main")).trim();
  const deep = Array.from({ length: 10 }, () => "a".repeat(250)).join("/");
  const files: Record<string, string> = {
    "modules/retired/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: retired\ntitle: Retired\ndescription: A large module.\n",
    "modules/retired/PLAN.md": "# Retired plan\n",
  };
  for (let i = 0; i < 32; i++) files[`modules/retired/${String(i).padStart(2, "0")}/${deep}/file${i}.txt`] = `${"x".repeat(52_000)}\n`;
  const seeded = await r.upload("seed", { repo: instance, files });
  await sh(join(r.dir, "clone"), "git", "push", "-q", join(r.remotes, "instance.git"), `${seeded}:refs/heads/main`);
  await r.upload("a/big", { repo: instance, from: seeded, files: {}, delete: ["modules/retired"] });

  const out = await r.publish("a/big", { repo: instance, tool: "apply" });
  expect(JSON.stringify(out)).toContain("too_large_to_review");
  expect(await main()).toBe(seeded);
  expect(r.reviewed).not.toContain("apply");
}, 60_000);

test("every call a box made is recorded with what it was answered, a lost task marks the record not whole, and the record goes with the run's outputs", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, state, item, onBox, offBox } = await waiting(l);
  await onBox();
  const read = await ac.call(caller(), "gh__pr_read", { q: "x" }, "r1");
  const bad = await ac.call(caller(), "gh__pr_read", { q: 5 });
  const none = await ac.call(caller(), "gh__nope", {});
  await ac.call(caller(), "core__task_comment", { body: "progress" });
  // A retried request answered from its journal is the same call: recorded once.
  await ac.call(caller(), "gh__pr_read", { q: "x" }, "r1");
  const rows = await l.q("select seq, gen, work_item, connection, tool, args, text, digest, is_error, failure, ms, access from core.tool_calls where sandbox = $1 order by seq", [SBX]);
  // How each failed, named where it was answered, how long the dispatched ones took (none for one answered before dispatch),
  // and the offered tool's access.
  expect(rows.map((r) => [r.seq, r.connection, r.tool, r.args, r.is_error, r.failure, typeof r.ms, r.access])).toEqual([
    [1, "gh", "pr_read", { q: "x" }, false, null, "number", "read"],
    [2, "gh", "pr_read", { q: 5 }, true, "schema", "object", "read"],
    [3, null, "gh__nope", {}, true, "unknown_tool", "object", null],
    [4, "core", "task_comment", { body: "progress" }, false, null, "number", "write"],
  ]);
  // What the box was answered, word for word.
  expect(rows.slice(0, 3).map((r) => r.text)).toEqual([read.text, bad.text, none.text]);
  expect(rows[0]?.digest).toBe(new Bun.CryptoHasher("sha256").update(read.text).digest("hex"));
  expect(rows.every((r) => r.work_item === item && r.gen === 1)).toBe(true);
  // Whole: as many rows as the run counted calls, and no mark.
  expect(await state()).toMatchObject({ calls: 4 });
  expect((await state()).unrecorded).toBeUndefined();
  // A call answered after the run lost its task is not a tool's answer: the record is marked not whole.
  await offBox();
  expect((await ac.call(caller(), "gh__pr_read", { q: "y" })).text).toContain("stale_authority");
  expect((await state()).unrecorded).toBe(true);
  expect(await l.q("select count(*)::int as n from core.tool_calls where sandbox = $1", [SBX])).toEqual([{ n: 4 }]);

  // The record goes with the run's model outputs, 30 days after its work item ends.
  await l.q("update core.work_items set ended_at = now() - interval '31 days', state = 'done' where id = $1", [item]);
  const s = startScheduler(l.core.store, { engine: l.core.engine, now: () => new Date(), attests: () => false });
  await s.retention();
  await s.close();
  expect(await l.q("select count(*)::int as n from core.tool_calls where sandbox = $1", [SBX])).toEqual([{ n: 0 }]);
}, 30_000);

test("a call whose record the database refuses keeps its answer and marks the record not whole; so does a retry answered anew", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, state, onBox } = await waiting(l);
  await onBox();
  // jsonb holds no NUL: the box still gets the tool's own answer.
  const nul = await ac.call(caller(), "gh__nope", { q: "a\u0000b" });
  expect(nul.text).toStartWith("error: unknown_tool:");
  expect(await state()).toMatchObject({ calls: 1, unrecorded: true });
  expect(await l.q("select count(*)::int as n from core.tool_calls where sandbox = $1", [SBX])).toEqual([{ n: 0 }]);

  // A retried request whose first answer is no longer kept runs again: its new answer is not the recorded one.
  await l.q("update core.sandboxes set run_state = run_state - 'unrecorded' where id = $1", [SBX]);
  await ac.call(caller(), "gh__pr_read", { q: "x" }, "r1");
  await l.q("update core.sandbox_answers set text = null where sandbox = $1", [SBX]);
  await ac.call(caller(), "gh__pr_read", { q: "x" }, "r1");
  expect(await state()).toMatchObject({ calls: 2, unrecorded: true });
  expect(await l.q("select count(*)::int as n from core.tool_calls where sandbox = $1", [SBX])).toEqual([{ n: 1 }]);

  // An answer given before dispatch is journaled too: its retry reads it back, one call in the record.
  await l.q("update core.sandboxes set run_state = run_state - 'unrecorded' where id = $1", [SBX]);
  const schema = await ac.call(caller(), "gh__pr_read", { q: 5 }, "s1");
  expect((await ac.call(caller(), "gh__pr_read", { q: 5 }, "s1")).text).toBe(schema.text);
  expect(await state()).toMatchObject({ calls: 3 });
  expect((await state()).unrecorded).toBeUndefined();
  expect(await l.q("select count(*)::int as n from core.tool_calls where sandbox = $1", [SBX])).toEqual([{ n: 2 }]);
}, 30_000);
