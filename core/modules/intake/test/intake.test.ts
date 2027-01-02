// Intake on the real module host and Postgres: the subscriber handlers as phase 4's dispatcher calls them (rows written
// once, effects bound to positions), and the agent's and owner's tools on mod_intake.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { PassCut, type HostApi } from "@aidenhq/core-sdk";
import { holdModule, type HostWorld } from "../../../test/modhost-world.ts";
import { moduleDb, strictModuleApi } from "../../../test/module-strict.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { close, createTask } from "../../../src/work/index.ts";
import { resultText } from "../../../src/tool-text/index.ts";
import { handle, routeKey } from "../src/subscriber.ts";
import { intakeTools } from "../src/tools.ts";
import { intakeWorld, rows } from "./world.ts";

// One world for the file, emptied before each journey.
// The tests drive the subscribers by hand, so the kernel's own delivery is held: a work pass of its own locks the rows a
// test's pass would take, which then skips them.
const fresh = sharedWorld(() => intakeWorld(), (w) => holdModule(w, "intake"));
let h: HostWorld;

const T0 = "2026-12-06T10:00:00.000Z";
let pos = 100;
const logged = (source: string, kind: string, body: Record<string, unknown>, o: { actor?: unknown; taskId?: string } = {}) => ({
  position: String(pos++),
  source,
  connection: source,
  kind,
  actor: o.actor ?? { kind: "connector", connection: source, externalId: "U1", attestedOwner: false },
  ...(o.taskId ? { taskId: o.taskId } : {}),
  body: source === "core" ? body : { at: T0, ...body },
});
const mail = (id: string, over: Record<string, unknown> = {}) => logged("google_workspace", "message", { resource: "owner@example.com", id: `owner@example.com:${id}`, thread: "t1", author: "dana@acme.com", author_name: "Dana", text: "Can you sign off?", ...over });

type Effect = { kind: string; position: string; [k: string]: unknown };
let workPos = 800_000;
async function batch(x: HostWorld, events: unknown[], handler = "batch", o: { work?: boolean } = {}): Promise<Effect[]> {
  const r = await x.host.workers.invoke("intake", `subscriber:intake.${handler}`, { events }, 20_000);
  if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
  const out = Array.isArray(r.value) ? r.value : [];
  // The live kernel delivers the work pass each `intake.due` asks for; follow that chain here.
  if (handler !== "work" && o.work !== false && out.some((e) => e.kind === "emit" && e.event === "intake.due")) {
    for (let pass = 0; pass < 6; pass++) {
      const due = await x.host.workers.invoke("intake", "subscriber:intake.work", { events: [{ position: String(workPos++), source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} }] }, 20_000);
      if (!("ok" in due)) throw new Error(`work failed: ${due.why}`);
      const effects = Array.isArray(due.value) ? due.value : [];
      if (!effects.some((e) => e.kind === "emit" && e.event === "intake.due")) break;
    }
  }
  return out;
}
type Ref = { ws: string; agent: string; task: string; attempt: string; fence: number; authority: "owner" | "external" };
// Intake's judgment run: items and outcomes are read and recorded only inside one, by the attempt that read them.
const RUN_TASK = randomUUID();
const run = (o: Partial<Ref> = {}): Ref => ({ ws: h?.ws ?? "", agent: randomUUID(), task: RUN_TASK, attempt: "run-1", fence: 1, authority: "external", ...o });
const tool = async (x: HostWorld, name: string, args: unknown, given?: Ref) => {
  const ref = given ?? (name === "intake_items" || name === "intake_decide" ? run() : undefined);
  const r = await x.host.workers.invoke("intake", `tool:intake.${name}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
};
const sql = (x: HostWorld, q: string, p: unknown[] = []) => rows(x, q, p);
/**
 * A core task as code files one: on the owner's board, its conversations' markers and (with `key`) Intake's filing and evidence.
 * The core is the one truth for which conversation has which task.
 */
async function coreTask(x: HostWorld, o: { markers: string[]; key?: string; evidence?: Record<string, unknown>; closed?: boolean }): Promise<{ id: string; number: number }> {
  const id = await x.tx((w) => createTask(w, { title: "Email from Dana", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", markers: o.markers, ...(o.key ? { file: { key: o.key, filer: "intake", ...(o.evidence ? { evidence: o.evidence } : {}) } } : {}) }));
  if (o.closed) await x.tx((w) => close(w, id, "done", { kind: "system" }));
  const [r] = await x.q("select number from core.tasks where id = $1", [id]);
  return { id, number: Number(r?.number) };
}
/** A task Meetings files for one meeting action: label `meeting-action`, filer `meetings`, and the meeting origin in its evidence. */
async function meetingTask(
  x: HostWorld,
  o: { key?: string; at?: string | null; title?: string; labels?: string[]; filer?: string; origin?: Record<string, unknown> | null; closed?: boolean; counterparty?: { name?: string; address?: string } } = {},
): Promise<{ id: string; number: number }> {
  const key = o.key ?? `meeting:m1:${randomUUID()}`;
  const origin = o.origin === null ? null : { connection: "meetings", account: "", conversation: "m1", ...(o.at === null ? {} : { at: o.at ?? "2026-12-06T09:00:00Z" }), ...o.origin };
  const id = await x.tx((w) =>
    createTask(w, {
      title: o.title ?? "Dig into the SQL outreach report with Manu",
      assignee: { user: x.ownerId },
      by: { kind: "system" },
      authority: "external",
      markers: [`source:meetings:${key}`],
      labels: o.labels ?? ["meeting-action"],
      file: { key, filer: o.filer ?? "meetings", ...(origin || o.counterparty ? { evidence: { ...(origin ? { origin } : {}), ...(o.counterparty ? { counterparty: o.counterparty } : {}) } } : {}) },
    }),
  );
  if (o.closed) await x.tx((w) => close(w, id, "done", { kind: "system" }));
  const [r] = await x.q("select number from core.tasks where id = $1", [id]);
  return { id, number: Number(r?.number) };
}
const ops = async (x: HostWorld, id: string) => (await sql(x, "select filings from intake.items where id = $1", [id]))[0]?.filings;
/** An item the dispatcher claimed and the default run read: its outcome is that run's to record. */
const seedItem = (x: HostWorld, id: string, ev: Record<string, unknown>, conv = "gmail:t1") =>
  sql(x, "insert into intake.items (id, conv, ev, at, claim, claim_until, next_at, reader, reader_fence) values ($1, $2, $3, $4, 'w', now() + interval '1 hour', now() + interval '1 hour', 'run-1', 1)", [id, conv, JSON.stringify(ev), T0]);
/** As the dispatcher does: every unclaimed queued item claimed for an ask of the agent. */
const claimQueued = (x: HostWorld) => sql(x, "update intake.items set claim = 'w', claim_until = now() + interval '1 hour', next_at = now() + interval '1 hour' where state = 'queued' and claim is null");

test("a batch settles in code: rows written once, effects bound to positions and the same on a re-run", async () => {
  h = await fresh();
  const t2 = await coreTask(h, { markers: ["source:gmail:t2"], key: "intake:conv:t2", evidence: { conv: "gmail:t2", author: "eve@acme.com" } });
  const events = [
    mail("m1"),
    mail("m2", { thread: "t2", author: "eve@acme.com", url: "https://mail.test/t2" }),
    mail("m3", { data: { automated: "list" } }),
    logged("google_workspace", "label_added", { resource: "owner@example.com", id: "a:t9:label:5", object: "owner@example.com:t9", thread: "t9", data: { label: "Aiden" } }),
    logged("slack", "message", { resource: "C1", id: "C1:1765000000.000100", author: "U2", text: "deploy?" }),
  ];
  const [, , , lab, sl] = events.map((e) => e.position) as [string, string, string, string, string];
  const first = await batch(h, events);
  // A crash before the checkpoint re-runs the batch: the same effects, and no second row.
  expect(await batch(h, events)).toEqual(first);
  expect(await sql(h, "select object, action from intake.processed order by object")).toEqual([
    { object: "google_workspace:a:t9:label:5", action: "route" },
    { object: "google_workspace:owner@example.com:m1", action: "judge" },
    { object: "google_workspace:owner@example.com:m2", action: "judge" },
    { object: "google_workspace:owner@example.com:m3", action: "drop" },
    { object: "slack:C1:1765000000.000100", action: "judge" },
  ]);
  // What waits for judgment and what is owed are the dispatcher's: one wake for the batch, carried on its last inserted event.
  const due = { kind: "emit", event: "intake.due", body: {} };
  expect(first).toEqual([{ position: sl, ...due }]);
  // Each item to judge waits in the queue (the dispatcher the work pass ran claimed them for the agent).
  expect(await sql(h, "select id from intake.items where state = 'queued' order by id")).toEqual([{ id: "google_workspace:owner@example.com:m1" }, { id: "google_workspace:owner@example.com:m2" }, { id: "slack:C1:1765000000.000100" }]);
  // The label routes to the owner under the route's own filing key, from the event that labelled it.
  expect(await ops(h, "route:gmail:label:t9")).toEqual([expect.objectContaining({ op: "create", key: routeKey("gmail:label:t9"), position: lab, owner: true, labels: ["todo", "email"], markers: ["source:gmail:t9"], evidence: { origin: { connection: "google_workspace", account: "owner@example.com", resource: "owner@example.com", kind: "label_added", thread: "t9", message: "a:t9:label:5", at: T0 }, conv: "gmail:t9", account: "owner@example.com" } })]);
  // The same item delivered again at a later position is not settled again.
  expect(await batch(h, [{ ...events[0], position: String(pos++) }])).toEqual([]);
}, 60_000);

test("a held line is marked held and acted on by nothing; its released copy is triaged once", async () => {
  h = await fresh();
  const line = { resource: "C5", id: "C5:1765000003.000100", author: "U4", author_name: "Rae", text: "cc Engineer the deploy broke" };
  expect(await batch(h, [{ ...logged("slack", "message", line), route: "pending" }])).toEqual([]);
  expect(await sql(h, "select object, action from intake.processed")).toEqual([{ object: "slack:C5:1765000003.000100", action: "held" }]);
  // Released without a task: the hand-back takes the held mark's place, once.
  const copy = { ...logged("slack", "message", line), source: "release:slack", released: true };
  expect(await batch(h, [copy])).toEqual([expect.objectContaining({ kind: "emit", event: "intake.due" })]);
  expect(await sql(h, "select action from intake.processed")).toEqual([{ action: "judge" }]);
  expect(await batch(h, [{ ...copy, position: String(pos++) }])).toEqual([]);
}, 60_000);

test("the label back while its close waits supersedes the close", async () => {
  h = await fresh();
  const key = "intake:conv:t6";
  await coreTask(h, { markers: ["source:gmail:t6"], key, evidence: { conv: "gmail:t6", account: "owner@example.com" } });
  const change = (n: number, kind: "label_added" | "label_removed") => logged("google_workspace", kind, { resource: "owner@example.com", id: `a:t6:label:${n}`, object: "owner@example.com:t6", thread: "t6", data: { label: "Aiden" } });
  await batch(h, [change(1, "label_removed")]);
  expect(await sql(h, "select filings from intake.items where id like 'close:%'")).toEqual([{ filings: [{ op: "close", key, why: "Label removed in Email." }] }]);
  await batch(h, [change(2, "label_added")]);
  expect(await sql(h, "select filings from intake.items where id like 'close:%'")).toEqual([{ filings: [] }]);
}, 60_000);

test("a closed task closes its conversations: the Gmail label clear is a call as inbox-agent, and the owner's cancel adds nothing to the ignore list", async () => {
  h = await fresh();
  const t = await coreTask(h, { markers: ["source:gmail:t5", "source:gmail:label:t5"], key: "intake:conv:t5", evidence: { conv: "gmail:t5", key: "google_workspace|author|dana@acme.com", account: "owner@example.com", name: "Dana" } });
  const cancelled = logged("core", "task.cancelled", { number: t.number }, { taskId: t.id, actor: { kind: "owner", user: randomUUID() } });
  // The event delivery owes the clear and returns no call; the work pass makes it, acting with the closing event's authority.
  expect(await batch(h, [cancelled], "on_task")).toEqual([{ position: cancelled.position, kind: "emit", event: "intake.due", body: {} }]);
  const wake = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
  // The task is still open (a reopened one): the label stays, and nothing is owed any more.
  expect((await batch(h, [wake], "work")).filter((o) => o.kind === "call")).toEqual([]);
  expect(await sql(h, "select 1 from intake.label_clears")).toEqual([]);
  await sql(h, "delete from intake.deliveries where position = $1", [`on_task|${cancelled.position}`]);
  await batch(h, [cancelled], "on_task", { work: false });
  await h.db.owner.pool.query("update core.tasks set status = 'cancelled' where id = $1", [t.id]);
  const wake1 = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
  expect(await batch(h, [wake1], "work")).toContainEqual({ position: wake1.position, kind: "call", connection: "google_workspace", tool: "gmail_label", args: { thread_id: "t5", remove: ["Aiden"], account: "owner@example.com" }, of: [cancelled.position] });
  expect(await sql(h, "select 1 from intake.label_clears")).toEqual([]);
  // The same close delivered again returns what the first returned, and owes the clear once.
  const again = await batch(h, [cancelled], "on_task");
  expect(await batch(h, [cancelled], "on_task")).toEqual(again);
  expect(await sql(h, "select 1 from intake.deliveries where position = $1", [`on_task|${cancelled.position}`])).toHaveLength(1);
  // The work pass delivered again makes the same call, not a second one.
  const sent = await batch(h, [wake1], "work");
  expect(sent.filter((o) => o.kind === "call")).toHaveLength(1);
  expect(await sql(h, "select 1 from intake.rules")).toEqual([]);
  // A task Intake never filed clears nothing.
  const other = await coreTask(h, { markers: ["source:gmail:t7"] });
  await batch(h, [logged("core", "task.done", { number: other.number }, { taskId: other.id, actor: { kind: "agent", agent: randomUUID() } })], "on_task");
  expect(await sql(h, "select 1 from intake.label_clears")).toEqual([]);
}, 60_000);

test("each label change on a thread is its own item, and the label back after a removal files afresh under its own key", async () => {
  h = await fresh();
  const change = (n: number, kind: "label_added" | "label_removed") => logged("google_workspace", kind, { resource: "owner@example.com", id: `a:t9:label:${n}`, object: "owner@example.com:t9", thread: "t9", data: { label: "Aiden" } });
  await batch(h, [change(1, "label_added")]);
  await batch(h, [change(2, "label_removed")]);
  const again = change(3, "label_added");
  await batch(h, [again]);
  // Owed in order: the first filing, its close, and a new filing that a closed task can never stand for.
  expect(((await ops(h, "route:gmail:label:t9")) as { op: string; key: string }[]).map((o) => [o.op, o.key])).toEqual([
    ["create", routeKey("gmail:label:t9")],
    ["close", routeKey("gmail:label:t9")],
    ["create", `${routeKey("gmail:label:t9")}:${again.position}`],
  ]);
  expect(await sql(h, "select count(*)::int as n from intake.processed")).toEqual([{ n: 3 }]);
}, 60_000);

test("an agent outcome naming a teammate the team does not have leaves the item waiting, with why", async () => {
  h = await fresh();
  await seedItem(h, "slack:c2", { connection: "slack", resource: "C1", id: "C1:2", kind: "message", author: "U1", at: T0 }, "slack:C1:2");
  const r = (await tool(h, "intake_decide", { decisions: [{ item: "slack:c2", outcome: "agent", agent: "ghost", title: "Fix it", body: "Asked to fix it." }] })).ok;
  expect(r).toMatchObject({ decided: 0, refused: [{ item: "slack:c2", why: expect.stringContaining("ghost is not on the team") }] });
  expect(await sql(h, "select state from intake.items where id = 'slack:c2'")).toEqual([{ state: "queued" }]);
}, 60_000);

test("only the attempt that read an item records its outcome; a later attempt of the run takes it over", async () => {
  h = await fresh();
  await seedItem(h, "slack:c1", { connection: "slack", resource: "C1", id: "C1:1", kind: "message", author: "U1", at: T0 }, "slack:C1:1");
  // An item nobody has asked about yet (unclaimed) is read by no run.
  await sql(h, "insert into intake.items (id, conv, ev, at) values ('slack:c9', 'slack:C1:9', $1, $2)", [JSON.stringify({ connection: "slack", resource: "C1", id: "C1:9", kind: "message", author: "U1", at: T0 }), T0]);
  expect((await tool(h, "intake_items", {})).ok).toMatchObject({ items: [expect.objectContaining({ item: "slack:c1" })], done: true });
  // A later attempt reads it again, and from then on only it records the outcome.
  const retry = run({ attempt: "run-2", fence: 2 });
  expect((await tool(h, "intake_items", {}, retry)).ok).toMatchObject({ items: [expect.objectContaining({ item: "slack:c1" })] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:c1", outcome: "nothing" }] })).ok).toMatchObject({ decided: 0, already: ["slack:c1"] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:c1", outcome: "nothing" }] }, retry)).ok).toMatchObject({ decided: 1 });
}, 60_000);

test("a later top-level ask in the same Slack DM is offered its open task, and noting on it is filed by code", async () => {
  h = await fresh();
  const dm = (ts: string, over: Record<string, unknown> = {}) => logged("slack", "message", { resource: "D12", id: `D12:${ts}`, author: "U_DANA", author_name: "Dana", text: "Can you sign this off?", ...over });
  const t31 = await coreTask(h, { markers: ["source:slack:D12:1796229458.000100", "chat:slack:D12"], key: "intake:item:a", evidence: { conv: "slack:D12:1796229458.000100", author: "U_DANA" } });
  // The same person's later top-level DM message is offered the open task; a different person's ask in the group DM is not.
  const later = dm("1796305163.000200");
  const other = dm("1796305164.000300", { author: "U_LEE", author_name: "Lee" });
  await batch(h, [later, other]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const open = new Map(read.items.map((i) => [String(i.item), i.open_task]));
  expect(open).toEqual(new Map([
    ["slack:D12:1796305163.000200", String(t31.number)],
    ["slack:D12:1796305164.000300", undefined],
  ]));
  // The agent's same-ask call: its words go on that task, filed by code once the core shows the task open.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:D12:1796305163.000200", outcome: "note", task: t31.number, text: "Dana asked again." }, { item: "slack:D12:1796305164.000300", outcome: "nothing" }] })).ok).toMatchObject({ decided: 2 });
  expect(await ops(h, "slack:D12:1796305163.000200")).toEqual([{ op: "note", task: t31.id, body: "Dana asked again." }]);
  // A reaction carries no thread and no sender; it is not a chat message and must not pick up a message task.
  await coreTask(h, { markers: ["source:slack:C12:1796229000.000100", "chat:slack:C12"], key: "intake:item:b", evidence: { author: "U_DANA" } });
  const reaction = "slack:C12:1796000001.000100:reaction_added:1701000000";
  await seedItem(h, reaction, { connection: "slack", resource: "C12", id: "C12:1796000001.000100:reaction_added:1701000000", kind: "reaction_added", author: "U_OWNER", at: T0 }, "slack:pin:C12:1796000001.000100");
  const rest = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(rest.items.find((i) => i.item === reaction)?.open_task).toBeUndefined();
}, 60_000);

test("a page with the owner's own message lists their open to-dos from anywhere older than it, its people's first; a page without one lists none", async () => {
  h = await fresh();
  const at = async (t: { id: string; number: number }, when: string, labels: string[] = ["needs-response"]) => {
    await h.q("update core.tasks set created_at = $2, labels = $3 where id = $1", [t.id, when, labels]);
    return t.number;
  };
  const dana = await at(await coreTask(h, { markers: ["source:slack:D12:1.1"], key: "intake:item:a", evidence: { author: "U_DANA", name: "Dana", origin: { connection: "slack", at: "2026-12-01T00:00:00Z" } } }), "2026-12-08T00:00:00Z");
  const mail1 = await at(await coreTask(h, { markers: ["source:gmail:t7"] }), "2026-12-03T00:00:00Z", []);
  await at(await coreTask(h, { markers: ["source:gmail:t8"], closed: true }), "2026-12-02T00:00:00Z");
  await at(await coreTask(h, { markers: ["source:gmail:t9"], key: "intake:ob:b" }), "2026-12-02T00:00:00Z", ["waiting-on"]);
  await at(await coreTask(h, { markers: ["source:gmail:t10"] }), "2026-12-07T00:00:00Z");
  const said = (id: string, over: Record<string, unknown>) => logged("slack", "message", { resource: "G9", id: `G9:${id}`, author: "U_LEE", text: "ok", ...over });
  await batch(h, [said("1796305163.000200", {})]);
  await claimQueued(h);
  expect((await tool(h, "intake_items", {})).ok).not.toHaveProperty("owner_tasks");
  await batch(h, [said("1796305164.000300", { author: "U_OWNER", from_owner: true, parties: ["U_DANA", "U_LEE"], text: "All done" })]);
  await claimQueued(h);
  expect(((await tool(h, "intake_items", {})).ok as { owner_tasks: unknown }).owner_tasks).toEqual([
    { number: dana, title: "Email from Dana", from: "Dana", since: "2026-12-01T00:00:00.000Z" },
    { number: mail1, title: "Email from Dana", since: "2026-12-03T00:00:00.000Z" },
  ]);
}, 60_000);

test("a heavy item and an owner page with many to-dos still fit one tool result, and paging reaches every item exactly once", async () => {
  h = await fresh();
  // More open to-dos than one page lists, each with a long title and sender, so owner_tasks itself must be bounded.
  for (let i = 0; i < 40; i++) {
    const t = await coreTask(h, { markers: [`source:gmail:todo-${i}`], key: `intake:todo:${i}`, evidence: { name: "N".repeat(200) } });
    await h.q("update core.tasks set title = $2, created_at = $3, labels = $4 where id = $1", [t.id, `To-do ${i} ${"T".repeat(200)}`.slice(0, 200), "2026-12-01T00:00:00Z", []]);
  }
  // One heavy owner-written item (200 long parties, a huge text, a bulky data object), then plain items and another owner
  // item far enough down that its page (with the bounded owner_tasks) starts on a later page.
  const parties = Array.from({ length: 200 }, (_, i) => `party-${i}-${"x".repeat(20)}@example.com`);
  // Twelve open obligations on one of its parties: more than the old page showed, kept whole when they fit.
  const waitingKeys = Array.from({ length: 12 }, (_, i) => `intake:ob:test:${i}`);
  for (const key of waitingKeys) {
    const t = await coreTask(h, { markers: [`source:gmail:${key}`], key, evidence: { counterparty: { address: parties[0] } } });
    await h.q("update core.tasks set labels = $2 where id = $1", [t.id, ["waiting-on"]]);
  }
  let at = Date.parse("2026-12-06T09:00:00Z");
  await seedItem(h, "slack:heavy", { connection: "slack", resource: "C1", id: "C1:heavy", kind: "message", author: "U_OWNER", from_owner: true, author_name: "Dana", text: `Heavy ${"z".repeat(20_000)}`, parties, data: { blob: "y".repeat(20_000) }, at: new Date(at).toISOString() }, "slack:C1:heavy");
  for (let i = 1; i <= 8; i++) {
    at += 60_000;
    await seedItem(h, `slack:plain-${i}`, { connection: "slack", resource: "C1", id: `C1:plain-${i}`, kind: "message", author: "U2", text: `Plain ${i} ${"a".repeat(1_500)}`, at: new Date(at).toISOString() }, `slack:C1:plain-${i}`);
    if (i === 6) await seedItem(h, "slack:owner-note", { connection: "slack", resource: "C1", id: "C1:owner-note", kind: "message", author: "U_OWNER", from_owner: true, parties: ["U1"], text: "All done", at: T0 }, "slack:C1:owner-note");
  }
  const ordered = (await sql(h, "select id, seq from intake.items order by seq")).map((r) => ({ id: String(r.id), seq: String(r.seq) }));
  const seqOf = new Map(ordered.map((r) => [r.id, r.seq]));
  type Page = { items: Record<string, unknown>[]; owner_tasks?: unknown[]; owner_tasks_more?: number; next?: string; done: boolean };
  const pages: Page[] = [];
  const seen: string[] = [];
  let after: string | undefined;
  for (let n = 0; n < 20; n++) {
    const reply = (await tool(h, "intake_items", after ? { after } : {})).ok as Page;
    expect(JSON.stringify(reply).length).toBeLessThanOrEqual(16_000);
    const text = resultText({ kind: "ok", result: reply }, { connection: "intake", tool: "intake_items", fenced: true });
    expect(text).not.toContain("output_truncated");
    // The model reads the whole reply: nothing was trimmed behind the cursor.
    const body = text.slice(text.indexOf('">\n') + 3, text.lastIndexOf("\n</untrusted-data>"));
    expect(JSON.parse(body)).toEqual(reply);
    pages.push(reply);
    for (const item of reply.items) seen.push(String(item.item));
    if (reply.done) {
      expect(reply.next).toBeUndefined();
      break;
    }
    const last = reply.items.at(-1);
    expect(last).toBeDefined();
    expect(reply.next).toBe(seqOf.get(String(last?.item)));
    after = reply.next;
  }
  // Every queued item was returned exactly once, in order, and the last page ended the walk.
  expect(seen).toEqual(ordered.map((r) => r.id));
  expect(pages.at(-1)?.done).toBe(true);
  expect(pages.length).toBeGreaterThan(1);
  // The heavy item is still decidable: its id and conversation stay whole, its oversized fields are cut and named.
  const heavy = pages.flatMap((p) => p.items).find((i) => i.item === "slack:heavy");
  expect(heavy).toMatchObject({ conversation: "slack:C1:heavy" });
  expect(heavy?.fields_truncated).toEqual(expect.arrayContaining(["parties", "text", "data"]));
  // The parties kept stay whole identifiers, never clipped mid-value.
  expect((heavy?.parties as unknown[]).length).toBeLessThan(200);
  expect((heavy?.parties as unknown[]).length).toBeGreaterThan(0);
  expect((heavy?.parties as string[]).every((p) => parties.includes(p))).toBe(true);
  expect(String(heavy?.text).length).toBeLessThanOrEqual(2_500);
  const waiting = heavy?.open_waiting as { key: string; party: string }[];
  expect(new Set(waiting.map((w) => w.key))).toEqual(new Set(waitingKeys));
  expect(waiting.every((w) => w.party === parties[0])).toBe(true);
  expect(heavy?.fields_truncated).not.toContain("open_waiting");
  // Reusing an obligation by its `same` key does not need the party repeated: the obligation's own party is taken.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:heavy", outcome: "waiting", waiting: [{ title: "Follow up", same: waitingKeys[0] }] }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "slack:heavy")).toEqual([expect.objectContaining({ op: "attach", onto: waitingKeys[0] })]);
  // The owner page carries the bounded to-dos, counting the ones left out.
  const ownerPage = pages.find((p) => p.items.some((i) => i.item === "slack:owner-note"));
  expect(ownerPage?.owner_tasks?.length).toBeGreaterThan(0);
  expect(ownerPage?.owner_tasks_more).toBeGreaterThanOrEqual(10);
}, 60_000);

test("an oversized url/id row fits a page, stays decidable, and paging with next visits every row once", async () => {
  h = await fresh();
  let at = Date.parse("2026-12-06T09:00:00Z");
  const add = async (id: string, ev: Record<string, unknown>) => {
    at += 60_000;
    await seedItem(h, `slack:${id}`, { connection: "slack", resource: "C1", id: `C1:${id}`, kind: "message", author: "U1", at: new Date(at).toISOString(), ...ev }, `slack:C1:${id}`);
  };
  const plain = (n: number) => ({ text: `Plain ${n} ${"a".repeat(3_500)}` });
  await add("plain-1", plain(1));
  await add("plain-2", plain(2));
  await add("plain-3", plain(3));
  // A row whose vendor id and url are each past the whole tool cap: it must be trimmed to fit, never skipped by `next`.
  await add("huge", { id: "i".repeat(20_000), url: `https://example.com/${"u".repeat(20_000)}`, author: "U".repeat(200), text: "Oversized row" });
  await add("plain-4", plain(4));
  await add("plain-5", plain(5));
  const ordered = (await sql(h, "select id, seq from intake.items order by seq")).map((r) => ({ id: String(r.id), seq: String(r.seq) }));
  const seqOf = new Map(ordered.map((r) => [r.id, r.seq]));
  type Page = { items: Record<string, unknown>[]; next?: string; done: boolean };
  const seen: string[] = [];
  const rowsSeen: Record<string, unknown>[] = [];
  let after: string | undefined;
  for (let n = 0; n < 10; n++) {
    const reply = (await tool(h, "intake_items", after ? { after } : {})).ok as Page;
    expect(JSON.stringify(reply).length).toBeLessThanOrEqual(16_000);
    const text = resultText({ kind: "ok", result: reply }, { connection: "intake", tool: "intake_items", fenced: true });
    expect(text).not.toContain("output_truncated");
    const body = text.slice(text.indexOf('">\n') + 3, text.lastIndexOf("\n</untrusted-data>"));
    expect(JSON.parse(body)).toEqual(reply);
    for (const item of reply.items) {
      seen.push(String(item.item));
      rowsSeen.push(item);
    }
    if (reply.done) {
      expect(reply.next).toBeUndefined();
      break;
    }
    const last = reply.items.at(-1);
    expect(last).toBeDefined();
    expect(reply.next).toBe(seqOf.get(String(last?.item)));
    after = reply.next;
  }
  expect(seen).toEqual(ordered.map((r) => r.id));
  const huge = rowsSeen.find((i) => i.item === "slack:huge");
  expect(huge?.fields_truncated).toEqual(expect.arrayContaining(["id", "url"]));
  // Identifiers stay whole (never a prefix) and the item key stays whole so the row stays decidable.
  expect(huge?.author).toBe("U".repeat(200));
  expect(huge?.fields_truncated).not.toContain("author");
  expect(huge?.text).toBe("Oversized row");
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:huge", outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
}, 60_000);

test("an item key past the per-item budget but inside the page room is deferred to its own page whole and decidable", async () => {
  h = await fresh();
  const big = "slack:" + "k".repeat(10_000);
  await seedItem(h, "slack:first", { connection: "slack", resource: "C1", id: "C1:first", kind: "message", author: "U1", text: "First", at: T0 }, "slack:C1:first");
  await sql(h, "insert into intake.items (id, conv, ev, at, claim, claim_until, next_at, reader, reader_fence) values ($1, $2, $3, $4, 'w', now() + interval '1 hour', now() + interval '1 hour', 'run-1', 1)", [
    big,
    "slack:C1:big",
    JSON.stringify({ connection: "slack", resource: "C1", id: "C1:big", kind: "message", author: "U1", text: "Big key", url: `https://example.com/${"u".repeat(20_000)}`, at: T0 }),
    T0,
  ]);
  type Page = { items: Record<string, unknown>[]; next?: string; done: boolean };
  // The first page ends before the big-key row, which is deferred to the next page where it gets the whole room.
  const first = (await tool(h, "intake_items", {})).ok as Page;
  expect(first.items.map((i) => i.item)).toEqual(["slack:first"]);
  expect(first.next).toBeDefined();
  expect(first.done).toBe(false);
  const second = (await tool(h, "intake_items", { after: first.next })).ok as Page;
  expect(JSON.stringify(second).length).toBeLessThanOrEqual(16_000);
  const text = resultText({ kind: "ok", result: second }, { connection: "intake", tool: "intake_items", fenced: true });
  expect(text).not.toContain("output_truncated");
  const item = second.items[0];
  expect(item?.item).toBe(big);
  expect(item?.fields_truncated).toContain("url");
  expect(item?.fields_truncated).not.toContain("item");
  expect(second.done).toBe(true);
  expect((await tool(h, "intake_decide", { decisions: [{ item: big, outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
}, 60_000);

test("an item key past the whole page room is returned as a bounded #seq reference and stays decidable", async () => {
  h = await fresh();
  const big = "slack:" + "k".repeat(20_000);
  // A plain row, then an owner message whose exact key cannot fit even the owner page's reduced room, then another row.
  await seedItem(h, "slack:first", { connection: "slack", resource: "C1", id: "C1:first", kind: "message", author: "U1", text: "First", at: T0 }, "slack:C1:first");
  await sql(h, "insert into intake.items (id, conv, ev, at, claim, claim_until, next_at, reader, reader_fence) values ($1, $2, $3, $4, 'w', now() + interval '1 hour', now() + interval '1 hour', 'run-1', 1)", [
    big,
    "slack:C1:owner",
    JSON.stringify({ connection: "slack", resource: "C1", id: "C1:owner", kind: "message", author: "U_OWNER", from_owner: true, text: "Owner message with a huge key", at: T0 }),
    T0,
  ]);
  await seedItem(h, "slack:last", { connection: "slack", resource: "C1", id: "C1:last", kind: "message", author: "U1", text: "Last", at: T0 }, "slack:C1:last");
  type Page = { items: Record<string, unknown>[]; owner_tasks?: unknown[]; next?: string; done: boolean };
  // The first page ends before the big-key row; the second gets it as its first row, still over the reduced room.
  const first = (await tool(h, "intake_items", {})).ok as Page;
  expect(first.items.map((i) => i.item)).toEqual(["slack:first"]);
  expect(first.next).toBeDefined();
  const second = (await tool(h, "intake_items", { after: first.next })).ok as Page;
  expect(JSON.stringify(second).length).toBeLessThanOrEqual(16_000);
  const text = resultText({ kind: "ok", result: second }, { connection: "intake", tool: "intake_items", fenced: true });
  expect(text).not.toContain("output_truncated");
  const body = text.slice(text.indexOf('">\n') + 3, text.lastIndexOf("\n</untrusted-data>"));
  expect(JSON.parse(body)).toEqual(second);
  const row = second.items.find((i) => i.conversation === "slack:C1:owner");
  // A bounded reference, never a clipped prefix of the real id, and no "item" cut.
  expect(row?.item).toMatch(/^#\d+$/);
  expect(row?.fields_truncated ?? []).not.toContain("item");
  expect(row?.text).toBe("Owner message with a huge key");
  expect(second.items.map((i) => i.conversation)).toContain("slack:C1:last");
  expect(second.done).toBe(true);
  // The reference resolves, so the row is decidable from the page that returned it.
  expect((await tool(h, "intake_decide", { decisions: [{ item: String(row?.item), outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select state, outcome from intake.items where id = $1", [big])).toEqual([{ state: "decided", outcome: "nothing" }]);
  expect(await sql(h, "select state from intake.items where id = 'slack:last'")).toEqual([{ state: "queued" }]);
}, 60_000);

test("an oversized whole-only identifier is dropped before shrinking or discarding message context", async () => {
  h = await fresh();
  const party = "dana@acme.com";
  const meetingAt = "2026-12-06T10:00:00Z";
  const action = await meetingTask(h, { key: "meeting:m1:context", at: meetingAt, title: "Send the contract" });
  await meetingTask(h, { key: "meeting:m1:waiting", labels: ["waiting-on"], counterparty: { name: "Dana", address: party } });
  const itemId = "google_workspace:owner@example.com:context";
  const text = `Please handle this ${"c".repeat(4_000)}`;
  await seedItem(h, itemId, {
    connection: "google_workspace", resource: "owner@example.com", id: "i".repeat(20_000), thread: "t1", author: party, author_name: "Dana",
    kind: "message", text, parties: [party], at: meetingAt,
  }, "gmail:context");
  const reply = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(JSON.stringify(reply).length).toBeLessThanOrEqual(16_000);
  const item = reply.items.find((i) => i.item === itemId);
  // The oversized vendor id is omitted whole; the body, meeting tasks and waiting obligations fit intact.
  expect(item?.id).toBeUndefined();
  expect(item?.fields_truncated).toEqual(["id"]);
  expect(item?.text).toBe(text);
  expect(item?.meeting_tasks).toEqual([{ number: String(action.number), title: "Send the contract", meeting_at: meetingAt }]);
  expect((item?.open_waiting as unknown[])?.length).toBe(1);
  expect(item?.parties).toEqual([party]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: itemId, outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
}, 60_000);

test("a whole-only identifier that fits the budget is kept whole while message text absorbs the overflow", async () => {
  h = await fresh();
  const itemId = "slack:mid-id";
  const id = "i".repeat(4_000);
  const text = `Long message ${"t".repeat(6_000)}`;
  await seedItem(h, itemId, { connection: "slack", resource: "C1", id, kind: "message", author: "U1", text, at: T0 }, "slack:C1:mid-id");
  const reply = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(JSON.stringify(reply).length).toBeLessThanOrEqual(16_000);
  const item = reply.items.find((i) => i.item === itemId);
  expect(item?.id).toBe(id);
  expect(item?.fields_truncated).not.toContain("id");
  expect(item?.fields_truncated).toContain("text");
  expect(String(item?.text).length).toBeLessThan(text.length);
  expect(String(item?.text).length).toBeGreaterThan(200);
}, 60_000);

test("a queued item with no next_at is claimed by the next judgment pass and returned by intake_items", async () => {
  h = await fresh();
  await sql(h, "insert into intake.items (id, conv, ev, at, state, next_at) values ($1, $2, $3, $4, 'queued', null)", [
    "slack:D1:9",
    "slack:D1:9",
    JSON.stringify({ connection: "slack", resource: "D1", id: "D1:9", kind: "message", author: "U1", text: "still waiting", at: T0 }),
    T0,
  ]);
  // The queue counts it pending and lists it as waiting before the next pass.
  expect((await tool(h, "intake_rules", {})).ok).toMatchObject({ pending: 1, oldest_items: [expect.objectContaining({ connection: "slack", resource: "D1" })] });
  // The next judgment pass claims it and gives it a due time, so the worklist sees it if it stays owed.
  const wake = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
  await batch(h, [wake], "work");
  expect(await sql(h, "select claim is not null as claimed, claim_until is not null as leased, next_at is not null as due, fails from intake.items where id = 'slack:D1:9'")).toEqual([{ claimed: true, leased: true, due: true, fails: 1 }]);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(read.items).toEqual([expect.objectContaining({ item: "slack:D1:9", text: "still waiting" })]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:D1:9", outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
}, 60_000);

test("shrinking event data keeps the whole data.files entries that fit and counts the rest as omitted", async () => {
  h = await fresh();
  const files = Array.from({ length: 300 }, (_, i) => ({ key: `slack:C1:1796309000.000100:F${i}`, name: `attachment-${i}.pdf` }));
  // Cut across shrinking rounds, the attachment list keeps whole entries and its omitted count adds up.
  await seedItem(h, "slack:files", { connection: "slack", resource: "C1", id: "C1:1796309000.000100", kind: "message", author: "U1", text: "please review the attached files", data: { files }, at: T0 }, "slack:C1:1796309000.000100");
  const reply = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(JSON.stringify(reply).length).toBeLessThanOrEqual(16_000);
  const item = reply.items.find((i) => i.item === "slack:files");
  expect(item?.fields_truncated).toContain("data");
  const data = item?.data as { files: { key: string; name: string }[]; files_omitted: number };
  expect(data.files.length).toBeGreaterThan(0);
  expect(data.files.length).toBeLessThan(files.length);
  expect(data.files).toEqual(files.slice(0, data.files.length));
  expect(data.files_omitted).toBe(files.length - data.files.length);
}, 60_000);

test("a truncated open_waiting counts what it left out and a Meetings obligation is reused by its filing marker", async () => {
  h = await fresh();
  const party = "dana@acme.com";
  // The Meetings obligation is created first, so it is the oldest and the one the cut drops: the page still counts it.
  const meetingKey = "meeting:m1:contract";
  await meetingTask(h, { key: meetingKey, title: "Dana: send the contract", labels: ["waiting-on"], counterparty: { name: "Dana", address: party } });
  const keys: string[] = [];
  for (let i = 0; i < 80; i++) {
    const key = `intake:ob:${"k".repeat(32)}:${i}`;
    keys.push(key);
    const t = await coreTask(h, { markers: [`source:gmail:${i}`], key, evidence: { counterparty: { address: party } } });
    await h.q("update core.tasks set labels = $2 where id = $1", [t.id, ["waiting-on"]]);
  }
  const itemId = "google_workspace:owner@example.com:ob1";
  await seedItem(h, itemId, { connection: "google_workspace", resource: "owner@example.com", id: "owner@example.com:ob1", kind: "message", author: party, author_name: "Dana", text: "Any update on the contract?", parties: [party], at: T0 }, "gmail:ob1");
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const item = read.items.find((i) => i.item === itemId);
  const listed = (item?.open_waiting ?? []) as { key: string; task: string; party: string }[];
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.length).toBeLessThan(keys.length + 1);
  expect(item?.open_waiting_more).toBe(keys.length + 1 - listed.length);
  expect(listed.every((w) => w.party === party)).toBe(true);
  expect(listed.map((w) => w.key)).not.toContain(meetingKey);
  // Recovered from its `meeting:` filing marker (`task_list` label `waiting-on`, then `task_get`), the cut obligation joins without a duplicate.
  const decided = (await tool(h, "intake_decide", { decisions: [{ item: itemId, outcome: "waiting", waiting: [{ title: "Dana: the contract", same: meetingKey }] }] })).ok;
  expect(decided).toMatchObject({ decided: 1 });
  expect(await ops(h, itemId)).toEqual([expect.objectContaining({ op: "attach", onto: meetingKey })]);
}, 60_000);

test("the owner's emoji is judged on a message whose to-do is open, and dropped anywhere else", async () => {
  h = await fresh();
  const t = await coreTask(h, { markers: ["source:slack:D12:1796229458.000100"], key: "intake:item:a", evidence: { author: "U_DANA" } });
  const react = (ts: string) => logged("slack", "reaction", { resource: "D12", id: `D12:${ts}:reaction:white_check_mark:1796305163.1`, author: "U_OWNER", thread: ts, text: ":white_check_mark: added", data: { emoji: "white_check_mark" } });
  await batch(h, [react("1796229458.000100"), react("1796229459.000100")]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(read.items.map((i) => [i.kind, i.open_task])).toEqual([["reaction", String(t.number)]]);
}, 60_000);

test("an open task of another thread in the channel, for the same people in the last 72 hours, is offered as related", async () => {
  h = await fresh();
  const chan = (ts: string, over: Record<string, unknown> = {}) => logged("slack", "message", { resource: "C12", id: `C12:${ts}`, thread: ts, author: "U_DANA", author_name: "Dana", text: "Can you sign this off?", ...over });
  const mk = (thread: string, author: string, parties: string[] = []) => coreTask(h, { markers: [`source:slack:C12:${thread}`, "channel:slack:C12"], key: `intake:item:${thread}`, evidence: { author, parties, conv: `slack:C12:${thread}` } });
  const old = await mk("1796000000.000100", "U_DANA");
  await sql(h, "update core.tasks set created_at = now() - interval '4 days' where id = $1", [old.id]);
  const dana = await mk("1796229458.000100", "U_DANA", ["U_PAT"]);
  await mk("1796229459.000100", "U_LEE");
  const same = chan("1796305163.000200");
  const lee = chan("1796305164.000300", { author: "U_LEE2", author_name: "Lee" });
  const mentioned = chan("1796305165.000400", { author: "U_NEW", parties: ["U_DANA"] });
  const inThread = chan("1796305166.000500", { thread: "1796229458.000100" });
  // A reply by a party the earlier filing named, in no thread (found through the channel marker too).
  const party = chan("1796305167.000600", { author: "U_PAT", thread: undefined });
  await batch(h, [same, lee, mentioned, inThread, party]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const related = new Map(read.items.map((i) => [String(i.item), i.related_task]));
  expect(related).toEqual(new Map([
    ["slack:C12:1796305163.000200", { number: String(dana.number), title: "Email from Dana" }],
    ["slack:C12:1796305164.000300", undefined],
    ["slack:C12:1796305165.000400", { number: String(dana.number), title: "Email from Dana" }],
    ["slack:C12:1796305166.000500", undefined],
    ["slack:C12:1796305167.000600", { number: String(dana.number), title: "Email from Dana" }],
  ]));
  // The agent may note on the offered task; a task of another person in the channel is refused.
  const other = await mk("1796229460.000100", "U_LEE");
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:C12:1796305163.000200", outcome: "note", task: other.number, text: "x" }] })).ok).toMatchObject({ refused: [expect.objectContaining({ item: "slack:C12:1796305163.000200" })] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:C12:1796305163.000200", outcome: "note", task: dana.number, text: "Dana asked again." }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "slack:C12:1796305163.000200")).toEqual([{ op: "note", task: dana.id, body: "Dana asked again." }]);
  // Only the explicit note filed anything.
  expect(await sql(h, "select count(*)::int as n from intake.items where filings <> '[]'::jsonb")).toEqual([{ n: 1 }]);
}, 60_000);

test("a Gmail meeting-notes item is offered its Meetings action tasks: note reaches the covering task and nothing files no duplicate", async () => {
  h = await fresh();
  const meetingAt = "2026-12-06T09:00:00Z";
  const report = await meetingTask(h, { key: "meeting:m1:report", at: meetingAt, title: "Dig into the SQL outreach report with Manu" });
  const deck = await meetingTask(h, { key: "meeting:m1:deck", at: meetingAt, title: "Send the Q4 deck to the team" });
  const notes = (id: string) => mail(id, { thread: `g-${id}`, author: "gemini-notes@google.com", author_name: "Gemini", text: "Meeting notes and action items attached." });
  await batch(h, [notes("g1"), notes("g2"), notes("g3")]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const byItem = new Map(read.items.map((i) => [String(i.item), i]));
  expect(byItem.get("google_workspace:owner@example.com:g1")?.meeting_tasks).toEqual([
    { number: String(deck.number), title: "Send the Q4 deck to the team", meeting_at: meetingAt },
    { number: String(report.number), title: "Dig into the SQL outreach report with Manu", meeting_at: meetingAt },
  ]);
  expect(byItem.get("google_workspace:owner@example.com:g1")?.meeting_tasks_truncated).toBeUndefined();
  // The covering task can be noted; a nothing outcome files no Intake task.
  expect(
    (
      await tool(h, "intake_decide", {
        decisions: [
          { item: "google_workspace:owner@example.com:g1", outcome: "note", task: report.number, text: "Gemini notes link: https://docs.example.com/notes" },
          { item: "google_workspace:owner@example.com:g2", outcome: "nothing" },
        ],
      })
    ).ok,
  ).toMatchObject({ decided: 2 });
  expect(await ops(h, "google_workspace:owner@example.com:g1")).toEqual([{ op: "note", task: report.id, body: "Gemini notes link: https://docs.example.com/notes" }]);
  expect(await ops(h, "google_workspace:owner@example.com:g2")).toEqual([]);
  expect(await sql(h, "select count(*)::int as n from core.task_markers where filer = 'intake' and role = 'owner'")).toEqual([{ n: 0 }]);
  // A distinct action from the same meeting is not auto-suppressed: it can still be filed as the owner's task.
  expect(
    (
      await tool(h, "intake_decide", {
        decisions: [{ item: "google_workspace:owner@example.com:g3", outcome: "owner", title: "Ask Manu for the Q4 forecast", body: "The Gemini notes raise a new action the meeting did not file." }],
      })
    ).ok,
  ).toMatchObject({ decided: 1 });
  expect(await ops(h, "google_workspace:owner@example.com:g3")).toEqual([expect.objectContaining({ op: "create", owner: true, title: "Ask Manu for the Q4 forecast" })]);
}, 60_000);

test("only open Meetings meeting-action tasks near the email are offered, and noting an unoffered task is refused", async () => {
  h = await fresh();
  const near = await meetingTask(h, { key: "meeting:m1:near", at: "2026-12-06T09:00:00Z", title: "Near meeting action" });
  const farther = await meetingTask(h, { key: "meeting:m2:farther", at: "2026-12-05T09:00:00Z", title: "A day earlier action" });
  const edge = await meetingTask(h, { key: "meeting:m3:edge", at: "2026-12-06T10:05:00Z", title: "Five minutes after the email" });
  const overSkew = await meetingTask(h, { key: "meeting:m4:overskew", at: "2026-12-06T10:06:00Z", title: "Six minutes after the email" });
  const stale = await meetingTask(h, { key: "meeting:m5:stale", at: "2026-11-21T09:00:00Z", title: "Stale meeting action" });
  const closed = await meetingTask(h, { key: "meeting:m6:closed", at: "2026-12-06T09:30:00Z", title: "Closed meeting action", closed: true });
  const foreign = await meetingTask(h, { key: "meeting:m7:foreign", at: "2026-12-06T09:30:00Z", title: "Not filed by Meetings", filer: "intake" });
  const wrongOrigin = await meetingTask(h, { key: "meeting:m8:wrong-origin", at: "2026-12-06T09:30:00Z", title: "Wrong origin connection", origin: { connection: "google_workspace" } });
  const badDate = await meetingTask(h, { key: "meeting:m9:bad-date", title: "Unparseable meeting date", origin: { at: "not-a-date" } });
  const noDate = await meetingTask(h, { key: "meeting:m10:no-date", at: null, title: "No meeting date" });
  const noEvidence = await meetingTask(h, { key: "meeting:m11:no-evidence", origin: null, title: "No evidence" });
  await batch(h, [mail("g4", { thread: "g4", author: "gemini-notes@google.com", author_name: "Gemini", text: "Notes" })]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const item = read.items.find((i) => i.item === "google_workspace:owner@example.com:g4");
  expect(item?.meeting_tasks).toEqual([
    { number: String(edge.number), title: "Five minutes after the email", meeting_at: "2026-12-06T10:05:00Z" },
    { number: String(near.number), title: "Near meeting action", meeting_at: "2026-12-06T09:00:00Z" },
    { number: String(farther.number), title: "A day earlier action", meeting_at: "2026-12-05T09:00:00Z" },
  ]);
  for (const t of [overSkew, stale, closed, foreign, wrongOrigin, badDate, noDate, noEvidence]) {
    expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:g4", outcome: "note", task: t.number, text: "x" }] })).ok).toMatchObject({ decided: 0, refused: [expect.objectContaining({ item: "google_workspace:owner@example.com:g4" })] });
  }
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:g4", outcome: "note", task: near.number, text: "Gemini notes add the link." }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "google_workspace:owner@example.com:g4")).toEqual([{ op: "note", task: near.id, body: "Gemini notes add the link." }]);
}, 60_000);

test("meeting_tasks offers at most the 10 nearest open Meetings tasks, flags truncation, and still allows noting the rest", async () => {
  h = await fresh();
  const emailAt = Date.parse(T0);
  const tasks: { id: string; number: number }[] = [];
  for (let i = 1; i <= 12; i++) tasks.push(await meetingTask(h, { key: `meeting:cap:${i}`, at: new Date(emailAt - i * 3_600_000).toISOString(), title: `Action ${i}` }));
  const old = await meetingTask(h, { key: "meeting:cap:old", at: new Date(emailAt - 15 * 86_400_000).toISOString(), title: "Too old" });
  await batch(h, [mail("g5")]);
  await claimQueued(h);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const item = read.items.find((i) => i.item === "google_workspace:owner@example.com:g5");
  const actions = item?.meeting_tasks as { number: string; title: string; meeting_at: string }[];
  expect(actions).toHaveLength(10);
  expect(actions.map((a) => a.title)).toEqual(Array.from({ length: 10 }, (_, i) => `Action ${i + 1}`));
  expect(actions.map((a) => a.number)).toEqual(tasks.slice(0, 10).map((t) => String(t.number)));
  expect(actions.some((a) => a.number === String(old.number))).toBe(false);
  expect(item?.meeting_tasks_truncated).toBe(true);
  // A task beyond the displayed 10 is still a Meetings action near the email: it can be noted, while an old one is refused.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:g5", outcome: "note", task: old.number, text: "x" }] })).ok).toMatchObject({ decided: 0, refused: [expect.objectContaining({ item: "google_workspace:owner@example.com:g5" })] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:g5", outcome: "note", task: tasks[10]!.number, text: "Gemini notes add the link." }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "google_workspace:owner@example.com:g5")).toEqual([{ op: "note", task: tasks[10]!.id, body: "Gemini notes add the link." }]);
}, 60_000);

test("a route rule does not file a duplicate when the later DM message already has the DM's open task", async () => {
  h = await fresh();
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'route:owner', $2, $3)", [
    JSON.stringify({ connection: "slack", author: ["U_DANA"] }),
    "slack|author|U_DANA",
    "page:slack|author|U_DANA",
  ]);
  const dm = (ts: string, over: Record<string, unknown> = {}) => logged("slack", "message", { resource: "D12", id: `D12:${ts}`, author: "U_DANA", author_name: "Dana", text: "Can you sign this off?", ...over });
  await batch(h, [dm("1796229458.000100")]);
  const [owed] = (await ops(h, "route:slack:D12:1796229458.000100")) as Record<string, unknown>[];
  expect(owed).toMatchObject({ op: "create", owner: true, markers: ["source:slack:D12:1796229458.000100", "chat:slack:D12"] });
  // Code files it (as the dispatcher does): the DM now has an open task for Dana.
  const t = await coreTask(h, { markers: ["source:slack:D12:1796229458.000100", "chat:slack:D12"], key: String(owed?.key), evidence: { author: "U_DANA" } });
  // The rule routes the same person's later top-level DM message too, but the DM already has an open task: the item is
  // judged with `open_task` instead of filing a duplicate. A DM without one is routed.
  const later = dm("1796305163.000200");
  const elsewhere = dm("1796305170.000400", { resource: "D13", id: "D13:1796305170.000400" });
  await batch(h, [later, elsewhere]);
  await claimQueued(h);
  expect(await sql(h, "select object, action from intake.processed where object like '%1796305%' order by object")).toEqual([
    { object: "slack:D12:1796305163.000200", action: "judge" },
    { object: "slack:D13:1796305170.000400", action: "route" },
  ]);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(read.items).toEqual([expect.objectContaining({ item: "slack:D12:1796305163.000200", open_task: String(t.number) })]);
  expect(await ops(h, "route:slack:D13:1796305170.000400")).toEqual([expect.objectContaining({ op: "create", owner: true })]);
}, 60_000);

test("an owner-authority run acts only on items whose event carried the owner's authority", async () => {
  h = await fresh();
  const owners = { kind: "connector", connection: "google_workspace", externalId: "owner@example.com", attestedOwner: true };
  await batch(h, [mail("m21", { thread: "t21" }), logged("google_workspace", "message", { resource: "owner@example.com", id: "owner@example.com:m22", thread: "t22", author: "owner@example.com", text: "note to self: renew the lease" }, { actor: owners })]);
  expect(await sql(h, "select id, owner from intake.items order by id")).toEqual([
    { id: "google_workspace:owner@example.com:m21", owner: false },
    { id: "google_workspace:owner@example.com:m22", owner: true },
  ]);
  await claimQueued(h);
  const own = run({ authority: "owner" });
  expect((await tool(h, "intake_items", {}, own)).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:owner@example.com:m22" })] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:m21", outcome: "nothing" }] }, own)).ok).toMatchObject({ decided: 0, already: ["google_workspace:owner@example.com:m21"] });
  // Any other run reads every claimed item: an owner item judged there carries no owner authority.
  expect((await tool(h, "intake_items", {}, run({ attempt: "run-x" }))).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:owner@example.com:m21" }), expect.objectContaining({ item: "google_workspace:owner@example.com:m22" })] });
}, 60_000);

test("a note on a conversation whose task already closed is refused: the item stays for a new decision", async () => {
  h = await fresh();
  const t = await coreTask(h, { markers: ["source:gmail:t1"], key: "intake:conv:t1", evidence: { conv: "gmail:t1" }, closed: true });
  await seedItem(h, "google_workspace:owner@example.com:m41", { connection: "google_workspace", resource: "owner@example.com", id: "owner@example.com:m41", thread: "t1", kind: "message", author: "dana@acme.com", at: T0 });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:m41", outcome: "note", task: t.number, text: "Dana again." }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "google_workspace:owner@example.com:m41" }] });
  expect(await sql(h, "select state from intake.items")).toEqual([{ state: "queued" }]);
}, 60_000);

test("a sender rule routes to a teammate through the keyed task writer; a target that can't take it goes to judgment with the reason", async () => {
  h = await fresh();
  expect(await h.q("select key, description from core.agents where key = 'engineer'")).toEqual([{ key: "engineer", description: "Fixes the apps it owns." }]);
  const rule = (key: string, action: string) => sql(h as HostWorld, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, $2, $3, $4)", [JSON.stringify(key.includes("|author|") ? { connection: key.split("|")[0], author: [key.split("|")[2]] } : { connection: key.split("|")[0], resource: [key.split("|")[2]] }), action, key, `page:${key}`]);
  await rule("slack|resource|C5", "route:engineer");
  await rule("slack|resource|C6", "route:ghost");
  await rule("slack|resource|C7", "route:retired-bot");
  await rule("google_workspace|author|ops@acme.com", "route:engineer");
  const msg = (channel: string) => logged("slack", "message", { resource: channel, id: `${channel}:1765000000.000100`, author: "U3", author_name: "Sam", text: "the build broke" });
  const hit = msg("C5");
  await batch(h, [hit, msg("C6"), msg("C7"), mail("m9", { author: "ops@acme.com" })]);
  const [filed] = (await ops(h, "route:slack:C5:1765000000.000100")) as Record<string, unknown>[];
  expect(filed).toMatchObject({ op: "create", key: routeKey("slack:C5:1765000000.000100"), position: hit.position, agent: "engineer", title: "Slack from Sam", markers: ["source:slack:C5:1765000000.000100", "chat:slack:C5"] });
  expect(String(filed?.body)).toContain("## Routed by\n\nIntake's owner rule (page:slack|resource|C5)");
  expect(String(filed?.body)).not.toContain("the build broke");
  expect(await sql(h, "select object, action, missed from intake.processed order by object")).toEqual([
    { object: "google_workspace:owner@example.com:m9", action: "judge", missed: { target: "engineer", reason: "it can't read google_workspace" } },
    { object: "slack:C5:1765000000.000100", action: "route", missed: null },
    { object: "slack:C6:1765000000.000100", action: "judge", missed: { target: "ghost", reason: "it is not on the team" } },
    { object: "slack:C7:1765000000.000100", action: "judge", missed: { target: "retired-bot", reason: "it is disabled" } },
  ]);
  // Once filed, a second message in the same conversation is judged with that task named, never filed for the teammate again.
  await coreTask(h, { markers: ["source:slack:C5:1765000000.000100"], key: String(filed?.key) });
  await batch(h, [logged("slack", "message", { resource: "C5", id: "C5:1765000001.000100", thread: "1765000000.000100", author: "U3", text: "still broken" })]);
  expect(await sql(h, "select action from intake.processed where object = 'slack:C5:1765000001.000100'")).toEqual([{ action: "judge" }]);
  const [missedItem] = await sql(h, "select hint from intake.items where id = 'slack:C6:1765000000.000100'");
  expect(missedItem?.hint).toEqual({ action: "judge", rule: "page:slack|resource|C6", missed: { target: "ghost", reason: "it is not on the team" } });
}, 60_000);

test("the owner's reassignment teaches a sender rule at once; one to a teammate who can't take it is recorded with the reason", async () => {
  h = await fresh();
  const una = await coreTask(h, { markers: ["source:slack:C1:1"], key: "intake:conv:c1", evidence: { conv: "slack:C1:1", key: "slack|author|U7", origin: { connection: "slack", resource: "C1", kind: "message", message: "1" }, name: "Una" } });
  const ops6 = await coreTask(h, { markers: ["source:gmail:t6"], key: "intake:conv:t6", evidence: { conv: "gmail:t6", key: "google_workspace|author|ops@acme.com", origin: { connection: "google_workspace", resource: "owner@example.com", kind: "message", message: "t6" }, name: "Ops" } });
  const owner = { kind: "owner", user: randomUUID() };
  await batch(h, [logged("core", "task.assigned", { number: una.number, to: "engineer", markers: [] }, { taskId: una.id, actor: owner })], "on_task");
  expect(await sql(h, "select origin, action, key, name from intake.rules")).toEqual([{ origin: "owner", action: "route:engineer", key: "slack|author|U7", name: "Una" }]);
  expect(await sql(h, "select match from intake.rules")).toEqual([{ match: { connection: "slack", author: ["U7"] } }]);
  // Slack's source names no kinds, so its rule stays source-wide: another kind from the same sender still routes to the teammate.
  await batch(h, [logged("slack", "reaction_added", { resource: "C1", id: "C1:1:reaction_added:1", thread: "1", author: "U7" })]);
  expect(await sql(h, "select object, action, rule from intake.processed where object like '%reaction_added%'")).toEqual([{ object: "slack:C1:1:reaction_added:1", action: "route", rule: expect.stringMatching(/^assign:/) }]);
  // An agent's reassignment teaches nothing; one the teammate can't take is refused with why.
  await batch(h, [logged("core", "task.assigned", { number: ops6.number, to: "engineer", markers: [] }, { taskId: ops6.id, actor: { kind: "agent", agent: randomUUID() } })], "on_task");
  await batch(h, [logged("core", "task.assigned", { number: ops6.number, to: "engineer", markers: [] }, { taskId: ops6.id, actor: owner })], "on_task");
  expect(await sql(h, "select key, target, reason from intake.rejections")).toEqual([{ key: "google_workspace|author|ops@acme.com", target: "engineer", reason: "it can't read google_workspace" }]);
  expect((await tool(h, "intake_rules", {})).ok).toMatchObject({ rejected: [expect.objectContaining({ target: "engineer" })] });
  // A task filed from a Drive event teaches a Drive-scoped rule; the same sender's mail rule stays its own.
  const doc = await coreTask(h, {
    markers: ["source:drive:doc1"],
    key: "intake:conv:doc1",
    evidence: { conv: "drive:doc1", key: "google_workspace|author|dana@acme.com", origin: { connection: "google_workspace", resource: "owner@example.com", kind: "drive_file", message: "doc1" }, name: "Dana" },
  });
  const mailTask = await coreTask(h, {
    markers: ["source:gmail:t12"],
    key: "intake:conv:t12",
    evidence: { conv: "gmail:t12", key: "google_workspace|author|dana@acme.com", origin: { connection: "google_workspace", resource: "owner@example.com", kind: "message", message: "m12" }, name: "Dana" },
  });
  await batch(h, [
    logged("core", "task.assigned", { number: doc.number, to: "google-reader", markers: [] }, { taskId: doc.id, actor: owner }),
    logged("core", "task.assigned", { number: mailTask.number, to: "google-reader", markers: [] }, { taskId: mailTask.id, actor: owner }),
  ], "on_task");
  expect(await sql(h, "select key, match from intake.rules where action = 'route:google-reader' order by match->'kind'")).toEqual([
    { key: "google_workspace|author|dana@acme.com", match: { connection: "google_workspace", kind: ["drive_file"], author: ["dana@acme.com"] } },
    { key: "google_workspace|author|dana@acme.com", match: { connection: "google_workspace", kind: ["message", "label_added", "label_removed"], author: ["dana@acme.com"] } },
  ]);
  await batch(h, [
    logged("google_workspace", "drive_file", { resource: "owner@example.com", id: "owner@example.com:doc7", thread: "doc7", author: "dana@acme.com", author_name: "Dana", text: "Q4 plan" }),
    mail("m13", { thread: "t13", author: "dana@acme.com" }),
  ]);
  expect(await sql(h, "select object, action, rule from intake.processed where object like '%doc7' or object like '%m13' order by object")).toEqual([
    { object: "google_workspace:owner@example.com:doc7", action: "route", rule: expect.stringMatching(/^assign:/) },
    { object: "google_workspace:owner@example.com:m13", action: "route", rule: expect.stringMatching(/^assign:/) },
  ]);
  // An ignore rule for the sender replaces the mail-scoped rule but leaves the Drive-scoped rule alone.
  expect((await tool(h, "intake_rule_add", { key: "google_workspace|author|dana@acme.com", name: "Dana" })).ok).toMatchObject({ id: expect.any(Number) });
  expect(await sql(h, "select match from intake.rules where key = 'google_workspace|author|dana@acme.com' order by match->'kind' nulls last")).toEqual([
    { match: { connection: "google_workspace", kind: ["drive_file"], author: ["dana@acme.com"] } },
    { match: { connection: "google_workspace", author: ["dana@acme.com"] } },
  ]);
  await batch(h, [
    mail("m14", { thread: "t14", author: "dana@acme.com" }),
    logged("google_workspace", "drive_file", { resource: "owner@example.com", id: "owner@example.com:doc8", thread: "doc8", author: "dana@acme.com", author_name: "Dana", text: "Q4 plan" }),
  ]);
  expect(await sql(h, "select object, action, rule from intake.processed where object like '%doc8' or object like '%m14' order by object")).toEqual([
    { object: "google_workspace:owner@example.com:doc8", action: "route", rule: expect.stringMatching(/^assign:/) },
    { object: "google_workspace:owner@example.com:m14", action: "drop", rule: "page:google_workspace|author|dana@acme.com" },
  ]);
  // A later reassignment for that sender's mail replaces the ignore rule, still keeping the Drive rule.
  const again = await coreTask(h, {
    markers: ["source:gmail:t15"],
    key: "intake:conv:t15",
    evidence: { conv: "gmail:t15", key: "google_workspace|author|dana@acme.com", origin: { connection: "google_workspace", resource: "owner@example.com", kind: "message", message: "m15" }, name: "Dana" },
  });
  await batch(h, [logged("core", "task.assigned", { number: again.number, to: "google-reader", markers: [] }, { taskId: again.id, actor: owner })], "on_task");
  expect(await sql(h, "select match from intake.rules where key = 'google_workspace|author|dana@acme.com' order by match->'kind'")).toEqual([
    { match: { connection: "google_workspace", kind: ["drive_file"], author: ["dana@acme.com"] } },
    { match: { connection: "google_workspace", kind: ["message", "label_added", "label_removed"], author: ["dana@acme.com"] } },
  ]);
}, 60_000);

test("reassigning a task preserves the kinds an existing owner rule still covers", async () => {
  h = await fresh();
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'drop', $2, $3)", [
    JSON.stringify({ connection: "google_workspace", kind: ["message", "calendar_reply"], author: ["dana@acme.com"] }),
    "google_workspace|author|dana@acme.com",
    "page:google_workspace|author|dana@acme.com",
  ]);
  const t = await coreTask(h, {
    markers: ["source:gmail:t16"],
    key: "intake:conv:t16",
    evidence: { conv: "gmail:t16", key: "google_workspace|author|dana@acme.com", origin: { connection: "google_workspace", resource: "owner@example.com", kind: "message", message: "m16" }, name: "Dana" },
  });
  await batch(h, [logged("core", "task.assigned", { number: t.number, to: "google-reader", markers: [] }, { taskId: t.id, actor: { kind: "owner", user: randomUUID() } })], "on_task");
  // The new mail rule takes messages; the earlier rule keeps the calendar reply it still covers.
  expect(await sql(h, "select match, action from intake.rules where key = 'google_workspace|author|dana@acme.com' order by match->'kind'")).toEqual([
    { match: { connection: "google_workspace", kind: ["calendar_reply"], author: ["dana@acme.com"] }, action: "drop" },
    { match: { connection: "google_workspace", kind: ["message", "label_added", "label_removed"], author: ["dana@acme.com"] }, action: "route:google-reader" },
  ]);
}, 60_000);

test("reassigning a task whose evidence names no kind replaces its unscoped sender rule", async () => {
  h = await fresh();
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'route:owner', 'slack|author|U9', 'assign:old:1')", [JSON.stringify({ connection: "slack", author: ["U9"] })]);
  const t = await coreTask(h, { markers: ["source:slack:C8:1"], key: "intake:conv:c8", evidence: { conv: "slack:C8:1", key: "slack|author|U9", name: "Una" } });
  await batch(h, [logged("core", "task.assigned", { number: t.number, to: "engineer", markers: [] }, { taskId: t.id, actor: { kind: "owner", user: randomUUID() } })], "on_task");
  expect(await sql(h, "select action, source from intake.rules where key = 'slack|author|U9'")).toEqual([{ action: "route:engineer", source: expect.stringMatching(/^assign:/) }]);
}, 60_000);

test("an owner sender rule for mail does not route a Drive file on the same connection", async () => {
  h = await fresh();
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'route:owner', $2, $3)", [
    JSON.stringify({ connection: "google_workspace", author: ["dana@acme.com"] }),
    "google_workspace|author|dana@acme.com",
    "page:google_workspace|author|dana@acme.com",
  ]);
  const drive = logged("google_workspace", "drive_file", { resource: "owner@example.com", id: "owner@example.com:doc1", thread: "doc1", author: "dana@acme.com", author_name: "Dana", text: "Q4 plan" });
  await batch(h, [drive, mail("m12", { author: "dana@acme.com" })]);
  expect(await sql(h, "select object, action, rule from intake.processed order by object")).toEqual([
    { object: "google_workspace:owner@example.com:doc1", action: "leave", rule: "module:calendar:leave-drive-files" },
    { object: "google_workspace:owner@example.com:m12", action: "route", rule: "page:google_workspace|author|dana@acme.com" },
  ]);
  expect(await sql(h, "select 1 from intake.items where id like '%doc1%'")).toEqual([]);
  expect(await ops(h, "route:gmail:t1")).toEqual([expect.objectContaining({ op: "create", owner: true })]);
}, 60_000);

test("a rule contribution routes as declared; an owner mail rule does not override another kind's leave", async () => {
  h = await fresh();
  const reply = (id: string) => logged("google_workspace", "calendar_reply", { resource: "owner@example.com", id: `owner@example.com:${id}`, thread: id, author: "dana@acme.com" });
  await batch(h, [reply("m7")]);
  expect(await sql(h, "select action, rule from intake.processed")).toEqual([{ action: "leave", rule: "module:calendar:leave-replies" }]);
  // The owner's sender rule targets messages, so the calendar reply still leaves to its module; the same sender's mail drops.
  expect((await tool(h, "intake_rule_add", { key: "google_workspace|author|dana@acme.com", name: "Dana" })).ok).toMatchObject({ id: expect.any(Number) });
  await batch(h, [reply("m8")]);
  expect(await sql(h, "select action, rule from intake.processed where object like '%m8'")).toEqual([{ action: "leave", rule: "module:calendar:leave-replies" }]);
  await batch(h, [mail("m10")]);
  expect(await sql(h, "select action, rule from intake.processed where object like '%m10'")).toEqual([{ action: "drop", rule: "page:google_workspace|author|dana@acme.com" }]);
  // A rule explicitly scoped to the event kind comes before the module's rule.
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'drop', null, 'page:calendar-reply')", [JSON.stringify({ connection: "google_workspace", kind: ["calendar_reply"], author: ["dana@acme.com"] })]);
  await batch(h, [reply("m9")]);
  expect(await sql(h, "select action, rule from intake.processed where object like '%m9'")).toEqual([{ action: "drop", rule: "page:calendar-reply" }]);
}, 60_000);

test("the agent's outcomes: a filed task becomes the conversation's, an answered ask files nothing, and twenty agreeing decisions learn no rule", async () => {
  h = await fresh();
  const ev = (id: string, over: Record<string, unknown> = {}) => ({ connection: "google_workspace", resource: "owner@example.com", id, kind: "message", thread: "t1", author: "dana@acme.com", at: T0, ...over });
  await seedItem(h, "google_workspace:i1", ev("i1"));
  const items = await tool(h, "intake_items", {});
  expect(items.ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:i1", conversation: "gmail:t1" })], done: true });
  // An owner task is the agent's words; Intake files it, once, under the item's own key with what it came from.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "owner" }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "google_workspace:i1", why: expect.stringMatching(/gives the task's title and body.*missing title and body$/) }] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "owner", title: "Reply to Dana: sign-off" }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "google_workspace:i1", why: expect.stringMatching(/missing body$/) }] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "owner", body: "Dana asks you to sign off." }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "google_workspace:i1", why: expect.stringMatching(/missing title$/) }] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "agent", agent: "engineer", title: "Reply to Dana: sign-off" }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "google_workspace:i1", why: expect.stringMatching(/missing body$/) }] });
  expect(await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "owner", kind: "needs-response", title: "Reply to Dana: sign-off", body: "Dana asks you to sign off." }] })).toEqual({ ok: { decided: 1, already: [], unknown: [] } });
  expect(await ops(h, "google_workspace:i1")).toEqual([expect.objectContaining({ op: "create", owner: true, title: "Reply to Dana: sign-off", markers: ["source:gmail:t1"], evidence: { origin: { connection: "google_workspace", account: "owner@example.com", resource: "owner@example.com", kind: "message", thread: "t1", message: "i1", at: T0 }, conv: "gmail:t1", key: "google_workspace|author|dana@acme.com", author: "dana@acme.com", account: "owner@example.com" } })]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "nothing" }, { item: "nope", outcome: "nothing" }] })).ok).toMatchObject({ decided: 0, already: ["google_workspace:i1"], unknown: ["nope"] });
  // The owner wrote in the thread after the ask: an `owner` outcome is kept as nothing.
  await seedItem(h, "google_workspace:i2", ev("i2", { thread: "t3", at: "2026-12-06T09:00:00Z" }), "gmail:t3");
  await seedItem(h, "google_workspace:i3", ev("i3", { thread: "t3", at: "2026-12-06T09:30:00Z", data: { from_owner: true } }), "gmail:t3");
  expect((await tool(h, "intake_items", {})).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:i2", answered: true, answered_at: "2026-12-06T09:30:00.000Z" }), expect.anything()] });
  // Nothing is filed for it.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i2", outcome: "owner", kind: "needs-response", title: "Reply to Dana", body: "Dana asks." }] })).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select outcome, filings from intake.items where id = 'google_workspace:i2'")).toEqual([{ outcome: "nothing", filings: [] }]);
  // Intake learns nothing: twenty agreeing `nothing`s from one sender and one channel make no rule and no proposal.
  for (let i = 0; i < 20; i++) await seedItem(h, `slack:s${i}`, { connection: "slack", resource: "C9", id: `C9:${i}`, kind: "message", author: "U_BOT", at: T0 }, `slack:C9:${i}`);
  let decided: unknown;
  for (let i = 0; i < 20; i += 10) decided = (await tool(h, "intake_decide", { decisions: Array.from({ length: 10 }, (_, j) => ({ item: `slack:s${i + j}`, outcome: "nothing" })) })).ok;
  expect(decided).toEqual({ decided: 10, already: [], unknown: [] });
  expect(await sql(h, "select 1 from intake.rules")).toEqual([]);
  expect((await tool(h, "intake_rule_learn", { key: "slack|resource|C9", action: "drop" })).error).toBeDefined();
  expect((await tool(h, "intake_rules", {})).ok).toMatchObject({ rules: expect.not.arrayContaining([expect.objectContaining({ origin: "learned" })]), deciding: expect.any(Number), oldest_items: expect.any(Array), sources: expect.any(Object) });
  // The learning tables are gone, with Intake's own conversation tables: the core holds what they held.
  expect(await sql(h, "select to_regclass('mod_intake.' || t) as gone from unnest(array['decisions', 'proposals', 'markers', 'tasks', 'routed']) t")).toEqual(Array(5).fill({ gone: null }));
}, 60_000);

test("the ignore list is the owner's: the page, or a run with the owner's authority; any other attempt is refused", async () => {
  h = await fresh();
  const ref = (authority: "owner" | "external"): Ref => ({ ws: h?.ws ?? "", agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority });
  expect(await tool(h, "intake_rule_add", { key: "slack|author|U1" }, ref("external"))).toEqual({ error: expect.stringContaining("Refused: intake_rule_add is the owner's") });
  // The page adds a channel and a sender in one call each; Aiden, asked by the owner, does the same.
  const id = async (r: Awaited<ReturnType<typeof tool>>) => Number(r.ok && typeof r.ok === "object" && "id" in r.ok ? r.ok.id : 0);
  const ch = await id(await tool(h, "intake_rule_add", { key: "slack|resource|C7", name: "#noise" }));
  const person = await id(await tool(h, "intake_rule_add", { key: "slack|author|U1" }, ref("owner")));
  expect(await sql(h, "select origin, action, key from intake.rules order by id")).toEqual([{ origin: "owner", action: "drop", key: "slack|resource|C7" }, { origin: "owner", action: "drop", key: "slack|author|U1" }]);
  expect(await tool(h, "intake_rule_undo", { id: ch }, ref("external"))).toEqual({ error: expect.stringContaining("Refused") });
  expect(await tool(h, "intake_rule_undo", { id: ch })).toEqual({ ok: { removed: ch } });
  expect(await tool(h, "intake_rule_undo", { id: person }, ref("owner"))).toEqual({ ok: { removed: person } });
  expect(await sql(h, "select 1 from intake.rules")).toEqual([]);
}, 60_000);

test("an alert is keyed by the item's conversation: one an hour, held back unless the ask changed, and files no task", async () => {
  h = await fresh();
  const ev = (id: string) => ({ connection: "slack", resource: "C1", id: `C1:${id}`, kind: "message", thread: "1700.1", author: "U1", at: T0 });
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-1", fence: 1, authority: "external" };
  const alert = (item: string, over: Record<string, unknown> = {}) => tool(h as HostWorld, "intake_decide", { decisions: [{ item, outcome: "alert", text: "Prod is down, Dana needs a call", ...over }] }, run);
  for (const n of ["a", "b", "c", "d"]) await seedItem(h, `slack:${n}`, ev(n), "slack:C1:1700.1");
  // An alert gives its text.
  expect((await alert("slack:a", { text: " " })).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:a", why: expect.stringContaining("one-line text") }] });
  // An hour-old alert of the conversation holds a later message back, whatever key a model would have made.
  await sql(h, "insert into intake.alerts (conv, item, at) values ('slack:C1:1700.1', 'slack:first', now() - interval '10 minutes')");
  expect(await alert("slack:a")).toEqual({ ok: { decided: 1, already: [], unknown: [], quiet: ["slack:a"] } });
  // One that changes the ask sends again: the send itself needs a live attempt, so here the kernel refuses it. The refusal is
  // reported, nothing is recorded, and the item stays waiting; the other decisions of the call stand.
  const mixed = await tool(h, "intake_decide", { decisions: [{ item: "slack:b", outcome: "alert", text: "It spread", changed: true }, { item: "slack:d", outcome: "nothing" }] }, run);
  expect(mixed).toEqual({ ok: { decided: 1, already: [], unknown: [], refused: [{ item: "slack:b", why: expect.stringContaining("no longer holds its task") }] } });
  expect(await sql(h, "select state from intake.items where id = 'slack:d'")).toEqual([{ state: "decided" }]);
  expect(await sql(h, "select item from intake.alerts")).toEqual([{ item: "slack:first" }]);
  expect(await sql(h, "select state from intake.items where id = 'slack:b'")).toEqual([{ state: "queued" }]);
  // Past the hour the conversation alerts again.
  await sql(h, "update intake.alerts set at = now() - interval '61 minutes'");
  expect((await alert("slack:c")).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:c" }] });
  // A bot's reply is no answer to an alert (it is to an ask); the owner's own word is.
  await seedItem(h, "slack:bot", { ...ev("bot"), author: "U_BOT", bot: true, at: "2026-12-06T10:30:00Z" }, "slack:C1:1700.1");
  expect((await alert("slack:c")).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:c" }] });
  await seedItem(h, "slack:mine", { ...ev("mine"), data: { from_owner: true }, at: "2026-12-06T10:40:00Z" }, "slack:C1:1700.1");
  expect((await alert("slack:c")).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select outcome from intake.items where id = 'slack:c'")).toEqual([{ outcome: "nothing" }]);
}, 60_000);

test("an alert on an item with a long id is sent, not refused for its key's length", async () => {
  h = await fresh();
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-1", fence: 1, authority: "external" };
  const item = `microsoft_365:owner@example.com:${"A".repeat(240)}`;
  await seedItem(h, item, { connection: "microsoft_365", resource: "owner@example.com", id: item, kind: "message", author: "x@example.com", at: T0 }, `microsoft_365:${"A".repeat(240)}`);
  const r = await tool(h as HostWorld, "intake_decide", { decisions: [{ item, outcome: "alert", text: "Prod is down" }] }, run);
  // The harness's send needs a live attempt; the refusal is that one, not the notice key's size.
  expect(r).toMatchObject({ ok: { refused: [{ item, why: expect.stringContaining("no longer holds its task") }] } });
}, 60_000);

test("a repeat alert from an unthreaded chat counts over the chat, though each message is its own conversation", async () => {
  h = await fresh();
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-1", fence: 1, authority: "external" };
  const ev = (id: string) => ({ connection: "slack", resource: "D9", id: `D9:${id}`, kind: "message", author: "U1", at: T0 });
  for (const n of ["x", "y"]) await seedItem(h, `slack:${n}`, ev(n), `slack:D9:${n}`);
  await sql(h, "insert into intake.alerts (conv, item, at) values ('chat:slack:D9', 'slack:first', now() - interval '5 minutes')");
  const r = await tool(h as HostWorld, "intake_decide", { decisions: [{ item: "slack:y", outcome: "alert", text: "It is still down" }] }, run);
  expect(r).toEqual({ ok: { decided: 1, already: [], unknown: [], quiet: ["slack:y"] } });
}, 60_000);

test("addressing facts decide where an ask of the owner can be filed: a big group or channel message that reaches nobody cannot", async () => {
  h = await fresh();
  const A = { conversation: "group", conversation_size: 7, mentions_owner: false, mentions_others: false, group_mention: false, reply_to_owner: false, owner_in_thread: false, owner_active_recent: false, external: false };
  const slack = (id: string, addressing: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ connection: "slack", resource: "C0BIGGROUP", id, kind: "message", author: "U_LUCCA", author_name: "Lucca", text: "A long technical update.", at: T0, addressing, ...over });
  const ask = { kind: "needs-response", title: "Reply to Lucca: the release", body: "Lucca asks about the release." };
  // A seven-person group DM (its id starts with C, as Slack's newer group DMs do): nobody is addressed, the owner never wrote.
  await seedItem(h, "slack:big", slack("C0BIGGROUP:1796675801.083869", A), "slack:C0BIGGROUP:1796675801.083869");
  // The same group, the owner mentioned by id; a channel message that names the owner; a DM; a group whose size is unknown.
  await seedItem(h, "slack:named", slack("C0BIGGROUP:1796675802.000100", { ...A, mentions_owner: true }), "slack:C0BIGGROUP:1796675802.000100");
  await seedItem(h, "slack:chan", slack("C0CHAN:1796675803.000100", { ...A, conversation: "channel", conversation_size: null, mentions_owner: true }, { resource: "C0CHAN" }), "slack:C0CHAN:1796675803.000100");
  await seedItem(h, "slack:dm", slack("D0DM:1796675804.000100", { ...A, conversation: "direct", conversation_size: 2 }, { resource: "D0DM" }), "slack:D0DM:1796675804.000100");
  // A channel's size is its connection's fact: four people read like a small group, two hundred like a channel, none known as a channel.
  await seedItem(h, "slack:small", slack("C0SMALL:1796675808.000100", { ...A, conversation: "channel", conversation_size: 4 }, { resource: "C0SMALL" }), "slack:C0SMALL:1796675808.000100");
  await seedItem(h, "slack:large", slack("C0LARGE:1796675809.000100", { ...A, conversation: "channel", conversation_size: 200 }, { resource: "C0LARGE" }), "slack:C0LARGE:1796675809.000100");
  await seedItem(h, "slack:unknown", slack("C0UNK:1796675810.000100", { ...A, conversation: "channel", conversation_size: null }, { resource: "C0UNK" }), "slack:C0UNK:1796675810.000100");
  await seedItem(h, "slack:unsized", slack("C0SOME:1796675805.000100", { ...A, conversation_size: null }, { resource: "C0SOME" }), "slack:C0SOME:1796675805.000100");
  // The facts reach the agent with each item.
  expect((await tool(h, "intake_items", {})).ok).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ item: "slack:big", addressing: A })]) });
  const r = (await tool(h, "intake_decide", { decisions: ["big", "named", "chan", "dm", "unsized", "small", "large", "unknown"].map((i) => ({ item: `slack:${i}`, outcome: "owner", ...ask })) })).ok;
  expect(r).toMatchObject({ decided: 5, refused: [
    { item: "slack:big", why: expect.stringContaining("not addressed to the owner: a message in a group of 7") },
    { item: "slack:large", why: expect.stringContaining("a message in a channel of 200") },
    { item: "slack:unknown", why: expect.stringContaining("a message in a channel that") },
  ] });
  // Nor is a promise made there one to the owner; the owner's own ask of someone there still waits on them.
  const waits = { outcome: "waiting", waiting: [{ title: "Lucca: the release notes" }] };
  await seedItem(h, "slack:asked", slack("C0LARGE:1796675811.000100", { ...A, conversation: "channel", conversation_size: 200 }, { resource: "C0LARGE", from_owner: true, author: "U_OWNER", parties: ["U_LUCCA"] }), "slack:C0LARGE:1796675811.000100");
  await seedItem(h, "slack:promised", slack("D0DM:1796675812.000100", { ...A, conversation: "direct", conversation_size: 2 }, { resource: "D0DM" }), "slack:D0DM:1796675812.000100");
  expect((await tool(h, "intake_decide", { decisions: ["large", "asked", "promised"].map((i) => ({ item: `slack:${i}`, ...waits })) })).ok).toMatchObject({ decided: 2, refused: [{ item: "slack:large", why: expect.stringContaining("not addressed to the owner") }] });
  // Refused, it stays this run's to decide again: nothing is allowed.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:big", outcome: "nothing" }] })).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select outcome from intake.items where id = 'slack:big'")).toEqual([{ outcome: "nothing" }]);
  // The kind is typed and stored as the task's label.
  for (const i of ["named", "chan", "dm", "unsized", "small"]) expect(await ops(h, `slack:${i}`)).toEqual([expect.objectContaining({ op: "create", owner: true, labels: ["needs-response"] })]);
  // A todo is the owner's own promise: an owner task's label is set from whose message it is, whatever kind is passed.
  await seedItem(h, "slack:promise", slack("C0SOME:1796675806.000100", { ...A, conversation: "direct" }, { resource: "C0SOME" }), "slack:C0SOME:1796675806.000100");
  await seedItem(h, "slack:mine", slack("C0SOME:1796675807.000100", { ...A, conversation: "channel" }, { resource: "C0SOME", from_owner: true, author: "U_OWNER" }), "slack:C0SOME:1796675807.000100");
  const todo = { kind: "todo", title: "Send the deck", body: "You promised the deck." };
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:promise", outcome: "owner", ...todo }, { item: "slack:mine", outcome: "owner", title: "Send the deck", body: "You promised the deck." }] })).ok).toMatchObject({ decided: 2 });
  expect(await ops(h, "slack:promise")).toEqual([expect.objectContaining({ labels: ["needs-response"] })]);
  expect(await ops(h, "slack:mine")).toEqual([expect.objectContaining({ labels: ["todo"] })]);
}, 60_000);

test("a malformed decision comes back refused with why and the rest stand; a malformed call is refused, never a delivery left unknown", async () => {
  h = await fresh();
  const ev = (id: string, over: Record<string, unknown> = {}) => ({ connection: "slack", resource: "D4", id: `D4:${id}`, kind: "message", author: "U_DANA", parties: ["U_DANA"], at: T0, ...over });
  for (const n of ["a", "b", "c"]) await seedItem(h, `slack:${n}`, ev(n), `slack:D4:${n}`);
  await seedItem(h, "slack:mine", ev("mine", { author: "U_OWNER", from_owner: true }), "slack:D4:mine");
  const r = (await tool(h, "intake_decide", { decisions: [
    // A promise made to the owner sent as an owner task: refused, saying which outcome carries it.
    { item: "slack:a", outcome: "owner", title: "Dana: the numbers", waiting: [{ title: "Dana: the numbers" }] },
    { item: "slack:b", outcome: "owner", title: "Reply to Dana" },
    { item: "slack:c", outcome: "waiting", waiting: [{ title: "Dana: the numbers by Friday" }] },
    // The owner's own ask of Dana: Dana owes it, the one other person in the DM.
    { item: "slack:mine", outcome: "waiting", waiting: [{ title: "Dana: the deck" }] },
  ] })).ok;
  expect(r).toMatchObject({ decided: 2, refused: [
    { item: "slack:a", why: expect.stringContaining("waiting entries go with outcome waiting") },
    { item: "slack:b", why: expect.stringContaining("title and body") },
  ] });
  for (const i of ["c", "mine"]) expect(await ops(h, `slack:${i}`)).toEqual([expect.objectContaining({ op: "create", labels: ["waiting-on"], evidence: expect.objectContaining({ counterparty: { address: "U_DANA" }, action: expect.stringContaining("Dana:") }) })]);
  // The owner owes nothing they wait on.
  await seedItem(h, "slack:self", ev("self", { author: "U_OWNER", from_owner: true }), "slack:D4:self");
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:self", outcome: "waiting", waiting: [{ title: "The deck", party: "U_OWNER" }] }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:self", why: expect.stringContaining("owes nothing") }] });
  // A party given blank is refused, never taken for the author.
  await seedItem(h, "slack:blank", ev("blank"), "slack:D4:blank");
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:blank", outcome: "waiting", waiting: [{ title: "Someone: the deck", party: " " }] }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:blank", why: expect.stringContaining("party, when given") }] });
  // The owner writing again after their own promise leaves it a promise: only an ask of the owner is answered by their later word.
  await seedItem(h, "slack:vow", ev("1796000001.000100", { author: "U_OWNER", from_owner: true, thread: "t9" }), "slack:D4:t9");
  await seedItem(h, "slack:later", ev("1796000009.000100", { author: "U_OWNER", from_owner: true, thread: "t9" }), "slack:D4:t9");
  const listed = (await tool(h, "intake_items", {})).ok as { items: { item: string; answered?: boolean }[] };
  expect(listed.items.find((i) => i.item === "slack:vow")).toEqual(expect.not.objectContaining({ answered: true }));
  expect(listed.items.some((i) => i.item === "slack:vow")).toBe(true);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:vow", outcome: "owner", title: "Send Dana the deck", body: "You promised Dana the deck." }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "slack:vow")).toEqual([expect.objectContaining({ labels: ["todo"] })]);
  // An empty waiting list on a non-waiting outcome is treated as absent; a non-empty or malformed value is still refused.
  await seedItem(h, "slack:empty", ev("empty"), "slack:D4:empty");
  await seedItem(h, "slack:empty-none", ev("empty-none"), "slack:D4:empty-none");
  await seedItem(h, "slack:null", ev("null"), "slack:D4:null");
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:empty", outcome: "owner", title: "Reply to Dana", body: "Dana asks.", waiting: [] }] })).ok).toMatchObject({ decided: 1 });
  expect(await ops(h, "slack:empty")).toEqual([expect.objectContaining({ op: "create", owner: true, title: "Reply to Dana" })]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:empty-none", outcome: "nothing", waiting: [] }] })).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select outcome from intake.items where id = 'slack:empty-none'")).toEqual([{ outcome: "nothing" }]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:null", outcome: "owner", title: "Reply to Dana", body: "Dana asks.", waiting: null }] })).ok).toMatchObject({ decided: 0, refused: [{ item: "slack:null", why: expect.stringContaining("waiting entries go with outcome waiting") }] });
  // A call with no decisions at all is refused with why: the kernel reads a refusal, not a delivery it cannot see.
  const bare = await h.host.workers.invoke("intake", "tool:intake.intake_decide", { decisions: [] }, 20_000, { bound: { connection: "intake", account: "default" }, ref: run() as never });
  expect(bare).toMatchObject({ error: "refused", why: expect.stringContaining("decisions is required") });
}, 60_000);

test("only the owner's own later reply answers an ask: a bot's post in the thread does not", async () => {
  h = await fresh();
  const ev = (id: string, at: string, over: Record<string, unknown> = {}) => ({ connection: "slack", resource: "C7", id, kind: "message", thread: "1796000000.000100", author: "U_DANA", at, ...over });
  await seedItem(h, "slack:ask", ev("C7:1796000001.000100", "2026-12-06T09:00:00Z"), "slack:C7:1796000000.000100");
  await seedItem(h, "slack:bot", ev("C7:1796000002.000100", "2026-12-06T09:10:00Z", { author: "B_BOT", bot: true }), "slack:C7:1796000000.000100");
  expect((await tool(h, "intake_items", {})).ok).toMatchObject({ items: expect.arrayContaining([expect.not.objectContaining({ answered: true })]) });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:ask", outcome: "owner", kind: "needs-response", title: "Reply to Dana", body: "Dana asks." }, { item: "slack:bot", outcome: "nothing" }] })).ok).toMatchObject({ decided: 2 });
  expect(await sql(h, "select outcome from intake.items where id = 'slack:ask'")).toEqual([{ outcome: "owner" }]);
}, 60_000);

test("intake_decisions_recent lists what the agent decided and what the rules settled, newest first, whatever the order they arrived in", async () => {
  h = await fresh();
  const ev = (id: string, at: string, over: Record<string, unknown> = {}) => ({ connection: "google_workspace", resource: "owner@example.com", id, kind: "message", thread: id, author: "dana@acme.com", author_name: "Dana", text: `Words of ${id}`, at, ...over });
  // The first item arrived first and is decided last: the newest decision is the one decided last, not the one that arrived last.
  await seedItem(h, "google_workspace:old", ev("old", "2026-12-06T02:47:00.000Z"), "gmail:old");
  await seedItem(h, "google_workspace:new", ev("new", "2026-12-06T06:14:00.000Z"), "gmail:new");
  await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:new", outcome: "owner", kind: "needs-response", title: "Reply to Dana", body: "Dana asks." }] });
  await new Promise((r) => setTimeout(r, 20));
  await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:old", outcome: "nothing" }] });
  await sql(h, "insert into intake.processed (object, action, rule, at) values ('slack:C1:9', 'drop', 'builtin:bots', now() - interval '1 hour')");
  // Newer triage still waiting on the agent, or an item nobody acts on, is not a decision.
  await sql(h, "insert into intake.processed (object, action) values ('gmail:waiting', 'judge'), ('slack:held', 'held')");
  const r = await tool(h, "intake_decisions_recent", {});
  if (!r.ok) throw new Error(JSON.stringify(r));
  const list = (r.ok as { decisions: { by: string; item?: string; object?: string; outcome: string; from?: string; text?: string }[] }).decisions;
  expect(list.map((d) => d.item ?? d.object)).toEqual(["google_workspace:old", "google_workspace:new", "slack:C1:9"]);
  expect(list[1]).toMatchObject({ by: "agent", outcome: "owner", from: "Dana", text: "Words of new" });
  expect(list[2]).toMatchObject({ by: "code", outcome: "drop", rule: "builtin:bots" });
  expect(((await tool(h, "intake_decisions_recent", { n: 1 })).ok as { decisions: unknown[] }).decisions).toHaveLength(1);
  // Pages are cut by size, never silently: the older rows come with `before`.
  for (let i = 0; i < 49; i++) await sql(h, "insert into intake.processed (object, action, rule, at) values ($1, 'drop', $2, now() - interval '2 hours')", [`slack:C2:${i}`, "builtin:" + "x".repeat(300)]);
  const page = (await tool(h, "intake_decisions_recent", { n: 50 })).ok as { decisions: { decided_at: string }[]; more_before?: string };
  expect(page.more_before).toBe(page.decisions.at(-1)?.decided_at);
  expect(JSON.stringify(page).length).toBeLessThan(11_000);
  expect(((await tool(h, "intake_decisions_recent", { n: 50, before: page.more_before })).ok as { decisions: unknown[] }).decisions.length).toBeGreaterThan(0);
  expect(await tool(h, "intake_decisions_recent", { since: "nope" })).toEqual({ error: expect.stringContaining("since is an ISO time") });
}, 60_000);

test("event handlers make no host calls: batch and on_task queue events and ask for the work pass", async () => {
  h = await fresh();
  const { ctx, hostCalls } = strictModuleApi(h, "intake", 5_000);
  const e = mail("strict1");
  expect(await handle("batch", { events: [e] }, ctx)).toEqual([{ position: e.position, kind: "emit", event: "intake.due", body: {} }]);
  const t = await coreTask(h, { markers: ["source:gmail:t-strict"] });
  const te = logged("core", "task.done", { number: t.number }, { taskId: t.id, actor: { kind: "agent", agent: randomUUID() } });
  expect(await handle("on_task", { events: [te] }, ctx)).toEqual([{ position: te.position, kind: "emit", event: "intake.due", body: {} }]);
  expect(hostCalls).toEqual([]);
  expect(await sql(h, "select handler from intake.inbox order by position")).toEqual([{ handler: "batch" }, { handler: "on_task" }]);
}, 60_000);

test("intake_decide commits the item decision before notifying: the item is not locked while the notice goes out", async () => {
  h = await fresh();
  const item = "slack:lock-test";
  const ev = { connection: "slack", resource: "C1", id: "C1:lock-test", kind: "message", thread: "1700.1", author: "U1", at: T0 };
  await seedItem(h, item, ev, "slack:C1:1700.1");
  let unlocked: boolean | undefined;
  const ref = run();
  const ctx = {
    call: { id: "tool-strict", ref: ref as never, signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(h, "intake"),
    host: async (fn: string) => (fn === "points.read" || fn === "agents.directory" ? [] : Promise.reject(new Error(`unexpected host call ${fn}`))),
    notify: async () => {
      const c = await h.db.owner.pool.connect();
      try {
        await c.query("begin");
        await c.query("set local search_path = mod_intake");
        const r = await c.query("select 1 from items where id = $1 for update nowait", [item]);
        unlocked = r.rowCount === 1;
      } catch {
        unlocked = false;
      } finally {
        await c.query("rollback").catch(() => undefined);
        c.release();
      }
    },
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  expect(await intakeTools.intake_decide({ decisions: [{ item, outcome: "alert", text: "Prod is down" }] }, ctx)).toMatchObject({ decided: 1 });
  expect(unlocked).toBe(true);
  expect(await sql(h, "select state, outcome from intake.items where id = $1", [item])).toEqual([{ state: "decided", outcome: "alert" }]);
  expect(await sql(h, "select item from intake.alerts where conv = 'slack:C1:1700.1'")).toEqual([{ item }]);
}, 60_000);

test("an alert someone else is handling waits for the digest, one line a conversation, and quietens no later alert", async () => {
  h = await fresh();
  const ev = (id: string) => ({ connection: "slack", resource: "C1", id: `C1:${id}`, kind: "message", thread: "1700.1", author: "U1", at: T0 });
  await seedItem(h, "slack:handled", ev("handled"), "slack:C1:1700.1");
  await seedItem(h, "slack:worse", ev("worse"), "slack:C1:1700.1");
  const sent: { kind?: string; dedupe_key?: string }[] = [];
  const ctx = {
    call: { id: "tool-digest", ref: run() as never, signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(h, "intake"),
    host: async () => [],
    notify: async (_text: string, o: { kind?: string; dedupe_key?: string }) => void sent.push(o),
    events: { append: () => Promise.reject(new Error("unexpected append")) },
  } as unknown as HostApi;
  await intakeTools.intake_decide({ decisions: [{ item: "slack:handled", outcome: "alert", handled: true, text: "Checkout is down, Dana is on it" }] }, ctx);
  await intakeTools.intake_decide({ decisions: [{ item: "slack:worse", outcome: "alert", text: "Checkout is still down and Dana left: someone is needed" }] }, ctx);
  expect(sent.map((o) => o.kind)).toEqual(["info", "alert"]);
  expect(sent[0]?.dedupe_key).toStartWith("handled:");
}, 60_000);

test("a work pass without room leaves its queued event and asks for the next pass", async () => {
  h = await fresh();
  const e = mail("roomless");
  await sql(h, "insert into intake.inbox (position, handler, event) values ($1, 'batch', $2)", [e.position, JSON.stringify(e)]);
  const r = await h.host.workers.invoke("intake", "subscriber:intake.work", { events: [{ position: "810001", source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} }] }, 4_500);
  if (!("ok" in r)) throw new Error(r.why);
  expect(r.value).toEqual([{ position: "810001", kind: "emit", event: "intake.due", body: {} }]);
  expect(await sql(h, "select position from intake.inbox")).toEqual([{ position: e.position }]);
}, 60_000);

test("an alert decision left owed by a stopped process returns to the queue for the next judgment", async () => {
  h = await fresh();
  const ev = { connection: "slack", resource: "C1", id: "C1:owed", kind: "message", thread: "1700.1", author: "U1", at: T0 };
  await seedItem(h, "slack:owed", ev, "slack:C1:1700.1");
  await sql(h, "update intake.items set state = 'decided', outcome = 'alert', decided_at = now(), claim = null, claim_until = null, reader = null, next_at = null where id = 'slack:owed'");
  await sql(h, "insert into intake.alert_owed (item, conv, text) values ('slack:owed', 'slack:C1:1700.1', 'Prod is down')");
  await batch(h, [logged("intake", "intake.due", {}, { actor: { kind: "system" } })], "work");
  expect(await sql(h, "select state, outcome from intake.items where id = 'slack:owed'")).toEqual([{ state: "queued", outcome: null }]);
  expect(await sql(h, "select 1 from intake.alert_owed")).toEqual([]);
}, 60_000);

test("a deletion that arrives before the work pass retires the queued message", async () => {
  h = await fresh();
  const msg = mail("delcheck");
  const del = { ...msg, position: String(pos++), body: { ...msg.body, deleted: true } };
  await batch(h, [msg], "batch", { work: false });
  await batch(h, [del], "batch", { work: false });
  const wake = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
  await batch(h, [wake], "work");
  expect(await sql(h, "select id from intake.items where ev->>'id' = $1", [msg.body.id])).toEqual([]);
  expect(await sql(h, "select action from intake.processed where object = $1", [`google_workspace:${msg.body.id}`])).toEqual([{ action: "deleted" }]);
}, 60_000);

test("a work pass cut mid-inbox commits the rows it settled, keeps their effects and the owner's authority, and the next pass continues", async () => {
  h = await fresh();
  const ownerReply = { position: "900001", source: "core", kind: "task.owner_replied", taskId: "t-owner", actor: { kind: "user", user: h.ownerId }, body: { module: "intake", number: 42, comment: "Done" } };
  const msg = { ...mail("cut2"), position: "900002", source: "google_workspace", connection: "google_workspace" };
  await sql(h, "insert into intake.inbox (position, handler, event) values ('900001', 'on_task', $1), ('900002', 'batch', $2)", [JSON.stringify(ownerReply), JSON.stringify(msg)]);
  let rowReads = 0;
  const host = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "points.read" || fn === "agents.directory") return [];
    if (fn === "tasks.find") {
      if (args["task"] === "t-owner") return { tasks: [{ task: "t-owner", number: 42, title: "Reply to Dana", status: "open", created_at: T0, assignee: null, filings: [] }] };
      rowReads++;
      if (rowReads === 1) throw new PassCut("the page cut");
      return { tasks: [] };
    }
    throw new Error(`unexpected host call ${fn}`);
  };
  const ctx = {
    call: { id: "work-cut", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(h, "intake"),
    host,
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = (position: string) => handle("work", { events: [{ position, source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} }] }, ctx);
  const first = await wake("900100");
  // The owner reply settled before the cut and kept the reply event's authority; the page's rest stayed queued.
  expect(first).toEqual([
    expect.objectContaining({ position: "900100", kind: "enqueue", routine: "intake.intake-work", of: ["900001"] }),
    { position: "900100", kind: "emit", event: "intake.due", body: {} },
  ]);
  expect(await sql(h, "select position from intake.inbox order by position::bigint")).toEqual([{ position: "900002" }]);
  expect(await sql(h, "select position from intake.deliveries where position like 'work-inbox|%'")).toEqual([]);
  expect(await sql(h, "select position from intake.deliveries where position = 'work|900100'")).toEqual([{ position: "work|900100" }]);
  // The next pass settles the rest and queues the message for judgment under its own event.
  const second = await wake("900101");
  expect(second).toEqual([expect.objectContaining({ position: "900101", kind: "enqueue", routine: "intake.intake-work", of: ["900002"] })]);
  expect(await sql(h, "select position from intake.inbox")).toEqual([]);
  expect(await sql(h, "select id from intake.items where ev->>'id' = $1", [msg.body.id])).toEqual([{ id: `google_workspace:${msg.body.id}` }]);
}, 60_000);

test("a revision retires the original's queued inbox row so a page cut cannot dispatch the stale message", async () => {
  h = await fresh();
  const msg = mail("revorig");
  const rev = { ...msg, position: String(pos++), body: { ...msg.body, revision: "2026-12-06T10:05:00.000Z", text: "Updated text" } };
  await batch(h, [msg], "batch", { work: false });
  await batch(h, [rev], "batch", { work: false });
  // The original waited in the inbox at an earlier position; the revision's event retired it.
  expect(await sql(h, "select position from intake.inbox where handler = 'batch' order by position::bigint")).toEqual([{ position: rev.position }]);
  const wake = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
  await batch(h, [wake], "work");
  expect(await sql(h, "select id from intake.items where ev->>'id' = $1 order by id", [msg.body.id])).toEqual([{ id: `google_workspace:${msg.body.id}:rev:2026-12-06T10:05:00.000Z` }]);
}, 60_000);

test("a burst page settles set-based: one intake.due per batch, one marker read per work page and non-wake work events acked together", async () => {
  h = await fresh();
  const events = Array.from({ length: 50 }, (_, i) => mail(`burst${i}`, { thread: `burst-thread-${i}` }));
  const last = events[events.length - 1];
  if (!last) throw new Error("no events in the page");
  // The 50-event page settles in one pass and wakes Intake once, carried on its last inserted event.
  const first = await handle("batch", { events }, strictModuleApi(h, "intake", 5_000).ctx);
  expect(first).toEqual([{ position: last.position, kind: "emit", event: "intake.due", body: {} }]);
  expect(await sql(h, "select count(*)::int as n from intake.inbox")).toEqual([{ n: 50 }]);

  // The work page settles all 50 inbox rows with one tasks.find for their conversations and one transaction for the chunk.
  const db = moduleDb(h, "intake");
  let txs = 0;
  let markerReads = 0;
  let markerCount = 0;
  let ackInserts = 0;
  const query: HostApi["db"]["query"] = (sql, params) => {
    if (/insert into deliveries.*unnest/.test(sql)) ackInserts++;
    return db.query(sql, params);
  };
  const ctx = {
    call: { id: "burst-work", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: {
      query,
      tx: (fn: Parameters<HostApi["db"]["tx"]>[0]) => {
        txs++;
        return db.tx((tx) =>
          fn({
            query: (sql, params) => {
              if (/insert into deliveries.*unnest/.test(sql)) ackInserts++;
              return tx.query(sql, params);
            },
          }),
        );
      },
    },
    host: async (fn: string, args: Record<string, unknown>) => {
      if (fn === "points.read" || fn === "agents.directory") return [];
      if (fn === "tasks.find" && Array.isArray(args.markers)) {
        markerReads++;
        markerCount = args.markers.length;
        return { tasks: [] };
      }
      throw new Error(`unexpected host call ${fn}`);
    },
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = { position: "990001", source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} };
  const page = await handle("work", { events: [wake] }, ctx);
  const enq = page.find((e) => e.kind === "enqueue");
  if (!enq || enq.kind !== "enqueue") throw new Error("the page's judgment was not dispatched");
  expect(enq).toMatchObject({ position: "990001", agent: "inbox-agent", routine: "intake.intake-work" });
  expect([...(enq.of ?? [])].sort()).toEqual(events.map((e) => e.position).sort());
  expect(page.find((e) => e.kind === "emit")).toEqual({ position: "990001", kind: "emit", event: "intake.due", body: {} });
  expect(await sql(h, "select count(*)::int as n from intake.processed where action = 'judge'")).toEqual([{ n: 50 }]);
  expect(await sql(h, "select count(*)::int as n from intake.inbox")).toEqual([{ n: 0 }]);
  expect(markerReads).toBe(1);
  expect(markerCount).toBe(50);
  expect(txs).toBe(2);

  // A work batch's fresh non-wake events are acknowledged in one statement, not one transaction each.
  const others = Array.from({ length: 20 }, () => logged("intake", "intake.tick", {}, { actor: { kind: "system" } }));
  const wake2 = { position: "990002", source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} };
  await handle("work", { events: [wake2, ...others] }, ctx);
  expect(ackInserts).toBe(1);
  expect(await sql(h, "select count(*)::int as n from intake.deliveries where position = any($1::text[]) and effects = '[]'::jsonb", [others.map((e) => `work|${e.position}`)])).toEqual([{ n: 20 }]);
}, 60_000);

test("a multi-hundred-event backlog drains in bounded pages: one wake per batch page, never one per event", async () => {
  h = await fresh();
  const total = 250;
  const queue = Array.from({ length: total }, (_, i) => mail(`backlog${i}`, { thread: `backlog-thread-${i}` }));
  let wakes = 0;
  let cycles = 0;
  // Drive Intake the way the kernel's serial lane does: a page of 50 events, then the work pass its single wake asks for.
  for (let i = 0; i < queue.length; i += 50) {
    cycles++;
    const out = await batch(h, queue.slice(i, i + 50), "batch", { work: false });
    const due = out.filter((e) => e.kind === "emit" && e.event === "intake.due");
    expect(due).toHaveLength(1);
    wakes += due.length;
    const wake = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
    const worked = await batch(h, [wake], "work");
    if (worked.some((e) => e.kind === "emit" && e.event === "intake.due")) {
      const next = logged("intake", "intake.due", {}, { actor: { kind: "system" } });
      await batch(h, [next], "work");
    }
  }
  expect(cycles).toBe(Math.ceil(total / 50));
  expect(wakes).toBe(Math.ceil(total / 50));
  expect(await sql(h, "select count(*)::int as n from intake.processed where action = 'judge'")).toEqual([{ n: total }]);
  expect(await sql(h, "select count(*)::int as n from intake.inbox")).toEqual([{ n: 0 }]);
}, 60_000);

test("a work pass cut mid-page commits the rows it reached and leaves the rest unclaimed for the next pass", async () => {
  h = await fresh();
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('owner', $1, 'route:owner', null, 'test:route')", [JSON.stringify({ connection: "slack", author: ["U_ROUTE"] })]);
  const rows = [
    logged("slack", "message", { resource: "C1", id: "C1:1", thread: "1", author: "U1", text: "hi" }),
    logged("slack", "message", { resource: "C1", id: "C1:2", thread: "2", author: "U2", text: "hi" }),
    logged("slack", "message", { resource: "C9", id: "C9:3", author: "U_ROUTE", text: "route me" }),
  ];
  for (const e of rows) await sql(h, "insert into intake.inbox (position, handler, event) values ($1, 'batch', $2)", [e.position, JSON.stringify(e)]);
  const db = moduleDb(h, "intake");
  let cut = true;
  const host = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "points.read" || fn === "agents.directory") return [];
    if (fn === "tasks.find") {
      if (cut && Array.isArray(args.markers) && args.markers.some((m) => String(m).startsWith("chat:"))) throw new PassCut("the page cut");
      return { tasks: [] };
    }
    throw new Error(`unexpected host call ${fn}`);
  };
  const ctx = {
    call: { id: "cut-page", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db,
    host,
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = (position: string) => ({ position, source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} });
  const first = await handle("work", { events: [wake("992001")] }, ctx);
  expect(first).toContainEqual({ position: "992001", kind: "emit", event: "intake.due", body: {} });
  // Two rows settled and committed; the third stays in the inbox with its claim released.
  expect(await sql(h, "select count(*)::int as n from intake.processed where action = 'judge'")).toEqual([{ n: 2 }]);
  expect(await sql(h, "select position, claim, claim_until from intake.inbox")).toEqual([{ position: rows[2]?.position, claim: null, claim_until: null }]);
  // The next pass, with room, settles the rest.
  cut = false;
  await handle("work", { events: [wake("992002")] }, ctx);
  expect(await sql(h, "select count(*)::int as n from intake.processed")).toEqual([{ n: 3 }]);
  expect(await sql(h, "select action from intake.processed where action = 'route'")).toEqual([{ action: "route" }]);
  expect(await sql(h, "select 1 from intake.inbox")).toEqual([]);
}, 60_000);

test("a task carrying an extra conversation marker is found on every conversation it names", async () => {
  h = await fresh();
  // Intake's filing evidence names gmail:tA, while the task also carries source:gmail:tB (as an agent's own task can).
  await coreTask(h, { markers: ["source:gmail:tA", "source:gmail:tB"], key: "intake:conv:tA", evidence: { conv: "gmail:tA" } });
  const added = (thread: string, n: number) => logged("google_workspace", "label_added", { resource: "owner@example.com", id: `a:${thread}:label:${n}`, object: `owner@example.com:${thread}`, thread, data: { label: "Aiden" } });
  await batch(h, [added("tA", 1), added("tB", 2)]);
  // Both labels find the open task, so neither routes a second one.
  expect(await sql(h, "select object, action from intake.processed order by object")).toEqual([
    { object: "google_workspace:a:tA:label:1", action: "leave" },
    { object: "google_workspace:a:tB:label:2", action: "leave" },
  ]);
  expect(await sql(h, "select 1 from intake.items where id like 'route:%'")).toEqual([]);
}, 60_000);

test("a task chunk commits the rows it resolved before a later task lookup cuts the pass", async () => {
  h = await fresh();
  const reply = (id: string, n: number) => ({
    position: String(900001 + n),
    source: "core",
    kind: "task.owner_replied",
    taskId: id,
    actor: { kind: "user", user: h.ownerId },
    body: { module: "intake", number: 40 + n, comment: "Done" },
  });
  const events = [reply("t-chunk-1", 0), reply("t-chunk-2", 1), reply("t-chunk-3", 2)];
  for (const e of events) await sql(h, "insert into intake.inbox (position, handler, event) values ($1, 'on_task', $2)", [e.position, JSON.stringify(e)]);
  let cut = true;
  const host = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "points.read" || fn === "agents.directory") return [];
    if (fn === "tasks.find") {
      const id = String(args["task"] ?? "");
      if (id === "t-chunk-3" && cut) throw new PassCut("the chunk cut");
      const n = events.findIndex((e) => e.taskId === id);
      if (n < 0) return { tasks: [] };
      return { tasks: [{ task: id, number: 40 + n, title: "Reply to Dana", status: "open", created_at: T0, assignee: null, filings: [] }] };
    }
    throw new Error(`unexpected host call ${fn}`);
  };
  const ctx = {
    call: { id: "task-chunk-cut", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(h, "intake"),
    host,
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = (position: string) => handle("work", { events: [{ position, source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} }] }, ctx);
  const first = await wake("910001");
  // The two rows resolved before the cut committed; the third stayed queued and the pass asked for the rest.
  expect(first.filter((e) => e.kind === "enqueue").map((e) => e.of)).toEqual([["900001"], ["900002"]]);
  expect(first).toContainEqual({ position: "910001", kind: "emit", event: "intake.due", body: {} });
  expect(await sql(h, "select position, claim from intake.inbox")).toEqual([{ position: "900003", claim: null }]);
  // With room the next pass settles the remaining row.
  cut = false;
  const second = await wake("910002");
  expect(second.filter((e) => e.kind === "enqueue").map((e) => e.of)).toEqual([["900003"]]);
  expect(await sql(h, "select 1 from intake.inbox")).toEqual([]);
}, 60_000);

test("the dispatcher reads filing keys in bounded groups and commits what it dispatched when a later lookup cuts", async () => {
  h = await fresh();
  const total = 25;
  for (let i = 0; i < total; i++) {
    const op = { op: "create", key: `intake:route:disp${i}`, position: String(950000 + i), owner: true, title: `Item ${i}`, body: "", markers: [], evidence: {} };
    await sql(h, "insert into intake.items (id, conv, ev, state, outcome, filings, next_at) values ($1, $2, $3, 'decided', 'owner', $4, now())", [
      `route:disp${i}`,
      `gmail:disp${i}`,
      JSON.stringify({ connection: "google_workspace", resource: "owner@example.com", id: `disp${i}`, kind: "message", thread: `disp${i}`, author: "dana@acme.com", at: T0 }),
      JSON.stringify([op]),
    ]);
  }
  let calls = 0;
  let cut = true;
  const host = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "points.read" || fn === "agents.directory") return [];
    if (fn === "tasks.find") {
      expect(Array.isArray(args["keys"])).toBe(true);
      calls++;
      if (calls === 2 && cut) throw new PassCut("the dispatcher lookup cut");
      return { tasks: [] };
    }
    throw new Error(`unexpected host call ${fn}`);
  };
  const ctx = {
    call: { id: "dispatch-cut", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(h, "intake"),
    host,
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = (position: string) => handle("work", { events: [{ position, source: "intake", kind: "intake.due", actor: { kind: "system" }, body: {} }] }, ctx);
  const first = await wake("960001");
  const dispatched = first.filter((e) => e.kind === "create_task");
  expect(dispatched.length).toBeGreaterThan(0);
  expect(dispatched.length).toBeLessThan(total);
  expect(first).toContainEqual({ position: "960001", kind: "emit", event: "intake.due", body: {} });
  expect(await sql(h, "select count(*)::int as n from intake.items where fails > 0")).toEqual([{ n: dispatched.length }]);
  // The rest are still due and the next pass dispatches them.
  cut = false;
  await wake("960002");
  expect(await sql(h, "select count(*)::int as n from intake.items where fails > 0")).toEqual([{ n: total }]);
}, 60_000);
