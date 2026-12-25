import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { search } from "../../src/search/index.ts";
import { forget, note, read } from "../../src/memory/index.ts";
import { recordNotice } from "../../src/events/index.ts";
import { assign, close, comment, createTask } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { settle, call, outputs, childrenOf, chatAgent, say } from "../fixtures/core-tools.ts";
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

test("an agent's notices about one task stop at five until the owner writes there; the first decision still goes after five infos", async () => {
  w = await fresh();
  const agent = await w.agent("noisy");
  const notice = (n: number, kind: string) => call(`n${n}`, "core__notify", { kind, text: `Update ${n}` });
  w.replyAs(
    agent,
    { events: calls(...[1, 2, 3, 4, 5, 6].map((n) => notice(n, "info")), notice(7, "decision")) },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "loop" });
  await w.settled(task);
  const told = async () => (await w!.events("notice.owner")).map((e) => (e.body as { text: string }).text);
  expect(await told()).toEqual(["Update 1", "Update 2", "Update 3", "Update 4", "Update 5", "Update 7"]);
  const sent = outputs(w, agent);
  expect(sent.slice(0, 5).every((o) => o.includes("queued"))).toBe(true);
  expect(sent[5]).toStartWith("error: notify_limit: Limit reached: 5 messages about this task");
  expect(sent[6]).toContain("queued");

  // The owner writes on the task: the count starts again.
  w.replyAs(agent, { events: calls(notice(8, "info")) }, { events: answer("NO_REPLY") });
  await say(w, task, "Got it.");
  await until("the next notice", async () => ((await told()).includes("Update 8") ? true : undefined));
});

test("one unanswered question per task: a second asking notice is refused until the owner writes, while info still goes", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  w.replyAs(
    agent,
    {
      events: calls(
        call("d1", "core__notify", { kind: "decision", text: "Pick a vendor?" }),
        call("d2", "core__notify", { kind: "decision", text: "Pick two vendors?" }),
        call("i1", "core__notify", { kind: "info", text: "Working on it." }),
        call("q1", "core__notify", { kind: "alert", text: "Which server?", actions: ["A", "B"] }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "ask once" });
  await w.settled(task);
  const told = async () => (await w!.events("notice.owner")).map((e) => (e.body as { kind: string; text: string }).text);
  expect(await told()).toEqual(["Pick a vendor?", "Working on it."]);
  const out = outputs(w, agent);
  expect(out[0]).toContain("queued for the owner's channels");
  expect(out[1]).toStartWith("error: notify_limit: A question is already waiting for the owner's answer on this task.");
  expect(out[1]).toContain("Nothing was sent; wait for their reply before asking again, and combine all open questions in one `ask` when you do.");
  // An info notice is not blocked by the pending question.
  expect(out[2]).toContain("queued for the owner's next digest");
  // One-tap answers ask something whatever the notice's kind says.
  expect(out[3]).toStartWith("error: notify_limit:");

  // Once the owner writes on the task, the next question goes; a report carrying questions asks too.
  w.replyAs(
    agent,
    {
      events: calls(
        call("q2", "core__notify", { kind: "report", text: "Which region?", questions: [{ question: "Which region?", options: ["EU", "US"] }] }),
        call("d3", "core__notify", { kind: "decision", text: "And this one?" }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  await say(w, task, "Acme.");
  await until("the question after the owner's word", async () => (outputs(w!, agent).length >= 6 ? true : undefined));
  expect(await told()).toEqual(["Pick a vendor?", "Working on it.", "Which region?\n\n**1. Which region?**\n- a) EU (recommended)\n- b) US"]);
  const next = outputs(w, agent, 4);
  expect(next[0]).toContain("queued for the owner's channels");
  expect(next[1]).toStartWith("error: notify_limit:");

  // Another word from the owner lets one more question go.
  w.replyAs(agent, { events: calls(call("d4", "core__notify", { kind: "decision", text: "Proceed?" })) }, { events: answer("NO_REPLY") });
  await say(w, task, "EU.");
  await until("the question after the second word", async () => (outputs(w!, agent).length >= 7 ? true : undefined));
  expect((await told()).at(-1)).toBe("Proceed?");
});

test("one unanswered question per task holds the brake for the next agent on that task", async () => {
  w = await fresh();
  const first = await w.agent("first");
  const second = await w.agent("second");
  w.replyAs(first, { events: calls(call("d1", "core__notify", { kind: "decision", text: "Which vendor?" })) }, { events: answer("NO_REPLY") });
  const task = await w.task(first, { title: "shared" });
  await w.settled(task);
  w.replyAs(
    second,
    {
      events: calls(
        call("b1", "core__notify", { kind: "decision", text: "Vendor?" }),
        call("b2", "core__notify", { kind: "alert", text: "Waiting on the vendor." }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  await w.tx((x) => assign(x, task, { to: { agent: second }, by: w!.owner, authority: "owner" }));
  await until("the next agent's calls", async () => (outputs(w!, second).length >= 2 ? true : undefined));
  const out = outputs(w, second);
  expect(out[0]).toStartWith("error: notify_limit: A question is already waiting for the owner's answer on this task.");
  expect(out[1]).toContain("queued for the owner's channels");

  w.replyAs(second, { events: calls(call("b3", "core__notify", { kind: "decision", text: "Vendor, now?" })) }, { events: answer("NO_REPLY") });
  await say(w, task, "Acme.");
  await until("the next agent's question after the owner's word", async () => (outputs(w!, second).length >= 3 ? true : undefined));
  expect(outputs(w, second).at(-1)).toContain("queued for the owner's channels");
});

test("a kernel write-approval card does not hold the question brake", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const task = await w.task(agent, { title: "card" });
  await w.settled(task);
  // A write-approval card's notice carries body.decision and ends on the write decision, not an owner comment.
  await w.tx((x) => recordNotice(x.tx, x.ws, { source: "core", key: "decision:card", actor: { kind: "system" }, task, notice: { kind: "decision", text: "An agent wants to delete a branch.", decision: "11111111-1111-4111-8111-111111111111" } }));
  w.replyAs(agent, { events: calls(call("d1", "core__notify", { kind: "decision", text: "Pick one?" })) }, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "Go on.", by: { kind: "system" } }));
  await until("the question after the card", async () => (outputs(w!, agent).length >= 1 ? true : undefined));
  expect(outputs(w, agent).at(-1)).toContain("queued for the owner's channels");
});

test("an ask waiting on the owner holds the brake until its wait expires", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  w.replyAs(
    agent,
    { events: calls(call("a1", "core__ask", { question: "Which vendor?", questions: [{ question: "Which vendor?", options: ["Acme", "Globex"] }] })) },
    { events: answer("NO_REPLY") },
  );
  // The owner-filed task's question goes to the owner as a wait, with no notice event of its own.
  const task = await w.task(agent, { title: "ask and wait" });
  await until("the ask waits on the owner", async () => (((await w?.q("select status from core.tasks where id = $1", [task]))?.[0]?.status === "waiting_owner") ? true : undefined));
  await w.settled(task);
  expect((await w.events("notice.owner")).length).toBe(0);
  // Woken while the question waits, a second asking notice is refused.
  w.replyAs(agent, { events: calls(call("d1", "core__notify", { kind: "decision", text: "Which vendor, really?" })) }, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "Anything else?", by: { kind: "system" } }));
  await until("the refused second question", async () => (outputs(w!, agent).length >= 2 ? true : undefined));
  expect(outputs(w, agent).at(-1)).toStartWith("error: notify_limit: A question is already waiting for the owner's answer on this task.");
  // Its wait expires (the state the kernel writes on expiry): the question is no longer open and must not hold the brake down.
  const [row] = await w.q("select waiting_on->>'wait' as wait from core.tasks where id = $1", [task]);
  expect(typeof row?.wait).toBe("string");
  await w.q("insert into core.wait_results (workspace_id, wait, payload) values ($1, $2, '{\"expired\": true}'::jsonb)", [w.ws, row?.wait]);
  await w.q("update core.tasks set status = 'open', waiting_on = null where id = $1", [task]);
  w.replyAs(agent, { events: calls(call("d2", "core__notify", { kind: "decision", text: "Which vendor now?" })) }, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "Status again?", by: { kind: "system" } }));
  await until("the question after expiry", async () => (outputs(w!, agent).length >= 3 ? true : undefined));
  expect(outputs(w, agent).at(-1)).toContain("queued for the owner's channels");
});

test("a pending notice question also refuses an ask on the same task", async () => {
  w = await fresh();
  const agent = await w.agent("asker-after-notice");
  w.replyAs(
    agent,
    {
      events: calls(
        call("d1", "core__notify", { kind: "decision", text: "Pick a vendor?" }),
        call("a1", "core__ask", { question: "Which vendor?", questions: [{ question: "Which vendor?", options: ["Acme", "Globex"] }] }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "ask after notice" });
  await w.settled(task);
  const out = outputs(w, agent);
  expect(out[0]).toContain("queued for the owner's channels");
  expect(out[1]).toStartWith("error: notify_limit: A question is already waiting for the owner's answer on this task.");
  expect((await w.comments(task)).map((c) => c.body)).not.toContain("Which vendor?");

  w.replyAs(agent, { events: calls(call("a2", "core__ask", { question: "Which vendor now?" })) }, { events: answer("NO_REPLY") });
  await say(w, task, "Acme.");
  await until("the ask after the owner's word", async () => {
    const status = (await w?.q("select status from core.tasks where id = $1", [task]))?.[0]?.status;
    return status === "waiting_owner" && outputs(w!, agent).length >= 3 ? true : undefined;
  });
  expect(outputs(w, agent)[2]).toContain("Asked.");
  expect((await w.comments(task)).map((c) => c.body)).toContain("Which vendor now?");
});

test("a question notice that delivery marked duplicate does not hold the brake", async () => {
  w = await fresh();
  const agent = await w.agent("deduped");
  w.replyAs(
    agent,
    {
      events: calls(
        call("n1", "core__notify", { kind: "alert", text: "Heads up.", dedupe_key: "shared-key" }),
        call("n2", "core__notify", { kind: "decision", text: "Pick one?", dedupe_key: "shared-key" }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "dedupe" });
  await w.settled(task);
  const discarded = (await w.events("notice.owner")).find((e) => (e.body as { text?: string }).text === "Pick one?");
  expect(discarded).toBeDefined();
  // The notification intake drops the second notice as a duplicate of the delivered alert's key.
  await w.q(
    "insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state) values ($1, $2, $3, 'decision', 'Pick one?', 'shared-key', 'duplicate')",
    [w.ws, `${String(discarded?.source)}:${String(discarded?.source_id)}`, task],
  );

  w.replyAs(agent, { events: calls(call("n3", "core__notify", { kind: "decision", text: "Pick another?" })) }, { events: answer("NO_REPLY") });
  await say(w, task, "Go on.");
  await until("the later question", async () => (outputs(w!, agent).length >= 3 ? true : undefined));
  expect(outputs(w, agent)[2]).toContain("queued for the owner's channels");
});

test("notify carries legacy's questions, detail and one-tap actions, about this task or another of the agent's own", async () => {
  w = await fresh();
  const agent = await w.agent("chaser");
  const other = await w.task(agent, { title: "my other part" });
  await w.settled(other);
  const otherNumber = Number((await w.q("select number from core.tasks where id = $1", [other]))[0]?.["number"]);
  const third = await w.task(agent, { title: "third part" });
  await w.settled(third);
  const thirdNumber = Number((await w.q("select number from core.tasks where id = $1", [third]))[0]?.["number"]);
  const foreign = await w.task(await w.agent("someone"), { title: "not mine" });
  await w.settled(foreign);
  const foreignNumber = Number((await w.q("select number from core.tasks where id = $1", [foreign]))[0]?.["number"]);
  const questions = [{ question: "Send this chaser?", options: ["Send", "Dismiss"] }];
  w.replyAs(
    agent,
    {
      events: calls(
        call("q1", "core__notify", { kind: "info", text: "Chase draft ready: Bo, the contract", detail: "Hi Bo,\nany news on the contract?", questions, task: otherNumber }),
        call("q2", "core__notify", { kind: "report", text: "Weekly numbers are in.", actions: ["Show me", "Later"] }),
        call("q3", "core__notify", { kind: "info", text: "Two questions", task: thirdNumber, questions: [{ question: "Which day?", options: ["Mon", "Tue"] }, { question: "Which rooms?", options: ["A", "B"], multi: true }] }),
        call("q4", "core__notify", { kind: "info", text: "About someone else's task", task: foreignNumber }),
        // One-tap answers come as `questions` objects or `actions`: a plain list of labels is refused by the schema.
        call("q5", "core__notify", { kind: "decision", text: "Ship it?", questions: ["Yes", "No"] }),
        // A decision is never cut: one over the limit is refused for the agent to shorten.
        call("q6", "core__notify", { kind: "decision", text: "x".repeat(2_500), detail: "y".repeat(1_900), questions }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "chase" });
  await w.settled(task);
  const told = (await w.events("notice.owner")).map((e) => ({ task: e["task_id"], body: e["body"] as { kind: string; text: string; questions?: string[] } }));
  // Any message with questions is a decision: the detail quoted, the questions spelled out, one single-choice question's options one-tap.
  expect(told[0]?.task).toBe(other);
  expect(told[0]?.body).toMatchObject({ kind: "decision", text: "Chase draft ready: Bo, the contract\n\n> Hi Bo,\n> any news on the contract?\n\n**1. Send this chaser?**\n- a) Send (recommended)\n- b) Dismiss", questions: ["Send", "Dismiss"] });
  // Actions are the one-tap answers.
  expect(told[1]?.body).toMatchObject({ kind: "report", text: "Weekly numbers are in.", questions: ["Show me", "Later"] });
  // Several questions are spelled out, with no taps; they go on another task of the agent's.
  expect(told[2]?.task).toBe(third);
  expect(told[2]?.body.questions).toBeUndefined();
  expect(told[2]?.body.text).toContain("**2. Which rooms?** (pick any)");
  expect(told).toHaveLength(3);
  const out = outputs(w, agent);
  expect(out[3]).toStartWith("error: not_your_task");
  expect(out[4]).toStartWith("error: schema");
  expect(out[5]).toStartWith("error: too_long");
  // An info notice with one-tap answers asks something: it goes now, not in the digest.
  expect(out[1]).toContain("owner's channels");
});

test("an operator-marked comment is not the owner writing: it never reopens the notice brake", async () => {
  w = await fresh();
  const agent = await w.agent("noisy2");
  const notice = (n: number) => call(`m${n}`, "core__notify", { kind: "info", text: `Update ${n}` });
  w.replyAs(agent, { events: calls(...[1, 2, 3, 4, 5].map(notice)) }, { events: answer("NO_REPLY") });
  const task = await w.task(agent, { title: "loop" });
  await w.settled(task);
  const told = async () => (await w!.events("notice.owner")).map((e) => (e.body as { text: string }).text);
  expect(await told()).toHaveLength(5);
  w.replyAs(agent, { events: calls(notice(6)) }, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "Status?", by: w!.owner, operator: true }));
  await w.settled(task, 2);
  expect(await told()).toHaveLength(5);
  w.replyAs(agent, { events: calls(notice(7)) }, { events: answer("NO_REPLY") });
  await say(w, task, "Got it.");
  await until("the notice after the owner's own word", async () => ((await told()).includes("Update 7") ? true : undefined));
});

test("task_get reads one comment in full by its id, and every comment since an instant, oldest first", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "maintainer");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_get')", [w.ws, agent]);
  const t = await w.tx((x) => createTask(x, { title: "long thread", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const long = `start ${"x".repeat(3_000)} end-of-long`;
  for (const body of [long, "after one", "after two"]) await say(w, t, body);
  const [row] = await w.q("select id, at from core.comments where workspace_id = $1 and body = $2", [w.ws, long]);
  const at = row?.["at"];
  if (!(at instanceof Date)) throw new Error("no comment");
  const [num] = await w.q("select number from core.tasks where id = $1", [t]);
  const n = Number(num?.["number"]);
  w.replyAs(agent, { events: calls(call("g1", "core__task_get", { task: n, comment: String(row?.["id"]) }), call("g2", "core__task_get", { task: n, since: new Date(at.getTime() - 1).toISOString() }), call("g3", "core__task_get", { task: n })) }, { events: answer("Read.") });
  const before = w.calls(agent).length;
  await say(w, chat, "read the long thread");
  await w.settled(chat, 2);
  const out = outputs(w, agent, before);
  expect(out[0]).toContain("end-of-long");
  expect(out[1]).toContain("start ");
  expect(out[1]).not.toContain("end-of-long");
  expect(out[1]?.indexOf("start ")).toBeLessThan(out[1]?.indexOf("after two") ?? -1);
  expect(out[2]).not.toContain("end-of-long");
  // The since read ends with where a later check reads on from; reading on from there finds nothing new yet.
  const after = /with after ([0-9a-f-]{36})/.exec(out[1] ?? "")?.[1];
  expect(after).toBeDefined();
  w.replyAs(agent, { events: calls(call("g4", "core__task_get", { task: n, after }), call("g5", "core__task_get", { task: n, comment: String(row?.["id"]), offset: 3_000 }), call("g6", "core__task_get", { task: n, after: "00000000-0000-4000-8000-000000000000" })) }, { events: answer("Read.") });
  const next = w.calls(agent).length;
  await say(w, chat, "read on");
  await w.settled(chat, 3);
  const more = outputs(w, agent, next);
  expect(more[0]).not.toContain("after two");
  expect(more[1]).toContain("end-of-long");
  expect(more[1]).not.toContain("start ");
  expect(more[2]).toContain("unknown_comment");
});

test("task_get shows a task's latest runs: a silent run that ran, and one that failed with why", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "steward");
  const worker = await w.agent("worker");
  // A wake that posts nothing: its run still shows.
  w.replyAs(worker, { events: answer("NO_REPLY") });
  const task = await w.task(worker, { title: "Watch the deploy" });
  await w.settled(task);
  expect(await w.comments(task)).toEqual([]);
  await w.q("update core.attempts set state = 'failed', why = 'stopped for making no progress', started_at = started_at - interval '1 hour', ended_at = ended_at - interval '1 hour' where task_id = $1", [task]);
  w.replyAs(worker, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "check again", by: w!.owner }));
  await w.settled(task, 2);
  const [num] = await w.q("select number from core.tasks where id = $1", [task]);
  w.replyAs(agent, { events: calls(call("r1", "core__task_get", { task: Number(num?.["number"]) })) }, { events: answer("Read.") });
  const before = w.calls(agent).length;
  await say(w, chat, "did the wake run?");
  await w.settled(chat, 2);
  const [out] = outputs(w, agent, before);
  const lines = (out ?? "").split("\n").filter((l) => l.startsWith("- "));
  const ids = (await w.q("select id from core.attempts where task_id = $1 order by started_at desc, id desc", [task])).map((r) => String(r.id));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^- [\w.-]+: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ to \d{4}-.*Z by worker: done$/);
  expect(lines[0]).toStartWith(`- ${ids[0]}: `);
  expect(lines[1]).toStartWith(`- ${ids[1]}: `);
  expect(lines[1]).toEndWith("by worker: failed (stopped for making no progress)");
});

test("task_get shows bucket, assignee, filer and created date in the head", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "reader");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_get')", [w.ws, agent]);
  const filed = await w.tx((x) => createTask(x, { title: "Intake item", assignee: { user: w!.ownerId }, by: { kind: "system" }, authority: "external", filedBy: "intake" }));
  await w.q("update core.tasks set created_at = '2026-12-14T22:30:00Z'::timestamptz, priority = 'high' where id = $1", [filed]);
  const [filedRow] = await w.q("select number from core.tasks where id = $1", [filed]);
  const [chatRow] = await w.q("select number from core.tasks where id = $1", [chat]);
  w.replyAs(
    agent,
    {
      events: calls(
        call("g1", "core__task_get", { task: Number(filedRow?.["number"]) }),
        call("g2", "core__task_get", { task: Number(chatRow?.["number"]) }),
      ),
    },
    { events: answer("Read.") },
  );
  const before = w.calls(agent).length;
  await say(w, chat, "read both tasks");
  await w.settled(chat, 2);
  const [ownerView = "", agentView = ""] = outputs(w, agent, before);
  expect(ownerView).toContain("bucket=triage assignee=owner filer=intake created=2026-12-15 priority=high Intake item");
  expect(agentView).toContain("bucket=none assignee=reader filer=owner");
  expect(agentView).toContain("chat");
});

test("task_create is idempotent per marker: a task carrying it (or a related marker) comes back, a closed one only with dedupe_closed", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  // Filed for the owner: no agent runs on them, so nothing reported back (an idle child's `child.unarmed`, at no set time) wakes
  // the filer on `t` to take the replies scripted for `t2`.
  const make = (extra: Record<string, unknown>) => ({ title: "Reply to Sam", body: "Sam asked.", ...extra });
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__task_create", make({ marker: "source:slack:C1:1.0", labels: ["needs-response"] }))) },
    { events: calls(call("c2", "core__task_create", make({ marker: "source:slack:C1:1.0" })), call("c3", "core__task_create", make({ marker: "source:slack:C1:2.0", related_markers: ["source:slack:C1:1.0"] }))) },
    // `markers` alone only tag a task: a recurring report's next period is a new task.
    { events: calls(call("c4", "core__task_create", make({ markers: ["source:slack:C1:1.0"] }))) },
    { events: answer("NO_REPLY") },
  );
  const t = await w.task(agent, { title: "scan" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(2);
  const first = kids[0];
  const out = outputs(w, agent);
  expect(out.filter((o) => o.startsWith(`deduplicated: task #${String(first?.number)} `))).toHaveLength(2);
  // The related marker's match recorded this call's marker on the task the filer made; its labels came with it.
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [first?.id])).map((r) => r.marker)).toEqual(["source:slack:C1:1.0", "source:slack:C1:2.0"]);
  expect((await w.q("select labels from core.tasks where id = $1", [first?.id]))[0]?.labels).toEqual(["needs-response"]);
  // Closed: with dedupe_closed the closed task comes back; without it a new task is filed.
  await w.q("update core.tasks set status = 'done' where id = any($1)", [kids.map((k) => k.id)]);
  w.replyAs(agent, { events: calls(call("d1", "core__task_create", make({ marker: "source:slack:C1:1.0", dedupe_closed: true }))) }, { events: calls(call("d2", "core__task_create", make({ marker: "source:slack:C1:1.0" }))) }, { events: answer("NO_REPLY") });
  const t2 = await w.task(agent, { title: "scan again" });
  await w.settled(t2);
  const later = outputs(w, agent, 4);
  // The newest task carrying the marker comes back (the one `markers` filed).
  expect(later[0]).toStartWith(`deduplicated: task #${String(kids[1]?.number)} (done)`);
  expect(later[1]).toStartWith("created task #");
  expect(await childrenOf(w, t2)).toHaveLength(1);
});

test("task_create with both marker and markers keeps the canonical plain marker and repeats deduplicate", async () => {
  w = await fresh();
  const agent = await w.agent("steward");
  const create = (id: string) => call(id, "core__task_create", { title: "Fleet issues", body: "log", assignee: "me", marker: "fleet-steward:log", markers: ["fleet-steward:log"], standing: true });
  w.replyAs(agent, { events: calls(create("c1"), create("c2")) }, { events: answer("NO_REPLY") });
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(1);
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [kids[0]?.id])).map((r) => r.marker)).toEqual(["fleet-steward:log", "source:fleet-steward:log"]);
  expect((await w.q("select created_by->>'standing' as standing from core.tasks where id = $1", [kids[0]?.id]))[0]?.standing).toBe("true");
  const out = outputs(w, agent);
  expect(out[0]).toBe(`created task #${String(kids[0]?.number)}`);
  expect(out[1]).toStartWith(`deduplicated: task #${String(kids[0]?.number)} (open) already carries this item; no new task.`);
});

test("task_create with both red-team log markers stores the canonical plain marker, deduplicates a repeat, and keeps standing: true", async () => {
  w = await fresh();
  const agent = await w.agent("red-teamer");
  const create = (id: string) => call(id, "core__task_create", { title: "Red team log", body: "log", assignee: "me", marker: "red-team:log", markers: ["red-team:log"], standing: true });
  w.replyAs(
    agent,
    { events: calls(create("c1"), create("c2"), call("s1", "core__task_search", { marker: "red-team:log" }), call("s2", "core__task_search", { marker: "source:red-team:log" })) },
    { events: answer("NO_REPLY") },
  );
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(1);
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [kids[0]?.id])).map((r) => r.marker)).toEqual(["red-team:log", "source:red-team:log"]);
  expect((await w.q("select created_by->>'standing' as standing from core.tasks where id = $1", [kids[0]?.id]))[0]?.standing).toBe("true");
  const out = outputs(w, agent);
  expect(out[0]).toBe(`created task #${String(kids[0]?.number)}`);
  expect(out[1]).toStartWith(`deduplicated: task #${String(kids[0]?.number)} (open) already carries this item; no new task.`);
  expect(out[2]).toContain(`#${String(kids[0]?.number)} [open] Red team log`);
  // One hit, though the task carries both forms of the marker.
  expect(out[2]?.match(/Red team log/g)).toHaveLength(1);
  expect(out[3]).toContain(`#${String(kids[0]?.number)} [open] Red team log`);
  expect(out[3]?.match(/Red team log/g)).toHaveLength(1);
});

test("task_create accepts a Meetings review marker containing @, deduplicates a repeat, and task_search finds both marker forms", async () => {
  w = await fresh();
  const agent = await w.agent("meetings");
  const source = "1xJhryaLrr17QWX8kPgCYkmiya2uNQ55XvJaWUtHrH4E@94263dd23fb1";
  const marker = `meeting-review:${source}`;
  const create = (id: string) => call(id, "core__task_create", { title: "Which meeting is Weekly sync?", body: source, assignee: "me", marker });
  w.replyAs(
    agent,
    { events: calls(create("c1"), create("c2"), call("s1", "core__task_search", { marker }), call("s2", "core__task_search", { marker: `source:${marker}` })) },
    { events: answer("NO_REPLY") },
  );
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(1);
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [kids[0]?.id])).map((r) => r.marker)).toEqual([`source:${marker}`]);
  const out = outputs(w, agent);
  expect(out[0]).toBe(`created task #${String(kids[0]?.number)}`);
  expect(out[1]).toStartWith(`deduplicated: task #${String(kids[0]?.number)} (open) already carries this item; no new task.`);
  expect(out[2]).toContain(`#${String(kids[0]?.number)} [open] Which meeting is Weekly sync?`);
  expect(out[3]).toContain(`#${String(kids[0]?.number)} [open] Which meeting is Weekly sync?`);
});

test("task_create accepts a Meetings review key from the longest Drive file id and caps markers at 400", async () => {
  w = await fresh();
  const agent = await w.agent("meetings");
  const source = `${"x".repeat(300)}@94263dd23fb1`;
  const marker = `meeting-review:${source}`;
  expect(marker).toHaveLength(328);
  const atCap = "m".repeat(400);
  const create = (id: string, m: string) => call(id, "core__task_create", { title: "Which meeting is Weekly sync?", body: source, assignee: "me", marker: m, markers: [m] });
  w.replyAs(
    agent,
    { events: calls(
      create("c1", marker), create("c2", marker),
      call("s1", "core__task_search", { marker }), call("s2", "core__task_search", { marker: `source:${marker}` }),
      create("c3", atCap), create("c4", "m".repeat(401)),
    ) },
    { events: answer("NO_REPLY") },
  );
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(2);
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [kids[0]?.id])).map((r) => r.marker)).toEqual([marker, `source:${marker}`]);
  const out = outputs(w, agent);
  expect(out[0]).toBe(`created task #${String(kids[0]?.number)}`);
  expect(out[1]).toStartWith(`deduplicated: task #${String(kids[0]?.number)} (open) already carries this item; no new task.`);
  expect(out[2]).toContain(`#${String(kids[0]?.number)} [open] Which meeting is Weekly sync?`);
  expect(out[3]).toContain(`#${String(kids[0]?.number)} [open] Which meeting is Weekly sync?`);
  expect(out[4]).toBe(`created task #${String(kids[1]?.number)}`);
  expect(out[5]).toStartWith("error: schema");
  expect(out[5]).toContain("{3,400}");
});

test("task_create's `standing` marks only the caller's own task; another agent's or the owner's is refused", async () => {
  w = await fresh();
  const agent = await w.agent("logger");
  await w.agent("other");
  w.replyAs(agent, { events: calls(
    call("c1", "core__task_create", { title: "Red team log", body: "log", assignee: "me", marker: "red-team:log", standing: true }),
    call("c2", "core__task_create", { title: "not mine", body: "log", assignee: "other", standing: true }),
    call("c3", "core__task_create", { title: "the owner's", body: "log", assignee: "owner", standing: true }),
  ) }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  const kids = await w.q("select title, created_by->>'standing' as standing from core.tasks where parent_id = $1 order by number", [t]);
  expect(kids).toEqual([{ title: "Red team log", standing: "true" }]);
  const out = w.calls(agent).map((c) => c.text);
  expect(out.filter((o) => o.startsWith("error: standing_not_self:")).length).toBe(2);
});

test("an agent closes its own self-filed standing log; another agent's, a chat and a feed stay open", async () => {
  w = await fresh();
  const logger = await w.agent("logger");
  const other = await w.agent("other");
  const numberOf = async (id: unknown) => Number((await w!.q("select number from core.tasks where id = $1", [id]))[0]?.number);
  const standingOf = async (id: unknown) => (await w!.q("select status, created_by->>'standing' as standing from core.tasks where id = $1", [id]))[0];

  // A standing log filed by its own agent is open and marked standing.
  w.replyAs(logger, { events: calls(call("l1", "core__task_create", { title: "Red team log", body: "log", assignee: "me", standing: true })) }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const filing = await w.task(logger, { title: "filing" });
  await w.settled(filing);
  const [log] = await childrenOf(w, filing);
  await w.settled(log?.id);
  const n = Number(log?.number);
  expect(await standingOf(log?.id)).toEqual({ status: "open", standing: "true" });

  // Another agent cannot close it.
  w.replyAs(other, { events: calls(call("o1", "core__task_close", { task: n, status: "cancelled" })) }, { events: answer("NO_REPLY") });
  const probe = await w.task(other, { title: "probe" });
  await w.settled(probe);
  expect(outputs(w, other)[0]).toStartWith("error: standing_task");
  expect(await standingOf(log?.id)).toEqual({ status: "open", standing: "true" });

  // A standing chat stays open even for its own agent.
  const { agent: aide, chat } = await chatAgent(w, "aide");
  const chatNumber = await numberOf(chat);
  w.replyAs(aide, { events: calls(call("a1", "core__task_close", { task: chatNumber, status: "cancelled" })) }, { events: answer("NO_REPLY") });
  const chatProbe = await w.task(aide, { title: "chat probe" });
  await w.settled(chatProbe);
  expect(outputs(w, aide)[0]).toStartWith("error: standing_task");
  expect((await w.q("select status from core.tasks where id = $1", [chat]))[0]?.status).toBe("open");

  // A subscription-fed standing log stays open, even for the agent that filed it.
  w.replyAs(logger, { events: calls(call("l2", "core__task_create", { title: "Feed log", body: "log", assignee: "me", standing: true })) }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const feeding = await w.task(logger, { title: "feed filing" });
  await w.settled(feeding);
  const [feed] = await childrenOf(w, feeding);
  await w.settled(feed?.id);
  await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds) values ($1, $2, $3, '{message.*}')", [w.ws, logger, feed?.id]);
  w.replyAs(logger, { events: calls(call("l3", "core__task_close", { task: Number(feed?.number), status: "cancelled" })) }, { events: answer("NO_REPLY") });
  const feedProbe = await w.task(logger, { title: "feed probe" });
  await w.settled(feedProbe);
  expect(outputs(w, logger).at(-1)).toStartWith("error: standing_task");
  expect(await standingOf(feed?.id)).toEqual({ status: "open", standing: "true" });

  // An ordinary task still closes, and the logger closes its own log as cancelled, dropping the mark.
  w.replyAs(other, { events: answer("NO_REPLY") });
  const ordinary = await w.task(other, { title: "ordinary" });
  await w.settled(ordinary);
  w.replyAs(logger, { events: calls(
    call("l4", "core__task_close", { task: n, status: "cancelled" }),
    call("l5", "core__task_close", { task: await numberOf(ordinary), status: "done" }),
  ) }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const closing = await w.task(logger, { title: "closing" });
  await w.settled(closing);
  await w.settled(filing, 2);
  expect(outputs(w, logger).slice(-2)).toEqual([`task #${n} closed as cancelled`, `task #${await numberOf(ordinary)} closed as done`]);
  expect(await standingOf(log?.id)).toEqual({ status: "cancelled", standing: null });
  expect((await w.q("select status from core.tasks where id = $1", [ordinary]))[0]?.status).toBe("done");

  // A log the agent is running on closes with that run, dropping the mark too.
  w.replyAs(logger,
    { events: calls(call("l6", "core__task_create", { title: "Own log", body: "log", assignee: "me", standing: true })) },
    { events: answer("NO_REPLY") },
    { events: calls(call("l7", "core__task_close", { status: "cancelled" })) },
    { events: answer("NO_REPLY") },
    { events: answer("NO_REPLY") },
  );
  const ownFiling = await w.task(logger, { title: "own filing" });
  await w.settled(ownFiling);
  const [own] = await childrenOf(w, ownFiling);
  await w.settled(own?.id);
  await w.settled(ownFiling, 2);
  expect(outputs(w, logger).at(-1)).toBe("this task closes as cancelled when your run ends");
  expect(await standingOf(own?.id)).toEqual({ status: "cancelled", standing: null });
});

test("a standing task filed from a chat gets no stalled-work check; an ordinary one still does", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "logger");
  w.replyAs(agent, { events: calls(
    call("c1", "core__task_create", { title: "Red team log", body: "log", assignee: "me", marker: "red-team:log", standing: true }),
    call("c2", "core__task_create", { title: "one-off", body: "do it", assignee: "me" }),
  ) }, { events: answer("NO_REPLY") });
  await say(w, chat, "file them");
  await w.settled(chat, 2);
  const kids = await w.q("select id, title, created_by->>'standing' as standing from core.tasks where parent_id = $1 order by number", [chat]);
  const log = kids.find((k) => k.title === "Red team log");
  const once = kids.find((k) => k.title === "one-off");
  expect(log?.standing).toBe("true");
  const checked = async (id: unknown) => w!.q("select 1 from core.task_markers where marker = $1", [`check:${String(id)}`]);
  expect(await checked(log?.id)).toHaveLength(0);
  expect(await checked(once?.id)).toHaveLength(1);
});

test("task_create takes an assignee by key or display name, goes to the owner without one, and refuses an unclear name", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  const other = await w.agent("other");
  await w.q("update core.agents set name = 'Olive Other' where id = $1", [other]);
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "by name", body: "x", assignee: " olive OTHER " }), call("c2", "core__task_create", { title: "no assignee", body: "x" }), call("c3", "core__task_create", { title: "bad", body: "x", assignee: "nobody" })) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  const t = await w.task(agent, { title: "filer" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids.map((k) => [k.assignee_agent_id, k.assignee_user_id])).toEqual([[other, null], [null, w.ownerId]]);
  expect(w.calls(agent).some((c) => c.text.startsWith('error: unknown_agent: "nobody" is not an agent here'))).toBe(true);
});

test("a fact whose words name a task ends with it, and a correction keeps the lines that remain", async () => {
  w = await fresh();
  const l = w;
  const agent = await l.agent("a");
  l.replyAs(agent, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const open = await l.task(agent, { title: "open" });
  const closed = await l.task(agent, { title: "closed" });
  await l.settled(open);
  await l.settled(closed);
  await l.tx((x) => close(x, closed, "done", l.owner ?? external));
  const [o, c] = await Promise.all([open, closed].map(async (t) => Number((await l.q("select number from core.tasks where id = $1", [t]))[0]?.number)));
  const at = new Date(Date.now() + l.clock.offsetMs);
  let k = 0;
  const key = () => ({ attempt: `x${k}`, effectKey: `k${k++}`, item: "item", now: at });
  const factsNow = async () => {
    const m = await l.tx((x) => read(x.tx, l.ws, agent, at));
    if ("kind" in m) throw new Error(m.why);
    return m;
  };

  // Stored with no end: a source alone never ends a lesson.
  const old = (fact: string, src: string) => l.q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, '2026-11-01')", [l.ws, agent, fact, src]);
  await old("A quirk with a closed source.", `WOR-${c}`);
  await old("A state tied to an open source.", `#${o}`);
  await old("Nothing names a task here.", "https://x.test/b");
  expect((await factsNow()).facts.map((f) => [f.fact, f.ends])).toEqual([["A quirk with a closed source.", "never"], ["A state tied to an open source.", "never"], ["Nothing names a task here.", "never"]]);

  // New facts: `never` plus a named task ends with it (every form), a closed one is refused, a source alone never ends a lesson.
  const noted = (fact: string, src = `#${o}`) => l.tx((x) => note(x.tx, l.ws, agent, { fact, src, day: "2026-12-09", ends: "never" }, key()));
  expect(await noted(`Merges wait for the fix in T-${o}.`)).toEqual({ ok: true });
  expect(await noted(`The hold from WOR-${c} is over.`)).toMatchObject({ code: "bad_ends" });
  expect(await noted(`See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`)).toEqual({ ok: true });
  expect(await noted("A lesson about a tool.", `#${c}`)).toEqual({ ok: true });
  // A pull request's number is not a task's: PR #n keeps the lifetime asked for, whether task n is open or closed.
  expect(await noted(`PR #${c} documented the compatibility exception.`)).toEqual({ ok: true });
  expect(await noted(`The pull request #${o} fixed it.`)).toEqual({ ok: true });
  expect((await factsNow()).facts.map((f) => [f.fact, f.ends])).toEqual([
    ["A quirk with a closed source.", "never"],
    ["A state tied to an open source.", "never"],
    ["Nothing names a task here.", "never"],
    [`Merges wait for the fix in T-${o}.`, `#${o}`],
    [`See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`, "never"],
    ["A lesson about a tool.", "never"],
    [`PR #${c} documented the compatibility exception.`, "never"],
    [`The pull request #${o} fixed it.`, "never"],
  ]);

  // The open ones end when their task closes.
  await l.tx((x) => close(x, open, "done", l.owner ?? external));
  const done = await factsNow();
  expect(done.facts.map((f) => f.fact)).toEqual(["A quirk with a closed source.", "A state tied to an open source.", "Nothing names a task here.", `See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`, "A lesson about a tool.", `PR #${c} documented the compatibility exception.`, `The pull request #${o} fixed it.`]);

  // A correction rewords one line in place: the count and the order stay, and an old fact keeps its date.
  expect(await l.tx((x) => note(x.tx, l.ws, agent, { fact: "Nothing names a task in this line.", src: "https://x.test/b", day: "2026-12-09", ends: "never", replaces: "Nothing names a task here." }, key()))).toEqual({ ok: true });
  const after = await factsNow();
  expect(after.facts.length).toBe(7);
  expect(after.facts.find((f) => f.fact === "Nothing names a task in this line.")?.date).toBe("2026-11-01");
});

test("task_comment with `note` is a line for the record: a scheduled run's note on its own task wakes no one, a plain comment does", async () => {
  w = await fresh();
  const agent = await w.agent("steward");
  const numberOf = async (id: string) => Number((await w?.q("select number from core.tasks where id = $1", [id]))?.[0]?.number);
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const log = await w.task(agent, { title: "log" });
  await w.settled(log);
  const n = await numberOf(log);
  const runs = async () => (await w?.attempts(log))?.length ?? 0;
  const items = async () => Number((await w?.q("select count(*) from core.work_items where task_id = $1", [log]))?.[0]?.count);
  expect(await runs()).toBe(1);
  const before = await items();
  w.replyAs(agent, { events: calls(call("c1", "core__task_comment", { task: n, body: "log · 02:47Z · nothing new", note: true })) }, { events: answer("NO_REPLY") });
  const first = await w.task(agent, { title: "check", by: { kind: "schedule", schedule: "s1" } });
  await w.settled(first);
  expect(outputs(w).join("\n")).toContain("noted: it wakes no one");
  await w.core.pass();
  expect(await runs()).toBe(1);
  expect(await items()).toBe(before);
  expect((await w.comments(log)).map((c) => c.body)).toContain("log · 02:47Z · nothing new");
  w.replyAs(agent, { events: calls(call("c1", "core__task_comment", { task: n, body: "something moved" })) }, { events: answer("NO_REPLY") });
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const second = await w.task(agent, { title: "check", by: { kind: "schedule", schedule: "s1" } });
  await w.settled(second);
  await w.settled(log, 2);
  expect(await runs()).toBe(2);
}, 20_000);
