import { readFileSync } from "node:fs";
// Intake on the real module host and Postgres: the subscriber handlers as phase 4's dispatcher calls them (rows written
// once, effects bound to positions), and the agent's and owner's tools on mod_intake.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { intakeWorld, rows } from "./world.ts";

// One world for the file, emptied before each journey.
const fresh = sharedWorld(() => intakeWorld());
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
async function batch(x: HostWorld, events: unknown[], handler = "batch"): Promise<Effect[]> {
  const r = await x.host.workers.invoke("intake", `subscriber:intake.${handler}`, { events }, 20_000);
  if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
  return Array.isArray(r.value) ? r.value : [];
}
type Ref = { ws: string; agent: string; task: string; attempt: string; fence: number; authority: "owner" | "external" };
const tool = async (x: HostWorld, name: string, args: unknown, ref?: Ref) => {
  const r = await x.host.workers.invoke("intake", `tool:intake.${name}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
};
const sql = (x: HostWorld, q: string, p: unknown[] = []) => rows(x, q, p);
const seedItem = (x: HostWorld, id: string, ev: Record<string, unknown>, conv = "gmail:t1") =>
  sql(x, "insert into intake.items (id, conv, ev, at) values ($1, $2, $3, $4)", [id, conv, JSON.stringify(ev), T0]);

test("a batch settles in code: rows written once, effects bound to positions and the same on a re-run", async () => {
  h = await fresh();
  const task41 = randomUUID();
  await sql(h, "insert into intake.markers (conv, task, author) values ('gmail:t2', '41', 'eve@acme.com')");
  await sql(h, "insert into intake.tasks (number, id) values ('41', $1)", [task41]);
  await sql(h, "insert into intake.day0 (connection, first) values ('google_workspace', now())");
  const events = [
    mail("m1"),
    mail("m2", { thread: "t2", author: "eve@acme.com", url: "https://mail.test/t2" }),
    mail("m3", { data: { automated: "list" } }),
    logged("google_workspace", "label_change", { resource: "owner@example.com", id: "a:t9:label:5", object: "owner@example.com:t9", data: { added: ["Aiden"] } }),
    logged("slack", "message", { resource: "C1", id: "C1:1765000000.000100", author: "U2", text: "deploy?" }),
  ];
  const [m1, m2, , lab, sl] = events.map((e) => e.position) as [string, string, string, string, string];
  const first = await batch(h, events);
  // A crash before the checkpoint re-runs the batch: the same effects, and no second row.
  expect(await batch(h, events)).toEqual(first);
  expect(await sql(h, "select object, action from intake.processed order by object")).toEqual([
    { object: "google_workspace:a:t9:label:5", action: "route" },
    { object: "google_workspace:owner@example.com:m1", action: "judge" },
    { object: "google_workspace:owner@example.com:m2", action: "note+judge" },
    { object: "google_workspace:owner@example.com:m3", action: "drop" },
    { object: "slack:C1:1765000000.000100", action: "judge" },
  ]);
  const judge = { kind: "enqueue", agent: "inbox-agent", routine: "intake.intake-work", body: expect.objectContaining({ kind: "intake.judgment" }) };
  expect(first).toEqual([
    { position: m1, ...judge },
    // The note names who wrote and where, never the words.
    { position: m2, kind: "comment", task: task41, body: "In a conversation with an open task. Dana wrote: https://mail.test/t2." },
    { position: m2, ...judge },
    { position: lab, ...judge },
    { position: sl, kind: "enqueue", agent: "inbox-agent", routine: "intake.intake-work", body: expect.objectContaining({ kind: "intake.day0", connection: "slack" }) },
    { position: sl, ...judge },
  ]);
  expect(first.filter((e) => e.position === events[2]?.position)).toEqual([]);
  // The label routes to the owner through the agent, keyed by the marker it files under.
  const [routed] = await sql(h, "select hint from intake.items where id = 'route:gmail:label:t9'");
  expect(routed?.hint).toMatchObject({ action: "route", target: "owner", marker: "source:gmail:label:t9", labels: ["todo", "email"] });
  // The same item delivered again at a later position is not settled again.
  expect(await batch(h, [{ ...events[0], position: String(pos++) }])).toEqual([]);
}, 60_000);

test("a held line is marked held and passed over by day 0; its released copy is triaged once", async () => {
  h = await fresh();
  await sql(h, "insert into intake.day0 (connection, first) values ('slack', now())");
  const line = { resource: "C5", id: "C5:1765000003.000100", author: "U4", author_name: "Rae", text: "cc Engineer the deploy broke" };
  expect(await batch(h, [{ ...logged("slack", "message", line), route: "pending" }])).toEqual([]);
  expect(await sql(h, "select object, action from intake.processed")).toEqual([{ object: "slack:C5:1765000003.000100", action: "held" }]);
  // Day 0 takes the same message from the live history: it is left to the summons.
  expect((await tool(h, "intake_day0", { connection: "slack", found: 1, items: [{ ...line, at: T0, open: "ask" }] })).ok).toMatchObject({ queued: 0 });
  // Released without a task: the hand-back takes the held mark's place, once.
  const copy = { ...logged("slack", "message", line), source: "release:slack", released: true };
  expect(await batch(h, [copy])).toEqual([expect.objectContaining({ kind: "enqueue", body: expect.objectContaining({ kind: "intake.judgment" }) })]);
  expect(await sql(h, "select action from intake.processed")).toEqual([{ action: "judge" }]);
  expect(await batch(h, [{ ...copy, position: String(pos++) }])).toEqual([]);
}, 60_000);

test("the label back while its close waits supersedes the close", async () => {
  h = await fresh();
  await sql(h, "insert into intake.markers (conv, task, key, account, name) values ('gmail:t6', '61', null, 'owner@example.com', 'Dana')");
  const change = (n: number, data: Record<string, unknown>) => logged("google_workspace", "label_change", { resource: "owner@example.com", id: `a:t6:label:${n}`, object: "owner@example.com:t6", data });
  await batch(h, [change(1, { removed: ["Aiden"] })]);
  expect(await sql(h, "select state, hint->>'action' as action from intake.items")).toEqual([{ state: "queued", action: "close" }]);
  await batch(h, [change(2, { added: ["Aiden"] })]);
  expect(await sql(h, "select state from intake.items")).toEqual([{ state: "dropped" }]);
  expect(await sql(h, "select open from intake.markers")).toEqual([{ open: true }]);
}, 60_000);

test("a closed task closes its conversations: the Gmail label clear is a call as inbox-agent, and the owner's cancel adds nothing to the ignore list", async () => {
  h = await fresh();
  const id = randomUUID();
  await sql(h, "insert into intake.markers (conv, task, key, account, name) values ('gmail:t5', '52', 'google_workspace|author|dana@acme.com', 'owner@example.com', 'Dana'), ('gmail:label:t5', '52', null, null, null)");
  const created = logged("core", "task.created", { number: 52, markers: ["source:gmail:t5"] }, { taskId: id });
  expect(await batch(h, [created], "on_task")).toEqual([]);
  expect(await sql(h, "select number, id from intake.tasks")).toEqual([{ number: "52", id }]);
  const cancelled = logged("core", "task.cancelled", { number: 52 }, { taskId: id, actor: { kind: "owner", user: randomUUID() } });
  expect(await batch(h, [cancelled], "on_task")).toEqual([
    { position: cancelled.position, kind: "call", connection: "google_workspace", tool: "gmail_label", args: { thread_id: "t5", remove: ["Aiden"], account: "owner@example.com" } },
  ]);
  expect(await sql(h, "select conv, open from intake.markers order by conv")).toEqual([{ conv: "gmail:label:t5", open: false }, { conv: "gmail:t5", open: false }]);
  expect(await sql(h, "select 1 from intake.rules")).toEqual([]);
  // Once closed, a later close clears nothing again.
  expect(await batch(h, [logged("core", "task.done", { number: 52 }, { taskId: id, actor: { kind: "agent", agent: randomUUID() } })], "on_task")).toEqual([]);
}, 60_000);

test("each label change on a thread is its own item, and the label back after a removal queues the filing again", async () => {
  h = await fresh();
  const change = (n: number, data: Record<string, unknown>) => logged("google_workspace", "label_change", { resource: "owner@example.com", id: `a:t9:label:${n}`, object: "owner@example.com:t9", data });
  await batch(h, [change(1, { added: ["Aiden"] })]);
  await batch(h, [change(2, { removed: ["Aiden"] })]);
  expect(await sql(h, "select state from intake.items where id = 'route:gmail:label:t9'")).toEqual([{ state: "dropped" }]);
  await batch(h, [change(3, { added: ["Aiden"] })]);
  expect(await sql(h, "select state from intake.items where id = 'route:gmail:label:t9'")).toEqual([{ state: "queued" }]);
  expect(await sql(h, "select count(*)::int as n from intake.processed")).toEqual([{ n: 3 }]);
}, 60_000);

test("two tasks' runs never read the same item; a retry on the same task takes its claims over", async () => {
  h = await fresh();
  await seedItem(h, "slack:c1", { connection: "slack", resource: "C1", id: "C1:1", kind: "message", author: "U1", at: T0 }, "slack:C1:1");
  const run = (attempt: string): Ref => ({ ws: h?.ws ?? "", agent: randomUUID(), task: randomUUID(), attempt, fence: 1, authority: "external" });
  const a = run("run-a");
  expect((await tool(h, "intake_items", {}, a)).ok).toMatchObject({ items: [expect.objectContaining({ item: "slack:c1" })] });
  expect((await tool(h, "intake_items", {}, run("run-b"))).ok).toMatchObject({ items: [], done: true });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:c1", outcome: "nothing" }] }, run("run-b"))).ok).toMatchObject({ decided: 0, already: ["slack:c1"] });
  expect((await tool(h, "intake_items", {}, a)).ok).toMatchObject({ items: [expect.objectContaining({ item: "slack:c1" })] });
  // The task's retry after run-a ended takes its claims over at once.
  expect((await tool(h, "intake_items", {}, { ...a, attempt: "run-a-retry", fence: 2 })).ok).toMatchObject({ items: [expect.objectContaining({ item: "slack:c1" })] });
}, 60_000);

test("a later top-level ask in the same Slack DM is offered its open task, and noting on it attaches the new message", async () => {
  h = await fresh();
  const dm = (ts: string, over: Record<string, unknown> = {}) => logged("slack", "message", { resource: "D12", id: `D12:${ts}`, author: "U_DANA", author_name: "Dana", text: "Can you sign this off?", ...over });
  await batch(h, [dm("1796229458.000100")]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:D12:1796229458.000100", outcome: "owner", task: 31 }] })).ok).toMatchObject({ decided: 1 });
  // The same person's later top-level DM message is offered the open task; a different person's ask in the group DM is not.
  const later = dm("1796305163.000200");
  const other = dm("1796305164.000300", { author: "U_LEE", author_name: "Lee" });
  expect((await batch(h, [later, other])).filter((e) => e.kind === "create_task")).toEqual([]);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const open = new Map(read.items.map((i) => [String(i.item), i.open_task]));
  expect(open).toEqual(new Map([
    ["slack:D12:1796305163.000200", "31"],
    ["slack:D12:1796305164.000300", undefined],
  ]));
  // The agent's same-ask call notes the new message on that task: a marker for its own conversation, still one task.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "slack:D12:1796305163.000200", outcome: "note", task: 31 }, { item: "slack:D12:1796305164.000300", outcome: "nothing" }] })).ok).toMatchObject({ decided: 2 });
  expect(await sql(h, "select conv, task, author, open from intake.markers where task = '31' order by conv")).toEqual([
    { conv: "slack:D12:1796229458.000100", task: "31", author: "U_DANA", open: true },
    { conv: "slack:D12:1796305163.000200", task: "31", author: "U_DANA", open: true },
  ]);
  // A day-zero channel item may arrive without a thread; it is still its own conversation, not the channel's open task.
  await sql(h, "insert into intake.markers (conv, task, author) values ('slack:C12:1796229000.000100', '32', 'U_DANA')");
  await seedItem(h, "slack:C12:1796305166.000500", { connection: "slack", resource: "C12", id: "C12:1796305166.000500", kind: "message", author: "U_DANA", at: T0, data: { day0: "ask" } }, "slack:C12:1796305166.000500");
  const day0 = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(day0.items.find((i) => i.item === "slack:C12:1796305166.000500")?.open_task).toBeUndefined();
  // A reaction carries no thread and no sender; it is not a DM message and must not pick up a message task.
  await sql(h, "insert into intake.markers (conv, task) values ('slack:C12:1796000000.000100', '33')");
  const reaction = "slack:C12:1796000001.000100:reaction_added:1701000000";
  await seedItem(h, reaction, { connection: "slack", resource: "C12", id: "C12:1796000001.000100:reaction_added:1701000000", kind: "reaction_added", author: "U_OWNER", at: T0 }, "slack:pin:C12:1796000001.000100");
  const pins = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(pins.items.find((i) => i.item === reaction)?.open_task).toBeUndefined();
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
  const first = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  expect(first.items).toMatchObject([{ item: "route:slack:D12:1796229458.000100", code_decided: expect.objectContaining({ action: "route" }) }]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "route:slack:D12:1796229458.000100", outcome: "owner", task: 31 }] })).ok).toMatchObject({ decided: 1 });
  // The rule routes the same person's later top-level DM message too, but the DM already has an open task: the item is
  // judged with `open_task` instead of being told to file a duplicate. A DM without one still carries its route hint.
  const later = dm("1796305163.000200");
  const elsewhere = dm("1796305170.000400", { resource: "D13", id: "D13:1796305170.000400" });
  expect((await batch(h, [later, elsewhere])).filter((e) => e.kind === "create_task")).toEqual([]);
  const read = (await tool(h, "intake_items", {})).ok as { items: Record<string, unknown>[] };
  const byItem = new Map(read.items.map((i) => [String(i.item), i]));
  expect(byItem.get("route:slack:D12:1796305163.000200")).toMatchObject({ open_task: "31" });
  expect(byItem.get("route:slack:D12:1796305163.000200")?.code_decided).toBeUndefined();
  expect(byItem.get("route:slack:D13:1796305170.000400")).toMatchObject({ code_decided: expect.objectContaining({ action: "route" }) });
  // Noting the repeated ask on the open task attaches the new message to that one task.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "route:slack:D12:1796305163.000200", outcome: "note", task: 31 }, { item: "route:slack:D13:1796305170.000400", outcome: "owner", task: 32 }] })).ok).toMatchObject({ decided: 2 });
  expect(await sql(h, "select conv, task, open from intake.markers where task = '31' order by conv")).toEqual([
    { conv: "slack:D12:1796229458.000100", task: "31", open: true },
    { conv: "slack:D12:1796305163.000200", task: "31", open: true },
  ]);
}, 60_000);

test("an owner-authority run acts only on items whose event carried the owner's authority", async () => {
  h = await fresh();
  await sql(h, "insert into intake.day0 (connection, first) values ('google_workspace', now())");
  const owners = { kind: "connector", connection: "google_workspace", externalId: "owner@example.com", attestedOwner: true };
  await batch(h, [mail("m21", { thread: "t21" }), logged("google_workspace", "message", { resource: "owner@example.com", id: "owner@example.com:m22", thread: "t22", author: "owner@example.com", text: "note to self: renew the lease" }, { actor: owners })]);
  expect(await sql(h, "select id, owner from intake.items order by id")).toEqual([
    { id: "google_workspace:owner@example.com:m21", owner: false },
    { id: "google_workspace:owner@example.com:m22", owner: true },
  ]);
  const run = (authority: "owner" | "external"): Ref => ({ ws: h?.ws ?? "", agent: randomUUID(), task: randomUUID(), attempt: "a", fence: 1, authority });
  const own = run("owner");
  expect((await tool(h, "intake_items", {}, own)).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:owner@example.com:m22" })] });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:m21", outcome: "nothing" }] }, own)).ok).toMatchObject({ decided: 0, already: ["google_workspace:owner@example.com:m21"] });
  expect((await tool(h, "intake_items", {}, run("external"))).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:owner@example.com:m21" })] });
}, 60_000);

test("day 0 is asked for again while it is not taken, at most hourly", async () => {
  h = await fresh();
  const asks = (out: Effect[]) => out.filter((e) => e.kind === "enqueue" && (e.body as { kind?: string }).kind === "intake.day0").length;
  expect(asks(await batch(h, [mail("m31", { thread: "t31" })]))).toBe(1);
  expect(asks(await batch(h, [mail("m32", { thread: "t32" })]))).toBe(0);
  // The first ask was refused (the routine was paused): an hour on, the next event asks again.
  await sql(h, "update intake.day0 set asked = now() - interval '2 hours'");
  expect(asks(await batch(h, [mail("m33", { thread: "t33" })]))).toBe(1);
  await sql(h, "update intake.day0 set asked = now() - interval '2 hours', done = now()");
  expect(asks(await batch(h, [mail("m34", { thread: "t34" })]))).toBe(0);
}, 60_000);

test("recording a note on a conversation whose task already closed leaves it closed", async () => {
  h = await fresh();
  await sql(h, "insert into intake.markers (conv, task, key, author, account, name, open) values ('gmail:t1', '71', null, 'dana@acme.com', 'owner@example.com', 'Dana', false)");
  await seedItem(h, "google_workspace:owner@example.com:m41", { connection: "google_workspace", resource: "owner@example.com", id: "owner@example.com:m41", thread: "t1", kind: "message", author: "dana@acme.com", at: T0 });
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:owner@example.com:m41", outcome: "note", task: 71 }] })).ok).toMatchObject({ decided: 1 });
  expect(await sql(h, "select open from intake.markers")).toEqual([{ open: false }]);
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
  const out = await batch(h, [hit, msg("C6"), msg("C7"), mail("m9", { author: "ops@acme.com" })]);
  const filed = out.filter((e) => e.kind === "create_task");
  expect(filed).toEqual([{ position: hit.position, kind: "create_task", agent: "engineer", title: "Slack from Sam", body: expect.stringContaining("## Routed by\n\nIntake's owner rule (page:slack|resource|C5)"), markers: ["source:slack:C5:1765000000.000100"] }]);
  expect(String(filed[0]?.body)).not.toContain("the build broke");
  expect(await sql(h, "select object, action, missed from intake.processed order by object")).toEqual([
    { object: "google_workspace:owner@example.com:m9", action: "judge", missed: { target: "engineer", reason: "it can't read google_workspace" } },
    { object: "slack:C5:1765000000.000100", action: "route", missed: null },
    { object: "slack:C6:1765000000.000100", action: "judge", missed: { target: "ghost", reason: "it is not on the team" } },
    { object: "slack:C7:1765000000.000100", action: "judge", missed: { target: "retired-bot", reason: "it is disabled" } },
  ]);
  // A second message in the same conversation is judged, not filed for the teammate again.
  const again = await batch(h, [logged("slack", "message", { resource: "C5", id: "C5:1765000001.000100", thread: "1765000000.000100", author: "U3", text: "still broken" })]);
  expect(again.some((e) => e.kind === "create_task")).toBe(false);
  expect(await sql(h, "select action from intake.processed where object = 'slack:C5:1765000001.000100'")).toEqual([{ action: "judge" }]);
  const [missedItem] = await sql(h, "select hint from intake.items where id = 'slack:C6:1765000000.000100'");
  expect(missedItem?.hint).toEqual({ action: "judge", rule: "page:slack|resource|C6", missed: { target: "ghost", reason: "it is not on the team" } });
}, 60_000);

test("the owner's reassignment teaches a sender rule at once; one to a teammate who can't take it is recorded with the reason", async () => {
  h = await fresh();
  await sql(h, "insert into intake.markers (conv, task, key, name) values ('slack:C1:1', '61', 'slack|author|U7', 'Una'), ('gmail:t6', '62', 'google_workspace|author|ops@acme.com', 'Ops')");
  const owner = { kind: "owner", user: randomUUID() };
  await batch(h, [logged("core", "task.assigned", { number: 61, to: "engineer", markers: [] }, { taskId: randomUUID(), actor: owner })], "on_task");
  expect(await sql(h, "select origin, action, key from intake.rules")).toEqual([{ origin: "owner", action: "route:engineer", key: "slack|author|U7" }]);
  // An agent's reassignment teaches nothing; one the teammate can't take is refused with why.
  await batch(h, [logged("core", "task.assigned", { number: 62, to: "engineer", markers: [] }, { taskId: randomUUID(), actor: { kind: "agent", agent: randomUUID() } })], "on_task");
  await batch(h, [logged("core", "task.assigned", { number: 62, to: "engineer", markers: [] }, { taskId: randomUUID(), actor: owner })], "on_task");
  expect(await sql(h, "select key, target, reason from intake.rejections")).toEqual([{ key: "google_workspace|author|ops@acme.com", target: "engineer", reason: "it can't read google_workspace" }]);
  expect((await tool(h, "intake_rules", {})).ok).toMatchObject({ rejected: [expect.objectContaining({ target: "engineer" })] });
}, 60_000);

test("a rule contribution routes as declared", async () => {
  h = await fresh();
  const reply = (id: string) => logged("google_workspace", "calendar_reply", { resource: "owner@example.com", id: `owner@example.com:${id}`, thread: id, author: "dana@acme.com" });
  await batch(h, [reply("m7")]);
  expect(await sql(h, "select action, rule from intake.processed")).toEqual([{ action: "leave", rule: "module:calendar:leave-replies" }]);
  // The owner's own rule comes before it.
  expect((await tool(h, "intake_rule_add", { key: "google_workspace|author|dana@acme.com", name: "Dana" })).ok).toMatchObject({ id: expect.any(Number) });
  await batch(h, [reply("m8")]);
  expect(await sql(h, "select action, rule from intake.processed where object like '%m8'")).toEqual([{ action: "drop", rule: "page:google_workspace|author|dana@acme.com" }]);
}, 60_000);

test("the agent's outcomes: a filed task becomes the conversation's, an answered ask files nothing, and twenty agreeing decisions learn no rule", async () => {
  h = await fresh();
  const ev = (id: string, over: Record<string, unknown> = {}) => ({ connection: "google_workspace", resource: "owner@example.com", id, kind: "message", thread: "t1", author: "dana@acme.com", at: T0, ...over });
  await seedItem(h, "google_workspace:i1", ev("i1"));
  const items = await tool(h, "intake_items", {});
  expect(items.ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:i1", conversation: "gmail:t1" })], done: true });
  expect(await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "owner", task: 12 }] })).toEqual({ ok: { decided: 1, already: [], unknown: [], close: [] } });
  expect(await sql(h, "select conv, task, key, account, open from intake.markers")).toEqual([{ conv: "gmail:t1", task: "12", key: "google_workspace|author|dana@acme.com", account: "owner@example.com", open: true }]);
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i1", outcome: "nothing" }, { item: "nope", outcome: "nothing" }] })).ok).toMatchObject({ decided: 0, already: ["google_workspace:i1"], unknown: ["nope"] });
  // The owner wrote in the thread after the ask: an `owner` outcome is kept as nothing.
  await seedItem(h, "google_workspace:i2", ev("i2", { thread: "t3", at: "2026-12-06T09:00:00Z" }), "gmail:t3");
  await seedItem(h, "google_workspace:i3", ev("i3", { thread: "t3", at: "2026-12-06T09:30:00Z", data: { from_owner: true } }), "gmail:t3");
  expect((await tool(h, "intake_items", {})).ok).toMatchObject({ items: [expect.objectContaining({ item: "google_workspace:i2", answered: true, answered_at: "2026-12-06T09:30:00.000Z" }), expect.anything()] });
  // The task it filed meanwhile goes back to the agent to close.
  expect((await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:i2", outcome: "owner", task: 13 }] })).ok).toMatchObject({ decided: 1, close: ["13"] });
  expect(await sql(h, "select outcome from intake.items where id = 'google_workspace:i2'")).toEqual([{ outcome: "nothing" }]);
  expect(await sql(h, "select 1 from intake.markers where conv = 'gmail:t3'")).toEqual([]);
  // Intake learns nothing: twenty agreeing `nothing`s from one sender and one channel make no rule and no proposal.
  for (let i = 0; i < 20; i++) await seedItem(h, `slack:s${i}`, { connection: "slack", resource: "C9", id: `C9:${i}`, kind: "message", author: "U_BOT", at: T0 }, `slack:C9:${i}`);
  let decided: unknown;
  for (let i = 0; i < 20; i += 10) decided = (await tool(h, "intake_decide", { decisions: Array.from({ length: 10 }, (_, j) => ({ item: `slack:s${i + j}`, outcome: "nothing" })) })).ok;
  expect(decided).toEqual({ decided: 10, already: [], unknown: [], close: [] });
  expect(await sql(h, "select 1 from intake.rules")).toEqual([]);
  expect((await tool(h, "intake_rule_learn", { key: "slack|resource|C9", action: "drop" })).error).toBeDefined();
  expect((await tool(h, "intake_rules", {})).ok).toMatchObject({ rules: expect.not.arrayContaining([expect.objectContaining({ origin: "learned" })]), deciding: expect.any(Number), oldest_items: expect.any(Array), sources: expect.any(Object) });
  // The migration removes every learned rule and the learning rows, and keeps the owner's rules.
  await sql(h, "insert into intake.decisions (item, key, outcome) values ('slack:x', 'slack|resource|C1', 'nothing'); insert into intake.proposals (key, state) values ('slack|resource|C1', 'proposed')");
  await sql(h, "insert into intake.rules (origin, match, action, key, source) values ('learned', '{\"connection\":\"slack\",\"resource\":[\"C1\"]}', 'drop', 'slack|resource|C1', 'learned:slack|resource|C1'), ('learned', '{\"connection\":\"slack\",\"author\":[\"U1\"]}', 'drop', 'slack|author|U1', 'learned:slack|author|U1'), ('owner', '{\"connection\":\"slack\",\"author\":[\"U2\"]}', 'drop', 'slack|author|U2', 'page:slack|author|U2')");
  await sql(h, `begin; set local search_path to mod_intake; ${readFileSync(new URL("../migrations/0004_no_learning.sql", import.meta.url), "utf8")} commit;`);
  expect(await sql(h, "select origin, key from intake.rules")).toEqual([{ origin: "owner", key: "slack|author|U2" }]);
  expect(await sql(h, "select (select count(*)::int from intake.decisions) d, (select count(*)::int from intake.proposals) p")).toEqual([{ d: 0, p: 0 }]);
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

test("day 0 settles the newest items once and refuses a second take", async () => {
  h = await fresh();
  const item = (n: number) => ({ resource: "C1", id: `C1:17650000${String(n).padStart(2, "0")}.000100`, text: `ask ${n}`, at: new Date(Date.parse(T0) - n * 60_000).toISOString(), open: "ask", author: "U2" });
  expect(await tool(h, "intake_day0", { connection: "slack", found: 1, items: [item(1)] })).toEqual({ error: expect.stringContaining("no day 0 waiting for slack") });
  await sql(h, "insert into intake.day0 (connection, first) values ('slack', $1)", [T0]);
  // A message from after the source's first live event is the subscriber's, routed first: day 0 leaves it.
  const live = { ...item(9), id: "C1:1765009999.000100", at: "2026-12-06T11:00:00.000Z" };
  expect(await tool(h, "intake_day0", { connection: "slack", found: 3, items: [item(1), item(2), live] })).toEqual({ ok: { queued: 2, set_aside: 0, more: 0 } });
  expect(await sql(h, "select 1 from intake.items where id like '%1765009999%'")).toEqual([]);
  expect((await sql(h, "select count(*)::int as n from intake.items where state = 'queued'"))[0]).toEqual({ n: 2 });
  expect(await tool(h, "intake_day0", { connection: "slack", found: 1, items: [item(3)] })).toEqual({ error: expect.stringContaining("already taken") });
}, 60_000);

test("an alert is keyed by the item's conversation: one an hour, held back unless the ask changed, and files no task", async () => {
  h = await fresh();
  const ev = (id: string) => ({ connection: "slack", resource: "C1", id: `C1:${id}`, kind: "message", thread: "1700.1", author: "U1", at: T0 });
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-a", fence: 1, authority: "external" };
  const alert = (item: string, over: Record<string, unknown> = {}) => tool(h as HostWorld, "intake_decide", { decisions: [{ item, outcome: "alert", text: "Prod is down, Dana needs a call", ...over }] }, run);
  for (const n of ["a", "b", "c", "d"]) await seedItem(h, `slack:${n}`, ev(n), "slack:C1:1700.1");
  // An alert gives its text.
  expect(await alert("slack:a", { text: " " })).toEqual({ error: expect.stringContaining("one-line text") });
  // An hour-old alert of the conversation holds a later message back, whatever key a model would have made.
  await sql(h, "insert into intake.alerts (conv, item, at) values ('slack:C1:1700.1', 'slack:first', now() - interval '10 minutes')");
  expect(await alert("slack:a")).toEqual({ ok: { decided: 1, already: [], unknown: [], close: [], quiet: ["slack:a"] } });
  // One that changes the ask sends again: the send itself needs a live attempt, so here the kernel refuses it. The refusal is
  // reported, nothing is recorded, and the item stays waiting; the other decisions of the call stand.
  const mixed = await tool(h, "intake_decide", { decisions: [{ item: "slack:b", outcome: "alert", text: "It spread", changed: true }, { item: "slack:d", outcome: "nothing" }] }, run);
  expect(mixed).toEqual({ ok: { decided: 1, already: [], unknown: [], close: [], refused: [{ item: "slack:b", why: expect.stringContaining("no longer holds its task") }] } });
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
  expect(await sql(h, "select count(*)::int as n from intake.markers")).toEqual([{ n: 0 }]);
}, 60_000);

test("an alert on an item with a long id is sent, not refused for its key's length", async () => {
  h = await fresh();
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-a", fence: 1, authority: "external" };
  const item = `microsoft_365:owner@example.com:${"A".repeat(240)}`;
  await seedItem(h, item, { connection: "microsoft_365", resource: "owner@example.com", id: item, kind: "message", author: "x@example.com", at: T0 }, `microsoft_365:${"A".repeat(240)}`);
  const r = await tool(h as HostWorld, "intake_decide", { decisions: [{ item, outcome: "alert", text: "Prod is down" }] }, run);
  // The harness's send needs a live attempt; the refusal is that one, not the notice key's size.
  expect(r).toMatchObject({ ok: { refused: [{ item, why: expect.stringContaining("no longer holds its task") }] } });
}, 60_000);

test("a repeat alert from an unthreaded chat counts over the chat, though each message is its own conversation", async () => {
  h = await fresh();
  const run: Ref = { ws: h.ws, agent: randomUUID(), task: randomUUID(), attempt: "run-a", fence: 1, authority: "external" };
  const ev = (id: string) => ({ connection: "slack", resource: "D9", id: `D9:${id}`, kind: "message", author: "U1", at: T0 });
  for (const n of ["x", "y"]) await seedItem(h, `slack:${n}`, ev(n), `slack:D9:${n}`);
  await sql(h, "insert into intake.alerts (conv, item, at) values ('chat:slack:D9', 'slack:first', now() - interval '5 minutes')");
  const r = await tool(h as HostWorld, "intake_decide", { decisions: [{ item: "slack:y", outcome: "alert", text: "It is still down" }] }, run);
  expect(r).toEqual({ ok: { decided: 1, already: [], unknown: [], close: [], quiet: ["slack:y"] } });
}, 60_000);

test("intake_decisions_recent lists what the agent decided and what the rules settled, newest first, whatever the order they arrived in", async () => {
  h = await fresh();
  const ev = (id: string, at: string, over: Record<string, unknown> = {}) => ({ connection: "google_workspace", resource: "owner@example.com", id, kind: "message", thread: id, author: "dana@acme.com", author_name: "Dana", text: `Words of ${id}`, at, ...over });
  // The first item arrived first and is decided last: the newest decision is the one decided last, not the one that arrived last.
  await seedItem(h, "google_workspace:old", ev("old", "2026-12-06T02:47:00.000Z"), "gmail:old");
  await seedItem(h, "google_workspace:new", ev("new", "2026-12-06T06:14:00.000Z"), "gmail:new");
  await tool(h, "intake_decide", { decisions: [{ item: "google_workspace:new", outcome: "owner", task: 5 }] });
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
