import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { AgentId, DIRECT_TOOLS, SandboxId, WorkspaceId, type TaskId } from "../../src/kinds/index.ts";
import { REPEAT_MAX, RunState } from "../../src/loop/index.ts";
import { PolicyRefused } from "../../src/policy/index.ts";
import { agentReview, itemOwner } from "../../src/work/index.ts";
import type { AgentCalls } from "../../src/sandbox/index.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// An agent box's MCP calls (ADR 0024) act as the attempt that holds its work item while that attempt waits: the loop's own
// tools, its grants and gates, every write detached, and what a call leaves for the finish kept on the box's row.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// The agent box the run waits on (set by `waiting`).
let SBX: SandboxId;

// An agent whose attempt on a task waits on its agent box (no computer here: a stub launcher keeps the box launching).
async function waiting(l: LoopWorld, more?: (agent: AgentId) => Promise<void>) {
  const agent = await l.agent("aiden");
  await l.tool(agent, "gh", "pr_read", { schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } });
  await l.tool(agent, "gh", "pr_comment", { access: "write", fenced: false });
  await more?.(agent);
  const task = await l.task(agent, { title: "Look into it" });
  const row = await until("the run waits on its box", async () => (await l.q("select s.id, s.wait, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  SBX = SandboxId.parse(row.id);
  const item = String(row.work_item);
  // The attempt lends a box its calls only while it waits on that box: `offBox` moves its wait elsewhere (a reply), `onBox` back.
  const setWait = (name: string) => l.q("update core.attempts set waiting = jsonb_set(waiting, '{name}', to_jsonb($2::text)) where task_id = $1 and state = 'running'", [task, name]);
  const onBox = () => setWait(String(row.wait));
  const offBox = () => setWait("reply");
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  if (!owner.ref) throw new Error("no owner");
  const ac: AgentCalls | undefined = l.core.agentCalls;
  if (!ac) throw new Error("the loop serves no agent calls");
  const caller = (untrusted = false) => ({ ws: WorkspaceId.parse(l.ws), sandbox: SBX, gen: 1, kind: "session" as const, ref: owner.ref!, item, untrusted, envelope: null });
  const state = async () => RunState.parse((await l.q("select run_state from core.sandboxes where id = $1", [SBX]))[0]?.run_state ?? {});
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

  // A core tool acts as the attempt; a close of its own task is kept for the finish, with its note.
  expect((await ac.call(caller(), "core__task_comment", { body: "progress so far" })).isError).toBe(false);
  expect((await l.comments(task as TaskId)).map((c) => c.body)).toContain("progress so far");
  const closed = await ac.call(caller(), "core__task_close", { status: "done", note: "All done." });
  expect(closed.text).toContain("closes as done");
  // The question asked above is armed: its answer wakes the task.
  // What it read and that it changed something are kept too, for a scheduled run's close note.
  expect(await state()).toMatchObject({ close: "done", closeNote: "All done.", worked: true, armed: true, created: 0, advice: 0, reads: ["gh.pr_read"], wrote: true });
  // The advisor cap counts the whole run, across its calls: a run that used its five is refused the sixth.
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '5') where id = $1", [SBX]);
  const advice = await ac.call(caller(), "core__advisor_ask", { question: "Which way?", context: "x".repeat(400) });
  expect(advice.text).toContain("advisor_limit");
  await l.q("update core.sandboxes set run_state = jsonb_set(coalesce(run_state, '{}'::jsonb), '{advice}', '0') where id = $1", [SBX]);
  // The latest close stands whole: a later one with no note drops the earlier note.
  await ac.call(caller(), "core__task_close", { status: "cancelled" });
  expect(await state()).toMatchObject({ close: "cancelled", worked: true, armed: true, created: 0, advice: 0, reads: ["gh.pr_read"], wrote: true });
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
  for (let i = 0; i < REPEAT_MAX; i++) if (!(await ac.call(caller(), "core__task_comment", { body: "same words" })).isError) sent++;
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
  for (let i = 0; i < 20; i++) await ac.call(caller(), "core__task_comment", { body: `n${i}` }, `a${i}`);
  expect(await said()).toBe(20);
  // The run's state carries no journal; the rows keep the newest 16 answers and every step.
  expect(await state()).toMatchObject({ calls: 20 });
  expect((await state()).answers).toBeUndefined();
  expect(await l.q("select count(*)::int as n from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 20 }]);
  // Past a block of 50 steps the text outside the window is dropped, the steps stay.
  for (let i = 20; i < 50; i++) await ac.call(caller(), "core__task_comment", { body: `n${i}` }, `a${i}`);
  expect(await l.q("select count(*)::int as n, count(text)::int as kept from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 50, kept: 16 }]);
  // A retry of the newest replays its answer; one past the window is still applied, so it does not run twice.
  await ac.call(caller(), "core__task_comment", { body: "n49" }, "a49");
  await ac.call(caller(), "core__task_comment", { body: "n0" }, "a0");
  expect(await said()).toBe(50);
  expect(await l.q("select count(*)::int as n from core.sandbox_answers where sandbox = $1", [SBX])).toEqual([{ n: 50 }]);

  // A box that journaled in its run state before the rows existed still replays and never applies a step twice.
  await ac.call(caller(), "core__task_comment", { body: "n20" }, "old");
  const [row] = await l.q("select step, text, is_error from core.sandbox_answers where sandbox = $1 and step like '%:old:%'", [SBX]);
  await l.q("delete from core.sandbox_answers where sandbox = $1 and step = $2", [SBX, row?.step]);
  await l.q("update core.sandboxes set run_state = run_state || $2::jsonb where id = $1", [SBX, JSON.stringify({ applied: [row?.step], answers: { [String(row?.step)]: { text: row?.text, isError: row?.is_error } } })]);
  expect((await ac.call(caller(), "core__task_comment", { body: "n20" }, "old")).text).toBe(row?.text);
  expect(await said()).toBe(51);
}, 30_000);

test("a retried MCP request is the same step: it files and says nothing a second time", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task, onBox } = await waiting(l);
  await onBox();
  const said = () => l.comments(task as TaskId).then((cs) => cs.filter((c) => c.body === "once").length);
  expect((await ac.call(caller(), "core__task_comment", { body: "once" }, "7")).isError).toBe(false);
  expect((await ac.call(caller(), "core__task_comment", { body: "once" }, "7")).isError).toBe(false);
  expect(await said()).toBe(1);
  // Another request, even with the same words, is another call.
  await ac.call(caller(), "core__task_comment", { body: "once" }, "8");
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

test("a handoff that gives the owner's task back is acknowledged, not refused", async () => {
  w = await loopWorld({ manualBoxes: true });
  const l = w;
  const { ac, caller, task, onBox } = await waiting(l);
  await onBox();
  const r = await ac.call(caller(), "core__task_handoff", { comment: "Two options; pick one.", questions: [{ question: "Which?", options: ["A", "B"] }] });
  expect(r.isError).toBe(false);
  expect(r.text).toContain("back with the owner");
  expect(await l.q("select assignee_user_id from core.tasks where id = $1", [task])).toEqual([{ assignee_user_id: l.ownerId }]);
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
  // A legacy tool's name finds its successors, and a call naming it says where the job went; neither is a missing-tool signal.
  expect((await ac.call(caller(), "core__tool_find", { query: "task_wait" })).text).toMatch(/`task_wait` is now core task_block or core remind_at or core ask\.[\s\S]*core task_block \(/);
  expect((await ac.call(caller(), "core__tool_call", { connection: "fleet_steward", tool: "fleet_detector" })).text).toContain("`fleet_detector` is now core fleet_status.");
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

test("a spend limit refused inside a box's write review pages the owner", async () => {
  w = await loopWorld({
    manualBoxes: true,
    executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) },
    review: async () => {
      throw new PolicyRefused("spend_limit", "the install's spend limit would be exceeded by this model call");
    },
  });
  const l = w;
  const { ac, caller, task } = await waiting(l, async (agent) => {
    await l.tool(agent, "gh", "pr_merge", { access: "destructive" });
  });
  // The refusal is answered to the tool call, so the attempt never ends at the limit: the core pages the owner here.
  const r = await ac.call(caller(), "gh__pr_merge", {});
  expect(r.isError).toBe(true);
  expect(r.text).toContain("spend limit");
  const told = await l.events("notice.owner");
  expect(told.length).toBe(1);
  expect(told[0]?.task_id).toBe(task);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
}, 60_000);

test("a spend limit a box's tool call is refused at pages the owner too", async () => {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: "ok" }) } });
  const l = w;
  const { ac, caller, task } = await waiting(l, async (agent) => {
    await l.tool(agent, "gh", "pr_comment", { access: "write", fenced: false });
  });
  // The install is over its day limit: the call itself is refused before it runs, as a return rather than an exception.
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'spend_day_usd', '0.5'::jsonb)", [l.ws]);
  await l.q("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, 'spent', 'spent', 1, 'settled', 0, 1, 'sandbox')", [l.ws]);
  const r = await ac.call(caller(), "gh__pr_comment", { q: "hi" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("spend limit");
  const told = await l.events("notice.owner");
  expect(told.length).toBe(1);
  expect(told[0]?.task_id).toBe(task);
}, 60_000);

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
