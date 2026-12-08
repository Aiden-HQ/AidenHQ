import { afterEach, expect, test } from "bun:test";
import { TaskId } from "../../src/kinds/index.ts";
import { OPENROUTER_PICKS } from "../../src/models/index.ts";
import { AgentPage, boardRoutes, isRaw } from "../../src/board/index.ts";
import { assign, retry } from "../../src/work/index.ts";
import { answer, calls, fnCall, inputOf, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// The owned loop on phase 1's attempt, against a scripted OpenRouter: steps, strict output, tools, final, recovery.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const spend = async (l: LoopWorld) => (await l.q("select status from core.spend where workspace_id = $1 order by at", [l.ws])).map((r) => String(r.status));
const runOf = async (l: LoopWorld, task: TaskId) => String((await l.attempts(task))[0]?.id);
const childOf = async (l: LoopWorld, parent: TaskId) => TaskId.parse((await l.q("select id from core.tasks where parent_id = $1", [parent]))[0]?.id);
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [] };

test("wake → loop → reply", async () => {
  w = await loopWorld();
  const agent = await w.agent("researcher");
  await w.tool(agent, "slack", "read");
  w.or.reply({ events: calls(fnCall("c1", "slack__read", '{"q":"x"}')) }, { events: answer("Here is what I found.") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(await w.steps(await runOf(w, task))).toEqual(["admitted", "inputs", "context", "m1", "t1.0", "m2", "finish"]);
  const said = await w.comments(task);
  expect(said.map((c) => c.body)).toEqual(["Here is what I found."]);
  expect(said[0]?.author.kind).toBe("agent");
  expect(await spend(w)).toEqual(["settled", "settled"]);
});

test("a granted settings tool goes from model output to a committed revision", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  // The core tools' rows are the runtime's (installed at start); the grant is the test's.
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'change_settings')", [w.ws, agent]);
  w.or.reply({ events: calls(fnCall("c1", "core__change_settings", JSON.stringify({ changes: [{ subject: { kind: "setting", key: "summon" }, value: "off", base: 0 }] }))) }, { events: answer("Done.") });
  const task = await w.task(agent);
  await w.settled(task);
  const outs = inputOf(w.bodies()[1]).filter((i) => i["type"] === "function_call_output");
  expect(String(outs[0]?.["output"])).not.toContain("unknown_tool");
  expect((await w.q("select value from core.settings where key = 'summon'"))[0]?.value).toBe("off");
  expect((await w.q("select via, by->>'kind' as by from core.revisions"))[0]).toEqual({ via: "agent", by: "agent" });
});

test("tool round keeps the model's own output", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  w.or.reply({ events: calls(reasoning, fnCall("c1", "slack__read", "{}"), fnCall("c2", "slack__read", '{"q":"y"}')) }, { events: answer("done") });
  await w.settled(await w.task(agent));
  const tail = inputOf(w.bodies()[1]).slice(-5);
  expect(tail.map((i) => i["type"])).toEqual(["reasoning", "function_call", "function_call", "function_call_output", "function_call_output"]);
  expect(tail[0]?.["encrypted_content"]).toBe("ENC");
  expect(tail.slice(3).map((i) => i["call_id"])).toEqual(["c1", "c2"]);
});

test("mixed batch answers every call", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "fine" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  w.or.reply({ events: calls(fnCall("c1", "slack__read", '{"q":"ok"}'), fnCall("c2", "slack__read", "{not json")) }, { events: answer("done") });
  await w.settled(await w.task(agent));
  expect(ran).toBe(1);
  const outs = inputOf(w.bodies()[1]).filter((i) => i["type"] === "function_call_output");
  expect(outs.map((i) => i["call_id"])).toEqual(["c1", "c2"]);
  expect(String(outs[1]?.["output"])).toStartWith("error: bad_json");
});

test("a call that arrives with no arguments for a tool that needs some is answered so, and the next call is routed afresh", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_comment')", [w.ws, agent]);
  w.or.reply({ events: calls(fnCall("c1", "core__task_comment", "{}"), fnCall("c2", "core__task_comment", "")) }, { events: answer("done") });
  await w.settled(await w.task(agent));
  const sent = w.or.requests.filter((r) => r.path === "/responses");
  const outs = inputOf(sent[1]?.body ?? {}).filter((i) => i["type"] === "function_call_output");
  expect(outs.map((i) => String(i["output"]))).toEqual([expect.stringMatching(/^error: empty_args: .*needs `body`/), expect.stringMatching(/^error: empty_args: /)]);
  // The first call kept the agent's routing session; the one after the lost arguments has a fresh one.
  expect(sent[0]?.headers.get("x-session-id")).toBe(`aidenhq:${agent}`);
  expect(sent[1]?.headers.get("x-session-id")).toStartWith(`aidenhq:${agent}:`);
});

test("the same read made again and again moves the run to a fresh routing session", async () => {
  w = await loopWorld({ reads: () => ({ kind: "ok", result: "same" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  const again = (id: string) => ({ events: calls(fnCall(id, "slack__read", '{"q":"x"}')) });
  w.or.reply(again("r1"), again("r2"), again("r3"), { events: answer("done") });
  await w.settled(await w.task(agent));
  const sessions = w.or.requests.filter((r) => r.path === "/responses").map((r) => r.headers.get("x-session-id"));
  // Three identical reads ran on the agent's session; the call after the third goes out on a fresh one.
  expect(sessions.slice(0, 3)).toEqual([`aidenhq:${agent}`, `aidenhq:${agent}`, `aidenhq:${agent}`]);
  expect(sessions[3]).toStartWith(`aidenhq:${agent}:`);
});

test("a bare read repeated back to back is answered as lost arguments and routed afresh; a retry after a failed one runs", async () => {
  let ran = 0;
  let fail = true;
  w = await loopWorld({
    reads: () => {
      ran++;
      if (fail) {
        fail = false;
        return { kind: "failed", error: "upstream timed out" };
      }
      return { kind: "ok", result: "this task" };
    },
  });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  const bare = (...ids: string[]) => ({ events: calls(...ids.map((id) => fnCall(id, "slack__read", "{}"))) });
  // A failed bare read, its retry, then the same bare read twice in one batch and once more in the next.
  w.or.reply(bare("r1"), bare("r2"), bare("r3", "r4"), bare("r5"), { events: answer("done") });
  await w.settled(await w.task(agent));
  const sent = w.or.requests.filter((r) => r.path === "/responses");
  const outs = inputOf(sent[4]?.body ?? {}).filter((i) => i["type"] === "function_call_output");
  expect(outs.map((i) => String(i["output"]))).toEqual([
    expect.stringContaining("upstream timed out"),
    expect.stringContaining("this task"),
    expect.stringMatching(/^error: empty_args: .*slack__read/),
    expect.stringMatching(/^error: empty_args: /),
    expect.stringMatching(/^error: empty_args: /),
  ]);
  expect(ran).toBe(2);
  // The batch with the lost call goes out on a fresh routing session.
  expect(sent.slice(0, 3).map((r) => r.headers.get("x-session-id"))).toEqual([`aidenhq:${agent}`, `aidenhq:${agent}`, `aidenhq:${agent}`]);
  expect(sent[3]?.headers.get("x-session-id")).toStartWith(`aidenhq:${agent}:`);
});

test("a bare read after a write runs again: the write may have changed its answer", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "this task" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_comment')", [w.ws, agent]);
  w.or.reply({ events: calls(fnCall("r1", "slack__read", "{}"), fnCall("p1", "core__task_comment", '{"body":"noted"}')) }, { events: calls(fnCall("r2", "slack__read", "{}")) }, { events: answer("done") });
  await w.settled(await w.task(agent));
  expect(ran).toBe(2);
});

test("a final promising a follow-up is not sent back when a module holds a wait for the task", async () => {
  const asked: string[] = [];
  w = await loopWorld({ waits: async (task) => (asked.push(task), true) });
  const agent = await w.agent("a");
  w.or.reply({ events: answer("Merged, not live yet: I'll check again once it deploys.") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(asked).toEqual([task]);
  expect(w.or.requests.filter((r) => r.path === "/responses")).toHaveLength(1);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["Merged, not live yet: I'll check again once it deploys."]);
});

test("a run that closes its task with a note and ends with a reply posts the reply once", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_close')", [w.ws, agent]);
  w.or.reply({ events: calls(fnCall("x1", "core__task_close", '{"status":"done","note":"Check-in: nothing to catch up."}')) }, { events: answer("Check-in done: nothing to catch up.") });
  const t = await w.task(agent, { title: "check in" });
  await w.settled(t);
  expect((await w.comments(t)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toEqual(["Check-in done: nothing to catch up."]);
  // With no reply, the note is the record.
  w.or.reply({ events: calls(fnCall("x2", "core__task_close", '{"status":"done","note":"Nothing to catch up."}')) }, { events: answer("NO_REPLY") });
  const quiet = await w.task(agent, { title: "check in again" });
  await w.settled(quiet);
  expect((await w.comments(quiet)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toEqual(["Nothing to catch up."]);
});

test("a scheduled run that changed nothing closes on a note that lists what it read; one that changed something keeps its note", async () => {
  w = await loopWorld({ reads: () => ({ kind: "ok", result: "nothing new" }) });
  const x = w;
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_close'), ($1, $2, 'core', 'memory_note')", [w.ws, agent]);
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{}', '0 * * * *', 'UTC', now() + interval '1 year')", [w.ws, agent]);
  const schedule = String((await w.q("select id from core.schedules where workspace_id = $1", [w.ws]))[0]?.id);
  const by = { kind: "schedule" as const, schedule };
  const close = (id: string) => fnCall(id, "core__task_close", '{"status":"done","note":"Nothing to catch up."}');
  const said = async (t: TaskId) => (await x.comments(t)).filter((c) => c.author.kind === "agent").map((c) => c.body);

  w.or.reply({ events: calls(fnCall("r1", "slack__read", '{"channel":"C1","mine":true,"limit":5}'), fnCall("r2", "slack__read", '{"channel":"C1","mine":true}')) }, { events: calls(close("c1")) }, { events: answer("NO_REPLY") });
  const quiet = await w.task(agent, { title: "check in", by });
  await w.settled(quiet);
  expect(await said(quiet)).toEqual(["Nothing to catch up.\n\nChecked: slack.read (mine)."]);

  // A note it saved is a change: the close note stays as the agent wrote it.
  w.or.reply({ events: calls(fnCall("r3", "slack__read", "{}"), fnCall("n1", "core__memory_note", '{"fact":"The check-in found nothing.","src":"https://example.test/run"}')) }, { events: calls(close("c2")) }, { events: answer("NO_REPLY") });
  const moved = await w.task(agent, { title: "check in again", by });
  await w.settled(moved);
  expect(await said(moved)).toEqual(["Nothing to catch up."]);

  // Its final words, when it says them, are the record that carries the reads.
  w.or.reply({ events: calls(fnCall("r5", "slack__read", "{}")) }, { events: calls(close("c4")) }, { events: answer("Checked in: nothing moved.") });
  const worded = await w.task(agent, { title: "check in, worded", by });
  await w.settled(worded);
  expect(await said(worded)).toEqual(["Checked in: nothing moved.\n\nChecked: slack.read."]);

  // A silent end's note is the record, and carries them too.
  w.or.reply({ events: calls(fnCall("r6", "slack__read", "{}")) }, { events: calls(close("c5")) }, { events: answer("Nothing moved.\nNO_REPLY") });
  const silent = await w.task(agent, { title: "check in, silent", by });
  await w.settled(silent);
  expect(await said(silent)).toEqual(["Nothing moved.\n\nChecked: slack.read."]);

  // A task no schedule filed keeps its note as written.
  w.or.reply({ events: calls(fnCall("r4", "slack__read", "{}")) }, { events: calls(close("c3")) }, { events: answer("NO_REPLY") });
  const plain = await w.task(agent, { title: "plain" });
  await w.settled(plain);
  expect(await said(plain)).toEqual(["Nothing to catch up."]);
});

test("incomplete turn runs no tools", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "x" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  const cut = [
    { type: "response.output_item.done", item: fnCall("c1", "slack__read", "{}") },
    { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  w.or.reply({ events: cut }, { events: answer("short answer") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(ran).toBe(0);
  expect(await w.steps(await runOf(w, task))).toContain("fix1");
  const second = inputOf(w.bodies()[1]);
  expect(second.some((i) => i["type"] === "function_call")).toBe(false);
  expect(String(second.at(-1)?.["content"])).toContain("cut off (max_output_tokens)");
});

test("NO_REPLY posts nothing", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  w.or.reply({ events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(await w.comments(task)).toEqual([]);
  expect((await w.attempts(task))[0]?.state).toBe("done");
});

test("words ending in a NO_REPLY line are the run's note: posted on the task in place of the close note, relayed to no one", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_close')", [w.ws, agent]);
  w.or.reply({ events: calls(fnCall("x1", "core__task_close", '{"status":"done","note":"Closed."}')) }, { events: answer("Checked the PR: merged.\nNO_REPLY") });
  const t = await w.task(agent, { title: "check" });
  await w.settled(t);
  expect((await w.comments(t)).filter((c) => c.author.kind === "agent").map((c) => [c.kind, c.body])).toEqual([["notice", "Checked the PR: merged."]]);
});

test("refused calls are answered and never fail the run as malformed output", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "x" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  const bad = (id: string) => ({ events: calls(fnCall(id, "slack__read", '{"q":')) });
  w.or.reply(bad("r1"), bad("r2"), bad("r3"), bad("r4"), { events: calls(fnCall("r5", "slack__read", '{"q":"x"}')) }, { events: answer("ok") });
  const t = await w.task(agent, { title: "refused" });
  await w.settled(t);
  expect(ran).toBe(1);
  expect((await w.attempts(t))[0]?.state).toBe("done");
});

test("malformed output is corrected or fails visibly with a settled receipt", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "x" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  // (a) bad JSON, then valid.
  w.or.reply({ events: calls(fnCall("c1", "slack__read", '{"q":')) }, { events: calls(fnCall("c2", "slack__read", '{"q":"x"}')) }, { events: answer("ok") });
  const a = await w.task(agent, { title: "a" });
  await w.settled(a);
  expect(ran).toBe(1);
  expect(String(inputOf(w.bodies()[1]).find((i) => i["type"] === "function_call_output")?.["output"])).toStartWith("error: bad_json");

  // (b) markup in the final, then a clean final.
  w.or.reply({ events: answer('<tool_call>{"name":"slack__read"}</tool_call>') }, { events: answer("The clean answer.") });
  const b = await w.task(agent, { title: "b" });
  await w.settled(b);
  expect(await w.steps(await runOf(w, b))).toContain("fix1");
  expect((await w.comments(b)).map((c) => c.body)).toEqual(["The clean answer."]);
  // The DSML spelling with a space after its prefix, and its `calls` wrapper, are markup too.
  w.or.reply({ events: answer('<｜DSML｜ calls>\n<｜DSML｜ invoke name="slack__read">x</｜DSML｜ invoke>\n</｜DSML｜ calls>') }, { events: answer("The plain answer.") });
  const b2 = await w.task(agent, { title: "b2" });
  await w.settled(b2);
  expect((await w.comments(b2)).map((c) => c.body)).toEqual(["The plain answer."]);

  // (c) three malformed turns in a row.
  const before = (await spend(w)).length;
  w.or.reply({ events: answer("") }, { events: answer("") }, { events: answer("") });
  const c = await w.task(agent, { title: "c" });
  await until("the attempt fails", async () => (await w?.attempts(c))?.[0]?.state === "failed");
  expect((await w.attempts(c))[0]?.why).toBe("malformed_output");
  const after = await spend(w);
  expect(after.length - before).toBe(3);
  expect(after.every((s) => s === "settled")).toBe(true);
});

test("calls that share an id run none of them", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "x" }) });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  w.or.reply({ events: calls(fnCall("c1", "slack__read", "{}"), fnCall("c1", "slack__read", "{}")) }, { events: answer("ok") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(ran).toBe(0);
  expect(await w.steps(await runOf(w, task))).toContain("fix1");
  expect(inputOf(w.bodies()[1]).some((i) => i["type"] === "function_call")).toBe(false);
});

test("unknown tool name is refused, not run", async () => {
  let ran = 0;
  w = await loopWorld({ reads: () => (ran++, { kind: "ok", result: "x" }) });
  const agent = await w.agent("a");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'slack', 'secret', 'read')", [w.ws]);
  w.or.reply({ events: calls(fnCall("c1", "slack__secret", "{}")) }, { events: answer("ok") });
  await w.settled(await w.task(agent));
  expect(ran).toBe(0);
  expect(String(inputOf(w.bodies()[1]).find((i) => i["type"] === "function_call_output")?.["output"])).toStartWith("error: unknown_tool");
});

test("a plan-limit pause rides the attempt's own wait record, so the chat says why it waits", async () => {
  // A long pause: the test watches the attempt's wait record while the run sleeps, then lets it resume.
  w = await loopWorld({ pauseMs: 4_000 });
  const agent = await w.agent("a");
  const quota = { status: 402, body: JSON.stringify({ error: { message: "Insufficient credits" } }) };
  w.or.reply(quota, { events: answer("back") });
  const task = await w.task(agent, { title: "one" });
  const waiting = await until("the attempt sleeps off the plan limit", async () => {
    const rows = (await w!.q("select waiting from core.attempts where task_id = $1 and state = 'running'", [task])) as { waiting: { pause?: { state: string; message: string } } | null }[];
    return rows.find((r) => r.waiting?.pause)?.waiting;
  });
  // The same record the board reads: the kind, and the provider's words (never "is working" without a reason).
  expect(waiting?.pause?.state).toBe("quota");
  expect(waiting?.pause?.message).toContain("Insufficient credits");
  await w.settled(task);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["back"]);
  // The record is cleared on resume.
  expect(((await w.q("select waiting from core.attempts where task_id = $1", [task])) as { waiting: unknown }[])[0]?.waiting).toBeNull();
});

test("quota pauses and resumes the same attempt", async () => {
  w = await loopWorld({ pauseMs: 300 });
  const agent = await w.agent("a");
  const quota = { status: 402, body: JSON.stringify({ error: { message: "Insufficient credits" } }) };
  w.or.reply(quota, { events: answer("back") });
  const task = await w.task(agent, { title: "one" });
  await w.settled(task);
  const run = await runOf(w, task);
  expect((await w.attempts(task)).length).toBe(1);
  expect(await w.steps(run)).toContain("sleep:pause:m1:1");
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["back"]);
  expect((await w.events("notice.owner")).length).toBe(1);
  // A second plan limit within the hour tells the owner nothing new.
  w.or.reply(quota, { events: answer("again") });
  const two = await w.task(agent, { title: "two" });
  await w.settled(two);
  expect((await w.events("notice.owner")).length).toBe(1);
});

test("a key the provider rejects ends the run with a lasting reply, one log line and one notice, and never waits", async () => {
  const logs: string[] = [];
  w = await loopWorld({ pauseMs: 300, logs });
  const agent = await w.agent("a");
  const rejected = { status: 401, body: JSON.stringify({ error: { message: "User not found." } }) };
  w.or.reply(rejected);
  const task = await w.task(agent, { title: "one" });
  await w.settled(task);
  const run = await runOf(w, task);
  expect(await w.steps(run)).not.toContain("sleep:pause:m1:1");
  const said = (await w.comments(task)).map((c) => c.body);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("Settings > Model and provider");
  // The provider's raw words are for the log, never the owner's screen.
  expect(said[0]).not.toContain("User not found");
  expect(logs.filter((l) => l.startsWith("loop: a model call was refused for its key or sign-in")).length).toBe(1);
  expect(logs.join("\n")).toContain("User not found.");
  const notices = await w.events("notice.owner");
  expect(notices.length).toBe(1);
  expect(JSON.stringify(notices)).not.toContain("User not found");
});

test("child done reaches the requester", async () => {
  w = await loopWorld();
  const aiden = await w.agent("aiden");
  const b = await w.agent("b");
  w.replyAs(aiden, { events: calls(fnCall("c1", "core__task_create", JSON.stringify({ title: "look it up", body: "Find the answer.", assignee: { agent: "b" } }))) }, { events: answer("Filed it.") }, { events: answer("B says 42.") });
  w.replyAs(b, { events: answer("The answer is 42.") });
  const mine = await w.task(aiden, { title: "standing" });
  await w.settled(mine);
  const child = await childOf(w, mine);
  await w.settled(child);
  await w.settled(mine, 2);
  const dones = await w.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [mine]);
  expect(dones.length).toBe(1);
  expect((await w.comments(mine)).map((c) => c.body)).toContain("B says 42.");
});

test("superseded attempt publishes nothing", async () => {
  w = await loopWorld();
  const aiden = await w.agent("aiden");
  const b = await w.agent("b");
  const other = await w.agent("other");
  w.replyAs(aiden, { events: calls(fnCall("c1", "core__task_create", JSON.stringify({ title: "slow", body: "Take your time.", assignee: { agent: "b" } }))) }, { events: answer("Filed.") });
  w.replyAs(b, { headersMs: 1_500, events: answer("late answer") });
  w.replyAs(other, { events: answer("other's answer") });
  const mine = await w.task(aiden);
  await w.settled(mine);
  const child = await childOf(w, mine);
  await until("B's call is in flight", async () => (await w?.q("select 1 from core.spend s join core.attempts a on a.id = s.attempt_id where a.agent_id = $1", [b]))?.length || undefined);
  const by = w.owner;
  await w.tx((x) => assign(x, child, { to: { agent: other }, by, authority: "owner" }));
  // B's late answer still lands and settles; only then does it matter that nothing was published.
  await until("B's late call settles", async () => (await w?.q("select 1 from core.spend s join core.attempts a on a.id = s.attempt_id where a.agent_id = $1 and s.status = 'settled'", [b]))?.length || undefined);
  await until("B's attempt ends", async () => (await w?.q("select state from core.attempts where task_id = $1 and agent_id = $2", [child, b]))?.[0]?.state !== "running" || undefined);
  await Bun.sleep(200);
  expect((await w.q("select body from core.comments where task_id = $1 and author->>'agent' = $2", [child, b])).length).toBe(0);
  expect((await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.done' and sender->>'agent' = $2", [mine, b])).length).toBe(0);
});

test("retry replays the stored model outputs", async () => {
  w = await loopWorld({ attempts: 1 });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  w.or.reply({ events: calls(fnCall("c1", "slack__read", "{}")) }, { events: calls(fnCall("c2", "slack__read", "{}")) }, { status: 500, body: "upstream down" });
  const task = await w.task(agent);
  await until("the attempt fails", async () => (await w?.attempts(task))?.[0]?.state === "failed" || undefined);
  const before = w.bodies().length;
  w.or.reply({ events: answer("third time") });
  const by = w.owner;
  await w.tx((x) => retry(x, agent, task, by));
  w.clock.offsetMs += 61_000;
  await w.core.pass();
  await until("the retry replies", async () => (await w?.comments(task))?.some((c) => c.body === "third time") || undefined);
  expect(w.bodies().length - before).toBe(1);
});

test("long model call keeps its lease", async () => {
  w = await loopWorld({ leaseSeconds: 2, heartbeatMs: 600 });
  const agent = await w.agent("a");
  w.or.reply({ firstEventMs: 6_000, events: answer("slow but fine") });
  const task = await w.task(agent);
  await until("the slow reply", async () => (await w?.comments(task))?.length || undefined, 20_000);
  const runs = await w.attempts(task);
  expect(runs.length).toBe(1);
  expect((await w.q("select fence from core.attempts where task_id = $1", [task]))[0]?.fence).toBe(1);
}, 30_000);

test("a destructive write is reviewed by the loop's own reviewer", async () => {
  let vendor = 0;
  w = await loopWorld({ executor: { execute: async () => (vendor++, { outcome: "delivered", result: "gone" }) } });
  const agent = await w.agent("a");
  await w.tool(agent, "mail", "drop", { access: "destructive" });
  const verdict = JSON.stringify({ decision: "approve", reason_code: "clean", reason: "the owner asked for it", findings: [] });
  w.replyAs(agent, { events: calls(fnCall("c1", "mail__drop", '{"q":"old"}')) }, { events: answer(verdict) }, { events: answer("Dropped the old mail.") });
  const task = await w.task(agent, { title: "drop the old mail" });
  await w.settled(task);
  expect(vendor).toBe(1);
  expect((await w.q("select status from core.spend where step like 'review:%'")).map((r) => r.status)).toEqual(["settled"]);
  expect(w.bodies(agent)[1]?.["model"]).toBe(OPENROUTER_PICKS.checker.model);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["Dropped the old mail."]);
});

test("a model the owner set on a task wins over its agent's pick on the provider it was picked for, and is ignored on another", async () => {
  w = await loopWorld();
  const agent = await w.agent("a");
  const run = async (title: string, executor: object) => {
    w!.replyAs(agent, { events: answer("Done.") });
    const task = await w!.task(agent, { title });
    await w!.q("update core.tasks set executor = $2 where id = $1", [task, JSON.stringify(executor)]);
    return task;
  };
  const mine = await run("mine", { model: OPENROUTER_PICKS.checker.model, effort: "low", provider: "openrouter" });
  await w.settled(mine);
  expect(w.bodies(agent).at(-1)?.["model"]).toBe(OPENROUTER_PICKS.checker.model);
  const other = await run("other", { model: OPENROUTER_PICKS.checker.model, provider: "claude" });
  await w.settled(other);
  expect(w.bodies(agent).at(-1)?.["model"]).toBe(OPENROUTER_PICKS.default.model);
});

test("a run that makes no progress is stopped with its reason, while a write or a wait starts the count again", async () => {
  // (a) the same read over and over, with no write between: stopped at the 20th, before another model call is bought.
  let ran = 0;
  let onRead = () => void ran++;
  w = await loopWorld({ attempts: 1, leaseSeconds: 1_000_000, reads: () => (onRead(), { kind: "ok", result: "same" }) });
  const agent = await w.agent("looper");
  await w.tool(agent, "slack", "read");
  const loops = Array.from({ length: 20 }, (_, i) => ({ events: calls(fnCall(`r${i}`, "slack__read", '{"q":"x"}')) }));
  w.or.reply(...loops);
  const a = await w.task(agent, { title: "a" });
  await until("the attempt fails", async () => (await w?.attempts(a))?.[0]?.state === "failed" || undefined);
  expect((await w.attempts(a))[0]?.why).toStartWith("the same read repeated 20 times with no write (slack.read");
  expect(ran).toBe(20);
  expect(w.bodies(agent).length).toBe(20);

  // (b) reads that differ never repeat; a write between identical reads clears the count.
  ran = 0;
  const mixed = [
    ...Array.from({ length: 15 }, (_, i) => ({ events: calls(fnCall(`s${i}`, "slack__read", '{"q":"x"}')) })),
    { events: calls(fnCall("w", "core__memory_note", '{"fact":"checked","src":"https://example.test"}')) },
    ...Array.from({ length: 15 }, (_, i) => ({ events: calls(fnCall(`t${i}`, "slack__read", '{"q":"x"}')) })),
    { events: answer("Done.") },
  ];
  w.or.reply(...mixed);
  const b = await w.task(agent, { title: "b" });
  await w.settled(b);
  expect((await w.comments(b)).map((c) => c.body)).toEqual(["Done."]);

  // (b2) a write later in the same batch cannot erase a limit the batch's reads already reached.
  w.or.reply({ events: calls(...Array.from({ length: 20 }, (_, i) => fnCall(`q${i}`, "slack__read", '{"q":"x"}')), fnCall("qw", "core__memory_note", '{"fact":"checked","src":"https://example.test"}')) });
  const bb = await w.task(agent, { title: "batch" });
  await until("the attempt fails", async () => (await w?.attempts(bb))?.[0]?.state === "failed" || undefined);
  expect((await w.attempts(bb))[0]?.why).toStartWith("the same read repeated 20 times with no write");

  // (c) no write for 35 minutes (each read takes 12): stopped on the 3rd read's turn; 
  let clock = 0;
  w.or.reply(...Array.from({ length: 10 }, (_, i) => ({ events: calls(fnCall(`u${i}`, "slack__read", `{"q":"${i}"}`)) })));
  const wh = w;
  onRead = () => void (wh.clock.offsetMs += 12 * 60_000, clock++);
  const c = await w.task(agent, { title: "c" });
  await until("the attempt fails", async () => (await w?.attempts(c))?.[0]?.state === "failed" || undefined);
  expect((await w.attempts(c))[0]?.why).toStartWith("no progress for 35 min; last activity: slack.read");
  expect(clock).toBe(3);
}, 30_000); // as CI's --timeout 30000: a bare `bun test` stops it at 5 s under load

test("a routine run that found nothing is left out of the agent's Activity; a run that did anything, or a plain task, shows", async () => {
  w = await loopWorld();
  const x = w;
  const agent = await w.agent("scout");
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{}', '0 * * * *', 'UTC', now() + interval '1 year')", [w.ws, agent]);
  const schedule = String((await w.q("select id from core.schedules where workspace_id = $1", [w.ws]))[0]?.id);
  const finish = calls(fnCall("f", "core__task_close", '{"status":"done"}'));
  const run = async (title: string, routine: boolean, first = finish) => {
    x.replyAs(agent, { events: first }, { events: answer("NO_REPLY") });
    const t = await x.task(agent, { title, ...(routine ? { by: { kind: "schedule" as const, schedule } } : {}) });
    await x.settled(t);
    if (routine) await x.q("update core.tasks set schedule_id = $2 where id = $1", [t, schedule]);
  };
  await run("quiet", true);
  await run("told the owner", true, calls(fnCall("n", "core__notify", '{"kind":"alert","text":"Prod is down."}'), fnCall("f", "core__task_close", '{"status":"done"}')));
  await run("not a routine", false);
  const route = boardRoutes({ store: x.core.store, settings: x.core.settings, writes: x.core.writes, work: { engine: x.core.engine, now: () => new Date(), attests: () => false } }).find((r) => !isRaw(r) && r.method === "GET" && r.path === "/api/agents/:key");
  if (!route || isRaw(route)) throw new Error("no agent page route");
  const page = AgentPage.parse(JSON.parse(JSON.stringify(await route.handle({ ws: x.ws, user: x.ownerId, via: "board", input: {}, params: { key: "scout" }, req: new Request("http://board.test/") }))));
  const shown = [...new Set(page.runs.map((r) => r.task.title))].sort();
  expect(shown).toEqual(["not a routine", "told the owner"]);
  expect(page.runs.every((r) => r.state === "done" && r.durationMs !== null && r.usd >= 0)).toBe(true);
});

test("an engineer run that only posted status messages and ended on a plan line is sent back, then stops with a notice", async () => {
  w = await loopWorld({ attempts: 1, reads: () => ({ kind: "ok", result: "fine" }) });
  const eng = await w.agent("engineer");
  await w.tool(eng, "code", "code_session");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_comment'), ($1, $2, 'core', 'task_get')", [w.ws, eng]);
  // (a) a status comment, then only plan lines: sent back five times, then "Stopped before finishing" instead of the plan line.
  w.or.reply({ events: calls(fnCall("c1", "core__task_comment", '{"body":"On it."}'), fnCall("c2", "core__task_get", "{}")) }, ...Array.from({ length: 6 }, () => ({ events: answer("Now I'll add the backoff.") })));
  const a = await w.task(eng, { title: "a" });
  await w.settled(a);
  const said = (await w.comments(a)).map((c) => c.body);
  expect(said).toHaveLength(2);
  expect(said[1]).toStartWith("**Stopped before finishing:**");
  expect(said.join("\n")).not.toContain("Now I'll add the backoff.");
  expect(w.bodies(eng).length).toBe(7);

  // (b) any other tool call is work: a report built from another connection's read is the reply, not retried.
  await w.tool(eng, "github", "pr_read");
  const before = w.bodies(eng).length;
  w.or.reply({ events: calls(fnCall("g1", "github__pr_read", '{"n":1}')) }, { events: answer("PR 1 is green.") });
  const b = await w.task(eng, { title: "b" });
  await w.settled(b);
  expect((await w.comments(b)).map((c) => c.body)).toEqual(["PR 1 is green."]);
  expect(w.bodies(eng).length - before).toBe(2);

  // (c) a closing call ends a run on purpose, and an agent with no coding tool answers in words as before.
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_close')", [w.ws, eng]);
  const closing = w.bodies(eng).length;
  w.or.reply({ events: calls(fnCall("x1", "core__task_close", '{"status":"done"}')) }, { events: answer("Nothing needed building.") });
  const done = await w.task(eng, { title: "closing" });
  await w.settled(done);
  expect((await w.comments(done)).map((x) => x.body)).toEqual(["Nothing needed building."]);
  expect(w.bodies(eng).length - closing).toBe(2);
  w.or.reply({ events: calls(fnCall("k1", "core__task_comment", '{"body":"Waiting."}')) }, { events: answer("Nothing to build here.") });
  const plain = await w.agent("analyst");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_comment')", [w.ws, plain]);
  const c = await w.task(plain, { title: "c" });
  await w.settled(c);
  expect((await w.comments(c)).map((x) => x.body).at(-1)).toBe("Nothing to build here.");
});

test("two reads of one tool with different arguments are not a repeat", async () => {
  let ran = 0;
  w = await loopWorld({ attempts: 1, leaseSeconds: 1_000_000, reads: () => (ran++, { kind: "ok", result: "ok" }) });
  const agent = await w.agent("identity");
  await w.tool(agent, "people", "decide");
  w.or.reply(...Array.from({ length: 25 }, (_, i) => ({ events: calls(fnCall(`d${i}`, "people__decide", JSON.stringify({ person: i }))) })), { events: answer("All decided.") });
  const t = await w.task(agent);
  await w.settled(t);
  expect(ran).toBe(25);
  expect((await w.comments(t)).map((c) => c.body)).toEqual(["All decided."]);
});
