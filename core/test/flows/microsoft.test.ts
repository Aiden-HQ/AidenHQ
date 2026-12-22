import { afterAll, beforeAll, expect, test } from "bun:test";
import { SEND_PROVENANCE } from "@aidenhq/core-sdk";
import type { Seen } from "../fakes/http-vendor.ts";
import { CONN, microsoftWorld, type MicrosoftWorld } from "../microsoft-world.ts";
import { until } from "../until.ts";

// The microsoft module on the new core, through its real worker code against a fake Microsoft Graph: reads use the
// connection's credential, and each write reaches Graph exactly as signed and checked. Synthetic data only.

// One world for the file, booted once. A test starts from a clean vendor (no requests seen, the default answer) and reads only
// what its own calls sent.
let world: MicrosoftWorld;
let m: MicrosoftWorld;
beforeAll(async () => {
  world = await microsoftWorld();
}, 120_000);
afterAll(async () => {
  await world?.close();
}, 30_000);
const fresh = () => {
  world.vendor.seen.length = 0;
  world.vendor.state.answer = () => ({ status: 200, body: {} });
  return world;
};

const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
// A plain-text mail carries the footer without link markup.
const MAIL_SIGNATURE = "Sent by assistant from AidenHQ (https://aidenhq.ai)";
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): unknown => JSON.parse(r?.body.toString("utf8") || "null");
const writes = (w: MicrosoftWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

// A mail send goes to the AI reviewer (microsoft_send_needs_owner is off by default, read live), never to an owner card.
async function send(w: MicrosoftWorld, args: Record<string, unknown>): Promise<Seen> {
  const { h, agent } = w;
  const before = writes(w).length;
  h.bodies.set(agent, async (a) => (await a.tool("send", { connection: CONN, tool: "outlook_send", args }), {}));
  const task = await h.task(agent);
  const sent = await until("the send to reach Graph", async () => writes(w)[before]);
  expect(await h.q("select count(*)::int as n from core.decisions where task_id = $1", [task])).toEqual([{ n: 0 }]);
  return sent;
}

test("every tool is described with its input schema, and every write declares a checked send", async () => {
  m = fresh();
  const rows = await m.h.q("select tool, access, input_schema, sends from core.tools where connection = $1", [CONN]);
  expect(rows.map((r) => r.tool)).toEqual(expect.arrayContaining(["account_info", "outlook_send"]));
  for (const r of rows) {
    expect((r.input_schema as { type?: string }).type).toBe("object");
    if (r.access !== "read") expect((r.sends as { verify?: unknown }).verify).toBeDefined();
  }
}, 60_000);

test("the health check reads only /me, so it holds when mail access is declined", async () => {
  m = fresh();
  m.vendor.state.answer = (r) => (path(r) === "/v1.0/me" ? { status: 200, body: { displayName: "Owner", mail: "owner@example.test" } } : { status: 403, body: { error: { code: "ErrorAccessDenied" } } });
  expect(await m.call("account_info", {})).toMatchObject({ kind: "ok", result: { name: "Owner", email: "owner@example.test" } });
  expect(await m.h.q("select tool from core.tools where connection = $1 and tool = 'account_info' and access = 'read'", [CONN])).toHaveLength(1);
}, 60_000);

test("a search reads Graph with the connection's credential and answers the mapped messages", async () => {
  m = fresh();
  m.vendor.state.answer = () => ({ status: 200, body: { value: [{ id: "m1", conversationId: "c1", subject: "Lunch", from: { emailAddress: { address: "ann@example.test", name: "Ann" } }, receivedDateTime: "2026-12-01T10:00:00Z", bodyPreview: "lunch?" }] } });
  const r = await m.call("outlook_search", { query: "lunch" });
  expect(r).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(r)).toContain("Lunch");
  const [get] = m.vendor.seen;
  expect(get).toMatchObject({ method: "GET", headers: { authorization: "Bearer token-ms", prefer: expect.stringContaining(`outlook.body-content-type="text"`) } });
  expect(path(get!)).toBe("/v1.0/me/messages");
}, 60_000);

test("a new mail goes out in one sendMail call, signed, to exactly the given recipients; an empty cc stays an empty list", async () => {
  m = fresh();
  m.vendor.state.answer = () => ({ status: 202 });
  const sent = await send(m, { to: ["ann@example.test"], subject: "Plan", body: "See you at five." });
  expect(sent).toMatchObject({ method: "POST", headers: { authorization: "Bearer token-ms" } });
  expect(path(sent)).toBe("/v1.0/me/sendMail");
  const body = json(sent) as { message: { body: { content: string }; toRecipients: unknown; ccRecipients?: unknown; subject: string }; saveToSentItems: boolean };
  expect(body.message.toRecipients).toEqual([{ emailAddress: { address: "ann@example.test" } }]);
  expect(body.message.ccRecipients).toEqual([]);
  expect(body.message.subject).toBe("Plan");
  expect(body.message.body.content.trimEnd()).toBe(`See you at five.\n\n${MAIL_SIGNATURE}`);
  expect(body.saveToSentItems).toBe(true);
  // The mail source skips Sent Items entries carrying this header as the agent's own sends.
  expect((body.message as { internetMessageHeaders?: { name: string; value: string }[] }).internetMessageHeaders?.find((x) => x.name === "X-AidenHQ-Token")?.value).toBe(SEND_PROVENANCE);
  // An explicitly empty cc goes out as an empty list too.
  expect((json(await send(m, { to: ["ann@example.test"], cc: [], subject: "Plan", body: "Hi." })) as { message: { ccRecipients: unknown } }).message.ccRecipients).toEqual([]);
}, 60_000);

test("a reply-all carries the call's own recipients, cc included, in one replyAll call", async () => {
  m = fresh();
  m.vendor.state.answer = () => ({ status: 202 });
  const sent = await send(m, { to: ["ann@example.test"], cc: ["bo@example.test"], body: "Works for me.", reply_to: "msg-1" });
  expect(path(sent)).toBe("/v1.0/me/messages/msg-1/replyAll");
  const body = json(sent) as { message: Record<string, unknown> };
  expect(body.message.ccRecipients).toEqual([{ emailAddress: { address: "bo@example.test" } }]);
  expect(body.message).not.toHaveProperty("subject");
  // A reply naming no Cc says so (an empty list), so Graph doesn't copy the original's Cc in.
  const bare = await send(m, { to: ["ann@example.test"], body: "Thanks.", reply_to: "msg-2" });
  expect((json(bare) as { message: Record<string, unknown> }).message.ccRecipients).toEqual([]);
}, 60_000);

test("a new draft is the message itself, unsigned", async () => {
  m = fresh();
  m.vendor.state.answer = () => ({ status: 201, body: { id: "d1" } });
  expect(await m.call("outlook_draft", { to: ["ann@example.test"], subject: "Plan", body: "Draft text." })).toMatchObject({ kind: "ok" });
  const [draft] = writes(m);
  expect(path(draft!)).toBe("/v1.0/me/messages");
  expect(json(draft)).toMatchObject({ subject: "Plan", body: { contentType: "Text", content: "Draft text." }, toRecipients: [{ emailAddress: { address: "ann@example.test" } }] });
}, 60_000);

test("a calendar change is bound to the etag given, an online meeting's description is kept, and an empty change is refused", async () => {
  m = fresh();
  m.vendor.state.answer = (r) => (r.method === "GET" ? { status: 200, body: { isOnlineMeeting: true } } : { status: 200, body: { id: "ev1" } });
  expect(await m.call("calendar_update_event", { id: "ev1", etag: 'W/"e-7"', start: "2026-12-10T11:00:00Z", end: "2026-12-10T11:30:00Z" })).toMatchObject({ kind: "ok" });
  const [patch] = writes(m);
  expect(patch).toMatchObject({ method: "PATCH", headers: { "if-match": 'W/"e-7"' } });
  expect(path(patch!)).toBe("/v1.0/me/events/ev1");
  expect(json(patch)).toEqual({ start: { dateTime: "2026-12-10T11:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-10T11:30:00", timeZone: "UTC" } });
  expect(await m.call("calendar_update_event", { id: "ev1", description: "New agenda" })).toMatchObject({ kind: "refused" });
  expect(await m.call("calendar_update_event", { id: "ev1" })).toMatchObject({ kind: "refused" });
  expect(writes(m)).toHaveLength(1);
  // With no etag given, a description change is bound to the version whose meeting check passed.
  m.vendor.state.answer = (r) => (r.method === "GET" ? { status: 200, body: { isOnlineMeeting: false, "@odata.etag": 'W/"e-9"' } } : { status: 200, body: { id: "ev1" } });
  expect(await m.call("calendar_update_event", { id: "ev1", description: "New agenda" })).toMatchObject({ kind: "ok" });
  expect(writes(m)[1]).toMatchObject({ method: "PATCH", headers: { "if-match": 'W/"e-9"' } });
  // A version changed meanwhile is Graph's 412: nothing applied, a definite failure rather than an unknown send.
  m.vendor.state.answer = (r) => (r.method === "GET" ? { status: 200, body: { isOnlineMeeting: false, "@odata.etag": 'W/"e-9"' } } : { status: 412, body: { error: { code: "ErrorIrresolvableConflict" } } });
  expect(await m.call("calendar_update_event", { id: "ev1", description: "Newer agenda" })).toMatchObject({ kind: "failed" });
}, 60_000);

test("an event read keeps rooms as their own list and pages a long description; an invitee change keeps the room a room", async () => {
  m = fresh();
  const agenda = `${"a".repeat(4000)}TAIL`;
  m.vendor.state.answer = (r) =>
    r.method === "GET"
      ? { status: 200, body: { id: "ev1", "@odata.etag": 'W/"e-1"', subject: "Sync", body: { content: agenda }, attendees: [{ emailAddress: { address: "ann@example.test" }, type: "required" }, { emailAddress: { address: "room-4@example.test" }, type: "resource" }, { emailAddress: { address: "bo@example.test" }, type: "optional" }] } }
      : { status: 200, body: { id: "ev1" } };
  const first = await m.call("calendar_get_event", { id: "ev1" });
  expect(first).toMatchObject({ kind: "ok", result: { attendees: ["ann@example.test"], optional_attendees: ["bo@example.test"], rooms: ["room-4@example.test"], next_description_offset: 4000 } });
  expect(await m.call("calendar_get_event", { id: "ev1", description_offset: 4000 })).toMatchObject({ kind: "ok", result: { description: "TAIL" } });
  // A description longer than a read page can't be replaced here: whatever the agent didn't read would be lost.
  expect(await m.call("calendar_update_event", { id: "ev1", etag: 'W/"e-1"', description: "Short agenda" })).toMatchObject({ kind: "refused" });
  expect(await m.call("calendar_update_event", { id: "ev1", attendees: ["ann@example.test", "cy@example.test"], optional_attendees: ["bo@example.test"] })).toMatchObject({ kind: "refused" });
  expect(await m.call("calendar_update_event", { id: "ev1", etag: 'W/"e-1"', attendees: ["ann@example.test", "cy@example.test"], optional_attendees: ["bo@example.test"], rooms: ["room-4@example.test"] })).toMatchObject({ kind: "ok" });
  const [patch] = writes(m);
  expect((json(patch) as { attendees: unknown[] }).attendees).toContainEqual({ emailAddress: { address: "room-4@example.test" }, type: "resource" });
}, 60_000);

test("an invite answer signs its comment and always tells the organiser", async () => {
  m = fresh();
  m.vendor.state.answer = () => ({ status: 202 });
  expect(await m.call("calendar_respond", { id: "ev1", response: "decline", comment: "Travelling that week." })).toMatchObject({ kind: "ok" });
  const [answer] = writes(m);
  expect(path(answer!)).toBe("/v1.0/me/events/ev1/decline");
  const body = json(answer) as { comment: string; sendResponse: boolean };
  expect(body.sendResponse).toBe(true);
  expect(body.comment.trimEnd()).toBe(`Travelling that week.\n\n${SIGNATURE}`);
}, 60_000);
