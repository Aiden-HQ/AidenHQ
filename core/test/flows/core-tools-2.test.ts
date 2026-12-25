import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, AttemptId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { indexTask, search } from "../../src/search/index.ts";
import { createOpenRouter, EMBEDDING_MODEL, retryAfterMs } from "../../src/models/index.ts";
import { loadSkills } from "../../src/modhost/index.ts";
import { forget, note, read } from "../../src/memory/index.ts";
import { DECISIONS_MAX, ownerDecisionsBlock } from "../../src/kinds/index.ts";
import { close, comment, createTask, enqueue } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { settle, call, outputs, launched, chatAgent, say } from "../fixtures/core-tools.ts";
// The core tools on the loop: tasks, reports, reminders, memory, skills, the advisor, fan-out and recipe scope.

// One world serves every test that wants the default (a test names its own agents and tasks; the core's tables go back to how the
// world booted before each); a test with its own wiring boots its own, closed after it.
let w: LoopWorld | undefined;
let own: LoopWorld | undefined;
const fresh = sharedWorld(() => loopWorld(), async (l) => l.forget(), { settle });
const alone = async (o: Parameters<typeof loopWorld>[0]) => (own = w = await loopWorld(o));
afterEach(async () => {
  await own?.close();
  own = undefined;
  w = undefined;
});

test("recipe scope reaches work on an existing task", async () => {
  w = await fresh();
  const agent = await w.agent("intake");
  const reader = await w.agent("reader");
  await w.tool(agent, "slack", "slack_history");
  await w.tool(agent, "slack", "slack_post", { access: "write" });
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const standing = await w.task(agent, { title: "feed" });
  await w.settled(standing);
  w.replyAs(reader, { events: answer("NO_REPLY") });
  // The intake agent asked for it, so its comment starts the reader's work.
  const other = await w.task(reader, { title: "other", by: { kind: "agent", agent, attempt: AttemptId.parse("earlier") } });
  await w.settled(other);
  const otherNumber = Number((await w.q("select number from core.tasks where id = $1", [other]))[0]?.number);
  w.replyAs(agent, { events: calls(call("c0", "slack__slack_history", { q: "x" }), call("c1", "slack__slack_post", { q: "x" }), call("c2", "core__task_create", { title: "t", body: "b", assignee: { agent: "reader" } }), call("c3", "core__task_comment", { task: otherNumber, body: "look" })) }, { events: answer("NO_REPLY") });
  w.replyAs(reader, { events: answer("NO_REPLY") });
  await w.tx(async (x) => {
    await enqueue(x, { agent, task: standing, key: "ev1", input: { sender: external, authority: "external", body: { kind: "event", text: "new message" } } });
    await x.tx.query("update core.inputs set tools = $2 where task_id = $1 and key = 'ev1'", [standing, ["slack.slack_history", "core.task_comment"]]);
  });
  await w.settled(standing, 2);
  const [history, post, create] = outputs(w, agent);
  expect(history).not.toStartWith("error:");
  expect(post).toStartWith("error: unknown_tool");
  expect(create).toStartWith("error: unknown_tool");
  const woke = await w.q("select tools from core.inputs where task_id = $1 and comment_id is not null", [other]);
  expect(woke[0]?.tools).toEqual(["slack.slack_history", "core.task_comment"]);
});

test("skill_read serves only the agent's skills, and those every agent gets", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-"));
  try {
    for (const name of ["brief", "other", "style"]) {
      mkdirSync(join(root, "skills", name), { recursive: true });
      writeFileSync(join(root, "skills", name, "SKILL.md"), `---\ndescription: ${name} skill\n---\n\nBODY OF ${name.toUpperCase()}\n`);
    }
    mkdirSync(join(root, "skills", "brief", "references"), { recursive: true });
    writeFileSync(join(root, "skills", "brief", "references", "slack.md"), "SLACK REFERENCE\n");
    w = await alone({ skills: loadSkills([{ module: "kit", dir: root }]) });
    const agent = await w.agent("a");
    await w.q("update core.agents set skills = '{kit.brief}' where id = $1", [agent]);
    // `kit.style` is on the owner's every-agent list, not on this agent's own.
    await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'agent_skills_all', '[\"kit.style\"]')", [w.ws]);
    w.replyAs(agent, { events: calls(call("c1", "core__skill_read", { id: "kit.brief" }), call("c2", "core__skill_read", { id: "kit.other" }), call("c3", "core__skill_read", { id: "kit.style" }), call("c4", "core__skill_read", { id: "kit.brief", ref: "slack" }), call("c5", "core__skill_read", { id: "kit.brief", ref: "references/slack.md" }), call("c6", "core__skill_read", { id: "kit.brief", ref: "../other/SKILL" })) }, { events: answer("NO_REPLY") });
    await w.settled(await w.task(agent));
    const [mine, theirs, everyone, byName, byPath, escaped] = outputs(w);
    expect(mine).toContain("BODY OF BRIEF");
    expect(theirs).toStartWith("error: not_your_skill");
    expect(everyone).toContain("BODY OF STYLE");
    // A reference by its name, or by the path its skill links.
    expect(byName).toContain("SLACK REFERENCE");
    expect(byPath).toContain("SLACK REFERENCE");
    expect(escaped).toStartWith("error: unknown_reference");
    // A malformed every-agent value never stops an agent's run.
    const lax = await w.agent("lax");
    await w.q("update core.settings set value = '[1, true]' where workspace_id = $1 and key = 'agent_skills_all'", [w.ws]);
    w.replyAs(lax, { events: answer("Done.") });
    await w.settled(await w.task(lax));
    expect((await w.specs(lax)).length).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every run carries the owner's decisions from their profile, and nothing else of it", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const profile = "## How I work\n\nShort messages, please.\n\n## Owner decisions\n\n- Ship on green CI. (2026-12-01)\n- No Friday deploys. (2026-12-02)\n";
  await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2::jsonb)", [w.ws, JSON.stringify(profile)]);
  w.replyAs(agent, { events: answer("Done.") });
  await w.settled(await w.task(agent));
  const said = (await launched(w, agent)).join("\n");
  expect(said).toContain(ownerDecisionsBlock(profile));
  expect(said).not.toContain("Short messages, please.");
});

test("the decisions block keeps the newest decisions past its size, and points to the profile for the rest", () => {
  expect(ownerDecisionsBlock("## How I work\n\nNo decisions yet.\n")).toBe("");
  const lines = Array.from({ length: 200 }, (_, i) => `- Decision number ${i} says something long enough to count.`);
  const block = ownerDecisionsBlock(`## Owner decisions\n\n${lines.join("\n")}\n\n## Other\n\n- not a decision\n`);
  expect(block.length).toBeLessThan(DECISIONS_MAX + 400);
  expect(block).toContain("- Decision number 199 says");
  expect(block).not.toContain("- Decision number 0 says");
  expect(block).not.toContain("not a decision");
  expect(block).toMatch(/\(\d+ older decisions in `owner_profile`\.\)$/);
});

test("the advisor answers up to five real briefs a run, each billed and saying how many are left", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const brief = (i: number) => ({ question: `Which of the two rollout plans should go first, case ${i}?`, context: "Plan A is safer; plan B is faster." });
  const asks = [call("short", "core__advisor_ask", { question: "help?" }), ...Array.from({ length: 6 }, (_, i) => call(`c${i}`, "core__advisor_ask", brief(i)))];
  w.replyAs(agent, { events: calls(...asks) }, ...Array.from({ length: 5 }, (_, i) => ({ events: answer(`advice ${i}`) })), { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  const outs = outputs(w);
  expect(outs[0]).toStartWith("error: brief_too_short");
  expect(outs.slice(1, 6)).toEqual([4, 3, 2, 1, 0].map((left, i) => `advice ${i}\n\n(advisor calls left this run: ${left})`));
  expect(outs[6]).toStartWith("error: advisor_limit");
  const run = String((await w.attempts(task))[0]?.id);
  expect((await w.q("select 1 from core.spend where attempt_id = $1 and step like '%:advice'", [run])).length).toBe(5);
  // The advisor model gets its own instruction, never the agent-facing "when to consult" text.
  const advice = w.bodies();
  expect(advice.length).toBe(5);
  for (const b of advice) {
    expect(String(b["instructions"])).toStartWith("You advise an AI agent");
    expect(String(b["instructions"])).not.toContain("advisor_ask");
  }
});

test("a side call's rate limit and 503 are retried by its one owner until it answers, each try a recorded row; a bad request is not retried", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const brief = { question: "Which of the two rollout plans should go first?", context: "Plan A is safer; plan B is faster, and the owner acts on the answer." };
  const limited = { status: 429, headers: { "retry-after": "0" }, body: JSON.stringify({ error: { code: 429, message: "Rate limit exceeded upstream" } }) };
  const down = { status: 503, headers: { "retry-after": "1" }, body: JSON.stringify({ error: { message: "Service unavailable" } }) };
  const bad = { status: 400, body: JSON.stringify({ error: { message: "bad shape" } }) };
  w.replyAs(agent, { events: calls(call("c1", "core__advisor_ask", brief), call("c2", "core__advisor_ask", { ...brief, question: `${brief.question} Again.` })) }, limited, down, { events: answer("advice") }, bad, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  const t0 = Date.now();
  await w.settled(task);
  const outs = outputs(w);
  expect(outs[0]).toStartWith("advice");
  // The 503 asked for a second: the owner waited at least that.
  expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
  expect(outs[1]).toStartWith("error: advisor_failed: bad shape");
  const rows = await w.q("select try, status, outcome, http_status, latency_ms is not null as timed from core.spend where step like '%:advice' order by at, try");
  expect(rows.map((r) => [r.status, r.outcome, r.http_status])).toEqual([
    ["settled", "transient", 429],
    ["settled", "transient", 503],
    ["settled", "ok", 200],
    ["settled", "request", 400],
  ]);
  expect(rows.every((r) => r.timed === true)).toBe(true);
});

test("a side call waiting out a Retry-After stops when its attempt stops holding the task, and makes no further call", async () => {
  const l = (w = await fresh());
  const agent = await l.agent("a");
  const brief = { question: "Which of the two rollout plans should go first?", context: "Plan A is safer; plan B is faster, and the owner acts on the answer." };
  const limited = { status: 429, headers: { "retry-after": "120" }, body: JSON.stringify({ error: { code: 429, message: "Rate limit exceeded upstream" } }) };
  l.replyAs(agent, { events: calls(call("c1", "core__advisor_ask", brief)) }, limited, { events: answer("late advice") });
  const task = await l.task(agent);
  await until("the advisor call is rate limited", async () => (await l.q("select 1 from core.spend where step like '%:advice' and outcome = 'transient'")).length > 0 || undefined);
  await l.tx((x) => close(x, task, "cancelled", l.owner));
  await l.drain();
  expect(l.bodies(agent)).toHaveLength(1);
  expect(await l.q("select count(*)::int as n from core.spend where step like '%:advice'")).toEqual([{ n: 1 }]);
  // The wait polls whether the attempt still holds the task every five seconds: the drain takes up to that long.
}, 30_000);

test("an upstream's rate limit is read from its status or a stream's failure code, and its Retry-After as a wait", () => {
  const or = createOpenRouter({ secret: { secret: () => "k" } });
  expect(or.classify(429, JSON.stringify({ error: { message: "slow down" } }))).toMatchObject({ kind: "transient", message: "slow down" });
  expect(or.classify(200, JSON.stringify({ type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "Rate limit" } } })).kind).toBe("transient");
  expect(or.classify(402, JSON.stringify({ error: { code: 402, message: "This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 12000" } })).kind).toBe("request");
  expect(or.classify(404, JSON.stringify({ error: { message: "No endpoints found matching your data policy (Zero data retention)." } })).kind).toBe("model_unavailable");
  expect(retryAfterMs("2")).toBe(2_000);
  expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
  expect(retryAfterMs("soon")).toBeUndefined();
  expect(retryAfterMs(null)).toBeUndefined();
});

test("fan-out covers each item once and marks failures", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__fanout_map", { instruction: "summarise", items: ["one", "two", "three"] })) },
    { events: answer("A") },
    // A request the provider refuses stays failed; a 5xx would be asked again by the call's one owner.
    { status: 400, body: JSON.stringify({ error: { message: "bad item" } }) },
    { events: answer("C") },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent);
  await w.settled(task);
  const fanned = w.bodies().filter((b) => JSON.stringify(b["input"]).includes("summarise") && !b["tools"]);
  expect(fanned.length).toBe(3);
  for (const b of fanned) expect(String(b["instructions"])).toStartWith("You process one item for an AI agent");
  const out = outputs(w)[0] ?? "";
  expect(out.match(/not_covered/g)?.length).toBe(1);
  expect((await w.attempts(task))[0]?.state).toBe("done");
});

test("Intake files once per conversation and closes on evidence", async () => {
  w = await fresh();
  const intake = await w.agent("intake");
  w.replyAs(intake, { events: answer("NO_REPLY") });
  const standing = await w.task(intake, { title: "feed" });
  await w.settled(standing);
  await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds) values ($1, $2, $3, '{message.*}')", [w.ws, intake, standing]);
  const batch = (key: string, text: string) => w?.tx((x) => enqueue(x, { agent: intake, task: standing, key, input: { sender: external, authority: "external", body: { kind: "message", conversation: "C", text } } }));

  w.replyAs(intake, { events: calls(call("c1", "core__task_create", { title: "Reply to Sam about the offsite", assignee: "owner", markers: ["source:C"] })) }, { events: answer("Filed one task.") });
  await batch("b1", "can you confirm the offsite date?");
  await w.settled(standing, 2);
  const number = Number((await w.q("select t.number from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'source:C'"))[0]?.number);

  w.replyAs(
    intake,
    { events: calls(call("c2", "core__task_search", { marker: "source:C" })) },
    { events: calls(call("c3", "core__task_close", { task: number, status: "done", note: "Sam got the date." })) },
    { events: answer("Closed it on evidence.") },
  );
  await batch("b2", "thanks, the date works");
  await w.settled(standing, 3);
  expect(w.calls(intake).find((c) => c.name === "core__task_search")?.text).toContain(`#${number}`);
  const filed = await w.q("select t.status, t.assignee_user_id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'source:C'");
  expect(filed.length).toBe(1);
  expect(filed[0]?.status).toBe("done");
  expect(filed[0]?.assignee_user_id).toBe(w.ownerId);
  expect((await w.q("select status from core.tasks where id = $1", [standing]))[0]?.status).toBe("open");
  expect((await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [standing])).length).toBe(0);
});

test("task_search finds a task by the words of a request, open ones unless asked for closed, and needs a marker or words", async () => {
  w = await alone({ searchTasks: async (tx, ws, q, o) => (await search(tx, WorkspaceId.parse(ws), q, { ...o, vector: null, model: EMBEDDING_MODEL })).rows });
  const intake = await w.agent("intake");
  const open = await w.tx((x) => createTask(x, { title: "Weekly invoice reconciliation", body: "Every Monday, reconcile the vendor invoices.", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const done = await w.tx((x) => createTask(x, { title: "Old invoice cleanup", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  await w.tx((x) => close(x, done, "done", w!.owner));
  // Closed matches that rank ahead of the open one never use up the limit.
  const crowd = await Promise.all([1, 2, 3].map((n) => w!.tx((x) => createTask(x, { title: `invoice invoice invoice cleanup ${n}`, assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }))));
  for (const t of crowd) await w.tx((x) => close(x, t, "done", w!.owner));
  for (const t of [open, done, ...crowd]) await w.tx((x) => indexTask(x.tx, x.ws, t));
  w.replyAs(
    intake,
    { events: calls(call("c1", "core__task_search", { query: "invoice reconciliation" })) },
    { events: calls(call("c2", "core__task_search", { query: "invoice", closed: true })) },
    { events: calls(call("c4", "core__task_search", { query: "invoice", limit: 1 })) },
    { events: calls(call("c3", "core__task_search", { query: "invoice", marker: "source:x" })) },
    { events: answer("Looked.") },
  );
  const task = await w.task(intake, { title: "look" });
  await w.settled(task);
  const out = outputs(w);
  expect(out[0]).toContain("Weekly invoice reconciliation");
  expect(out[0]).not.toContain("Old invoice cleanup");
  expect(out[1]).toContain("Old invoice cleanup");
  expect(out[2]).toContain("Weekly invoice reconciliation");
  expect(out[2]).not.toContain("cleanup");
  expect(out[3]).toContain("not both");
});

test("task_search with messages finds an old message in the agent's own settled chat and tasks, never another agent's chat", async () => {
  w = await fresh();
  const { agent: aiden, chat } = await chatAgent(w, "aiden");
  const { chat: theirs } = await chatAgent(w, "other");
  const task = await w.tx((x) => createTask(x, { title: "Contract", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const said = (on: TaskId, body: string) => w!.tx((x) => x.tx.query("insert into core.comments (workspace_id, task_id, author, authority, body, at) values ($1, $2, $3, 'owner', $4, '2026-01-05T10:00Z')", [x.ws, on, JSON.stringify(w!.owner), body]));
  await said(chat, `${"Earlier words. ".repeat(500)}The zeppelin budget is nine thousand. <!-- hidden zeppelin note -->${" Later words.".repeat(500)}`);
  await said(theirs, "My zeppelin password hint");
  await said(task, "The zeppelin contract renews in May");
  await w.q("update core.tasks set settled_at = now() where id = $1", [chat]);
  w.replyAs(aiden, { events: calls(call("s1", "core__task_search", { query: "zeppel", messages: true })) }, { events: calls(call("s2", "core__task_search", { query: "hidden", messages: true })) }, { events: answer("Looked.") });
  const run = await w.task(aiden, { title: "look" });
  await w.settled(run);
  const [out, hidden] = outputs(w, aiden);
  // Words only a hidden comment holds match nothing.
  expect(hidden).toContain("No message matches");
  expect(out).toContain("zeppelin budget is nine thousand");
  expect(out).toContain("zeppelin contract renews");
  expect(out).toContain("2026-01-05, the owner:");
  // Each hit leads with a link to where it was said, ready to give the owner.
  expect(out).toContain('[Task "Contract"](#/t/T-');
  expect(out).toContain('[Chat "');
  expect(out).not.toContain("password hint");
  expect(out).not.toContain("hidden zeppelin note");
  // A bounded snippet, not the message.
  expect(out!.length).toBeLessThan(1_500);
});

test("a comment with reopen takes up a closed task the agent asked for, refuses one it didn't, and a plain one says the task stays closed", async () => {
  w = await fresh();
  const lead = await w.agent("lead");
  const worker = await w.agent("worker");
  const boss = await w.agent("boss");
  const byAgent = (agent: AgentId) => ({ kind: "agent" as const, agent, attempt: AttemptId.parse("earlier") });
  w.replyAs(worker, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const child = await w.task(worker, { title: "child", by: byAgent(lead) });
  const theirs = await w.task(worker, { title: "theirs", by: byAgent(boss) });
  await w.settled(child);
  await w.settled(theirs);
  for (const t of [child, theirs]) await w.tx((x) => close(x, t, "done", w!.owner));
  const num = async (t: TaskId) => Number((await w!.q("select number from core.tasks where id = $1", [t]))[0]?.number);
  w.replyAs(
    lead,
    { events: calls(call("c1", "core__task_comment", { task: await num(child), body: "One more pass, please.", reopen: true }), call("c2", "core__task_comment", { task: await num(theirs), body: "x", reopen: true })) },
    { events: calls(call("c3", "core__task_comment", { task: await num(theirs), body: "y" })) },
    { events: answer("Asked.") },
  );
  w.replyAs(worker, { events: answer("Done again.") });
  const task = await w.task(lead, { title: "follow up", by: byAgent(boss) });
  await w.settled(task);
  const out = outputs(w, lead);
  expect(out[0]).toContain("is open again");
  expect(out[1]).toContain("not one you asked for");
  expect(out[2]).toContain("stays closed");
  // The reopened task woke its agent with the comment; the other stays done.
  await w.settled(child, 2);
  expect((await w.q("select status from core.tasks where id = $1", [theirs]))[0]?.status).toBe("done");
  // The comment is the woken run's own input (its request), not only history.
  const woke = await w.q("select c.body from core.inputs i join core.comments c on c.id = i.comment_id where i.task_id = $1", [child]);
  expect(woke.map((r) => r.body)).toContain("One more pass, please.");

  // Its own assignee can't reopen a closed task with its own comment: it asks nothing of itself.
  w.replyAs(worker, { events: calls(call("c4", "core__task_comment", { task: await num(theirs), body: "me again", reopen: true })) }, { events: answer("NO_REPLY") });
  const mine = await w.task(worker, { title: "tidy", by: byAgent(boss) });
  await w.settled(mine);
  expect(outputs(w, worker).join("\n")).toContain("not one you asked for");
  expect((await w.q("select status from core.tasks where id = $1", [theirs]))[0]?.status).toBe("done");
});

test("a standing task only ends the turn", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  w.replyAs(agent, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Here you go.") });
  await say(w, chat, "close this");
  await w.settled(chat, 2);
  expect(outputs(w)[0]).toStartWith("error: standing_task");
  expect((await w.comments(chat)).map((c) => c.body)).toContain("Here you go.");
  expect((await w.q("select status from core.tasks where id = $1", [chat]))[0]?.status).toBe("open");

  w.replyAs(agent, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Done with it.") });
  const ordinary = await w.task(agent, { title: "ordinary" });
  await w.settled(ordinary);
  expect((await w.q("select status from core.tasks where id = $1", [ordinary]))[0]?.status).toBe("done");
});

test("a report on a task that is part of none is the run's reply there", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  w.replyAs(agent, { events: calls(call("r1", "core__report", { body: "Generation 5 is live and healthy." })) }, { events: answer("NO_REPLY") });
  await say(w, chat, "tell me when it is live");
  await w.settled(chat, 2);
  expect(outputs(w)[0]).not.toStartWith("error:");
  expect((await w.comments(chat)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toContain("Generation 5 is live and healthy.");
  // A final of its own follows the report; neither is lost.
  w.replyAs(agent, { events: calls(call("r2", "core__report", { body: "Generation 6 is live." })) }, { events: answer("Nothing else moved.") });
  await say(w, chat, "and the next one?");
  await w.settled(chat, 3);
  expect((await w.comments(chat)).map((c) => c.body)).toContain("Generation 6 is live.\n\nNothing else moved.");
});

// A box's ask goes through askAndWait (task-tools.ts): the comment carries the Board's form marker, while the owner's channels are
// told the question without the marker and the options as answers (askNotice, work/attempt.ts, strips it).
test("an ask with choices carries them as the Board's form, one line that can't close the comment, and tells the owner's channels the question without the marker, its options as answers", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  const questions = [{ question: "Which vendor?", options: ["Acme --> best", "Globex"] }];
  w.replyAs(agent, { events: calls(call("a1", "core__ask", { question: "Which vendor?", questions })) });
  const other = await w.agent("other");
  // An agent filed it with no parent open: the question falls through to the owner as a notice.
  const task = await w.task(agent, { title: "Pick", by: { kind: "agent", agent: other, attempt: AttemptId.parse("a0") } });
  await until("the ask", async () => (await w?.q("select status from core.tasks where id = $1", [task]))?.[0]?.status === "waiting_owner" || undefined);
  const body = (await w.comments(task)).find((c) => c.author.kind === "agent")?.body ?? "";
  const m = /^Which vendor\?\n<!-- aidenhq-questions:(\[[^\n]*?\]) -->$/.exec(body);
  expect(m?.[1] && JSON.parse(m[1])).toEqual(questions);
  expect(body.match(/-->/g)?.length).toBe(1);
  const told = (await w.events("notice.owner")).map((e) => e.body as { text: string; questions?: string[] });
  expect(told.at(-1)).toMatchObject({ kind: "decision", text: "Which vendor?", questions: ["Acme --> best", "Globex"] });
});
