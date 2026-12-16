// Intake's filings end to end on the real kernel (C4): code files and closes what its rules and the agent decided, under
// filing keys the core alone answers for; a filing is settled only when the core shows it; and an upgrade carries every
// association Intake kept on its own into the core.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { append } from "../../../src/events/index.ts";
import { close, comment, createTask } from "../../../src/work/index.ts";
import { AgentId, AttemptId, type Actor } from "../../../src/kinds/index.ts";
import { until } from "../../../test/until.ts";
import { routeKey } from "../src/subscriber.ts";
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
const label = (n: number) => ({ resource: "owner@example.com", id: `a:t9:label:${n}`, object: "owner@example.com:t9", thread: "t9", data: { label: "Aiden" } });
const settledOn = (x: IW, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });
const filedUnder = (x: IW, key: string) => x.q("select t.id, t.status, t.labels, t.assignee_user_id is not null as owner from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1 and m.filer = 'intake'", [key]);

test("the Aiden label files the owner's task in code and its removal closes it; nothing waits on an agent run", async () => {
  h = await intakeWorld();
  const x = h;
  const key = routeKey("gmail:label:t9");
  await post(x, "google_workspace", "label_added", label(1));
  await settledOn(x, "code files the labelled thread's task", async () => (await filedUnder(x, key)).length === 1);
  const [task] = await filedUnder(x, key);
  expect(task).toMatchObject({ status: "open", owner: true, labels: ["email", "todo"] });
  // No judgment was asked for: the rules decided it.
  expect(await rows(x, "select 1 from intake.items where state = 'queued'")).toEqual([]);
  // The filing is settled once the core shows it.
  await settledOn(x, "the filing is settled", async () => (await rows(x, "select 1 from intake.items where filings <> '[]'")).length === 0);
  await post(x, "google_workspace", "label_removed", label(2));
  await settledOn(x, "the removal closes it", async () => (await filedUnder(x, key))[0]?.status === "cancelled");
}, 120_000);

test("a note never lands on a closed task: the conversation's later message is judged with that task named", async () => {
  h = await intakeWorld();
  const x = h;
  // The conversation's task, filed by Intake and since closed (an `on_task` Intake missed changes nothing: the core is the truth).
  const id = await x.tx((w) => createTask(w, { title: "Email from Dana", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", markers: ["source:gmail:t1"], file: { key: "intake:conv:t1", filer: "intake", evidence: { conv: "gmail:t1", author: "dana@acme.com" } } }));
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  await post(x, "google_workspace", "message", { resource: "owner@example.com", id: "owner@example.com:m2", thread: "t1", author: "dana@acme.com", author_name: "Dana", text: "One more thing" });
  await settledOn(x, "the message is judged", async () => (await rows(x, "select 1 from intake.processed where object = 'google_workspace:owner@example.com:m2'")).length === 1);
  expect(await rows(x, "select action from intake.processed where object = 'google_workspace:owner@example.com:m2'")).toEqual([{ action: "judge" }]);
  expect(await rows(x, "select state, hint->>'closed_task' as closed from intake.items where id = 'google_workspace:owner@example.com:m2'")).toEqual([{ state: "queued", closed: expect.any(String) }]);
  expect(await x.q("select 1 from core.comments where task_id = $1 and body like '%wrote%'", [id])).toEqual([]);
}, 120_000);

test("a note the core refuses on a task closed meanwhile sends the item to judgment", async () => {
  h = await intakeWorld();
  const x = h;
  const id = await x.tx((w) => createTask(w, { title: "Email from Dana", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", markers: ["source:gmail:t3"], file: { key: "intake:conv:t3", filer: "intake" } }));
  await post(x, "google_workspace", "message", { resource: "owner@example.com", id: "owner@example.com:m3", thread: "t3", author: "dana@acme.com", text: "the date moved to Friday" });
  // No bare "someone wrote" lands: the message is judged with the open task named, and the agent's own note is what lands.
  await settledOn(x, "the dispatcher asks for judgment", async () => (await rows(x, "select 1 from intake.items where id = 'google_workspace:owner@example.com:m3' and claim is not null")).length === 1);
  expect(await x.q("select 1 from core.comments where task_id = $1", [id])).toEqual([]);
  const [t] = await x.q("select number from core.tasks where id = $1", [id]);
  const ref = { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: `run-${randomUUID()}`, fence: 1, authority: "external" } as never;
  const call = (tool: string, args: unknown) => x.host.workers.invoke("intake", `tool:intake.${tool}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ref });
  expect(await call("intake_items", {})).toMatchObject({ ok: true, value: { items: [expect.objectContaining({ item: "google_workspace:owner@example.com:m3", open_task: String(t?.number) })] } });
  expect(await call("intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:m3", outcome: "note", task: Number(t?.number), text: "The date moved to Friday." }] })).toMatchObject({ ok: true, value: { decided: 1 } });
  await settledOn(x, "the note is sent", async () => (await rows(x, "select 1 from intake.items where id = 'google_workspace:owner@example.com:m3' and hint ? 'noted'")).length === 1);
  // The race: the task closes between the note's lookup and its apply. The core refuses the note on the closed task and tells
  // Intake, which judges the item again.
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  const [d] = await rows(x, "select hint->>'noted' as noted from intake.items where id = 'google_workspace:owner@example.com:m3'");
  const position = String(d?.noted).slice(0, String(d?.noted).lastIndexOf(":"));
  await x.tx((w) => append(w.tx, w.ws, { source: "intake", sourceId: "sub:test:comment:refused", kind: "comment.outcome", actor: { kind: "system" }, body: { position, task: id, outcome: "refused", why: "the task is done" } }));
  await settledOn(x, "the item is judged", async () => (await rows(x, "select state from intake.items where id = 'google_workspace:owner@example.com:m3'"))[0]?.state === "queued");
  // The agent is told which task closed, by its number.
  expect(await rows(x, "select (hint->>'closed_task')::int as closed from intake.items where id = 'google_workspace:owner@example.com:m3'")).toEqual([{ closed: Number(t?.number) }]);
}, 120_000);

test("an owed filing the core refuses stays owed and is asked again, never dropped", async () => {
  h = await intakeWorld();
  const x = h;
  const key = routeKey("slack:C5:1765000000.000100");
  // A teammate's filing for an agent the kernel does not know (removed since the rule decided): the kernel refuses it.
  const ev = { connection: "slack", resource: "C5", id: "C5:1765000000.000100", kind: "message", author: "U3" };
  const op = { op: "create", key, position: "1", agent: "ghost", title: "Slack from Sam", body: "Routed by a rule.", markers: ["source:slack:C5:1765000000.000100"], evidence: { conv: "slack:C5:1765000000.000100" } };
  await rows(x, "insert into intake.items (id, conv, ev, state, outcome, filings, next_at) values ('route:slack:C5:1765000000.000100', 'slack:C5:1765000000.000100', $1, 'decided', 'agent:ghost', $2, now())", [JSON.stringify(ev), JSON.stringify([op])]);
  const tick = (slot: string) => x.tx((w) => append(w.tx, w.ws, { source: "intake", sourceId: `tick:work:${slot}`, kind: "intake.tick", actor: { kind: "system" }, body: { name: "work", slot } }));
  const owed = () => rows(x, "select fails, filings from intake.items where id = 'route:slack:C5:1765000000.000100'");
  await tick("a");
  await settledOn(x, "the filing was asked, refused and is still owed", async () => Number((await owed())[0]?.fails) >= 2 && (await x.q("select 1 from core.dispositions where why like '%no agent ghost%'")).length >= 1);
  expect(((await owed())[0]?.filings as unknown[]).length).toBe(1);
  // The rule's teammate is back (here: the filing names one the kernel knows); the next look after the backoff files it.
  await rows(x, "update intake.items set filings = jsonb_set(filings, '{0,agent}', '\"engineer\"'), next_at = now() where id = 'route:slack:C5:1765000000.000100'");
  await tick("b");
  await settledOn(x, "the teammate's task is filed", async () => (await filedUnder(x, key)).length === 1);
  // Its next look (after the backoff) reads it back from the core and settles it.
  await rows(x, "update intake.items set next_at = now() where id = 'route:slack:C5:1765000000.000100'");
  await tick("c");
  await settledOn(x, "and the filing settled", async () => ((await owed())[0]?.filings as unknown[]).length === 0);
}, 120_000);

test("the owner's comment on a task Intake filed wakes the inbox agent, as when the agent filed it", async () => {
  h = await intakeWorld();
  const x = h;
  const id = await x.tx((w) => createTask(w, { title: "Reply to Dana", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", markers: ["source:gmail:t5"], file: { key: "intake:conv:t5", filer: "intake" } }));
  await x.tx((w) => comment(w, id, { body: "Done this already?", by: { kind: "user", user: x.ownerId } }));
  // The reply the owner wrote on it wakes the inbox agent with the owner's authority, not the system wake's.
  await settledOn(x, "the inbox agent is asked to read it, as the owner's", async () => (await x.q("select 1 from core.inputs where body->'body'->>'kind' = 'intake.owner_replied' and authority = 'owner'")).length === 1);
}, 120_000);

test("an agent's plain marker is no filing: it neither dedupes Intake's filing nor lets Intake close it", async () => {
  h = await intakeWorld();
  const x = h;
  const key = routeKey("gmail:label:t9");
  // An agent set the same string as a plain marker on a task of its own.
  const mine = await x.tx((w) => createTask(w, { title: "Someone else's", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", markers: [key] }));
  await post(x, "google_workspace", "label_added", label(1));
  await settledOn(x, "Intake files its own task", async () => (await filedUnder(x, key)).length === 1);
  await post(x, "google_workspace", "label_removed", label(2));
  await settledOn(x, "Intake's filing closes", async () => (await filedUnder(x, key))[0]?.status === "cancelled");
  expect(await x.q("select status from core.tasks where id = $1", [mine])).toEqual([{ status: "open" }]);
}, 120_000);

test("an upgrade carries Intake's conversation tasks into core filings; a fresh install has nothing to carry", async () => {
  h = await intakeWorld();
  const x = h;
  // The carry-forward block of the core migration, run again as an upgrade would run it.
  const sql = readFileSync(new URL("../../../test/fixtures/squashed-migrations/202612101900_task_filings.sql", import.meta.url), "utf8");
  const migration = sql.slice(sql.indexOf("do $carry$"));
  // Fresh: the carry-forward finds nothing and writes nothing.
  await x.db.owner.pool.query(migration);
  expect(await x.q("select count(*)::int as n from core.task_markers where filer is not null")).toEqual([{ n: 0 }]);
  // An install that ran Intake before filings (its own conversation tables, since dropped, as they were then): its markers
  // name tasks the inbox agent filed, by number.
  await x.db.owner.pool.query(`create table mod_intake.markers (conv text primary key, task text not null, key text, author text, account text, name text, open boolean not null default true, at timestamptz not null default now());
    create table mod_intake.tasks (number text primary key, id uuid not null);
    create table mod_intake.routed (marker text primary key, agent text not null, at timestamptz not null default now())`);
  const agent = AgentId.parse((await x.q("select id from core.agents where key = 'inbox-agent'"))[0]?.id);
  const legacy = AttemptId.parse("legacy");
  const id = await x.tx((w) => createTask(w, { title: "Reply to Dana", assignee: { user: x.ownerId }, by: { kind: "agent", agent, attempt: legacy }, authority: "external", markers: ["source:gmail:t1"] }));
  const [t] = await x.q("select number from core.tasks where id = $1", [id]);
  const closedId = await x.tx((w) => createTask(w, { title: "Old one", assignee: { user: x.ownerId }, by: { kind: "agent", agent, attempt: legacy }, authority: "external", markers: [] }));
  await x.tx((w) => close(w, closedId, "done", { kind: "system" }));
  const [c] = await x.q("select number from core.tasks where id = $1", [closedId]);
  // A conversation the owner's own task tracks (a note target, not Intake's filing) gets its marker but no filing.
  const owners = await x.tx((w) => createTask(w, { title: "The owner's", assignee: { user: x.ownerId }, by: { kind: "user", user: x.ownerId }, authority: "owner", markers: [] }));
  const [o] = await x.q("select number from core.tasks where id = $1", [owners]);
  await rows(x, "insert into intake.tasks (number, id) values ($1, $2), ($3, $4), ($5, $6)", [String(t?.number), id, String(c?.number), closedId, String(o?.number), owners]);
  await rows(x, "insert into intake.markers (conv, task, key, author, account, name, open) values ('gmail:t1', $1, 'google_workspace|author|dana@acme.com', 'dana@acme.com', 'owner@example.com', 'Dana', true), ('slack:pin:C1:1', $1, null, null, null, null, true), ('gmail:t2', $2, null, 'eve@acme.com', null, null, false), ('gmail:t4', $3, null, null, null, null, true)", [String(t?.number), String(c?.number), String(o?.number)]);
  await x.db.owner.pool.query(migration);
  const filings = await x.q("select task_id, filer, role, evidence from core.task_markers where filer is not null order by task_id, marker");
  expect(filings).toEqual(expect.arrayContaining([
    { task_id: id, filer: "intake", role: "owner", evidence: { conv: "gmail:t1", key: "google_workspace|author|dana@acme.com", author: "dana@acme.com", account: "owner@example.com", name: "Dana" } },
    { task_id: id, filer: "intake", role: "owner", evidence: { conv: "slack:pin:C1:1" } },
    { task_id: closedId, filer: "intake", role: "owner", evidence: { conv: "gmail:t2", author: "eve@acme.com" } },
  ]));
  expect(filings.some((f) => f.task_id === owners)).toBe(false);
  // Every association is findable by its conversation, the pin's second one included.
  expect(await x.q("select marker from core.task_markers where task_id = $1 and filer is null order by marker", [id])).toEqual([{ marker: "source:gmail:t1" }, { marker: "source:slack:pin:C1:1" }]);
  expect(await x.q("select marker from core.task_markers where task_id = $1", [owners])).toEqual([{ marker: "source:gmail:t4" }]);
  // Running it again changes nothing.
  const before = await x.q("select count(*)::int as n from core.task_markers");
  await x.db.owner.pool.query(migration);
  expect(await x.q("select count(*)::int as n from core.task_markers")).toEqual(before);
}, 120_000);
