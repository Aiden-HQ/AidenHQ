// Every string a task is keyed or found by, from the events the sources emit: tasks already filed carry these markers, so a
// change in how Intake reads an event must leave each of them byte-identical.
import { expect, test } from "bun:test";
import { alertScope, conv, itemId, messageAt, objectOf, pinnedThread, settle, type Ctx, type Ev, type SourceDecl } from "../src/rules.ts";
import { evidenceOf, filingMarkers, findingMarkers, itemOf } from "../src/subscriber.ts";

const SOURCES: SourceDecl[] = [
  { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, conv: "{thread}" },
  { connection: "microsoft_365", prefix: "outlook", label: "Email", channels: false },
  { connection: "slack", prefix: "slack", label: "Slack" },
  { connection: "telegram_account", prefix: "telegram", label: "Telegram" },
];
const ctx = (): Ctx => ({ rules: [], marker: () => undefined, refuse: () => undefined, sources: SOURCES, labels: ["aiden"] });
const TS = "1700000000.000100";
const AT = Date.parse("2023-11-14T22:13:20.000Z");

type Row = { ev: Ev; conv: string; markers: string[]; scope: string; object: string; item: string; at?: number; untimed?: true };
const rows: Record<string, Row> = {
  "a threaded channel message": {
    ev: { connection: "slack", resource: "C1", id: `C1:${TS}`, object: `C1:${TS}`, kind: "message", thread: "1699999999.000100", author: "U1", data: { sent_at: "2023-11-14T22:13:20.000Z" } },
    conv: "slack:C1:1699999999.000100", markers: ["source:slack:C1:1699999999.000100", "channel:slack:C1"], scope: "slack:C1:1699999999.000100", object: `slack:C1:${TS}`, item: `slack:C1:${TS}`, at: AT,
  },
  "a top-level DM message has no thread, so its chat is its own conversation's scope": {
    ev: { connection: "slack", resource: "D1", id: `D1:${TS}`, object: `D1:${TS}`, kind: "message", author: "U1", data: { sent_at: "2023-11-14T22:13:20.000Z" } },
    conv: `slack:D1:${TS}`, markers: [`source:slack:D1:${TS}`, "chat:slack:D1"], scope: "chat:slack:D1", object: `slack:D1:${TS}`, item: `slack:D1:${TS}`, at: AT,
  },
  "an edit is news on its message, at the message's own time": {
    ev: { connection: "slack", resource: "T2:C2", id: `C2:${TS}`, object: `C2:${TS}`, revision: "1700000500.000000", kind: "message", thread: TS, author: "U1", data: { sent_at: "2023-11-14T22:13:20.000Z" } },
    conv: `slack:T2:C2:${TS}`, markers: [`source:slack:T2:C2:${TS}`, "channel:slack:T2:C2"], scope: `slack:T2:C2:${TS}`, object: `slack:C2:${TS}:rev:1700000500.000000`, item: `slack:C2:${TS}:rev:1700000500.000000`, at: AT,
  },
  "a deletion retires its message": {
    ev: { connection: "slack", resource: "C1", id: `C1:${TS}:deleted`, object: `C1:${TS}`, deleted: true, kind: "message" },
    conv: `slack:C1:${TS}`, markers: [`source:slack:C1:${TS}`, "chat:slack:C1"], scope: "chat:slack:C1", object: `slack:C1:${TS}:deleted`, item: `slack:C1:${TS}:deleted`, untimed: true,
  },
  "the task emoji on a message pins that message": {
    ev: { connection: "slack", resource: "C1", id: `C1:${TS}:reaction_added:1701000600.000200`, kind: "reaction_added", thread: TS, author: "U1", data: { emoji: "pushpin", sent_at: "2023-11-14T22:13:20.000Z" } },
    conv: `slack:pin:C1:${TS}`, markers: [`source:slack:pin:C1:${TS}`], scope: "chat:slack:C1", object: `slack:C1:${TS}:reaction_added:1701000600.000200`, item: `slack:C1:${TS}:reaction_added:1701000600.000200`, at: AT,
  },
  "a mail message is its thread, whichever account holds it": {
    ev: { connection: "google_workspace", resource: "me@example.com", id: "me@example.com:m1", kind: "message", thread: "t1", author: "dana@acme.com", at: "2023-11-14T22:13:20.000Z" },
    conv: "gmail:t1", markers: ["source:gmail:t1"], scope: "gmail:t1", object: "google_workspace:me@example.com:m1", item: "google_workspace:me@example.com:m1", at: AT,
  },
  "a label crossing is its own item on the thread": {
    ev: { connection: "google_workspace", resource: "me@example.com", id: "me@example.com:t1:label:L5:+:77", object: "me@example.com:t1", kind: "label_added", labels: ["Aiden"], thread: "t1", data: { label: "Aiden" } },
    conv: "gmail:t1", markers: ["source:gmail:t1"], scope: "gmail:t1", object: "google_workspace:me@example.com:t1:label:L5:+:77", item: "google_workspace:me@example.com:t1:label:L5:+:77",
  },
  "an Outlook message keeps its mailbox in the conversation": {
    ev: { connection: "microsoft_365", resource: "me@example.com", id: "msg:abc", kind: "message", thread: "conv-9", author: "x@y.com", data: { sent_at: "2023-11-14T22:13:20.000Z" } },
    conv: "outlook:me_example.com:conv-9", markers: ["source:outlook:me_example.com:conv-9"], scope: "outlook:me_example.com:conv-9", object: "microsoft_365:msg:abc", item: "microsoft_365:msg:abc", at: AT,
  },
  "an unthreaded Telegram message is its own conversation in its chat": {
    ev: { connection: "telegram_account", resource: "chat7", id: "chat7:55", object: "chat7:55", kind: "message", author: "u9", at: "2023-11-14T22:13:20.000Z" },
    conv: "telegram:chat7:55", markers: ["source:telegram:chat7:55", "chat:telegram_account:chat7"], scope: "chat:telegram_account:chat7", object: "telegram_account:chat7:55", item: "telegram_account:chat7:55", at: AT,
  },
};

for (const [name, r] of Object.entries(rows)) {
  test(`markers: ${name}`, () => {
    const c = conv(r.ev, ctx());
    expect(c).toBe(r.conv);
    expect(filingMarkers(r.ev, r.ev.kind === "reaction_added" ? [c, pinnedThread(r.ev, ctx())] : [c], ctx()).filter((m) => !m.startsWith("source:slack:pin") || true)).toEqual(r.ev.kind === "reaction_added" ? [...r.markers, `source:${pinnedThread(r.ev, ctx())}`] : r.markers);
    expect(findingMarkers(r.ev, [c], ctx()).filter((m) => !m.startsWith("source:"))).toEqual(r.markers.filter((m) => m.startsWith("chat:")));
    expect(alertScope(r.ev, ctx())).toBe(r.scope);
    expect(objectOf(r.ev)).toBe(r.object);
    expect(itemId(r.ev)).toBe(r.item);
    if (!r.untimed) expect(messageAt(r.ev)).toBe(r.at ?? Number.NaN);
  });
}

test("markers: the pinned message's own conversation, and the evidence a filing records", () => {
  const pin = rows["the task emoji on a message pins that message"]!.ev;
  expect(pinnedThread(pin, ctx())).toBe(`slack:C1:${TS}`);
  expect(evidenceOf(pin, ctx(), conv(pin, ctx())).origin).toMatchObject({ connection: "slack", resource: "C1", message: pin.id });
  const mail = rows["a mail message is its thread, whichever account holds it"]!.ev;
  expect(evidenceOf(mail, ctx(), "gmail:t1")).toMatchObject({ conv: "gmail:t1", account: "me@example.com", origin: { account: "me@example.com", thread: "t1" } });
});

test("markers: a label on a thread routes under the thread's label key, a removal closes it", () => {
  const add = rows["a label crossing is its own item on the thread"]!.ev;
  expect(settle(add, ctx())).toMatchObject({ action: "route", target: "owner", source: "gmail:label:t1", labels: ["todo", "email"] });
  expect(settle({ ...add, kind: "label_removed" }, ctx())).toMatchObject({ action: "close", source: "gmail:label:t1" });
  const pin = rows["the task emoji on a message pins that message"]!.ev;
  expect(settle(pin, ctx())).toMatchObject({ action: "route", target: "owner", source: `slack:pin:C1:${TS}`, labels: ["todo"] });
});

test("markers: an event logged before sources went neutral is read as today's (it is replayed for a week after an upgrade)", () => {
  const delivered = (connection: string, kind: string, body: Record<string, unknown>) => ({ position: "1", source: connection, connection, kind, actor: {}, body });
  const label = itemOf(delivered("google_workspace", "label_change", { resource: "me@example.com", id: "me@example.com:t1:label:L5:+:77", object: "me@example.com:t1", thread: "t1", data: { added: ["Aiden"], removed: [] } }));
  expect(label).toMatchObject({ kind: "label_added", data: { label: "Aiden" } });
  expect(settle(label as Ev, ctx())).toMatchObject({ action: "route", source: "gmail:label:t1" });
  const gone = itemOf(delivered("google_workspace", "label_change", { resource: "me@example.com", id: "me@example.com:t1:label:L5:-:78", object: "me@example.com:t1", thread: "t1", data: { added: [], removed: ["Aiden"] } }));
  expect(settle(gone as Ev, ctx())).toMatchObject({ action: "close", source: "gmail:label:t1" });
  const pin = itemOf(delivered("slack", "reaction_removed", { resource: "C1", id: `C1:${TS}:reaction_removed:1701000600.000200`, author: "U1", data: { target: { channel: "C1", ts: TS } } }));
  expect(conv(pin as Ev, ctx())).toBe(`slack:pin:C1:${TS}`);
  expect(pinnedThread(pin as Ev, ctx())).toBe(`slack:C1:${TS}`);
});

test("markers: a label route's key follows the conversation, so a source whose threads repeat across resources keeps them apart", () => {
  const two: SourceDecl[] = [{ connection: "chat", prefix: "chat", label: "Chat" }];
  const added = (resource: string): Ev => ({ connection: "chat", resource, id: `${resource}:label:1`, kind: "label_added", thread: "t1", data: { label: "Aiden" } });
  const c = { ...ctx(), sources: two };
  expect(settle(added("r1"), c)).toMatchObject({ source: "chat:label:r1:t1" });
  expect(settle(added("r2"), c)).toMatchObject({ source: "chat:label:r2:t1" });
});

test("markers: a label another consumer asked a source to report is not Intake's signal", () => {
  const other: Ev = { connection: "google_workspace", resource: "me@example.com", id: "me@example.com:t1:label:L9:+:1", object: "me@example.com:t1", kind: "label_added", thread: "t1", data: { label: "Receipts" } };
  expect(settle(other, ctx())).toMatchObject({ action: "drop" });
  expect(settle({ ...other, kind: "label_removed" }, ctx())).toMatchObject({ action: "drop" });
});
