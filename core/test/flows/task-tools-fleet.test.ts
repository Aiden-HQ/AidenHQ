import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardPart } from "../../src/board/index.ts";
import { AttemptId, TaskId, type Actor } from "../../src/kinds/index.ts";
import { startOfDay } from "../../src/schedule/index.ts";
import { BUCKETS, close, comment, connectionGrants, createTask } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { call, run, ownerTask, agentTask, numberOf, grantCore } from "./task-tools-kit.ts";

// One world serves every test that wants the default (a test names its own agents and tasks; the core's tables go back to how the
// world booted before each); a test with its own wiring boots its own, closed after it.
let w: LoopWorld | undefined;

let own: LoopWorld | undefined;
let guideHost: HostWorld | undefined;

// A run still waiting when its test ends is cancelled: it would wake into the next test's tables.
const settle = async (l: LoopWorld) => {
  for (const r of await l.q("select task_id from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')")) await l.core.store.tx((tx) => l.core.engine.cancel(tx, String(r.task_id)));
};

const fresh = sharedWorld(() => loopWorld(), async (l) => l.forget(), { settle });

const alone = async (o: Parameters<typeof loopWorld>[0]) => (own = w = await loopWorld(o));

afterEach(async () => {
  await own?.close();
  own = undefined;
  w = undefined;
  await guideHost?.close();
  guideHost = undefined;
});

test("task_merge refuses an owner task a coding agent still works under, whatever its module", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const coder = await l.agent("coder");
  const crew = await l.agent("crew");
  await grantCore(l, rhea, "task_merge");
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish'), ($1, $3, 'code', 'library_change')", [l.ws, coder, crew]);
  const weekly = await ownerTask(l, "Weekly team update");
  const coded = await ownerTask(l, "Weekly team update (again)");
  const drafted = await ownerTask(l, "Weekly team update (draft)");
  const parts = [await agentTask(l, coder, { parent: coded }), await agentTask(l, crew, { parent: drafted })];
  for (const part of parts) await l.settled(part);
  await l.q("update core.tasks set status = 'open' where id = any($1::uuid[])", [parts]);
  const r = await run(l, rhea, () => agentTask(l, rhea), ["task_merge", { task: await numberOf(l, coded), into: await numberOf(l, weekly) }], ["task_merge", { task: await numberOf(l, drafted), into: await numberOf(l, weekly) }]);
  expect(r.out[0]).toContain("agent_work");
  expect(await l.q("select status, merged_into from core.tasks where id = $1", [coded])).toEqual([{ status: "open", merged_into: null }]);
  // A crew agent's own-skills grant makes no coding agent: its open part does not hold the merge.
  expect(r.out[1]).toContain("merged");
}, 30_000);

test("owner-only tools: a run on outside input cannot snooze, schedule or merge the owner's tasks", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  await grantCore(l, rhea, "task_snooze", "task_recurring", "task_merge");
  const weekly = await ownerTask(l, "Weekly team update");
  const dup = await ownerTask(l, "Weekly team update (again)");
  // The same run acts with outside authority: it holds the tools, and still may not move the owner's work on its own.
  const r = await run(
    l,
    rhea,
    () => agentTask(l, rhea, { by: external, authority: "external" }),
    ["task_snooze", { task: await numberOf(l, weekly), days: 7 }],
    ["task_recurring", { task: await numberOf(l, weekly), action: "set", cron: "0 9 * * 1", tz: "Asia/Dubai" }],
    ["task_merge", { task: await numberOf(l, dup), into: await numberOf(l, weekly) }],
  );
  expect(r.out[0]).toContain("needs_owner_authority");
  expect(r.out[1]).toContain("needs_owner_authority");
  expect(r.out[2]).toContain("needs_owner_authority");
  expect(await l.q("select count(*)::int as n from core.snoozes where user_id = $1", [l.ownerId])).toEqual([{ n: 0 }]);
  expect(await l.q("select schedule_id from core.tasks where id = $1", [weekly])).toEqual([{ schedule_id: null }]);
  expect(await l.q("select status, merged_into from core.tasks where id = $1", [dup])).toEqual([{ status: "open", merged_into: null }]);
}, 30_000);

test("task_pass_on carries the owner's own words to another agent once, and refuses anything else", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const kai = await l.agent("kai");
  await grantCore(l, rhea, "task_pass_on");
  const owners = await ownerTask(l, "Ship the report");
  const said = await l.tx((x) => comment(x, owners, { body: "Kai: add the Q3 numbers to the report", by: l.owner }));
  const outsider = await l.tx((x) => comment(x, owners, { body: "a Slack user wrote this", by: external }));
  const mine = await agentTask(l, rhea, { title: "replies", parent: owners });
  await l.settled(mine);
  const r = await run(
    l,
    rhea,
    () => l.tx((x) => comment(x, mine, { body: "process replies", by: l.owner })).then(() => mine),
    ["task_pass_on", { comment: said, to: "kai" }],
    ["task_pass_on", { comment: said, to: "kai" }],
    ["task_pass_on", { comment: outsider, to: "kai" }],
  );
  expect(r.out[0]).toContain("passed on to kai");
  expect(r.out[1]).toContain("already");
  expect(r.out[2]).toContain("not_owner_words");
  const part = TaskId.parse((await l.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [owners, kai]))[0]?.id);
  const delivered = (await l.q("select author, authority, body from core.comments where task_id = $1 and author->>'kind' = 'user'", [part])).map((c) => ({ author: c.author, authority: c.authority, starts: String(c.body).split("\n")[0] }));
  expect(delivered).toEqual([{ author: l.owner, authority: "owner", starts: "Kai: add the Q3 numbers to the report" }]);
  await until("kai runs on the owner's words", async () => (await l.attempts(part)).length > 0, 60_000);
}, 90_000);

test("the chief of staff's fleet tools: costs, catalog, running a routine on the owner's quoted words, a chat opened on their message", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  const architect = await l.agent("architect");
  await grantCore(l, aiden, "fleet_costs", "fleet_catalog", "fleet_control", "chat_open", "fleet_status");
  await l.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, $3, '0 8 * * *', 'UTC', now() + interval '1 day', 'chief-of-staff.daily-brief', 'chief-of-staff')", [
    l.ws,
    aiden,
    { title: "Prepare daily brief", body: "Brief." },
  ]);
  const chat = await agentTask(l, aiden, { title: "chat" });
  await l.settled(chat);
  await l.q("update core.agents set chat_task = $2 where id = $1", [aiden, chat]);
  const say = async (body: string) => {
    const runs = (await l.attempts(chat)).length;
    const id = await l.tx((x) => comment(x, chat, { body, by: l.owner }));
    await l.settled(chat, runs + 1);
    // A scripted box settles no spend; its reserved envelope would otherwise count toward the standing chat's cap.
    await l.q("update core.spend set status = 'settled', cost_usd = 0 where status = 'reserved' and component = 'sandbox'");
    return id;
  };
  const brief = await say("run the daily brief now please");
  const build = await say("build me an agent that watches our status page");
  await say("Don't trigger the daily brief tonight");
  const r = await run(
    l,
    aiden,
    () => l.tx((x) => comment(x, chat, { body: "go", by: l.owner })).then(() => chat),
    ["fleet_costs", { days: 3 }],
    ["fleet_catalog", { section: "agents", query: "chief" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief now" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief now" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief twice" }],
    ["chat_open", { comment: build, agent: "architect" }],
    ["chat_open", { comment: brief, agent: "chief-of-staff" }],
    ["fleet_status", {}],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "the daily brief, as usual" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "trigger the daily brief tonight" }],
  );
  expect(r.out[0]).toContain('"agent":"chief-of-staff"');
  expect(r.out[1]).toContain("chief-of-staff.daily-brief");
  expect(r.out[2]).toContain("runs now as task #");
  // One message runs it once; words the owner never wrote run nothing.
  expect(r.out[3]).toContain("already");
  expect(r.out[4]).toContain("not_quoted");
  r.out.splice(3, 1);
  expect(r.out[4]).toContain("opened architect's chat");
  const archChat = TaskId.parse((await l.q("select chat_task from core.agents where id = $1", [architect]))[0]?.chat_task);
  expect((await l.q("select author, authority from core.comments where task_id = $1", [archChat]))[0]).toEqual({ author: l.owner, authority: "owner" });
  expect(r.out[5]).toContain("unknown_agent");
  expect(r.out[6]).toContain("unarmed");
  // A refusal or a mention is no request to run it.
  expect(r.out[7]).toContain("not_a_request");
  // Nor is a request cut out of the owner's refusal.
  expect(r.out[8]).toContain("not_quoted");
}, 60_000);

test("fleet_costs summary: the owner's days, what is still settling and what is missing, never a bare zero", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  const kai = await l.agent("kai");
  await grantCore(l, aiden, "fleet_costs");
  const worked = await agentTask(l, kai, { title: "report" });
  await l.settled(worked);
  await l.tx((x) => close(x, worked, "done", l.owner));
  const read = async () => {
    const r = await run(l, aiden, () => agentTask(l, aiden, { title: "brief" }), ["fleet_costs", { summary: true }]);
    return JSON.parse(r.out[0]?.match(/\{.*\}/s)?.[0] ?? "null");
  };

  // An install from today has no yesterday: missing, not a zero.
  expect(await read()).toMatchObject({ spend_yesterday: { usd: null, state: "missing" }, average_7d: { usd: null, state: "missing", days: 0 }, top_agents: [] });

  // The owner's midnight (Asia/Dubai) splits the days, not UTC's.
  const midnight = startOfDay(new Date(), "Asia/Dubai").getTime();
  const attempt = (await l.attempts(worked))[0]?.id;
  await l.q("update core.workspaces set created_at = $2 where id = $1", [l.ws, new Date(midnight - 4 * 86_400_000)]);
  const spend = (at: number, status: string, usd: number | null) =>
    l.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, at) values ($1, $2, gen_random_uuid()::text || ':call', 'm', $3, $4, $5)", [l.ws, attempt, status, usd, new Date(at)]);
  await spend(midnight - 1, "settled", 2);
  await spend(midnight - 86_400_000 - 1, "settled", 3);
  await spend(midnight, "settled", 100);
  const complete = await read();
  expect(complete).toMatchObject({
    spend_yesterday: { usd: 2, state: "complete" },
    average_7d: { usd: 1, state: "complete", days: 3 },
    top_agents: [{ agent: "kai", usd: 2, state: "complete" }],
  });

  await spend(midnight - 2, "estimated", 9);
  expect((await read()).spend_yesterday).toEqual({ usd: 2, state: "settling", unsettled_calls: 1 });
}, 60_000);

test("fleet_catalog searches row values, not shared field names", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_catalog");
  const r = await run(l, aiden, () => agentTask(l, aiden, { title: "catalog" }), ["fleet_catalog", { section: "agents", query: "internal" }]);
  expect(r.out[0]).not.toContain('"key":"chief-of-staff"');
  expect(r.out[0]).toContain('"agents":[]');
}, 30_000);

test("fleet_catalog grants pages a long inventory through `after` and refuses a cursor from elsewhere", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_catalog");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'clickhouse', 'official', 'd', 'loaded') on conflict do nothing", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'clickhouse', 'clickhouse', '{}', 'connected')", [l.ws]);
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'reader', 'Reader', 'test')", [l.ws]);
  await l.q(
    "insert into core.grants (workspace_id, agent_id, connection, tool) select $1, a.id, 'clickhouse', 'tool_' || n || '_' || repeat('x', 50) from core.agents a cross join generate_series(1, 350) n where a.workspace_id = $1 and a.key = 'reader'",
    [l.ws],
  );
  await l.q(
    "insert into core.tools (workspace_id, connection, tool, access) select $1, 'clickhouse', 'tool_' || n || '_' || repeat('x', 50), case when n % 2 = 0 then 'write' else 'read' end from generate_series(1, 350) n",
    [l.ws],
  );
  const first = await l.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse"));
  if ("unknown" in first || !first.next) throw new Error("expected a first page with more rows");
  const cursor: unknown = JSON.parse(Buffer.from(first.next, "base64url").toString("utf8"));
  const nextTool = cursor !== null && typeof cursor === "object" && "tool" in cursor && typeof cursor.tool === "string" ? cursor.tool : "";
  let finalCursor = first.next;
  for (;;) {
    const page = await l.tx((x) => connectionGrants(x.tx, x.ws, "clickhouse", { after: finalCursor }));
    if ("unknown" in page) throw new Error("known connection reported unknown");
    if (!page.next) break;
    finalCursor = page.next;
  }
  const r = await run(
    l,
    aiden,
    () => agentTask(l, aiden, { title: "catalog grant pages" }),
    ["fleet_catalog", { section: "grants", query: "clickhouse", after: first.next }],
    ["fleet_catalog", { section: "grants", query: "clickhouse", after: finalCursor }],
    ["fleet_catalog", { section: "grants", query: "clickhouse", after: "not-a-grants-cursor" }],
    ["fleet_catalog", { section: "agents", after: first.next }],
  );
  expect(nextTool).toContain("tool_");
  expect(r.out[0]).toContain(`"tool":"${nextTool}"`);
  expect(r.out[0]).toContain('"access":"read"');
  expect(r.out[0]).toContain('"access":"write"');
  expect(r.out[1]).not.toContain('"next"');
  expect(r.out[2]).toContain("bad_cursor");
  expect(r.out[3]).toContain("bad_args");
}, 30_000);

test("fleet_catalog grants returns each granted tool's access class", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  const steward = await l.agent("fleet-steward");
  await grantCore(l, aiden, "fleet_catalog");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded') on conflict do nothing", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack_live', 'slack', '{}', 'connected')", [l.ws]);
  await l.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'slack_live', 'post', 'write'), ($1, 'slack_live', 'slack_owner', 'read')", [l.ws]);
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_live', 'post'), ($1, $2, 'slack_live', 'slack_owner')", [l.ws, steward]);
  const r = await run(l, aiden, () => agentTask(l, aiden, { title: "catalog grants" }), ["fleet_catalog", { section: "grants", query: "slack_live" }]);
  expect(r.out[0]).toContain('"agents":[{"key":"fleet-steward"');
  expect(r.out[0]).toContain('{"tool":"post","access":"write"}');
  expect(r.out[0]).toContain('{"tool":"slack_owner","access":"read"}');
}, 30_000);

test("fleet_catalog names the agent that takes code work, and follows the setting", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_catalog");
  const r = await run(l, aiden, () => agentTask(l, aiden, { title: "catalog" }), ["fleet_catalog", {}]);
  expect(r.out[0]).toContain('"code_agent":"engineer"');
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'code_agent', '\"coder\"'::jsonb) on conflict (workspace_id, key) do update set value = excluded.value", [l.ws]);
  const r2 = await run(l, aiden, () => agentTask(l, aiden, { title: "catalog again" }), ["fleet_catalog", {}]);
  expect(r2.out[0]).toContain('"code_agent":"coder"');
}, 30_000);

test("words older than two hours never act now", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await l.agent("architect");
  await grantCore(l, aiden, "chat_open");
  const chat = await agentTask(l, aiden, { title: "chat" });
  await l.settled(chat);
  await l.q("update core.agents set chat_task = $2 where id = $1", [aiden, chat]);
  const old = await l.tx((x) => comment(x, chat, { body: "build me an agent", by: l.owner }));
  await l.settled(chat, 2);
  await l.q("update core.comments set at = now() - interval '3 hours' where id = $1", [old]);
  const r = await run(l, aiden, () => l.tx((x) => comment(x, chat, { body: "go", by: l.owner })).then(() => chat), ["chat_open", { comment: old, agent: "architect" }]);
  expect(r.out[0]).toContain("too_old");
}, 30_000);

test("the daily brief's Still open: fleet_status lists the owner's idle tasks, task_snooze snoozes one on Home and it leaves the list", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_status", "task_snooze");
  const idle = await ownerTask(l, "Reply to the auditor");
  await l.q("update core.tasks set updated_at = now() - interval '3 days' where id = $1", [idle]);
  const n = await numberOf(l, idle);
  const agents = await agentTask(l, await l.agent("other"));
  const r = await run(l, aiden, () => agentTask(l, aiden, { title: "brief" }), ["fleet_status", {}], ["task_snooze", { task: n, days: 7 }], ["fleet_status", {}], ["task_snooze", { task: await numberOf(l, agents) }]);
  expect(r.out[0]).toContain("Reply to the auditor");
  expect(r.out[1]).toContain(`task #${n} is snoozed until`);
  expect(await l.q("select ref from core.snoozes where user_id = $1", [l.ownerId])).toEqual([{ ref: `task:${idle}` }]);
  expect(r.out[2]).not.toContain("Reply to the auditor");
  expect(r.out[3]).toContain("owner_task_only");
}, 30_000);

test("Open Loops' sweep: it joins the owner's task, drafts on its part, hands the part back, and the owner's reply there wakes it", async () => {
  const l = (w = await fresh());
  const loops = await l.agent("open-loops");
  const owners = await ownerTask(l, "Waiting on Dana's numbers");
  const n = await numberOf(l, owners);
  const sweep = await run(l, loops, () => agentTask(l, loops, { title: "sweep" }), ["task_join", { parent: n, title: "Chasing: Dana, numbers", body: "I track Dana's reply." }]);
  const part = TaskId.parse((await l.q("select id from core.tasks where parent_id = $1", [owners]))[0]?.id);
  expect(sweep.out[0]).toContain(`#${await numberOf(l, part)}`);
  const next = await run(
    l,
    loops,
    () => agentTask(l, loops, { title: "sweep 2" }),
    ["task_comment", { task: await numberOf(l, part), body: "Draft: Hi Dana, any update on the numbers?" }],
    ["task_handoff", { task: await numberOf(l, part), comment: "A chase to Dana is drafted: send or edit it." }],
    ["task_handoff", { task: n, comment: "not mine" }],
  );
  expect(next.out[1]).toContain("waits for the owner's reply");
  expect(next.out[2]).toContain("not_yours");
  expect((await l.q("select status from core.tasks where id = $1", [part]))[0]?.status).toBe("waiting_owner");
  l.replyAs(loops, { events: answer("Sending it.") });
  await l.tx((x) => comment(x, part, { body: "send", by: l.owner }));
  await l.settled(part, 1);
}, 30_000);

test("fleet_catalog reads a module's setup for chat: its ways first, one way's steps with the redirect filled and no step markers, and nothing for an unknown module", async () => {
  // The real google and slack setup flows and sign-ins, on stripped-down modules (no worker) loaded by a real host; the guide is the one the kernel hands the chat over them.
  const official = mkdtempSync(join(tmpdir(), "ahq-setup-"));
  for (const m of ["google", "slack"]) {
    const full = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../modules", m, "manifest.yaml"), "utf8")) as Record<string, unknown>;
    const keep: Record<string, unknown> = Object.fromEntries(["protocol", "version", "core", "name", "title", "description", "settings", "signins", "setup_flows"].flatMap((k) => (k in full ? [[k, full[k]]] : [])));
    // The pairing steps name connections the stripped module does not carry; Google's OAuth connection is kept, for the sign-in's redirect.
    keep.setup_flows = (full.setup_flows as { steps: Record<string, unknown>[] }[]).map((f) => ({ ...f, steps: f.steps.filter((x) => !("pairs" in x) && !("pending_on" in x)) }));
    const signin = (full.signins as { connection: string }[] | undefined)?.[0]?.connection;
    const conn = signin ? (full.connections as Record<string, { transport: { auth?: { kind?: string } } }>)[signin] : undefined;
    mkdirSync(join(official, m));
    writeFileSync(join(official, m, "manifest.yaml"), Bun.YAML.stringify({ ...keep, ...(signin && m === "google" && conn?.transport.auth?.kind === "oauth" ? { connections: { [signin]: conn } } : {}) }, null, 1));
  }
  const h = (guideHost = await hostWorld({ dirs: { official }, board: "https://board.example.test" }));
  const guide: NonNullable<Parameters<typeof loopWorld>[0]>["setupGuide"] = boardPart.setupGuide(h.host, "https://board.example.test", "https://board.example.test");
  w = await alone({ setupGuide: guide });
  const l = w;
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_catalog");
  const r = await run(
    l,
    aiden,
    () => agentTask(l, aiden),
    ["fleet_catalog", { section: "setup", query: "google" }],
    ["fleet_catalog", { section: "setup", query: "google/create" }],
    ["fleet_catalog", { section: "setup", query: "google/nope" }],
    ["fleet_catalog", { section: "setup", query: "nothing" }],
    ["fleet_catalog", { section: "setup" }],
    ["fleet_catalog", { section: "setup", query: "slack/slack" }],
  );
  // The ways come first, so Aiden can ask which fits.
  for (const way of ["colleague", "create", "personal"]) expect(r.out[0]).toContain(`- ${way}:`);
  expect(r.out[0]).not.toContain("Web application");
  // One way's steps: the board's redirect address is in the text, the step markers are gone, pasting stays on the board.
  expect(r.out[1]).toContain("`https://board.example.test/google/callback`");
  // One address, from the steps; the line after it only says the page shows the right one for the host the owner is on.
  expect(r.out[1]?.match(/board\.example\.test\/google\/callback/g)).toHaveLength(1);
  expect(r.out[1]).toContain("the setup page shows the one for the address the owner opened the Board at");
  expect(r.out[1]).toContain("Web application");
  expect(r.out[1]).not.toMatch(/\{#[a-z_]+\}|\{redirect_url\}/);
  expect(r.out[1]).toContain("#/connections/setup/google?flow=create");
  expect(r.out[2]).toContain("unknown_way");
  expect(r.out[3]).toContain("unknown_module");
  expect(r.out[4]).toContain("need_module");
  // An action step is a button on the board's setup page, said so.
  expect(r.out[5]).toContain("Create the app (action, a button the owner presses on the board's setup page)");
}, 30_000);

test("task_list holds up to 200 tasks and pages with a cursor; task_get shows markers that task_search finds", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const nums: number[] = [];
  let marked: TaskId | undefined;
  for (let k = 0; k < 130; k++) {
    const id = await l.tx((x) => createTask(x, { title: `Chore ${k} ${"x".repeat(60)}`, assignee: { user: l.ownerId }, by: l.owner, authority: "owner", ...(k === 0 ? { markers: ["source:security:floor:abc"] } : {}) }));
    if (k === 0) marked = id;
    nums.push(await numberOf(l, id));
  }
  const first = Math.max(...nums);
  const { out } = await run(l, rhea, () => agentTask(l, rhea), ["task_list", {}], ["task_list", { limit: 3 }], ["task_get", { task: await numberOf(l, marked!) }], ["task_search", { marker: "source:security:floor:abc" }], ["task_list", { cursor: "nope" }]);
  // The default holds 100 of the newest, in pages of about 4,000 characters, the page naming where the next starts.
  expect(out[0]).toContain(`#${first + 1}`);
  expect(out[0]).toMatch(/More: call again with cursor \d+\.\d+ for the next page/);
  expect(out[1]?.split("\n").filter((x) => x.startsWith("#")).length).toBe(3);
  expect(out[1]).toContain("holds more than its limit");
  expect(out[2]).toContain("Markers: source:security:floor:abc");
  expect(out[3]).toContain(`#${await numberOf(l, marked!)}`);
  expect(out[4]).toContain("not one from a task_list");

  // Paging reaches exactly `limit` tasks, each once.
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = await run(l, rhea, () => agentTask(l, rhea), ["task_list", { limit: 120, ...(cursor ? { cursor } : {}) }]);
    for (const m of r.out[0]!.matchAll(/^#(\d+) /gm)) seen.add(m[1]!);
    cursor = /cursor (\d+\.\d+)/.exec(r.out[0]!)?.[1];
    if (!cursor) break;
  }
  expect(seen.size).toBe(120);
}, 120_000);

test("task_list filters the owner's Board buckets, shows queue metadata and pages the filtered list", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const other = await l.agent("other");
  type BoardBucket = (typeof BUCKETS)[number];
  const makeOwner = async (title: string, o: { by?: Actor; filedBy?: string; bucket?: BoardBucket; planOn?: string } = {}) => {
    const id = await l.tx((x) =>
      createTask(x, {
        title,
        assignee: { user: l.ownerId },
        by: o.by ?? l.owner,
        authority: "owner",
        ...(o.filedBy ? { filedBy: o.filedBy } : {}),
      }),
    );
    if (o.bucket !== undefined) await l.q("update core.tasks set bucket = $2 where id = $1", [id, o.bucket]);
    if (o.planOn !== undefined) await l.q("update core.tasks set plan_on = $2::date where id = $1", [id, o.planOn]);
    return id;
  };

  const fromIntake = await makeOwner("New from Intake", { by: { kind: "system" }, filedBy: "intake" });
  const fromSystem = await makeOwner("New from system", { by: { kind: "system" } });
  const fromSchedule = await makeOwner("New from schedule", { by: { kind: "schedule", schedule: "test-routine" } });
  const fromAgent = await makeOwner("New from agent", { by: { kind: "agent", agent: other, attempt: AttemptId.parse("filed-by-test") } });
  const fromOwner = await ownerTask(l, "New from owner");
  const triage = [fromIntake, fromSystem, fromSchedule, fromAgent, fromOwner];
  for (let i = 0; i < 200; i++) triage.push(await ownerTask(l, `New queue item ${i} ${"x".repeat(120)}`));
  await l.q("update core.tasks set created_at = '2026-12-14T22:30:00Z'::timestamptz where id = $1", [fromIntake]);

  const todayByPlan = await makeOwner("Planned today", { bucket: "later", planOn: "2020-01-01" });
  const todayColumn = await makeOwner("Today column", { bucket: "today" });
  const tomorrow = await makeOwner("Tomorrow column", { bucket: "tomorrow" });
  const later = await makeOwner("Later future", { bucket: "later", planOn: "2099-01-01" });
  const backlog = await makeOwner("Backlog column", { bucket: "backlog" });
  const agentWork = await agentTask(l, other, { title: "Agent work" });
  await l.q("update core.tasks set labels = array['agent-check'] where id = $1", [agentWork]);

  // Draining all five buckets with `all: true` covers every owner task once: no omissions, no duplicates, no agent tasks.
  const lines: string[] = [];
  const seen = new Map<number, number>();
  for (const bucket of BUCKETS) {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    let pages = 0;
    for (let page = 0; page < 30; page++) {
      const r = await run(l, rhea, () => agentTask(l, rhea), ["task_list", { bucket, all: true, limit: 200, ...(cursor ? { cursor } : {}) }]);
      const text = r.out[0] ?? "";
      pages++;
      for (const line of text.split("\n")) {
        const match = /^#(\d+) \[/.exec(line);
        if (!match) continue;
        const n = Number(match[1]);
        seen.set(n, (seen.get(n) ?? 0) + 1);
        if (bucket === "triage") lines.push(line);
      }
      cursor = /More: call again with cursor (\d+\.\d+\.all)/.exec(text)?.[1];
      if (!cursor) break;
      expect([bucket, cursors.has(cursor)]).toEqual([bucket, false]);
      cursors.add(cursor);
    }
    expect([bucket, cursor]).toEqual([bucket, undefined]);
    expect([bucket, pages > 1]).toEqual([bucket, bucket === "triage"]);
  }
  const owners = [...triage, todayByPlan, todayColumn, tomorrow, later, backlog];
  expect(seen.size).toBe(owners.length);
  for (const id of owners) expect([id, seen.get(await numberOf(l, id))]).toEqual([id, 1]);
  expect(seen.has(await numberOf(l, agentWork))).toBe(false);
  for (const line of lines) expect(line).toMatch(/bucket=triage assignee=owner filer=\S+ created=\d{4}-\d{2}-\d{2}/);
  const line = (needle: string) => lines.find((l) => l.includes(needle)) ?? "";
  expect(line("New from Intake")).toContain("bucket=triage assignee=owner filer=intake created=2026-12-15");
  expect(line("New from system")).toContain("filer=system");
  expect(line("New from schedule")).toContain("filer=schedule");
  expect(line("New from agent")).toContain("filer=other");
  expect(line("New from owner")).toContain("filer=owner");

  const buckets = await run(
    l,
    rhea,
    () => agentTask(l, rhea),
    ["task_list", { bucket: "today" }],
    ["task_list", { bucket: "later" }],
    ["task_list", { bucket: "tomorrow" }],
    ["task_list", { bucket: "backlog" }],
    ["task_list", { label: "agent-check" }],
    ["task_list", { bucket: "tomorrow", all: true, limit: 1 }],
  );
  expect(buckets.out[0]).toContain("Planned today");
  expect(buckets.out[0]).toContain("Today column");
  expect(buckets.out[0]).toContain("bucket=today assignee=owner");
  expect(buckets.out[0]).not.toContain("Later future");
  expect(buckets.out[0]).not.toContain("New from Intake");
  expect(buckets.out[1]).toContain("Later future");
  expect(buckets.out[1]).not.toContain("Planned today");
  expect(buckets.out[2]).toContain("Tomorrow column");
  expect(buckets.out[3]).toContain("Backlog column");
  expect(buckets.out[4]).toContain("bucket=none assignee=other filer=owner");
  expect(buckets.out[4]).toContain("Agent work");
  expect(buckets.out[5]).toContain("Tomorrow column");
  expect(buckets.out[5]).not.toContain("cursor");
}, 120_000);

test("task_list shows priority and a one-line description with details, and task_get shows priority", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const make = (title: string, body: string, priority: "high" | "low") => l.tx((x) => createTask(x, { title, body, priority, assignee: { user: l.ownerId }, by: l.owner, authority: "owner" }));
  const short = await make("Call the vendor", "Ask about pricing.\n<!-- hidden note -->By Friday at the latest.", "high");
  const long = await make("Read the contract", `Start here. ${"x".repeat(6_300)}`, "low");

  const r = await run(
    l,
    rhea,
    () => agentTask(l, rhea),
    ["task_list", { bucket: "triage" }],
    ["task_get", { task: await numberOf(l, short) }],
  );
  // Without `details`, the line is unchanged: no priority, no description.
  expect(r.out[0]).toContain("Call the vendor");
  expect(r.out[0]).not.toContain("priority=");
  expect(r.out[0]).not.toContain("Ask about pricing");
  expect(r.out[1]).toContain("priority=high");
  expect(r.out[1]).toContain("Call the vendor");
  // Paging keeps the cursor and the small-reply budget with details on.
  const pages: string[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 10; n++) {
    const page = await run(l, rhea, () => agentTask(l, rhea), ["task_list", { bucket: "triage", details: true, all: true, limit: 200, ...(cursor ? { cursor } : {}) }]);
    pages.push(page.out[0] ?? "");
    cursor = /More: call again with cursor (\d+\.\d+\.all)/.exec(page.out[0] ?? "")?.[1];
    if (!cursor) break;
  }
  expect(cursor).toBeUndefined();
  expect(pages.length).toBeGreaterThan(1);
  const detailed = pages.join("\n");
  // With `details`, the priority and the description ride on the same line: hidden comments removed, newlines collapsed.
  const shortLine = detailed.split("\n").find((x) => x.includes("Call the vendor")) ?? "";
  expect(shortLine).toContain("priority=high");
  expect(shortLine).toContain("— Ask about pricing. By Friday at the latest.");
  expect(shortLine).not.toContain("hidden note");
  const longLine = detailed.split("\n").find((x) => x.includes("Read the contract")) ?? "";
  expect(longLine).toContain("priority=low");
  expect(longLine).toMatch(/— Start here\. x+…\(cut \d+ chars\)$/);
}, 60_000);
