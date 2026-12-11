// Intake's judgment dispatch and its waiting-on producer on the real kernel (C3): items wait in Intake's own rows, the
// dispatcher claims them one authority class at a time and asks inbox-agent once for them, only the attempt that read an
// item records its outcome, and an ask left undecided is asked again. A `waiting` outcome files the owner's obligation.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { append } from "../../../src/events/index.ts";
import type { Actor } from "../../../src/kinds/index.ts";
import { until } from "../../../test/until.ts";
import { obKey } from "../src/subscriber.ts";
import { intakeWorld, rows } from "./world.ts";

type IW = Awaited<ReturnType<typeof intakeWorld>>;
let h: IW | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const actor = (externalId: string): Actor => ({ kind: "connector", connection: "google_workspace", externalId, attestedOwner: false });
const mail = (x: IW, id: string, o: { author?: string; parties?: string[]; text?: string; body?: Record<string, unknown> } = {}) =>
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
const settledOn = (x: IW, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });
type Ref = { ws: string; agent: string; task: string; attempt: string; fence: number; authority: "owner" | "external" };
const runRef = (x: IW, o: Partial<Ref> = {}): Ref => ({ ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: `run-${randomUUID()}`, fence: 1, authority: "external", ...o });
const call = async (x: IW, tool: string, args: unknown, ref: Ref) => {
  const r = await x.host.workers.invoke("intake", `tool:intake.${tool}`, args, 20_000, { bound: { connection: "intake", account: "default" }, ref: ref as never });
  return "ok" in r ? r.value : { error: r.why };
};
const item = (id: string) => `google_workspace:owner@example.com:${id}`;
// The judgment asks on Intake's standing task: inputs its subscriber enqueued, with the authority they carry.
const asks = (x: IW) => x.q("select i.authority from core.inputs i join core.subscriptions s on s.task_id = i.task_id where s.routine = 'intake.intake-work' and i.body->'body'->>'kind' = 'intake.judgment' order by i.revision");

test("the dispatcher asks once per authority class: the owner's own items with the owner's authority, the others external", async () => {
  h = await intakeWorld();
  const x = h;
  await mail(x, "m1");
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
  await mail(x, "m3");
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
  await mail(x, "m4", { text: "I'll send the contract Friday, and Lee will send the budget", parties: ["lee@acme.com"] });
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
  expect(await x.q("select evidence->'origin' as origin from core.task_markers where marker = $1", [obKey(item("m4"), 1)])).toEqual([{ origin: { connection: "google_workspace", account: "owner@example.com", resource: "owner@example.com", thread: "m4", message: "owner@example.com:m4", at: expect.any(String) } }]);
  // Dana's later message about the same contract: the item lists the open obligation, and `same` adds it there.
  await mail(x, "m5", { text: "Contract coming Friday as promised" });
  await settledOn(x, "the later one is claimed", async () => (await rows(x, "select 1 from intake.items where id = $1 and claim is not null", [item("m5")])).length === 1);
  const ref2 = runRef(x);
  const read = (await call(x, "intake_items", {}, ref2)) as { items: { item: string; open_waiting?: { key: string }[] }[] };
  const listed = read.items.find((i) => i.item === item("m5"))?.open_waiting ?? [];
  expect(listed.map((o) => o.key)).toEqual([obKey(item("m4"), 1)]);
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
  await mail(x, "d1", { body: day0("2026-12-01T09:00:00.000Z") });
  await mail(x, "d1r", { author: "owner@example.com", text: "Signed.", body: { ...day0("2026-12-01T10:00:00.000Z"), thread: "d1", data: { from_owner: true } } });
  await settledOn(x, "both are claimed", async () => (await rows(x, "select 1 from intake.items where claim is not null")).length === 2);
  const ref = runRef(x);
  const read = (await call(x, "intake_items", {}, ref)) as { items: Record<string, unknown>[] };
  expect(read.items.find((i) => i.item === item("d1"))).toMatchObject({ at: "2026-12-01T09:00:00.000Z", day0: true, answered: true, answered_at: "2026-12-01T10:00:00.000Z" });
}, 120_000);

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
  await slack("T1:D2:1765000000.000100:reaction_added:1765000200", { id: "D2:1765000000.000100:reaction_added:1765000200", kind: "reaction_added", text: ":eyes: added to the message", data: { target: { channel: "D2", ts: "1765000000.000100" } } });
  // The deletion leaves nothing of the message to judge.
  await slack("T1:D2:1765000000.000100:deleted", { id: "D2:1765000000.000100:deleted", object: msg.object, deleted: true });
  await settledOn(x, "the deletion retires the edit", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000100:rev:1765000100.000000' and state = 'dropped'")).length === 1);
  expect((await rows(x, "select object from intake.processed order by object")).map((r) => r.object)).toEqual([
    "slack:D2:1765000000.000100",
    "slack:D2:1765000000.000100:deleted",
    "slack:D2:1765000000.000100:reaction_added:1765000200",
    "slack:D2:1765000000.000100:rev:1765000100.000000",
  ]);
  expect(await rows(x, "select count(*)::int as n from intake.items where ev->>'deleted' = 'true'")).toEqual([{ n: 0 }]);
  // A source that names no object (Telegram, WhatsApp) keeps the message's id on its revisions: the deletion finds it by that.
  await slack("T1:D2:1765000000.000300", { id: "D2:1765000000.000300", text: "Send me the numbers?" });
  await settledOn(x, "the second message waits", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000300' and state = 'queued'")).length === 1);
  await slack("T1:D2:1765000000.000300#deleted", { id: "D2:1765000000.000300", revision: "deleted", deleted: true });
  await settledOn(x, "its deletion retires it", async () => (await rows(x, "select 1 from intake.items where id = 'slack:D2:1765000000.000300' and state = 'dropped'")).length === 1);
}, 120_000);
