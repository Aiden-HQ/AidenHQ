import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import { AttemptId, TaskId, UserId, type AgentId } from "../../src/kinds/index.ts";
import { agentReview, close, comment, connectionGrants, createTask, fleetStatus, syncModuleSubscriptions, type Delivered } from "../../src/work/index.ts";
import { coreTools } from "../../src/loop/index.ts";
import { external, world, type World } from "../fixture.ts";
import { settingsWorld } from "../settings-fixture.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault } from "../fixtures/source-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// The fleet's settler (the agent of the module providing fleet_ops, the Fleet Steward): its seams on the core. A stuck task
// is settled with its reads and writes, a question nobody nearer answers reaches it and is answered from the owner's recorded
// decisions, and a module's alert files a task for it while one is on, else for the named agent.

let l: LoopWorld | undefined;
let w: World | undefined;
afterEach(async () => {
  await l?.close();
  await w?.close();
  l = undefined;
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const texts = (x: LoopWorld, agent: AgentId) => x.calls(agent).map((c) => c.text);
const lastSpec = async (x: LoopWorld, agent: AgentId) => JSON.stringify((await x.specs(agent)).at(-1));
// The agent's box of its n-th run: a wake starts a new box whose prompt carries what woke it.
const boxOf = (x: LoopWorld | undefined, agent: AgentId, n: number) => until(`box ${n} of the agent`, async () => ((await x?.specs(agent))?.length ?? 0) >= n);
const numberOf = async (x: LoopWorld | World, task: TaskId) => Number((await x.q("select number from core.tasks where id = $1", [task]))[0].number);
const fromSchedule = (x: LoopWorld, agent: AgentId, title: string) =>
  x.tx((t) => createTask(t, { title, assignee: { agent }, by: { kind: "schedule", schedule: "routine" }, authority: "owner" }));

test("a stuck task gets settled: the settler reads it in fleet_status and moves it, and only the settler holds that read", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const c = await l.agent("c");
  // b's task ran once and was left open with nothing armed: nobody is moving it, and the core has said so once.
  l.replyAs(b, { events: answer("Started.") });
  const stuck = await l.task(b, { title: "export the report" });
  await l.settled(stuck);
  await until("the unarmed report", async () => ((await l?.q("select 1 from core.effects where kind = 'episode'"))?.length ?? 0) > 0);
  const n = await numberOf(l, stuck);

  l.replyAs(steward, { events: calls(call("s1", "core__fleet_status", {})) }, { events: calls(call("s2", "core__task_assign", { task: n, to: "c" })) }, { events: answer("Moved it.") });
  l.replyAs(c, { events: answer("On it.") });
  const check = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(check);
  const said = texts(l, steward);
  // The read is fenced data: the unarmed task is in it with its agent.
  expect(said[0]).toMatch(new RegExp(`"unarmed":\\{"items":\\[\\{"number":${n},"title":"export the report","agent":"b"`));
  expect(said[1]).toBe(`task #${n} reassigned to c`);
  expect((await l.q("select assignee_agent_id from core.tasks where id = $1", [stuck]))[0].assignee_agent_id).toBe(c);

  // Any other agent is never offered the read, may not call it, and moves only its own tasks.
  l.replyAs(b, { events: calls(call("b1", "core__fleet_status", {}), call("b2", "core__task_assign", { task: n, to: "b" })) }, { events: answer("Done.") });
  const other = await l.task(b, { title: "anything" });
  await l.settled(other);
  expect(texts(l, b).slice(-2)).toEqual([expect.stringContaining("unknown_tool"), expect.stringContaining("not_yours")]);
}, 30_000);

// Legacy task_route (tasks-mcp): the settler puts a stuck open task back in work with its comment, held by its agent when no `to`
// is named, and `unblock` breaks a cycle of tasks blocked on each other at that one. Only the settler drops blockers.
test("the settler restarts a stuck task with its comment, and unblock breaks a blocker cycle there", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  l.replyAs(b, { events: answer("Started.") }, { events: answer("Started.") });
  const x = await l.task(b, { title: "export the report" });
  const y = await l.task(b, { title: "fetch the numbers" });
  await l.settled(x);
  await l.settled(y);
  await l.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'owner'), ($1, $3, $2, 'owner')", [l.ws, x, y]);
  const nx = await numberOf(l, x);
  l.replyAs(steward, { events: calls(call("s1", "core__task_assign", { task: nx, comment: "Decided: export without the numbers.", unblock: true })) }, { events: answer("Settled.") });
  l.replyAs(b, { events: answer("Exporting.") });
  const check = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(check);
  expect(texts(l, steward)[0]).toBe(`task #${nx} back in work with b, 1 blocker dropped`);
  expect((await l.q("select blocker_id from core.task_blockers where task_id = $1", [x])).length).toBe(0);
  expect((await l.q("select blocker_id from core.task_blockers where task_id = $1", [y])).length).toBe(1);
  await l.settled(x, 2);
  expect(await lastSpec(l, b)).toContain("Decided: export without the numbers.");

  // Another agent drops no blockers, even on its own task.
  const next = Number((await l.q("select max(number) as n from core.tasks"))[0].n) + 1;
  l.replyAs(b, { events: calls(call("b1", "core__task_assign", { task: next, unblock: true })) }, { events: answer("Done.") });
  const mine = await l.task(b, { title: "anything" });
  expect(await numberOf(l, mine)).toBe(next);
  await l.settled(mine);
  expect(texts(l, b).at(-1)).toContain("not_the_settler");
}, 30_000);

test("an agent's question on a routine's task is answered by the settler from the owner's recorded decision", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2)", [l.ws, JSON.stringify("## Owner decisions\n- Retries cover 429 and 5xx only (2026-11-22).")]);
  const asking = await fromSchedule(l, b, "Add a retry to the Slack ingest");
  const n = await numberOf(l, asking);
  l.replyAs(b, { events: calls(call("q1", "core__ask", { question: "Widen the retry to every 4xx?" })) }, { events: answer("Kept to 429 and 5xx.") });
  l.replyAs(
    steward,
    { events: calls(call("p1", "core__owner_profile", {})) },
    { events: calls(call("a1", "core__task_comment", { task: n, body: "Keep 429 and 5xx: the owner decided retries cover only those." })) },
    { events: answer("Answered.") },
  );
  await until("the question settles", async () => (await l?.q("select status from core.tasks where id = $1 and status = 'open'", [asking]))?.length === 1 && (await l?.attempts(asking))?.[0]?.state === "done");
  // The settler got the question with the asking task's number, read the decision and answered on the asking task.
  const settle = (await l.q("select id, title from core.tasks where assignee_agent_id = $1", [steward]))[0];
  expect(settle.title).toStartWith("Answer a question");
  const needs = (await l.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [settle.id]))[0].body;
  expect(needs).toMatchObject({ child: asking, number: n });
  // The core files it, so the settler works it with its own tools, never inside the asking run's recipe scope.
  const filed = (await l.q("select t.created_by, t.tools, i.tools as input_tools from core.tasks t join core.inputs i on i.task_id = t.id where t.id = $1 and i.body->>'kind' = 'child.needs'", [settle.id]))[0];
  expect(filed).toEqual({ created_by: { kind: "system" }, tools: null, input_tools: null });
  expect(texts(l, steward)[0]).toContain("Retries cover 429 and 5xx only");
  await boxOf(l, b, 2);
  expect(await lastSpec(l, b)).toContain("the owner decided retries cover only those");
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

// Today's pages (2026-12-09): a reboot the standing rule allows, a cap raise for phantom spend and a label no agent could put
// were asked of the owner because the Steward judged them "the owner's". Only a typed owner call, checked here, reaches them.
test("a question that is no owner call never reaches the owner: the manager's goes to the settler, the settler's own is refused", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  l.replyAs(steward, { events: calls(call("q1", "core__ask", { question: "Install kernel 7.0.0-48 and reboot?" })) }, { events: answer("Decided myself.") });
  const own = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(own);
  expect(texts(l, steward)[0]).toContain("not_owner_only");
  // The chief of staff's question on a task the Steward filed goes back to the Steward, which decides it.
  await l.q("update core.tasks set status = 'open' where id = $1", [own]);
  l.replyAs(chief, { events: calls(call("c1", "core__ask", { question: "Raise task_usd for #23380?" })) });
  const filed = await l.tx((t) => createTask(t, { title: "Decide for the owner: #1 raise task_usd", assignee: { agent: chief }, parent: own, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  l.replyAs(steward, { events: answer("Answered.") });
  await until("the question reaches the Steward", async () => (await l?.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [own]))?.length === 1);
  expect((await l.q("select waiting_on from core.tasks where id = $1", [filed]))[0].waiting_on.requester).toMatchObject({ kind: "agent", agent: steward });
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

test("an ask on a Steward-filed owner-decision task reaches the owner and its answer wakes the chief", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  const amara = await l.agent("amara");
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  l.replyAs(
    steward,
    {
      events: calls(
        call("f1", "core__task_create", { title: "Decide for the owner: authorize release", body: "Authorize the distro release?", assignee: { agent: "chief" }, owner_decision: true }),
        call("f2", "core__task_create", { title: "Owner decision for another agent", body: "Body.", assignee: { agent: "amara" }, owner_decision: true }),
        call("f3", "core__task_create", { title: "Owner decision with a class", body: "Body.", assignee: { agent: "chief" }, owner_decision: true, owner: { class: "access", connection: "slack" } }),
      ),
    },
    { events: answer("Filed.") },
  );
  l.replyAs(amara, { events: calls(call("a1", "core__task_create", { title: "Owner decision from a non-settler", body: "Body.", assignee: { agent: "chief" }, owner_decision: true })) }, { events: answer("No.") });
  l.replyAs(
    chief,
    { events: calls(call("t1", "core__task_get", {}), call("q1", "core__ask", { question: "Authorize the distro release now?", questions: [{ question: "Release now?", options: ["Authorize", "Hold"] }] })) },
    { events: answer("Asked the owner.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  const amaraTask = await l.task(amara, { title: "Negative owner decision" });
  await l.settled(run);
  await l.settled(amaraTask);
  // Only the Steward, for its manager, with no owner class: the marker is written, and the other filings are refused whole.
  expect(texts(l, steward)[0]).toContain("created task");
  expect(texts(l, steward)[1]).toContain("not_manager");
  expect(texts(l, steward)[2]).toContain("owner_call_given");
  expect(texts(l, amara)[0]).toContain("not_settler");
  expect(await l.q("select title from core.tasks where title in ('Owner decision for another agent', 'Owner decision with a class', 'Owner decision from a non-settler')")).toEqual([]);

  const decision = TaskId.parse(await until("the decision task", async () => (await l?.q("select id from core.tasks where title = 'Decide for the owner: authorize release'"))?.[0]?.id));
  expect((await l.q("select owner_decision from core.tasks where id = $1", [decision]))[0].owner_decision).toBe(true);
  await until("the chief reads the owner-decision marker", async () => ((texts(l!, chief)[0] ?? "").includes("Owner decision:") || undefined));
  expect(texts(l, chief)[0]).toContain("Owner decision:");
  await until("the chief's ask waits on the owner", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [decision]))?.[0]?.waiting_on?.requester?.kind === "owner");
  // The owner gets the question with its one-tap options, naming the task their answer lands on; the Steward gets no part.
  const notices = await l.events("notice.owner");
  expect(notices.length).toBe(1);
  expect(notices[0].task_id).toBe(decision);
  expect(notices[0].body).toMatchObject({ kind: "decision", questions: ["Authorize", "Hold"] });
  expect(notices[0].body.text).toContain("Authorize the distro release now?");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [decision]))[0].waiting_on.requester).toEqual({ kind: "owner" });
  expect(await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [run])).toEqual([]);

  // The owner's answer clears the wait and wakes the chief; on this marked task notify is still gated and handoff still goes to the Steward.
  const before = (await l.specs(chief)).length;
  l.replyAs(
    chief,
    { events: calls(call("n1", "core__notify", { kind: "decision", text: "Authorize the release now." })) },
    { events: calls(call("h1", "core__task_handoff", { comment: "The owner needs to decide this." })) },
    { events: answer("Done.") },
  );
  await l.tx((t) => comment(t, decision, { body: "Authorize", by: l!.owner }));
  await until("the owner's answer wakes the chief", async () => ((await l?.specs(chief))?.length ?? 0) > before);
  await until("the chief's resumed run makes its calls", async () => texts(l!, chief).length >= 4);
  expect(texts(l, chief).at(-2)).toContain("not_owner_only");
  expect(texts(l, chief).at(-1)).toContain("stays yours and waits for the answer");
  await until("the handoff waits on the Steward", async () => (await l?.q("select waiting_on from core.tasks where id = $1", [decision]))?.[0]?.waiting_on?.requester?.kind === "agent");
  expect((await l.q("select waiting_on from core.tasks where id = $1", [decision]))[0].waiting_on.requester).toMatchObject({ kind: "agent", agent: steward, task: run });
  expect((await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.needs'", [run]))?.length).toBe(1);
}, 30_000);

test("an owner call reaches the owner only while live state backs it", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  await l.agent("helper");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'conn', 'official', 'd', 'loaded')", [l.ws]);
  await l.q(
    `insert into core.connections (workspace_id, name, module, transport, status, lines) values
       ($1, 'slack', 'conn', '{}', 'needs_connect', null), ($1, 'slack_user', 'conn', $3, 'needs_connect', null),
       ($1, 'mail', 'conn', '{}', 'needs_connect', null), ($1, 'mail_user', 'conn', $4, 'needs_connect', null),
       ($1, 'calendar', 'conn', '{}', 'needs_connect', null),
       ($1, 'github', 'conn', '{}', 'connected', $2), ($1, 'extra', 'conn', '{}', 'needs_connect', null)`,
    [l.ws, JSON.stringify([{ key: "sso:agglayer", label: "agglayer", value: "needs SSO", state: "warn" }]), JSON.stringify({ auth: { credential: "slack" } }), JSON.stringify({ auth: { credential: "mail" } })],
  );
  await l.q("update core.connections set optional = true where workspace_id = $1 and name = 'extra'", [l.ws]);
  // A delivered write-permission page on Slack asks for a different fix: it does not stand in for the lost sign-in. Mail's
  // sign-in page reached the owner already (delivered, naming the user connection that borrows it): one outage, one page.
  const write = randomUUID();
  await l.q(
    `insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values
       ($1, 'test:slack-write', 'alert', 'pr_open is refused on velocity.', 'k1', 'delivered', $2, '{}'),
       ($1, 'test:mail-page', 'alert', 'Mail needs connecting again.', 'k2', 'delivered', 'connection:mail_user', '{}')`,
    [l.ws, `connection:slack:write:${write}`],
  );
  // pr_open on velocity failed two hours ago, and a release settled since.
  await l.q(
    `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, updated_at)
     values ($1, $2, '{"kind":"system","run":"t"}', 'github', 'pr_open', '{"repo":"o/velocity"}', 'd', $3, 'external', 'unknown', now() - interval '2 hours')`,
    [l.ws, write, `test:${write}`],
  );
  await l.tx((t) => append(t.tx, t.ws, { source: "core", sourceId: "deploy.settled:r9", kind: "deploy.settled", actor: { kind: "system" }, body: { release: "r9", at: new Date().toISOString() } }));
  // The optional extra reports a need and has a failed write of its own: neither is the owner's, whatever the call names.
  await l.q("update core.connections set lines = $2 where workspace_id = $1 and name = 'extra'", [l.ws, JSON.stringify([{ key: "sso:extra", label: "extra", value: "needs SSO", state: "warn" }])]);
  const extraWrite = randomUUID();
  await l.q(
    `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, updated_at)
     values ($1, $2, '{"kind":"system","run":"t"}', 'extra', 'post', '{"channel":"C1"}', 'd', $3, 'external', 'failed', now())`,
    [l.ws, extraWrite, `test:${extraWrite}`],
  );
  const alert = (id: string, text: string, owner?: unknown) => call(id, "core__notify", { kind: "alert", text, ...(owner ? { owner } : {}) });
  l.replyAs(
    steward,
    {
      events: calls(
        alert("n1", "Velocity's PR is parked on a GitHub App permission."),
        alert("n2", "Velocity's PR needs the App's permission.", { class: "access", connection: "github" }),
        alert("n3", "pr_open is refused on velocity.", { class: "access", connection: "github", write }),
        alert("n4", "Slack lost its credential: reconnect it.", { class: "access", connection: "slack" }),
        // One page per outage: the same need again, from anyone, or on a connection borrowing its sign-in, waits on the first page.
        alert("n4b", "Mail still needs reconnecting.", { class: "access", connection: "mail" }),
        alert("n4c", "Mail's user connection needs reconnecting.", { class: "access", connection: "mail_user" }),
        alert("n5", "agglayer needs SSO authorized.", { class: "access", connection: "github", need: "sso:agglayer" }),
        call("n6", "core__ask", { question: "Raise task_usd so #1 can publish?", owner: { class: "limit", setting: "task_usd", task: 1 } }),
        // One-tap answers ask something, whatever the kind says.
        call("n7", "core__notify", { kind: "info", text: "Add the legacy label to #3668?", actions: ["Add it", "Leave it"] }),
        // A limit call names the capped task; the day and month limits page the owner from the core.
        call("n8", "core__ask", { question: "Raise task_usd?", owner: { class: "limit", setting: "task_usd" } }),
        call("n9", "core__ask", { question: "Raise the day limit?", owner: { class: "limit", setting: "spend_day_usd" } }),
        // A task on the owner's board is the same word to the owner: the same gate.
        call("n10", "core__task_create", { title: "Merge PR #7 by hand", assignee: "owner" }),
        call("n11", "core__task_create", { title: "Reconnect mail", assignee: "owner", owner: { class: "access", connection: "github" } }),
        // The owner's own schedule asked for this run: its report reaches the board, as a `report` notice does.
        call("n12", "core__task_create", { title: "Weekly fleet review", assignee: "owner", report: true }),
        // A task on the owner's board is the outage's page: a later alert about it is already told, and the same filing again
        // returns its task rather than checking live state anew.
        call("n13", "core__task_create", { title: "Reconnect calendar", assignee: "owner", owner: { class: "access", connection: "calendar" }, marker: "source:calendar:outage" }),
        alert("n14", "Calendar still needs reconnecting.", { class: "access", connection: "calendar" }),
        call("n15", "core__task_create", { title: "Reconnect calendar", assignee: "owner", owner: { class: "access", connection: "calendar" }, marker: "source:calendar:outage" }),
        // A report is the owner's; naming an agent does not silently drop the flag.
        call("n16", "core__task_create", { title: "Weekly agent review", body: "Collect the weekly agent review.", assignee: { agent: "helper" }, report: true }),
        // An optional extra is never the owner's to connect: its outage is the Steward's own, whether it names a need or a
        // failed write or nothing at all.
        alert("n17", "Extra lost its credential: reconnect it.", { class: "access", connection: "extra" }),
        alert("n18", "Extra's post failed: reconnect it.", { class: "access", connection: "extra", write: extraWrite }),
        alert("n19", "Extra needs its SSO authorized.", { class: "access", connection: "extra", need: "sso:extra" }),
      ),
    },
    { events: answer("Done.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward);
  expect(said[0]).toContain("not_owner_only");
  expect(said[1]).toContain("reports nothing the owner must fix");
  expect(said[2]).toContain("release r9 settled after that failure");
  expect(said[3]).toContain("queued for the owner");
  expect(said[4]).toContain("already_told");
  expect(said[5]).toContain("already_told");
  expect(said[6]).toContain("queued for the owner");
  // Task #1 (this run's own) has spent nothing: its cap is not what holds it.
  expect(said[7]).toContain("not at the cap");
  expect(said[8]).toContain("not_owner_only");
  expect(said[9]).toContain("task_required");
  expect(said[10]).toContain("not_owner_only");
  expect(said[11]).toContain("not_owner_only");
  expect(said[12]).toContain("reports nothing the owner must fix");
  expect(said[13]).toContain("created task");
  expect(said[14]).toContain("created task");
  expect(said[15]).toContain("already_told");
  expect(said[16]).toContain("deduplicated");
  expect(said[17]).toContain("not_owner_task");
  // The board task is the page: recorded in core.notices as delivered, linked to the new task, with no second channel message.
  expect((await l.q("select n.state, n.channels, n.subject, t.title from core.notices n join core.tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id where n.source like 'core:owner-task:%'"))).toEqual([{ state: "delivered", channels: [], subject: "connection:calendar", title: "Reconnect calendar" }]);
  expect(said[18]).toContain("optional extra");
  // Its failed write and its named need reach the gate too, never the owner.
  expect(said[19]).toContain("optional extra");
  expect(said[20]).toContain("optional extra");
  const told = (await l.events("notice.owner")).map((e) => z.object({ text: z.string(), subject: z.string().optional() }).parse(e.body));
  expect(told).toEqual([
    { text: "Slack lost its credential: reconnect it.", subject: "connection:slack" },
    { text: "agglayer needs SSO authorized.", subject: "connection:github:sso:agglayer" },
  ]);
}, 30_000);

test("a security filing sends its finding to the owner's board, while its owner calls still pass the gate", async () => {
  l = await loopWorld({ filing: async (_from, text) => (text.includes("off/repo") ? { off: ["off/repo"], words: "Security fix PRs are off for off/repo" } : undefined) });
  const steward = await l.agent("steward", true);
  l.replyAs(
    steward,
    {
      events: calls(
        // The security policy itself sends this finding to the owner: no owner call is needed.
        call("f1", "core__task_create", { title: "Report the verified glibc finding in off/repo", body: "Privately, with no branch or PR.", assignee: "owner" }),
        // The same owner filing with no security match is not an owner call.
        call("f2", "core__task_create", { title: "Pick a colour for the board", assignee: "owner" }),
        // A security match never waives a call the run supplies: a security signal is an alert, not a task.
        call("f3", "core__task_create", { title: "Report the verified glibc finding in off/repo", assignee: "owner", owner: { class: "security", signal: "secret_exposed" } }),
      ),
    },
    { events: answer("Done.") },
  );
  const run = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(run);
  const said = texts(l, steward);
  expect(said[0]).toContain("created task");
  expect(said[1]).toContain("not_owner_only");
  expect(said[2]).toContain("alert_only");
  expect((await l.q("select title from core.tasks where workspace_id = $1 and assignee_user_id is not null and title like 'Report the verified%'", [l.ws]))).toEqual([{ title: "Report the verified glibc finding in off/repo" }]);
}, 30_000);

// The pages that still reached the owner on 2026-12-09, replayed call for call. None reaches the owner now.
const filedBy = (x: LoopWorld, by: AgentId, agent: AgentId, title: string, parent?: TaskId) =>
  x.tx((t) => createTask(t, { title, assignee: { agent }, ...(parent ? { parent } : {}), by: { kind: "agent", agent: by, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));

test("the Steward's disk alert claims no agent can act: the grants answer who can, or that the tool is a product gap, and the owner is not paged", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const rolf = await l.agent("server-manager");
  await l.tool(rolf, "server_manager", "maintenance_run", { access: "destructive" });
  await l.tool(rolf, "server_manager", "server_manager_host_key_reset", { access: "write" });
  await l.q("delete from core.grants where tool = 'server_manager_host_key_reset'");
  const alert = (id: string, owner?: unknown) => call(id, "core__notify", { kind: "alert", text: "Root disk will fill in 2-4 hours. No agent path: can you run the prune on the host?", ...(owner ? { owner } : {}) });
  l.replyAs(
    steward,
    {
      events: calls(
        alert("d1"),
        alert("d2", { class: "grant", connection: "server_manager", tool: "docker_prune" }),
        alert("d3", { class: "grant", connection: "server_manager", tool: "maintenance_run" }),
        alert("d4", { class: "security" }),
        // A report goes at once only from a scheduled run: from an incident it is gated as an alert.
        call("d6", "core__notify", { kind: "report", text: "Please run the disk prune now." }),
        // A tool that exists and nobody holds is proposed as a grant, still not the owner's by hand.
        alert("d5", { class: "grant", connection: "server_manager", tool: "server_manager_host_key_reset" }),
      ),
    },
    { events: answer("Handed to the Server Manager.") },
  );
  const disk = await l.tx((t) => createTask(t, { title: "Alert (warning): filesystem / is over 80% full", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner" }));
  await l.settled(disk);
  const said = texts(l, steward);
  expect(said[0]).toContain("not_owner_only");
  expect(said[1]).toContain("no tool server_manager.docker_prune exists");
  expect(said[2]).toContain("server-manager holds server_manager.maintenance_run: hand it to it with task_create");
  // A security call names its signal, and a disk filling is none of them.
  expect(said[3]).toContain("schema");
  expect(said[4]).toContain("not_owner_only");
  expect(said[5]).toContain("propose the grant with core.change_authority");
  expect((await l.events("notice.owner")).length).toBe(0);
}, 30_000);

test("Aiden's ladder on a task the Steward filed (an answerable security alert, a bare decision) never reaches the owner", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  const text = "~3,000 pre-cutover security verdicts were lost at the cutover and cannot be restored. Accept the loss?";
  l.replyAs(
    chief,
    {
      events: calls(
        call("v1", "core__ask", { question: text, owner: { class: "security", signal: "outside_grants" } }),
        call("v2", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "outside_grants" }, questions: [{ question: "Accept the loss?", options: ["Accept", "Check a backup"] }] }),
        call("v3", "core__notify", { kind: "decision", text }),
        // The one that paged: an alert carrying one-tap answers.
        call("v4", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "outside_grants" }, actions: ["Accept the loss", "Check a backup first"] }),
        // Lost data is the fleet's to restore: no security signal names it.
        call("v5", "core__notify", { kind: "alert", text, owner: { class: "security", signal: "data_deleted" } }),
      ),
    },
    { events: answer("Back to the Steward.") },
  );
  const own = await fromSchedule(l, steward, "Fleet Ops: check");
  await l.settled(own);
  await l.q("update core.tasks set status = 'open' where id = $1", [own]);
  const filed = await filedBy(l, steward, chief, "Owner decision: accept the loss of the verdicts", own);
  await l.settled(filed);
  const said = texts(l, chief);
  expect(said[0]).toContain("alert_only");
  expect(said[1]).toContain("alert_only");
  expect(said[2]).toContain("not_owner_only");
  expect(said[3]).toContain("alert_only");
  expect(said[4]).toContain("schema");
  expect((await l.events("notice.owner")).length).toBe(0);
  // A security signal with no answers is still an alert the owner gets: the class is the model's word, not a check.
  l.replyAs(chief, { events: calls(call("v6", "core__notify", { kind: "alert", text: "An agent's token was pasted in a public channel.", owner: { class: "security", signal: "secret_exposed" } })) }, { events: answer("Told.") });
  await l.q("update core.tasks set status = 'open' where id = $1", [filed]);
  await l.tx((t) => createTask(t, { title: "Secret check", assignee: { agent: chief }, parent: own, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await until("the alert", async () => (await l?.events("notice.owner"))?.length === 1);
}, 30_000);

test("a decision deep in fleet work (a task an engineer filed under the Steward's) goes nowhere near the owner, while the owner's own work still asks them", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const amara = await l.agent("amara");
  const iris = await l.agent("iris");
  const merge = "The app's PR #7 is blocked by a broken review gate: it needs your one-time manual merge.";
  l.replyAs(iris, { events: calls(call("m1", "core__notify", { kind: "decision", text: merge, questions: [{ question: "Merged it?", options: ["Merged it - deploy", "Hold"] }] })) }, { events: answer("Asked the Steward.") });
  const alert = await l.tx((t) => createTask(t, { title: "Alert: disk filling", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner" }));
  await l.settled(alert);
  await l.q("update core.tasks set status = 'open' where id = $1", [alert]);
  const churn = await filedBy(l, steward, amara, "Investigate postgres temp churn", alert);
  await l.settled(churn);
  await l.q("update core.tasks set status = 'open' where id = $1", [churn]);
  const deploy = await filedBy(l, amara, iris, "Deploy the app with the new rollup interval", churn);
  await l.settled(deploy);
  expect(texts(l, iris)[0]).toContain("not_owner_only");
  expect((await l.events("notice.owner")).length).toBe(0);

  // A task the Steward put on the owner's board is fleet work too: a part's handoff there passes the same gate.
  const boarded = await l.tx((t) => createTask(t, { title: "Merge the app's PR", assignee: { user: l!.ownerId }, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  l.replyAs(iris, { events: calls(call("h1", "core__task_handoff", { comment: merge })) }, { events: answer("Back to the Steward.") });
  const part = await filedBy(l, iris, iris, "Track the merge", boarded);
  await l.settled(part);
  expect(texts(l, iris).at(-1)).toContain("not_owner_only");

  // The same decision on the owner's own task reaches them: the owner asked for that work.
  l.replyAs(iris, { events: calls(call("m2", "core__notify", { kind: "decision", text: "Deploy the calendar change now?" }), call("m3", "core__task_create", { title: "Review the calendar change", assignee: "owner" }), call("m4", "core__task_create", { title: "Report", assignee: "owner", report: true })) }, { events: answer("Asked.") });
  const owners = await l.task(iris, { title: "Ship the calendar change" });
  await l.settled(owners);
  expect(texts(l, iris).at(-3)).toContain("queued for the owner");
  expect(texts(l, iris).at(-2)).toContain("created task");
  // `report` is for a run a schedule started, whatever the task.
  expect(texts(l, iris).at(-1)).toContain("not_scheduled");
  expect((await l.events("notice.owner")).length).toBe(1);
}, 30_000);

test("work the Steward files for the chief of staff that a decision settles goes back to the Steward and reaches the owner nowhere", async () => {
  l = await loopWorld();
  const chief = await l.agent("chief");
  const steward = await l.agent("steward", true);
  await l.q("update core.agents set reports_to = $2 where id = $1", [steward, chief]);
  // Aiden's chat with the owner, then a task the Steward files for it that needs nothing from the owner.
  l.replyAs(chief, { events: answer("NO_REPLY") });
  const chat = await l.task(chief, { title: "chat" });
  await l.settled(chat);
  await channelChat(l.q, chief, chat);
  const before = (await l.comments(chat)).length;
  l.replyAs(steward, { events: calls(call("f1", "core__task_create", { title: "Decide for the owner: #1", body: "The owner's decision already covers it.", assignee: { agent: "chief" } })) }, { events: answer("Filed.") });
  l.replyAs(chief, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Settled: the owner's decision covers it.") });
  const run = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(run);
  const filed = await until("the decision task", async () => (await l?.q("select id from core.tasks where title like 'Decide for the owner%'"))?.[0]?.id);
  await l.settled(TaskId.parse(filed));
  expect((await l.q("select status from core.tasks where id = $1", [filed]))[0].status).toBe("done");
  expect((await l.comments(chat)).length).toBe(before);
  expect((await l.events("notice.owner")).length).toBe(0);
  // The one-line answer is the Steward's input on the task it filed from.
  const back = await until("the answer reaches the Steward", async () => (await l?.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [run]))?.[0]);
  expect(back.body.reply).toBe("Settled: the owner's decision covers it.");
}, 30_000);

// A module's subscriber filing an alert task: for the settler while one is on, else for the agent the module names.
async function alertWorld(settler: boolean) {
  let effects: (e: Delivered) => unknown[] = () => [];
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  w = await world({ sources: { loaded: [], calls: vendor.calls, vault: memVault() }, consumer: { subscribers: { handle: async (_m, _h, events) => events.flatMap((e) => effects(e)) }, callsOf: () => ({ tools: {} }), trusted: () => true } });
  const aiden = await w.agent("chief-of-staff");
  const steward = settler ? await w.agent("fleet-steward", true) : undefined;
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "monitoring", [{ handler: "on_alert", filter: { connection: "monitoring", resource: "*", kind: ["monitoring.alert"] } }]));
  effects = (e) => [{ kind: "create_task", position: e.position, agent: "chief-of-staff", prefer: "fleet_ops", title: "Alert (warning): disk filling", body: "Disk is 91% full." }, { kind: "notify", position: e.position, notice: { kind: "alert", text: "Critical: host down" } }];
  await w.tx((x) => append(x.tx, x.ws, { source: "monitoring", sourceId: "a1", kind: "monitoring.alert", actor: { kind: "connector", connection: "monitoring", externalId: "", attestedOwner: false }, body: { resource: "DiskFull", connection: "monitoring" } }));
  return { aiden, steward };
}
const alertTask = async () => {
  for (let i = 0; i < 20; i++) {
    await w?.core.pass();
    const t = (await w?.q("select assignee_agent_id from core.tasks where title like 'Alert%'"))?.[0];
    if (t) return t;
  }
  throw new Error("no alert task was filed");
};

test("an alert files a task for the Fleet Steward", async () => {
  const { steward } = await alertWorld(true);
  expect((await alertTask()).assignee_agent_id).toBe(steward);
}, 30_000);

test("a module's notify effect tells the owner once per event, with no agent of its own", async () => {
  await alertWorld(true);
  await alertTask();
  const said = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and source = 'monitoring'")) ?? [];
  for (let i = 0; i < 5; i++) await w?.core.pass();
  expect((await said()).map((n) => n.text)).toEqual(["Critical: host down"]);
}, 30_000);

test("with the Fleet Steward off, the alert goes to Aiden", async () => {
  const { aiden } = await alertWorld(false);
  expect((await alertTask()).assignee_agent_id).toBe(aiden);
}, 30_000);

test("fleet_status names a routine whose schedule stopped, a paused routine, an agent whose last 3 runs failed and a failing source", async () => {
  w = await world();
  const b = await w.agent("b");
  const sched = (key: string, paused: boolean, due: string) =>
    w?.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + $3::interval, 'm', $4, $5)", [w.ws, b, due, key, paused]);
  // Read half an hour on, with the scheduler stopped: the first is 20 minutes overdue, the second only due in 20.
  await sched("m.late", false, "10 minutes");
  await sched("m.ontime", false, "50 minutes");
  await sched("m.held", true, "1 minute");
  w.bodies.set(b, async () => {
    throw new Error("the vendor refused the key");
  });
  for (const title of ["one", "two", "three"]) {
    const t = await w.task(b, { title });
    await until("the run fails", async () => (await w?.q("select 1 from core.attempts where task_id = $1 and state = 'failed'", [t]))?.length === 1);
  }
  // Connected sources: one failing its last 3 passes, one healthy and one failing but disconnected.
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_fleet_test')", [w.ws]);
  for (const [account, gone] of [["a1", false], ["a2", true]] as const)
    await w.q("insert into core.source_accounts (workspace_id, source, account, live_since, disconnected_at) values ($1, 'slack', $2, now(), $3)", [w.ws, account, gone ? new Date() : null]);
  const scope = (account: string, name: string, state: string, fails: number) =>
    w?.q(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error)
       values ($1, 'slack', $2, $3, $4, 'keep', '{}', now(), 0, 60000, $5, $6)`,
      [w.ws, account, name, state, fails, fails ? "401 invalid_auth" : null],
    );
  await scope("a1", "messages", "live", 3);
  // A history walk backed off while its live read still succeeds: `fails` is 1 (a live page resets it) but `auth` carries the wait.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history, history_days, every_ms, fails, last_error, next_at, auth)
     values ($1, 'slack', 'a1', 'archive', 'history', 'keep', '{}', now(), '{}', 7, 60000, 1, 'Bad credentials', now() + interval '30 minutes',
             '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/settings/connections?connect=slack","fails":3,"walk":"history"}')`,
    [w.ws],
  );
  await scope("a1", "users", "live", 0);
  await scope("a2", "messages", "live", 5);
  // A scope under the bound: one refusal, still polling at its cadence, with the streak stored. The settler must not surface
  // it as a source to reconnect, so it is left out of `failing_sources` even though its `auth` is set.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at, auth)
     values ($1, 'slack', 'a1', 'dms', 'live', 'keep', '{}', now(), 0, 60000, 1, 'Bad credentials', now() + interval '1 minute',
             '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/settings/connections?connect=slack","fails":1,"walk":"live"}')`,
    [w.ws],
  );
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(Date.now() + 30 * 60_000)));
  expect(s.failing_sources.items.map((f) => `${f.account}/${f.scope} ${f.state} ${f.last_error ?? ""}`.trim())).toEqual(["a1/archive history Bad credentials", "a1/messages live 401 invalid_auth"]);
  expect(s.failing_sources.items[0]?.auth).toMatchObject({ cause: "expired", url: "https://board.example/#/settings/connections?connect=slack" });
  // A scope whose newest pass was a rate limit (not counted in `fails`) that has had no good poll since its account connected an hour ago:
  // a backfill that is not getting through.
  await w.q(
    `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at)
     values ($1, 'slack', 'a1', 'limited', 'live', 'keep', '{}', now(), 0, 60000, 0, 'rate limited', now() + interval '1 minute')`,
    [w.ws],
  );
  const later = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(Date.now() + 2 * 60 * 60_000)));
  expect(later.failing_sources.items.find((f) => f.scope === "limited")).toMatchObject({ account: "a1", state: "live", fails: 0, last_error: "rate limited" });
  expect(s.missed_routines.items.map((r) => r.routine)).toEqual(["m.late"]);
  expect(s.paused_routines).toEqual({ items: [{ routine: "m.held", agent: "b", schedule: expect.any(String), paused_rev: 0, paused_by: "default" }], more: false });
  expect(s.failing_agents).toEqual({ items: [{ name: "b", last_why: expect.stringContaining("the vendor refused the key") }], more: false });
  // The review read of one agent: its definition, its runs and its memory.
  const review = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "- (2026-12-07, src: #1) a fact" }));
  expect(review).toMatchObject({ key: "b", enabled: true, memory: "- (2026-12-07, src: #1) a fact" });
  expect(review?.runs.map((r) => r.state)).toEqual(["failed", "failed", "failed"]);
  expect(await w.tx((x) => agentReview(x.tx, x.ws, "nobody", { memory: async () => "" }))).toBeUndefined();
}, 60_000);

test("fleet_status names an agent that cannot run while work waits for it, and why: its module refused, or the agent off", async () => {
  w = await world();
  const refused = await w.agent("aiden", false, "chief-of-staff");
  const off = await w.agent("helper");
  const idle = await w.agent("idle");
  const quiet = await w.agent("quiet", false, "chief-of-staff");
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, 'chief-of-staff', 'official', 'd', 'refused', 'its manifest names a tool no module serves')", [w.ws]);
  await w.q("update core.agents set enabled = false where id = any($1)", [[refused, off, idle, quiet]]);
  await w.task(refused);
  await w.task(off);
  await w.task(off);
  // A disabled agent with nothing waiting (`idle`) is not named; one whose module is refused always is.
  const named = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(named.failing_agents).toEqual({
    items: [
      { name: "aiden", last_why: "cannot run: its module chief-of-staff was refused at load: its manifest names a tool no module serves (1 task waiting)" },
      { name: "helper", last_why: "cannot run: the agent is disabled (2 tasks waiting)" },
      { name: "quiet", last_why: "cannot run: its module chief-of-staff was refused at load: its manifest names a tool no module serves" },
    ],
    more: false,
  });
});

test("fleet_status names a scope whose last two finished passes read fewer records than the source held, with its latest pass and the writer's words", async () => {
  w = await world();
  const worldNow = w;
  let n = 0;
  // One ingest-log row for `scope` finished `hoursAgo` hours back: a finished pass reading `fetched` of `total`, a cut pass (`finished: false`), a failure or a marker.
  const run = (scope: string, hoursAgo: number, o: { total?: number; fetched?: number; finished?: boolean; error?: string; detail?: string; status?: "gap" | "retired" } = {}) =>
    worldNow.db.owner.pool.query(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, error, status, total, fetched, finished, detail)
       values ($1, 'github', $2, now() - ($3::numeric * interval '1 hour') - interval '1 minute', now() - ($3::numeric * interval '1 hour'), 0, $4, $5, $6, $7, $8, $9)`,
      [worldNow.ws, scope, hoursAgo + n++ * 0.001, o.error ?? null, o.status ?? null, o.error ? null : (o.total ?? null), o.error ? null : (o.fetched ?? null), o.status ? null : (o.finished ?? (o.error ? null : true)), o.detail ?? null],
    );
  // Both of its last two finished passes were short.
  await run("o/short", 30, { total: 10, fetched: 8 });
  await run("o/short", 20, { total: 10, fetched: 9 });
  // Complete passes, one short pass among them, a single short pass: none is a shortfall over two passes.
  await run("o/whole", 30, { total: 10, fetched: 10 });
  await run("o/whole", 20, { total: 10, fetched: 10 });
  await run("o/mixed", 30, { total: 10, fetched: 8 });
  await run("o/mixed", 20, { total: 10, fetched: 10 });
  await run("o/once", 20, { total: 10, fetched: 8 });
  // An unfinished pass between two short finished ones is not one of the two compared; a gap marker is no pass at all.
  await run("o/between", 30, { total: 10, fetched: 8 });
  await run("o/between", 25, { total: 10, fetched: 10, finished: false });
  await run("o/between", 20, { total: 10, fetched: 8 });
  await run("o/between", 1, { status: "gap", detail: "feed gap" });
  // Short twice, and the latest pass ended with more to read (a walk under way): the row says so, with the writer's words when it gave any.
  await run("o/cut", 30, { total: 558, fetched: 520 });
  await run("o/cut", 20, { total: 558, fetched: 540 });
  await run("o/cut", 3, { total: 558, fetched: 558, finished: false, detail: "the rate reserve ended this pass" });
  // Its latest pass failed: the failure is what it reads as, not a cut.
  await run("o/failed", 30, { total: 10, fetched: 8 });
  await run("o/failed", 20, { total: 10, fetched: 8 });
  await run("o/failed", 3, { error: "credentials were rejected" });
  // A walk under way for over a week with no finished pass in it and nothing counted: more to read is not a shortfall.
  await run("o/never", 2, { total: 558, fetched: 558, finished: false, detail: "a releases batch was refused" });
  // Retired after short passes, and one re-added since whose pass is whole: neither is listed.
  await run("o/retired", 30, { total: 10, fetched: 8 });
  await run("o/retired", 20, { total: 10, fetched: 8 });
  await run("o/retired", 10, { status: "retired" });
  await run("o/readded", 30, { total: 10, fetched: 8 });
  await run("o/readded", 20, { total: 10, fetched: 8 });
  await run("o/readded", 10, { status: "retired" });
  await run("o/readded", 2, { total: 10, fetched: 10 });
  // One short pass and one that measured only the total (no fetched count): one measured shortfall is not two.
  await run("o/unmeasured", 30, { total: 10, fetched: 8 });
  await run("o/unmeasured", 20, { total: 10 });
  // Two old shortfalls and a newer finished pass that measured nothing: the last two finished passes are not both short.
  await run("o/newer", 40, { total: 10, fetched: 8 });
  await run("o/newer", 30, { total: 10, fetched: 8 });
  await run("o/newer", 20, {});
  // A writer that never records completion (no finished marker, no total) is in neither list.
  await run("o/silent", 3);
  await worldNow.db.owner.pool.query("update src_meta.ingest_run set finished = null where workspace_id = $1 and scope = 'o/silent'", [worldNow.ws]);
  const s = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.incomplete_sources.items.map((r) => r.scope)).toEqual(["o/between", "o/cut", "o/failed", "o/short"]);
  const by = (scope: string) => s.incomplete_sources.items.find((r) => r.scope === scope);
  expect(by("o/short")).toMatchObject({ short: true, total: 10, fetched: 9, latest_finished: true, detail: null });
  expect(by("o/cut")).toMatchObject({ short: true, total: 558, fetched: 540, latest_finished: false, detail: "the rate reserve ended this pass" });
  expect(by("o/failed")).toMatchObject({ short: true, latest_error: "credentials were rejected" });
}, 60_000);

test("fleet_status names an all-sources gap when the kernel ticked straight through it, and no incident when it slept or restarted", async () => {
  // A held kernel: the scheduler's own heartbeat write must not race the fixture's.
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  // Read two hours on, so the modelled gap starts after this fresh test database's own Postgres did.
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(3600)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'live', 'keep', '{}', $2, 0, 60000, $3)",
    [worldNow.ws, at(3600), at(600)],
  );
  // A finished pass 30 minutes before the read: a gap still open past the 10-minute bound.
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished)
     values ($1, 'github', 'acme/org', $2, $3, 0, null, true)`,
    [worldNow.ws, at(1860), at(1800)],
  );
  // A long-running host: the kernel ran through the gap, so nothing in its heartbeat marks it as a stop.
  const hb = (options: { at?: Date; boot?: Date; uptimeMs?: number; jumpedAt?: Date } = {}) =>
    worldNow.db.owner.pool.query(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events) values ($1, $2, $3, $4, $5)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events`,
      [worldNow.ws, options.at ?? at(30), options.boot ?? at(7200), options.uptimeMs ?? 7_200_000,
       JSON.stringify(options.jumpedAt ? [{ at: options.jumpedAt.toISOString(), kind: "suspend" }] : [])],
    );
  await hb();
  const stalled = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view));
  expect(stalled.all_sources_silent.items).toEqual([expect.objectContaining({ expected: false, reason: null, until: null })]);
  expect(stalled.all_sources_silent.items[0]?.gap_ms).toBe(30 * 60_000);

  // The host slept: the kernel recorded wall time passing that its monotonic clock did not, inside the gap.
  await hb({ jumpedAt: at(300), boot: at(7200) });
  const slept = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view));
  expect(slept.all_sources_silent.items).toEqual([expect.objectContaining({ expected: true, reason: expect.stringContaining("suspended") })]);

  // A fresh kernel boot inside the gap: a restart, also expected.
  await hb({ boot: at(300) });
  const restarted = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view));
  expect(restarted.all_sources_silent.items).toEqual([expect.objectContaining({ expected: true, reason: "the kernel started inside the gap" })]);
}, 60_000);

test("fleet_status names no all-sources gap while a finished pass is recent, and a gap that closes still lists once", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(3600)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'live', 'keep', '{}', $2, 0, 60000, $3)",
    [worldNow.ws, at(3600), at(600)],
  );
  const run = (finished: Date, o: { status?: "gap"; error?: string } = {}) =>
    worldNow.db.owner.pool.query(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, error, finished)
       values ($1, 'github', 'acme/org', $2, $3, 0, $4, $5, true)`,
      [worldNow.ws, new Date(finished.getTime() - 60_000), finished, o.status ?? null, o.error ?? null],
    );
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms) values ($1, $2, $3, $4)", [worldNow.ws, at(30), at(14400), 14_400_000]);
  // A finished pass 3 minutes before the read: no silence.
  await run(at(180));
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
  await worldNow.db.owner.pool.query("delete from src_meta.ingest_run where workspace_id = $1", [worldNow.ws]);
  // Only a finished pass 13 minutes before the read, then a gap marker and a failed pass (neither is a pass): the gap is open.
  await run(at(780));
  await run(at(720), { status: "gap" });
  await run(at(660), { error: "credentials were rejected" });
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([expect.objectContaining({ since: at(780), until: null, expected: false })]);
  // A finished pass 2 minutes before the read closes the 13-minute gap; it still reads once with `until` set.
  await run(at(120));
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([expect.objectContaining({ since: at(780), until: at(120) })]);
  // A newer finished pass leaves the closed 13-minute gap behind a recent pass; it stays readable for the two-hour window
  // the hourly Steward needs, then leaves.
  await run(at(30));
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([expect.objectContaining({ since: at(780), until: at(120) })]);
}, 60_000);

test("fleet_status lists a source whose tables hold no rows while a recent pass reported rows", async () => {
  w = await world();
  const at = new Date();
  await w.db.owner.pool.query("create schema src_ghost; create table src_ghost.item (id text primary key)");
  await w.db.owner.pool.query("grant usage on schema src_ghost to aidenhq_app; grant select on src_ghost.item to aidenhq_app");
  await w.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'ghost', 'ghost', 'src_ghost', now())", [w.ws]);
  await w.db.owner.pool.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, finished) values ($1, 'ghost', 'acct/feed', $2, $2, 12, true)", [w.ws, at]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, at));
  expect(s.empty_sources.items).toEqual([expect.objectContaining({ source: "ghost", last_rows: 12, why: expect.stringContaining("tables hold none") })]);
  // One row makes the source readable again: the green pass is no longer a contradiction.
  await w.db.owner.pool.query("insert into src_ghost.item values ('a')");
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, at))).empty_sources.items).toEqual([]);
}, 30_000);

test("fleet_status reads a source polling every 15 minutes as on time, not as an all-sources gap", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'jira', 'jira', 'src_jira_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'jira', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'jira', 'jira', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'jira', 'acme', $2)", [worldNow.ws, at(3600)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'jira', 'acme', 'issues', 'live', 'keep', '{}', $2, 0, 900000, $3)",
    [worldNow.ws, at(3600), at(-120)],
  );
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished)
     values ($1, 'jira', 'acme/issues', $2, $3, 0, null, true)`,
    [worldNow.ws, at(960), at(900)],
  );
  // The kernel ticks up to the read, so only the source's silence is under test.
  const beat = (readAt: Date) =>
    worldNow.db.owner.pool.query(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events) values ($1, $2, $3, $4, '[]'::jsonb)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events`,
      [worldNow.ws, new Date(readAt.getTime() - 30_000), new Date(readAt.getTime() - 7_200_000), 7_200_000],
    );
  // Twelve minutes since the pass is normal for a 15-minute scope; it is not overdue yet.
  await beat(view);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
  // Five more minutes: the scope is 5 minutes past due, under the 10-minute bound: still no gap.
  const later = new Date(view.getTime() + 5 * 60_000);
  await beat(later);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, later))).all_sources_silent.items).toEqual([]);
  // Fifteen minutes past due (25 since the pass): a stall, named from the pass it follows.
  const stalled = new Date(view.getTime() + 15 * 60_000);
  await beat(stalled);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, stalled))).all_sources_silent.items).toEqual([expect.objectContaining({ since: at(900), expected: false })]);
}, 60_000);

test("fleet_status reads back-to-back on-time passes as no gap, not off the first pass each scope ever made", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  const scope = async (source: string, every: number) => {
    await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, $2, $2, $3)", [worldNow.ws, source, `src_${source}_silent`]);
    await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws, source]);
    await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $2, '{}', 'connected') on conflict do nothing", [worldNow.ws, source]);
    await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, $2, 'acme', $3)", [worldNow.ws, source, at(3 * 86_400)]);
    await worldNow.db.owner.pool.query(
      "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, $2, 'acme', 'x', 'live', 'keep', '{}', $3, 0, $4, $5)",
      [worldNow.ws, source, at(3 * 86_400), every, at(-300)],
    );
  };
  await scope("jira", 900_000);
  await scope("linear", 86_400_000);
  const pass = (source: string, finished: Date, every: number) =>
    worldNow.db.owner.pool.query(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished, next_at)
       values ($1, $2, 'acme/x', $3, $4, 0, null, true, $5)`,
      [worldNow.ws, source, new Date(finished.getTime() - 60_000), finished, new Date(finished.getTime() + every)],
    );
  // Jira polls every 15 minutes on time: the 15-minute gaps close exactly at the next scheduled poll, under the 10-minute bound.
  await pass("jira", at(2100), 900_000);
  await pass("jira", at(1200), 900_000);
  await pass("jira", at(300), 900_000);
  // A daily scope does the same over 24 hours, its newest pass well inside the two-hour look-back.
  await pass("linear", at(172_800), 86_400_000);
  await pass("linear", at(86_400), 86_400_000);
  await pass("linear", at(600), 86_400_000);
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms) values ($1, $2, $3, $4)", [worldNow.ws, at(30), at(259_200), 259_200_000]);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
}, 60_000);

test("fleet_status names a startup gap while a scope's first pass is overdue, and drops it once a pass lands", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  // A scope started 30 minutes ago that has not taken its first pass yet: no `live_since`/`covered_to` of its own.
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(1800)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'starting', 'keep', 0, 60000, $2)",
    [worldNow.ws, at(600)],
  );
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events) values ($1, $2, $3, $4, '[]'::jsonb)", [worldNow.ws, at(30), at(7200), 7_200_000]);
  // Its first pass is still owed: the startup silence is named from the account's start.
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([
    expect.objectContaining({ since: at(1800), until: null, expected: false }),
  ]);
  // The first pass lands: the startup gap is no longer open.
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished)
     values ($1, 'github', 'acme/org', $2, $3, 0, null, true)`,
    [worldNow.ws, at(1900), at(120)],
  );
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
}, 60_000);

test("fleet_status names a fleet stall, not a host sleep, when the heartbeat went stale on a running kernel", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(3600)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'live', 'keep', '{}', $2, 0, 60000, $3)",
    [worldNow.ws, at(3600), at(600)],
  );
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished)
     values ($1, 'github', 'acme/org', $2, $3, 0, null, true)`,
    [worldNow.ws, at(1860), at(1800)],
  );
  // The kernel stayed up but its scheduler wedged: the last heartbeat is 15 minutes old, no suspend or boot mark explains the
  // silence, so this is a real stall, not a note.
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events) values ($1, $2, $3, $4, '[]'::jsonb)", [worldNow.ws, at(900), at(7200), 7_200_000]);
  const stalled = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view));
  expect(stalled.all_sources_silent.items).toEqual([
    expect.objectContaining({ expected: false, reason: expect.stringContaining("scheduler is not ticking") }),
  ]);
  // The same stale heartbeat with a suspend mark inside the gap is the host having slept, so it is a note again.
  await worldNow.db.owner.pool.query("update core.kernel_heartbeat set events = $2 where workspace_id = $1", [worldNow.ws, JSON.stringify([{ at: at(300).toISOString(), kind: "suspend" }])]);
  const slept = await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view));
  expect(slept.all_sources_silent.items).toEqual([
    expect.objectContaining({ expected: true, reason: expect.stringContaining("suspended") }),
  ]);
}, 60_000);

test("fleet_status waits out a vendor's retry deadline instead of naming it an all-sources gap", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(3600)]);
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'live', 'keep', '{}', $2, 0, 60000, $3)",
    [worldNow.ws, at(3600), at(600)],
  );
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms) values ($1, $2, $3, $4)", [worldNow.ws, at(30), at(14400), 14_400_000]);
  // A pass succeeded 20 minutes ago, then GitHub rate-limited the poll and asked it to retry in 30 minutes: both the scope and
  // the failed pass carry that deadline, so nothing is due yet.
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, error, finished)
     values ($1, 'github', 'acme/org', $2, $3, 0, null, null, true)`,
    [worldNow.ws, at(1260), at(1200)],
  );
  await worldNow.db.owner.pool.query(
    `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, error, finished, next_at)
     values ($1, 'github', 'acme/org', $2, $3, 0, null, 'rate limited', null, $4)`,
    [worldNow.ws, at(960), at(900), at(-1200)],
  );
  await worldNow.db.owner.pool.query("update core.source_scopes set next_at = $2 where workspace_id = $1", [worldNow.ws, at(-1200)]);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
  // The deadline passes with no retry: the silence is now the source's, and it is named from the last finished pass.
  await worldNow.db.owner.pool.query("update core.source_scopes set next_at = $2 where workspace_id = $1", [worldNow.ws, at(700)]);
  await worldNow.db.owner.pool.query("update src_meta.ingest_run set next_at = $2 where workspace_id = $1 and error is not null", [worldNow.ws, at(700)]);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([
    expect.objectContaining({ since: at(1200), until: null, expected: false }),
  ]);
}, 60_000);

test("fleet_status does not pair the passes across a deliberate disconnect and reconnect as a closed incident", async () => {
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const worldNow = w;
  const view = new Date(Date.now() + 7_200_000);
  const at = (seconds: number) => new Date(view.getTime() - seconds * 1000);
  await worldNow.db.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'github', 'github', 'src_github_silent')", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected') on conflict do nothing", [worldNow.ws]);
  await worldNow.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'github', 'acme', $2)", [worldNow.ws, at(3600)]);
  // A pass 29 minutes back, then the account was disconnected for 15 minutes and reconnected, and a pass landed 9 minutes back
  // (too recent to be an open gap). The scope's `live_since` restarted at the reconnect, so no poll was owed in between.
  await worldNow.db.owner.pool.query(
    "insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'github', 'acme', 'org', 'live', 'keep', '{}', $2, 0, 60000, $3)",
    [worldNow.ws, at(900), at(-1200)],
  );
  const pass = (finished: Date) =>
    worldNow.db.owner.pool.query(
      `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, status, finished)
       values ($1, 'github', 'acme/org', $2, $3, 0, null, true)`,
      [worldNow.ws, new Date(finished.getTime() - 60_000), finished],
    );
  await pass(at(1740));
  await pass(at(540));
  await worldNow.db.owner.pool.query("insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms) values ($1, $2, $3, $4)", [worldNow.ws, at(30), at(14400), 14_400_000]);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([]);
  // The same two passes with the scope live across the whole stretch: the 20-minute gap is a real stop and reads once.
  await worldNow.db.owner.pool.query("update core.source_scopes set live_since = $2 where workspace_id = $1", [worldNow.ws, at(3600)]);
  expect((await worldNow.tx((x) => fleetStatus(x.tx, x.ws, view))).all_sources_silent.items).toEqual([
    expect.objectContaining({ since: at(1740), until: at(540) }),
  ]);
}, 60_000);

test("the settler pauses a failing routine with change_settings from what fleet_status names, and its loop reaches the settings tools", async () => {
  const sw = await settingsWorld();
  try {
    const steward = await sw.agent("steward", true);
    await sw.grantTools(steward, "core", ["change_settings", "change_authority"]);
    await sw.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + interval '1 hour', 'm', 'm.flaky')", [sw.ws, steward]);
    const s = await sw.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    const r = await sw.tx((x) => x.tx.query("select id::text as schedule from core.schedules where key = 'm.flaky'")).then((q) => String(q.rows[0].schedule));
    const results: unknown[] = [];
    sw.bodies.set(steward, async (ctx) => {
      // A short id and a missing field: the refusal names the failing field and shows the valid shape.
      results.push(await ctx.tool("pause0", { connection: "core", tool: "change_settings", args: { changes: [{ subject: { kind: "schedule", schedule: "9a75583e", field: "paused" }, value: true, base: 0 }] } }));
      results.push(await ctx.tool("pause", { connection: "core", tool: "change_settings", args: { changes: [{ subject: { kind: "schedule", schedule: r, field: "paused" }, value: true, base: 0 }] } }));
      return {};
    });
    const t = await sw.task(steward);
    await sw.settled(t);
    expect(results).toEqual([expect.objectContaining({ kind: "refused", why: expect.stringContaining("changes.0.subject.schedule") }), expect.objectContaining({ kind: "ok" })]);
    expect(results[0]).toEqual(expect.objectContaining({ why: expect.stringContaining('"kind":"schedule","schedule":"<full uuid>","field":"paused"') }));
    expect((await sw.q("select paused from core.schedules where key = 'm.flaky'"))[0].paused).toBe(true);
    const after = await sw.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    expect(after.paused_routines.items).toEqual([{ routine: "m.flaky", agent: "steward", schedule: r, paused_rev: 1, paused_by: expect.stringContaining("agent steward via agent") }]);
    expect(s.paused_routines.items).toEqual([]);
  } finally {
    await sw.close();
  }
  // On the loop, a granted settings tool goes to the writes executor, not to the loop's own core tools.
  const local = coreTools().map((t) => t.view.tool);
  expect(local).not.toContain("change_settings");
  expect(local).toContain("fleet_status");
}, 60_000);

const asked = async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const asking = await fromSchedule(l, b, "a routine run");
  l.replyAs(b, { events: calls(call("q1", "core__ask", { question: "Which repo?" })) }, { events: answer("Carried on.") });
  l.replyAs(steward, { events: answer("Looking.") });
  const settle = await until("the question task", async () => (await l?.q("select id from core.tasks where assignee_agent_id = $1", [steward]))?.[0]?.id);
  await l.settled(TaskId.parse(settle));
  await l.tx((t) => close(t, TaskId.parse(settle), "cancelled", l?.owner ?? external));
  await until("the asking task resumes", async () => (await l?.attempts(asking))?.[0]?.state === "done");
  return { b, asking };
};

test("closing the settler's question task releases the asking task's wait", async () => {
  const { asking } = await asked();
  expect((await l?.q("select status, waiting_on from core.tasks where id = $1", [asking]))?.[0]).toEqual({ status: "open", waiting_on: null });
}, 30_000);

// A box's ask ends its turn; a wait released unanswered wakes the asker with the expiry (decide.ts wait_expired).
test("closing the settler's question task wakes the asking task's agent with the expiry", async () => {
  const { b } = await asked();
  await boxOf(l, b, 2);
  expect(await lastSpec(l!, b)).toContain("the question you asked went unanswered");
}, 30_000);

// Legacy task_route: the settler hands a task the owner holds to the agent that does the work, with the comment that says why.
test("the settler hands an owner-held task to an agent with its comment; to and a comment are needed, a closed task and a chat stay, and another agent moves none", async () => {
  l = await loopWorld();
  const steward = await l.agent("steward", true);
  const b = await l.agent("b");
  const c = await l.agent("c");
  const owner = UserId.parse(z.object({ user: z.string() }).parse(l.owner).user);
  const handed = await l.tx((t) => createTask(t, { title: "run the audit command", assignee: { user: owner }, by: { kind: "agent", agent: b, attempt: AttemptId.parse("x") }, authority: "owner" }));
  const own = await l.tx((t) => createTask(t, { title: "my own errand", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  const waiting = await l.tx((t) => createTask(t, { title: "decide the vendor", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  const closed = await l.tx((t) => createTask(t, { title: "an old errand", assignee: { user: owner }, by: l?.owner ?? external, authority: "owner" }));
  await l.tx((t) => close(t, closed, "done", l?.owner ?? external));
  await l.q("update core.tasks set status = 'waiting_owner', waiting_on = jsonb_build_object('kind', 'delivery', 'wait', 'w:delivery', 'write', $2::text, 'run', 'r') where id = $1", [waiting, randomUUID()]);
  await l.q("update core.tasks set updated_at = now() - interval '3 days' where id = any($1)", [[handed, own]]);
  const [nh, no, nw, nc] = [await numberOf(l, handed), await numberOf(l, own), await numberOf(l, waiting), await numberOf(l, closed)];
  l.replyAs(
    steward,
    {
      events: calls(
        call("a1", "core__task_assign", { task: nh, to: "b", comment: "Run it and report what it printed." }),
        call("a2", "core__task_assign", { task: no, to: "b" }),
        call("a3", "core__task_assign", { task: no, comment: "Back to you." }),
        call("a4", "core__task_assign", { task: nw, to: "c", comment: "The vendor call is yours: compare and recommend." }),
        call("a5", "core__task_assign", { task: nc, to: "b", comment: "Reopen it." }),
        call("a6", "core__task_assign", { task: no, to: "b", unblock: true }),
      ),
    },
    { events: answer("Moved.") },
  );
  l.replyAs(b, { events: answer("On it.") });
  l.replyAs(c, { events: answer("On it.") });
  const run = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(run);
  expect(texts(l, steward)).toEqual([
    `task #${nh} reassigned to b`,
    expect.stringContaining("comment_needed"),
    expect.stringContaining("no_agent"),
    `task #${nw} reassigned to c`,
    expect.stringContaining("closed_task"),
    expect.stringContaining("comment_needed"),
  ]);
  const row = async (id: TaskId) => (await l?.q("select status, assignee_agent_id, assignee_user_id from core.tasks where id = $1", [id]))?.[0];
  // The owner's task is the agent's now, open (a waiting-on-the-owner one too) and nobody's on the owner's board.
  expect(await row(handed)).toEqual({ status: "open", assignee_agent_id: b, assignee_user_id: null });
  expect(await row(waiting)).toEqual({ status: "open", assignee_agent_id: c, assignee_user_id: null });
  // The tasks left alone stay the owner's, and a closed one stays closed.
  expect(await row(own)).toEqual({ status: "open", assignee_agent_id: null, assignee_user_id: owner });
  expect((await row(closed))?.status).toBe("done");
  // The receiving agent started on it and read the comment.
  await l.settled(handed);
  await l.settled(waiting);
  expect(await lastSpec(l, b)).toContain("Run it and report what it printed.");
  expect(await lastSpec(l, c)).toContain("The vendor call is yours");

  // A chat the owner holds with its agent stays with it, and another agent moves none of the owner's tasks.
  const chat = await l.task(b, { title: "a chat" });
  await l.q("update core.tasks set chat_agent = $2 where id = $1", [chat, b]);
  const nchat = await numberOf(l, chat);
  l.replyAs(steward, { events: calls(call("x1", "core__task_assign", { task: nchat, to: "c", comment: "Take this chat." })) }, { events: answer("Done.") });
  const again = await l.task(steward, { title: "Fleet Ops: check" });
  await l.settled(again);
  expect(texts(l, steward).at(-1)).toContain("standing_task");
  l.replyAs(b, { events: calls(call("o1", "core__task_assign", { task: no, to: "c", comment: "Take it." })) }, { events: answer("Done.") });
  const other = await l.task(b, { title: "anything" });
  await l.settled(other);
  expect(texts(l, b).at(-1)).toContain("not_yours");
  expect((await row(own))?.assignee_user_id).toBe(owner);

  // The owner's stale tasks page by number: the first page's last number reads on.
  const first = await l.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(first.owner_stale.items.map((t) => t.number)).toEqual([no]);
  expect(nh).toBeLessThan(no);
}, 60_000);

test("fleet_status lists an optional extra that worked and stopped while an agent holds a tool of it, never one nobody holds or one that never worked", async () => {
  w = await world();
  const eng = await w.agent("engineer");
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  const conn = (n: string, status: string, optional: boolean, lastOk: string | null) => w!.q("insert into core.connections (workspace_id, name, module, transport, status, optional, last_ok_at) values ($1, $2, 'slack', '{\"kind\":\"http\"}', $3, $4, $5)", [w!.ws, n, status, optional, lastOk]);
  await conn("slack_app", "needs_connect", true, "2026-12-09T10:00:00Z");
  // The short-lived setup token lapsing is expected: no agent holds a tool of it. A required one pages the owner instead, and an extra never connected asks nothing.
  await conn("slack_config", "needs_connect", true, "2026-12-09T09:00:00Z");
  await conn("slack_user", "needs_connect", false, "2026-12-09T09:00:00Z");
  await conn("slack_never", "needs_connect", true, null);
  // A grant left for a tool the connection no longer serves holds nothing either.
  await conn("slack_stale", "needs_connect", true, "2026-12-09T08:00:00Z");
  for (const n of ["slack_app", "slack_user", "slack_never", "slack_stale"]) await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, 'post')", [w.ws, eng, n]);
  for (const n of ["slack_app", "slack_user", "slack_never"]) await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, 'post', 'destructive')", [w.ws, n]);
  const lost = async () => (await w!.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).lost_connections.items;
  expect(await lost()).toEqual([{ connection: "slack_app", module: "slack", status: "needs_connect", since: new Date("2026-12-09T10:00:00Z"), problem: null, agents: ["engineer"] }]);
  // It leaves the list once it reads connected again.
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_app'", [w.ws]);
  expect(await lost()).toEqual([]);
}, 60_000);

test("fleet_status lists an enabled vendor-MCP connection no agent holds, and connectionGrants answers who can use a connection from the grant table", async () => {
  w = await world();
  const eng = await w.agent("engineer");
  const mod = (n: string) => w!.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [w!.ws, n]);
  await mod("clickhouse");
  await mod("grafana");
  await mod("intake");
  const conn = (n: string, m: string, kind: string) => w!.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, $4, 'connected')", [w!.ws, n, m, JSON.stringify({ kind })]);
  await conn("clickhouse", "clickhouse", "mcp");
  await conn("grafana", "grafana", "mcp");
  // A worker connection is the module's own: no agent needs to hold it.
  await conn("intake", "intake", "worker");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'grafana', 'query_prometheus')", [w.ws, eng]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.ungranted_connections.items).toEqual([{ connection: "clickhouse", module: "clickhouse", status: "connected" }]);
  // Once an agent holds a tool of it, it leaves the list and the grant table names the holder.
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'clickhouse', 'run_select_query')", [w.ws, eng]);
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).ungranted_connections.items).toEqual([]);
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse"))).toEqual({ connection: "clickhouse", module: "clickhouse", status: "connected", agents: [{ key: "engineer", name: expect.any(String), enabled: true, tools: ["run_select_query"] }] });
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "intake"))).toMatchObject({ agents: [], note: expect.stringContaining("no agent holds") });
  expect(await w.tx((x) => connectionGrants(x.tx, x.ws, "nope"))).toEqual({ unknown: ["clickhouse", "grafana", "intake"] });
}, 60_000);
