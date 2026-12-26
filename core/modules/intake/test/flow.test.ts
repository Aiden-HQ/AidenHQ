// Intake end to end on the real kernel: events in the log, the consumer delivering them to Intake's subscribers, its
// effects applied with the checkpoint, the core's task events, a restart, and a pushed source with bulk ingest off; then
// its judgment dispatch and waiting-on producer: items wait in Intake's own rows, the dispatcher claims them one authority
// class at a time and asks inbox-agent once, only the attempt that read an item records its outcome, and an ask left
// undecided is asked again. A `waiting` outcome files the owner's obligation.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../../../src/events/index.ts";
import { AgentId, AttemptId, TaskId, type Actor } from "../../../src/kinds/index.ts";
import { assign, close, createTask } from "../../../src/work/index.ts";
import { drainModule, holdModule } from "../../../test/modhost-world.ts";
import { routed, until } from "../../../test/until.ts";
import { obKey } from "../src/subscriber.ts";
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
  expect(scope?.tools).toEqual(expect.arrayContaining(["intake.intake_decide", "intake.intake_items", "intake.intake_rule_add", "intake.intake_rule_undo", "core.task_close", "core.task_schedule"]));
  expect(scope?.tools).not.toEqual(expect.arrayContaining(["core.task_create"]));
  expect(scope?.tools).not.toEqual(expect.arrayContaining(["core.task_assign"]));
  const [inbox] = await h.q("select id from core.agents where key = 'inbox-agent'");
  const intakeGrants = (await h.q("select tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'intake'", [h.ws, inbox?.id])).map((r) => String(r.tool));
  expect(intakeGrants).toEqual(expect.arrayContaining(["intake_rule_add", "intake_rule_undo"]));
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
  // The route wakes the dispatcher itself; the minute tick is production's recovery when that wake is skipped, so drive one.
  // The wake is asserted first: with only the tick, a route that stopped waking the dispatcher would still pass.
  const tick = (slot: string) => x.tx((w) => append(w.tx, w.ws, { source: "intake", sourceId: `tick:work:${slot}`, kind: "intake.tick", actor: { kind: "system" }, body: { name: "work", slot } }));
  await settledOn(x, "the C4 item is routed", async () => (await processed(x, "slack:C4:1765000001.000100"))[0]?.action === "route");
  const [c4] = await x.q("select position from events.log where workspace_id = $1 and source_id = 'slack:C4:1765000001.000100'", [x.ws]);
  await settledOn(x, "the route wakes the dispatcher", async () => (await x.q("select 1 from events.log where workspace_id = $1 and source = 'intake' and kind = 'intake.due' and position > $2", [x.ws, c4?.position])).length > 0);
  await tick("c4");
  try {
    await settledOn(x, "the rule files the teammate's task", async () => (await x.q("select 1 from core.task_markers where marker = 'source:slack:C4:1765000001.000100'")).length === 1);
  } catch (e) {
    const context = {
      items: await rows(x, "select id, state, fails, next_at from intake.items where conv = $1", ["slack:C4:1765000001.000100"]),
      processed: await processed(x, "slack:C4:1765000001.000100"),
      dispositions: await x.q("select why, at from core.dispositions where workspace_id = $1 order by at desc limit 20", [x.ws]),
    };
    console.error("the rule's filing did not settle:", JSON.stringify(context, null, 2));
    throw new Error(`the rule's filing did not settle: ${JSON.stringify(context)}`, { cause: e });
  }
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

const actor = (externalId: string): Actor => ({ kind: "connector", connection: "google_workspace", externalId, attestedOwner: false });
const dmail = (x: IW, id: string, o: { author?: string; parties?: string[]; text?: string; body?: Record<string, unknown> } = {}) =>
  x.tx((w) =>
    append(w.tx, w.ws, {
      source: "google_workspace",
      sourceId: `google_workspace:${id}`,
      kind: "message",
      actor: actor(o.author ?? "dana@acme.com"),
      body: { connection: "google_workspace", resource: "owner@example.com", id: `owner@example.com:${id}`, thread: id, author: o.author ?? "dana@acme.com", author_name: "Dana", text: o.text ?? "Can you sign off?", ...(o.parties ? { parties: o.parties } : {}), ...o.body },
    }),
  );
// Slack attests its senders, so the kernel takes its owner flag as the owner's own word.
const slackOwn = (x: IW, ts: string) =>
  x.tx((w) => append(w.tx, w.ws, { source: "slack", sourceId: `slack:D1:${ts}`, kind: "message", actor: { kind: "connector", connection: "slack", externalId: "U_OWNER", attestedOwner: true }, body: { connection: "slack", resource: "D1", id: `D1:${ts}`, author: "U_OWNER", text: "Remind me to renew the lease" } }));
type Ref = { ws: string; agent: string; task: string; attempt: string; fence: number; authority: "owner" | "external" };
const runRef = (x: IW, o: Partial<Ref> = {}): Ref => ({ ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: `run-${randomUUID()}`, fence: 1, authority: "external", ...o });
const call = async (x: IW, tool: string, args: unknown, ref: Ref) => {
  const r = await x.host.workers.invoke("intake", `tool:intake.${tool}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ref: ref as never });
  return "ok" in r ? r.value : { error: r.why };
};
const item = (id: string) => `google_workspace:owner@example.com:${id}`;
// The judgment asks on Intake's standing task: inputs its subscriber enqueued, with the authority they carry.
const asks = (x: IW) => x.q("select i.authority from core.inputs i join core.subscriptions s on s.task_id = i.task_id where s.routine = 'intake.intake-work' and i.body->'body'->>'kind' = 'intake.judgment' order by i.revision");

test("owner-authority Intake runs can add and undo ignore rules; external runs are refused", async () => {
  h = await intakeWorld();
  const x = h;
  const key = "slack|resource|C_IGNORE";
  const external = runRef(x);
  expect(await call(x, "intake_rule_add", { key }, external)).toEqual({ error: expect.stringContaining("intake_rule_add is the owner's") });
  expect(await rows(x, "select 1 from intake.rules where key = $1", [key])).toEqual([]);
  const owner = runRef(x, { authority: "owner" });
  const added = z.object({ id: z.number() }).parse(await call(x, "intake_rule_add", { key }, owner));
  const id = added.id;
  expect(await rows(x, "select action, key from intake.rules where id = $1", [id])).toEqual([{ action: "drop", key }]);
  expect(await call(x, "intake_rule_undo", { id }, external)).toEqual({ error: expect.stringContaining("intake_rule_undo is the owner's") });
  expect(await call(x, "intake_rule_undo", { id }, owner)).toEqual({ removed: id });
  expect(await rows(x, "select 1 from intake.rules where id = $1", [id])).toEqual([]);
});

test("the dispatcher asks once per authority class: the owner's own items with the owner's authority, the others external", async () => {
  h = await intakeWorld();
  const x = h;
  await dmail(x, "m1");
  await slackOwn(x, "1765000000.000100");
  await settledOn(x, "both are claimed", async () => (await rows(x, "select 1 from intake.items where claim is not null")).length === 2);
  await settledOn(x, "two asks, one per class", async () => (await asks(x)).length >= 2);
  expect((await asks(x)).map((a) => a.authority).sort()).toEqual(["external", "owner"]);
  // The owner's run reads only the owner's own items; any other run reads every claimed one (with no owner authority).
  const owner = runRef(x, { authority: "owner" });
  expect(await call(x, "intake_items", {}, owner)).toMatchObject({ items: [expect.objectContaining({ item: "slack:D1:1765000000.000100" })], done: true });
  expect(await call(x, "intake_items", {}, runRef(x))).toMatchObject({ items: [expect.objectContaining({ item: item("m1") }), expect.objectContaining({ item: "slack:D1:1765000000.000100" })], done: true });
}, 120_000);

test("an ask left undecided is asked again when its lease ends, and nothing is dropped", async () => {
  h = await intakeWorld();
  const x = h;
  await dmail(x, "m3");
  await settledOn(x, "it is claimed", async () => (await rows(x, "select 1 from intake.items where claim is not null")).length === 1);
  const [first] = await rows(x, "select claim, fails from intake.items");
  expect(first).toMatchObject({ fails: 1 });
  // The run died (or the kernel refused the ask): the lease ends and the next look asks again, its lease doubled.
  await rows(x, "update intake.items set claim_until = now() - interval '1 second', next_at = now() - interval '1 second'");
  await x.tx((w) => append(w.tx, w.ws, { source: "intake", sourceId: "tick:work:t1", kind: "intake.tick", actor: { kind: "system" }, body: { name: "work", slot: "t1" } }));
  await settledOn(x, "it is asked again", async () => Number((await rows(x, "select fails from intake.items"))[0]?.fails) === 2);
  const [again] = await rows(x, "select claim, state, claim_until > now() + interval '90 seconds' as doubled from intake.items");
  expect(again).toMatchObject({ state: "queued", doubled: true });
  expect(again?.claim).not.toBe(first?.claim);
  // Decided by the run that read it, it leaves the queue for good.
  const ref = runRef(x);
  await call(x, "intake_items", {}, ref);
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m3"), outcome: "nothing" }] }, ref)).toMatchObject({ decided: 1 });
  expect(await rows(x, "select state, claim, next_at from intake.items")).toEqual([{ state: "decided", claim: null, next_at: null }]);
}, 120_000);

test("waiting files the owner's obligation once per thing owed; the same promise from another message joins it", async () => {
  h = await intakeWorld();
  const x = h;
  await dmail(x, "m4", { text: "I'll send the contract Friday, and Lee will send the budget", parties: ["lee@acme.com"] });
  await settledOn(x, "it is claimed", async () => (await rows(x, "select 1 from intake.items where claim is not null")).length === 1);
  const ref = runRef(x);
  await call(x, "intake_items", {}, ref);
  // A party the item does not name is refused: the item waits.
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m4"), outcome: "waiting", waiting: [{ party: "sam@acme.com", title: "Sam: the contract", text: "Sam owes the contract." }] }] }, ref)).toMatchObject({ decided: 0, refused: [{ item: item("m4") }] });
  const two = [
    // Who owes it and its sentence default to the item's author and the title.
    { title: "Dana: the contract by Friday" },
    { party: "lee@acme.com", title: "Lee: the budget", text: "Lee will send the budget." },
  ];
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m4"), outcome: "waiting", waiting: two }] }, ref)).toMatchObject({ decided: 1 });
  const filed = (n: number) => x.q("select t.labels, t.assignee_user_id is not null as owner, m.evidence->'counterparty'->>'address' as party from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1 and m.filer = 'intake'", [obKey(item("m4"), n)]);
  await settledOn(x, "both obligations are filed", async () => (await filed(1)).length === 1 && (await filed(2)).length === 1);
  expect(await filed(1)).toEqual([{ labels: ["waiting-on"], owner: true, party: "dana@acme.com" }]);
  expect(await filed(2)).toEqual([{ labels: ["waiting-on"], owner: true, party: "lee@acme.com" }]);
  // Its origin is filed as the vendor gives each part, so Open Loops reads it and parses no key.
  expect(await x.q("select evidence->'origin' as origin from core.task_markers where marker = $1", [obKey(item("m4"), 1)])).toEqual([{ origin: { connection: "google_workspace", account: "owner@example.com", resource: "owner@example.com", kind: "message", thread: "m4", message: "owner@example.com:m4", at: expect.any(String) } }]);
  // Dana's later message about the same contract: the item lists the open obligation, and `same` adds it there.
  await dmail(x, "m5", { text: "Contract coming Friday as promised" });
  await settledOn(x, "the later one is claimed", async () => (await rows(x, "select 1 from intake.items where id = $1 and claim is not null", [item("m5")])).length === 1);
  const ref2 = runRef(x);
  const read = (await call(x, "intake_items", {}, ref2)) as { items: { item: string; open_waiting?: { key: string }[] }[] };
  const listed = read.items.find((i) => i.item === item("m5"))?.open_waiting ?? [];
  expect(listed.map((o) => o.key)).toEqual([obKey(item("m4"), 1)]);
  // Said where the owner is not addressed, it files nothing new, yet still joins the open obligation.
  await rows(x, "update intake.items set ev = ev || jsonb_build_object('addressing', $2::jsonb) where id = $1", [item("m5"), JSON.stringify({ conversation: "channel", conversation_size: 200, mentions_owner: false, mentions_others: false, group_mention: false, reply_to_owner: false, owner_in_thread: false, owner_active_recent: false, external: false })]);
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m5"), outcome: "waiting", waiting: [{ title: "Dana: another thing" }] }] }, ref2)).toMatchObject({ decided: 0, refused: [{ item: item("m5"), why: expect.stringContaining("not addressed to the owner") }] });
  // `same` joins an obligation only with the party who owes it.
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m5"), outcome: "waiting", waiting: [{ party: "unknown", title: "The contract", text: "The contract again.", same: obKey(item("m4"), 1) }] }] }, ref2)).toMatchObject({ decided: 0, refused: [{ item: item("m5") }] });
  expect(await call(x, "intake_decide", { decisions: [{ item: item("m5"), outcome: "waiting", waiting: [{ party: "dana@acme.com", title: "Dana: the contract", text: "Dana restated the contract for Friday.", same: obKey(item("m4"), 1) }] }] }, ref2)).toMatchObject({ decided: 1 });
  await settledOn(x, "the later origin joins the obligation as evidence", async () => (await x.q("select 1 from core.task_markers where marker = $1 and role = 'evidence'", [obKey(item("m5"), 1)])).length === 1);
  expect(await x.q("select count(*)::int as n from core.tasks where 'waiting-on' = any(labels)")).toEqual([{ n: 2 }]);
}, 120_000);

test("a Day 0 message keeps its vendor time: the owner's later reply in its history answers it", async () => {
  h = await intakeWorld();
  const x = h;
  // The sources kernel announces history as recovered events: the log's time is now, `occurred_at` is when it happened.
  const day0 = (at: string) => ({ occurred_at: at, recovered: true, day0: true });
  await dmail(x, "d1", { body: day0("2026-12-01T09:00:00.000Z") });
  await dmail(x, "d1r", { author: "owner@example.com", text: "Signed.", body: { ...day0("2026-12-01T10:00:00.000Z"), thread: "d1", data: { from_owner: true } } });
  await settledOn(x, "both are claimed", async () => (await rows(x, "select 1 from intake.items where claim is not null")).length === 2);
  const ref = runRef(x);
  const read = (await call(x, "intake_items", {}, ref)) as { items: Record<string, unknown>[] };
  expect(read.items.find((i) => i.item === item("d1"))).toMatchObject({ at: "2026-12-01T09:00:00.000Z", day0: true, answered: true, answered_at: "2026-12-01T10:00:00.000Z" });
}, 120_000);

test("a later occurrence on the same object reaches Intake once: a new comment burst, a reassignment", async () => {
  h = await intakeWorld();
  const x = h;
  const occur = (id: string) =>
    x.tx((w) => append(w.tx, w.ws, { source: "slack", sourceId: `slack:${id}`, kind: "comments", actor: { kind: "connector", connection: "slack", externalId: "U_DANA", attestedOwner: false }, body: { connection: "slack", resource: "D2", id, object: "page:P1", kind: "comments", thread: id, author: "U_DANA", text: "New activity in the comments", labels: ["mentions_me"] } }));
  await occur("comments:P1:h1");
  await settledOn(x, "the first mention waits", async () => (await rows(x, "select 1 from intake.items where id = 'slack:comments:P1:h1'")).length === 1);
  await occur("comments:P1:h2");
  await settledOn(x, "the second is its own item", async () => (await rows(x, "select 1 from intake.items where id = 'slack:comments:P1:h2'")).length === 1);
  // The same occurrence again settles nothing new.
  await occur("comments:P1:h2");
  await x.core.pass();
  expect(await rows(x, "select count(*)::int as n from intake.items where ev->>'object' = 'page:P1'")).toEqual([{ n: 2 }]);
}, 60_000);

test("each revision of a message is settled once: an edit is judged in its place, a deletion retires it, a pin is its own", async () => {
  h = await intakeWorld();
  const x = h;
  const slack = (sourceId: string, body: Record<string, unknown>) =>
    x.tx((w) => append(w.tx, w.ws, { source: "slack", sourceId, kind: String(body.kind ?? "message"), actor: { kind: "connector", connection: "slack", externalId: "U_DANA", attestedOwner: false }, body: { connection: "slack", ns: "T1", resource: "D2", author: "U_DANA", ...body } }));
  const msg = { id: "D2:1765000000.000100", object: "D2:1765000000.000100", text: "Can you review the deck?" };
  await slack("T1:D2:1765000000.000100", msg);
  await settledOn(x, "the message waits", async () => (await rows(x, "select 1 from intake.items where state = 'queued'")).length === 1);
  // The edit keeps the message's id with a revision: a new item, and the message's undecided one goes.
  await slack("T1:D2:1765000000.000100#1765000100.000000", { ...msg, revision: "1765000100.000000", text: "Can you review the deck by Friday?" });
  await settledOn(x, "the edit replaces it", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000100:rev:1765000100.000000' and state = 'queued'")).length === 1);
  expect(await rows(x, "select id, state from intake.items order by id")).toEqual([
    { id: "slack:D2:1765000000.000100", state: "dropped" },
    { id: "slack:D2:1765000000.000100:rev:1765000100.000000", state: "queued" },
  ]);
  // The same revision again settles nothing new.
  await slack("T1:D2:1765000000.000100#1765000100.000000:again", { ...msg, revision: "1765000100.000000", text: "Can you review the deck by Friday?" });
  // The owner's task emoji names no object: its own item, however its message settled.
  await slack("T1:D2:1765000000.000100:reaction_added:1765000200", { id: "D2:1765000000.000100:reaction_added:1765000200", kind: "reaction_added", thread: "1765000000.000100", text: ":eyes: added to the message", data: { emoji: "pushpin", target: { channel: "D2", ts: "1765000000.000100" } } });
  // The deletion leaves nothing of the message to judge.
  await slack("T1:D2:1765000000.000100:deleted", { id: "D2:1765000000.000100:deleted", object: msg.object, deleted: true });
  const expected = [
    "slack:D2:1765000000.000100",
    "slack:D2:1765000000.000100:deleted",
    "slack:D2:1765000000.000100:reaction_added:1765000200",
    "slack:D2:1765000000.000100:rev:1765000100.000000",
  ];
  // The deletion is the delivery's own effect; the reaction waits for the work pass behind it, so wait for the whole list.
  await settledOn(x, "every revision is processed", async () => {
    const processed = (await rows(x, "select object from intake.processed order by object")).map((r) => String(r.object));
    return JSON.stringify(processed) === JSON.stringify(expected);
  });
  expect((await rows(x, "select object from intake.processed order by object")).map((r) => r.object)).toEqual(expected);
  expect(await rows(x, "select count(*)::int as n from intake.items where ev->>'deleted' = 'true'")).toEqual([{ n: 0 }]);
  // A source that names no object (Telegram, WhatsApp) keeps the message's id on its revisions: the deletion finds it by that.
  await slack("T1:D2:1765000000.000300", { id: "D2:1765000000.000300", text: "Send me the numbers?" });
  await settledOn(x, "the second message waits", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000300' and state = 'queued'")).length === 1);
  await slack("T1:D2:1765000000.000300#deleted", { id: "D2:1765000000.000300", revision: "deleted", deleted: true });
  await settledOn(x, "its deletion retires it", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000300' and state = 'dropped'")).length === 1);
}, 120_000);

test("a colleague's message: triage runs under their note policy, counted as theirs, and what it files carries their filing policy", async () => {
  h = await intakeWorld();
  const x = h;
  await x.tx((w) => append(w.tx, w.ws, { source: "slack", sourceId: "slack:D1:1765000000.000200", kind: "message", actor: { kind: "connector", connection: "slack", externalId: "U_MARC", attestedOwner: false }, body: { connection: "slack", resource: "D1", id: "D1:1765000000.000200", author: "U_MARC", text: "The export is broken" } }));
  const policyOf = (sql: string) => x.q(`select p.kind, p.provenance, p.principal->'subject'->>'id' as who from core.request_policies p where p.id = (${sql})`);
  await settledOn(x, "the judgment is asked", async () => (await asks(x)).length >= 1);
  const judged = await policyOf("select i.policy_id from core.inputs i join core.subscriptions s on s.task_id = i.task_id where s.routine = 'intake.intake-work' and i.body->'body'->>'kind' = 'intake.judgment' order by i.revision desc limit 1");
  expect(judged).toEqual([{ kind: "background", provenance: "note", who: "U_MARC" }]);
  const filed = await fileFor(x, "slack:D1:1765000000.000200", "");
  expect(await policyOf(`select policy_id from core.tasks where id = '${filed.id}'`)).toEqual([{ kind: "background", provenance: "filing", who: "U_MARC" }]);
}, 120_000);

test("a Slack file staged for a routed message attaches to its task; an omitted file is recorded as a limitation", async () => {
  h = await intakeWorld();
  const x = h;
  const api = x.core.sources;
  if (!api) throw new Error("the slack stand-in's source did not load");
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T1', '2020-01-01')", [x.ws]);
    // An owner rule routes this sender's Slack messages to the owner: code files the task in `settleItem`.
    await tx.query("insert into mod_intake.rules (origin, match, action, key, name, source) values ('owner', $1, 'route:owner', 'slack|author|U2', 'Una', 'page:slack|author|U2')", [JSON.stringify({ connection: "slack", author: ["U2"] })]);
  });
  const ts = "1765000100.000100";
  const key = `slack:C1:${ts}:F1`;
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'slack', $2, 'shot.png', 'image/png', convert_to('image bytes', 'UTF8'))", [x.ws, key]);
  const push = (at: string, data: Record<string, unknown>, channel = "C1") =>
    api.push(x.ws, { source: "slack", account: "T1" }, { type: "events", payload: { account: "T1", channel, user: "U2", ts: at, text: "", data } }, { via: "webhook" });
  await push(ts, { files: [{ key, name: "shot.png" }, { name: "huge.mov", why: "over 10 MB, the most a task can hold" }] });
  const marker = `source:slack:C1:${ts}`;
  await settledOn(x, "the route files the task", async () => (await x.q("select 1 from core.task_markers where marker = $1", [marker])).length === 1);
  const [task] = await x.q("select t.id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1", [marker]);
  expect(await x.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task?.id])).toEqual([{ name: "shot.png", text: "image bytes" }]);
  const comments = (await x.q("select body from core.comments where task_id = $1 order by at", [task?.id])).map((c) => String(c.body));
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain("huge.mov: over 10 MB, the most a task can hold");
  // The staged file was consumed; a key no longer held is recorded on its task instead of dropped silently.
  const gone = `slack:C1:${ts}:F2`;
  await push("1765000100.000200", { files: [{ key: gone, name: "gone.png" }] }, "C2");
  const goneMarker = "source:slack:C2:1765000100.000200";
  await settledOn(x, "the second route files", async () => (await x.q("select 1 from core.task_markers where marker = $1", [goneMarker])).length === 1);
  const [second] = await x.q("select t.id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1", [goneMarker]);
  expect(await x.q("select 1 from core.attachments where task_id = $1", [second?.id])).toEqual([]);
  const missingComment = (await x.q("select body from core.comments where task_id = $1", [second?.id])).map((c) => String(c.body)).join("\n");
  expect(missingComment).toContain(`${gone}: the file was no longer available when the task was filed`);
}, 120_000);

test("a later routed message in the same pending route attaches its files to the route's existing task", async () => {
  h = await intakeWorld();
  const x = h;
  const api = x.core.sources;
  if (!api) throw new Error("the slack stand-in's source did not load");
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T1', '2020-01-01')", [x.ws]);
    await tx.query("insert into mod_intake.rules (origin, match, action, key, name, source) values ('owner', $1, 'route:owner', 'slack|author|U2', 'Una', 'page:slack|author|U2')", [JSON.stringify({ connection: "slack", author: ["U2"] })]);
  });
  const push = (ts: string, data: Record<string, unknown>) =>
    api.push(x.ws, { source: "slack", account: "T1" }, { type: "events", payload: { account: "T1", channel: "C4", user: "U2", ts, text: "", data } }, { via: "webhook" });
  const ts1 = "1765000300.000100";
  const ts2 = "1765000300.000200";
  const firstKey = `slack:C4:${ts1}:F1`;
  const secondKey = `slack:C4:${ts2}:F2`;
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'slack', $2, 'first.png', 'image/png', convert_to('first bytes', 'UTF8')), ($1, 'slack', $3, 'second.png', 'image/png', convert_to('second bytes', 'UTF8'))", [x.ws, firstKey, secondKey]);
  // Both messages are in the same thread and are routed before Intake is handed either: both settle as route
  // filings under the same route key, so the second message's files must be tracked separately.
  await holdModule(x, "intake");
  await push(ts1, { thread: "thread-root", files: [{ key: firstKey, name: "first.png" }] });
  await push(ts2, { thread: "thread-root", files: [{ key: secondKey, name: "second.png" }, { name: "huge.mov", why: "over 10 MB, the most a task can hold" }] });
  const marker = "source:slack:C4:thread-root";
  await routed(x);
  await drainModule(x, "intake");
  const [task] = await x.q("select t.id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1", [marker]);
  expect(await x.q("select count(distinct task_id)::int as n from core.task_markers where marker like 'source:slack:C4:%'")).toEqual([{ n: 1 }]);
  expect(await x.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1 order by name", [task?.id])).toEqual([
    { name: "first.png", text: "first bytes" },
    { name: "second.png", text: "second bytes" },
  ]);
  const comments = (await x.q("select body from core.comments where task_id = $1 order by at", [task?.id])).map((c) => String(c.body)).join("\n");
  expect(comments).toContain("huge.mov: over 10 MB, the most a task can hold");
}, 120_000);

test("an agent-decided task carries its staged file and the source's omitted file as a limitation", async () => {
  h = await intakeWorld();
  const x = h;
  const api = x.core.sources;
  if (!api) throw new Error("the slack stand-in's source did not load");
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T1', '2020-01-01')", [x.ws]);
  });
  const ts = "1765000200.000100";
  const key = `slack:C3:${ts}:F9`;
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'slack', $2, 'report.pdf', 'application/pdf', convert_to('pdf bytes', 'UTF8'))", [x.ws, key]);
  await api.push(x.ws, { source: "slack", account: "T1" }, { type: "events", payload: { account: "T1", channel: "C3", user: "U7", ts, text: "see attached", data: { files: [{ key, name: "report.pdf" }, { name: "missing.jpg", why: "couldn't be downloaded from Slack" }] } } }, { via: "webhook" });
  const item = `slack:C3:${ts}`;
  await settledOn(x, "the message waits for judgment", async () => (await rows(x, "select 1 from intake.items where id = $1 and state = 'queued'", [item])).length === 1);
  const { id } = await fileFor(x, item, "");
  expect(await x.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [id])).toEqual([{ name: "report.pdf", text: "pdf bytes" }]);
  const comments = (await x.q("select body from core.comments where task_id = $1", [id])).map((c) => String(c.body)).join("\n");
  expect(comments).toContain("missing.jpg: couldn't be downloaded from Slack");
}, 120_000);

test("a triage note carries its message's staged file and omission reasons to the existing task", async () => {
  h = await intakeWorld();
  const x = h;
  const api = x.core.sources;
  if (!api) throw new Error("the slack stand-in's source did not load");
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T1', '2020-01-01')", [x.ws]);
  });
  const push = (at: string, text: string, data: Record<string, unknown>) =>
    api.push(x.ws, { source: "slack", account: "T1" }, { type: "events", payload: { account: "T1", channel: "C5", user: "U7", ts: at, text, data } }, { via: "webhook" });
  const firstTs = "1765000400.000100";
  await push(firstTs, "first", {});
  const first = await fileFor(x, `slack:C5:${firstTs}`, "");
  const secondTs = "1765000400.000200";
  const key = `slack:C5:${secondTs}:F5`;
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'slack', $2, 'requested.png', 'image/png', convert_to('requested bytes', 'UTF8'))", [x.ws, key]);
  await push(secondTs, "here is the requested screenshot", { files: [{ key, name: "requested.png" }, { name: "big.mov", why: "over 10 MB, the most a task can hold" }] });
  const item = `slack:C5:${secondTs}`;
  await settledOn(x, "the note item waits for judgment", async () => (await rows(x, "select 1 from intake.items where id = $1 and state = 'queued'", [item])).length === 1);
  await settledOn(x, "the dispatcher claims the note item", async () => (await rows(x, "select 1 from intake.items where id = $1 and claim is not null", [item])).length === 1);
  const ref = { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: `run-${randomUUID()}`, fence: 1, authority: "external" } as never;
  const call = (tool: string, args: unknown) => x.host.workers.invoke("intake", `tool:intake.${tool}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ref });
  expect(await call("intake_items", {})).toMatchObject({ ok: true, value: { items: expect.arrayContaining([expect.objectContaining({ item })]) } });
  expect(await call("intake_decide", { decisions: [{ item, outcome: "note", task: first.number, text: "Here is the requested screenshot." }] })).toMatchObject({ ok: true, value: { decided: 1 } });
  await settledOn(x, "the note attaches its file to the existing task", async () => (await x.q("select 1 from core.attachments where task_id = $1 and name = 'requested.png'", [first.id])).length === 1);
  expect(await x.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [first.id])).toEqual([{ name: "requested.png", text: "requested bytes" }]);
  const comments = (await x.q("select body from core.comments where task_id = $1 order by at", [first.id])).map((c) => String(c.body)).join("\n");
  expect(comments).toContain("Here is the requested screenshot.");
  expect(comments).toContain("big.mov: over 10 MB, the most a task can hold");
}, 120_000);

test("a multi-hundred-event burst drains through batched pages: one intake.due per page, not one per event", async () => {
  h = await intakeWorld();
  const x = h;
  // A leave rule for Drive files keeps the burst on delivery and Intake's own passes (no agent runs needed).
  await rows(x, "insert into intake.rules (origin, match, action, source) values ('owner', $1, 'leave', 'test:drive-leave')", [JSON.stringify({ connection: "google_workspace", kind: ["drive_file"] })]);
  const total = 250;
  // The burst lands in one transaction, as a history backfill page does, so Intake's pages are full.
  await x.tx(async (w) => {
    for (let i = 0; i < total; i++) {
      await append(w.tx, w.ws, { source: "google_workspace", sourceId: `google_workspace:owner@example.com:burst${i}`, kind: "drive_file", actor: sender("google_workspace", "dana@acme.com"), body: { connection: "google_workspace", resource: "owner@example.com", id: `owner@example.com:burst${i}`, thread: `burst-t${i}`, author: "dana@acme.com", text: "Q4 doc" } });
    }
  });
  const pages = Math.ceil(total / 50);
  const settled = async () => (await rows(x, "select count(*)::int as n from intake.processed where object like 'google_workspace:owner@example.com:burst%'"))[0]?.n === total;
  // A bounded number of consumer passes drains the whole backlog.
  let passes = 0;
  for (; passes < pages * 2 + 2 && !(await settled()); passes++) await x.core.pass();
  expect(await settled()).toBe(true);
  expect(passes).toBeLessThan(pages * 2 + 2);
  expect(await rows(x, "select count(*)::int as n from intake.inbox")).toEqual([{ n: 0 }]);
  // One wake per batch page plus the dispatcher's continuation wake, never one per event.
  const dues = Number((await x.q("select count(*)::int as n from events.log where workspace_id = $1 and source = 'intake' and kind = 'intake.due'", [x.ws]))[0]?.n);
  expect(dues).toBeGreaterThan(0);
  expect(dues).toBeLessThanOrEqual(pages * 2);
}, 120_000);
