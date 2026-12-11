// Intake end to end on the real kernel: events in the log, the consumer delivering them to Intake's subscribers, its
// effects applied with the checkpoint, the core's task events, a restart, and a pushed source with bulk ingest off.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { append } from "../../../src/events/index.ts";
import { AgentId, AttemptId, TaskId, type Actor } from "../../../src/kinds/index.ts";
import { assign, close, createTask } from "../../../src/work/index.ts";
import { until } from "../../../test/until.ts";
import { intakeWorld, rows } from "./world.ts";

type IW = Awaited<ReturnType<typeof intakeWorld>>;
let h: IW | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const sender = (connection: string, externalId = "U1"): Actor => ({ kind: "connector", connection, externalId, attestedOwner: false });
const post = (x: IW, connection: string, kind: string, body: Record<string, unknown>) =>
  x.tx((w) => append(w.tx, w.ws, { source: connection, sourceId: `${connection}:${String(body.id)}`, kind, actor: sender(connection, String(body.author ?? "")), body: { ...body, connection } }));
const mail = (id: string, thread: string, author = "dana@acme.com") => ({ resource: "owner@example.com", id: `owner@example.com:${id}`, thread, author, author_name: "Dana", text: "Can you sign off?" });
const processed = (x: IW, object: string) => rows(x, "select action from intake.processed where object = $1", [object]);
const settledOn = (x: IW, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });

/**
 * The agent decides an owner task for the item (its words only); code files it: `intake.decided` wakes Intake's dispatcher,
 * whose `create_task` the kernel applies under the item's own filing key. Returns the filed task's number and id.
 */
async function fileFor(x: IW, item: string, _conv: string): Promise<{ number: number; id: TaskId }> {
  // The dispatcher claims the item and asks inbox-agent; its run reads it and records the outcome.
  await settledOn(x, "the dispatcher asks for judgment", async () => (await rows(x, "select 1 from intake.items where id = $1 and claim is not null", [item])).length === 1);
  const ref = { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: `run-${randomUUID()}`, fence: 1, authority: "external" } as never;
  const call = (tool: string, args: unknown) => x.host.workers.invoke("intake", `tool:intake.${tool}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ref });
  expect(await call("intake_items", {})).toMatchObject({ ok: true, value: { items: expect.arrayContaining([expect.objectContaining({ item })]) } });
  const r = await call("intake_decide", { decisions: [{ item, outcome: "owner", kind: "needs-response", title: "Reply to Dana", body: "Dana asks you to sign off." }] });
  expect(r).toMatchObject({ ok: true, value: { decided: 1 } });
  const key = `intake:item:${createHash("sha256").update(item).digest("hex").slice(0, 32)}`;
  await settledOn(x, "code files the task", async () => (await x.q("select 1 from core.task_markers where marker = $1 and filer = 'intake'", [key])).length === 1);
  const [t] = await x.q("select t.id, t.number from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1", [key]);
  return { number: Number(t?.number), id: TaskId.parse(t?.id) };
}

test("intake files once per conversation across a restart", async () => {
  h = await intakeWorld();
  await post(h, "google_workspace", "message", mail("m1", "t1"));
  await settledOn(h, "the first message is queued for judgment", async () => (await processed(h as IW, "google_workspace:owner@example.com:m1")).length === 1);
  // The dispatcher asked for its judgment on Intake's standing task, as inbox-agent's input.
  await settledOn(h, "the dispatcher claims it", async () => (await rows(h as IW, "select 1 from intake.items where claim is not null")).length === 1);
  const standing = await h.q("select s.task_id from core.subscriptions s where s.routine = 'intake.intake-work'");
  expect(standing[0]?.task_id).toBeTruthy();
  expect((await h.q("select 1 from core.inputs where task_id = $1 and key like 'sub:%'", [standing[0]?.task_id])).length).toBeGreaterThan(0);
  // The judgment run is held to its routine's tools: it decides through intake_decide and can file no task of its own, so one
  // message is one filing (Intake's, under the item's key), never a second from the run's task_create.
  const [scope] = await h.q("select tools from core.tasks where id = $1", [standing[0]?.task_id]);
  expect(scope?.tools).toEqual(expect.arrayContaining(["intake.intake_decide", "intake.intake_items", "core.task_close"]));
  expect(scope?.tools).not.toEqual(expect.arrayContaining(["core.task_create"]));
  expect(scope?.tools).not.toEqual(expect.arrayContaining(["core.task_assign"]));
  // The agent loads Intake's own skills only: the shared filing skills (owner-triage, delegate-work) stay out.
  const [agent] = await h.q("select skills from core.agents where key = 'inbox-agent'");
  expect(agent?.skills).toContain("intake.triage");
  expect(agent?.skills).not.toEqual(expect.arrayContaining(["tasks.owner-triage"]));
  expect(agent?.skills).not.toEqual(expect.arrayContaining(["tasks.delegate-work"]));
  const { id } = await fileFor(h, "google_workspace:owner@example.com:m1", "gmail:t1");
  // The decided kind is the filed task's label.
  expect(await h.q("select labels from core.tasks where id = $1", [id])).toEqual([{ labels: ["needs-response"] }]);
  // Filed once: the agent's decision delivered again files nothing more.

  // The kernel stops and starts again on the same database.
  const again = { db: h.db, ws: h.ws, ownerId: h.ownerId, dir: h.dir };
  await h.stop();
  h = await intakeWorld({ restart: again });
  await post(h, "google_workspace", "message", mail("m2", "t1"));
  await settledOn(h, "the second message is settled", async () => (await processed(h as IW, "google_workspace:owner@example.com:m2")).length === 1);
  // The same conversation's later message is judged with its one task named, never filed again, and posts no bare comment.
  await settledOn(h, "the second message waits for judgment", async () => (await rows(h as IW, "select 1 from intake.items where id = 'google_workspace:owner@example.com:m2' and state = 'queued'")).length === 1);
  expect(await (h as IW).q("select 1 from core.comments where task_id = $1 and body like '%wrote%'", [id])).toEqual([]);
  expect(await h.q("select count(*)::int as n from core.task_markers where marker = 'source:gmail:t1'")).toEqual([{ n: 1 }]);
  // The owed filing settled once the core showed it (read back on the dispatcher's next look): nothing is owed any more.
  await settledOn(h, "the filing is settled", async () => (await rows(h as IW, "select 1 from intake.items where filings <> '[]'")).length === 0);
  expect(await processed(h, "google_workspace:owner@example.com:m2")).toEqual([{ action: "judge" }]);
}, 120_000);

test("subscriber writes go through Intake's own agent: the label clear needs inbox-agent's grant and the event's authority", async () => {
  h = await intakeWorld();
  const x = h;
  const labelled = () => x.q("select w.origin, w.state from core.writes w where w.connection = 'google_workspace' and w.tool = 'gmail_label' order by w.created_at");
  const thread = async (t: string) => {
    await post(x, "google_workspace", "message", mail(`m-${t}`, t));
    await settledOn(x, `the message on ${t} is queued`, async () => (await processed(x, `google_workspace:owner@example.com:m-${t}`)).length === 1);
    return fileFor(x, `google_workspace:owner@example.com:m-${t}`, `gmail:${t}`);
  };
  // The owner closes the task: its thread loses `Aiden`, as inbox-agent's own write.
  const a = await thread("t5");
  await x.tx((w) => close(w, a.id, "done", { kind: "user", user: x.ownerId }));
  await settledOn(x, "the label clear is written", async () => (await labelled()).length === 1);
  expect((await labelled())[0]?.origin).toMatchObject({ kind: "module", module: "intake", agent: "inbox-agent" });

  // gmail_label is destructive and declared to need no review, so the module's own write runs it; a destructive tool
  // the reviewer would read is refused, since no review can run outside an agent's attempt.
  await x.db.owner.pool.query("update core.tools set review = 'ai' where workspace_id = $1 and connection = 'google_workspace' and tool = 'gmail_label'", [x.ws]);
  const r = await thread("t8");
  await x.tx((w) => close(w, r.id, "done", { kind: "user", user: x.ownerId }));
  await settledOn(x, "the reviewed clear is refused", async () => (await x.q("select 1 from core.dispositions where why like '%gmail_label is destructive%'")).length === 1);
  expect((await labelled()).length).toBe(1);
  await x.db.owner.pool.query("update core.tools set review = 'none' where workspace_id = $1 and tool = 'gmail_label'", [x.ws]);

  // An owner-only tool, and a close whose event carries external authority: refused, nothing written.
  await x.db.owner.pool.query("update core.tools set needs_owner = true where workspace_id = $1 and connection = 'google_workspace' and tool = 'gmail_label'", [x.ws]);
  const b = await thread("t6");
  await x.tx((w) => close(w, b.id, "done", { kind: "agent", agent: AgentId.parse(randomUUID()), attempt: AttemptId.parse("not-an-attempt") }));
  await settledOn(x, "the external close is refused", async () => (await x.q("select 1 from core.dispositions where why like '%gmail_label%'")).length >= 2);
  expect((await labelled()).length).toBe(1);

  // Without inbox-agent's grant the clear is refused too, even for the owner's close.
  await x.db.owner.pool.query("update core.tools set needs_owner = false where workspace_id = $1 and tool = 'gmail_label'", [x.ws]);
  await x.db.owner.pool.query("delete from core.grants g using core.agents a where g.agent_id = a.id and a.key = 'inbox-agent' and g.tool = 'gmail_label'");
  const c = await thread("t7");
  await x.tx((w) => close(w, c.id, "done", { kind: "user", user: x.ownerId }));
  await settledOn(x, "the ungranted clear is refused", async () => (await x.q("select 1 from core.dispositions where why like '%gmail_label%'")).length >= 3);
  expect((await labelled()).length).toBe(1);
}, 120_000);

test("bulk off, intake still fed: a pushed Slack item reaches Intake whether or not its table is kept", async () => {
  h = await intakeWorld();
  const x = h;
  const api = x.core.sources;
  if (!api) throw new Error("the slack stand-in's source did not load");
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T1', '2020-01-01')", [x.ws]);
  });
  const push = (payload: Record<string, unknown>) => api.push(x.ws, { source: "slack", account: "T1" }, { type: "events", payload: { account: "T1", channel: "C1", user: "U2", ...payload } }, { via: "webhook" });
  await push({ ts: "1765000000.000100", text: "deploy?" });
  await push({ ts: "1765000000.000200", table: "reaction" });
  // Bulk ingest is off: the table Intake requires is written, the one nobody requires is not.
  expect(await x.q("select ts from src_slack.message")).toEqual([{ ts: "1765000000.000100" }]);
  expect(await x.q("select ts from src_slack.reaction")).toEqual([]);
  // Both events reach Intake.
  await settledOn(x, "intake settles both", async () => (await rows(x, "select object from intake.processed where object like 'slack:%'")).length === 2);
  expect(await rows(x, "select object, action from intake.processed where object like 'slack:%' order by object")).toEqual([
    { object: "slack:C1:1765000000.000100", action: "judge" },
    { object: "slack:C1:1765000000.000200:reaction_added:1", action: "route" },
  ]);
}, 120_000);

test("the owner's reassignment of an Intake-filed task becomes a sender rule; the next item from that sender goes to the teammate", async () => {
  h = await intakeWorld();
  const x = h;
  await post(x, "slack", "message", { resource: "C3", id: "C3:1765000000.000100", author: "U7", author_name: "Una", text: "the build is red" });
  await settledOn(x, "the first message is queued", async () => (await processed(x, "slack:C3:1765000000.000100")).length === 1);
  const { id } = await fileFor(x, "slack:C3:1765000000.000100", "slack:C3:1765000000.000100");
  const engineer = AgentId.parse((await x.q("select id from core.agents where key = 'engineer'"))[0]?.id);
  await x.tx((w) => assign(w, id, { to: { agent: engineer }, by: { kind: "user", user: x.ownerId }, authority: "owner" }));
  await settledOn(x, "the reassignment becomes a rule", async () => (await rows(x, "select 1 from intake.rules where action = 'route:engineer'")).length === 1);
  expect(await rows(x, "select origin, key from intake.rules")).toEqual([{ origin: "owner", key: "slack|author|U7" }]);
  // Una's reply in the same thread is judged against the task the engineer now holds, never filed as a second one.
  await post(x, "slack", "message", { resource: "C3", id: "C3:1765000000.000200", thread: "1765000000.000100", author: "U7", author_name: "Una", text: "any news?" });
  await settledOn(x, "the reply is judged", async () => (await processed(x, "slack:C3:1765000000.000200"))[0]?.action === "judge");
  expect(await x.q("select 1 from core.task_markers where marker = 'source:slack:C3:1765000000.000100' and task_id <> $1", [id])).toEqual([]);
  // Una's next message, in another thread, is filed for the engineer by the rule, through the kernel's task writer.
  await post(x, "slack", "message", { resource: "C4", id: "C4:1765000001.000100", author: "U7", author_name: "Una", text: "still red" });
  await settledOn(x, "the rule files the teammate's task", async () => (await x.q("select 1 from core.task_markers where marker = 'source:slack:C4:1765000001.000100'")).length === 1);
  const [filed] = await x.q("select t.body, a.key from core.task_markers m join core.tasks t on t.id = m.task_id join core.agents a on a.id = t.assignee_agent_id where m.marker = 'source:slack:C4:1765000001.000100'");
  expect(filed?.key).toBe("engineer");
  expect(String(filed?.body)).toContain("Intake's owner rule (assign:");
}, 120_000);

test("a summons released without a task reaches Intake's triage once, as the owner's", async () => {
  h = await intakeWorld();
  const x = h;
  const owner: Actor = { kind: "connector", connection: "slack", externalId: "UOWNER", attestedOwner: true };
  await x.tx((w) => append(w.tx, w.ws, { source: "slack", sourceId: "slack:C9:1765000002.000100", kind: "message", actor: owner, body: { connection: "slack", account: "T1", resource: "C9", id: "C9:1765000002.000100", author: "UOWNER", text: "cc Engineer can you check the deploy?" } }));
  // Held for the summons first: Intake keeps no record of it.
  await settledOn(x, "the summons is claimed", async () => (await x.q("select 1 from core.summon_claims")).length === 1);
  // The source excludes the teammate's chat, so the summons is released and its line handed back.
  await settledOn(x, "the released line is triaged", async () => (await processed(x, "slack:C9:1765000002.000100"))[0]?.action === "judge");
  expect(await x.q("select state from core.summon_claims")).toEqual([{ state: "released" }]);
  expect(await rows(x, "select owner, state from intake.items where id = 'slack:C9:1765000002.000100'")).toEqual([{ owner: true, state: "queued" }]);
  expect(await processed(x, "slack:C9:1765000002.000100")).toEqual([{ action: "judge" }]);
  expect(await x.q("select 1 from core.tasks t join core.agents a on a.id = t.assignee_agent_id where a.key = 'engineer'")).toEqual([]);
}, 120_000);
