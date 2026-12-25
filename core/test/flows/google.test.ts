import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import PostalMime from "postal-mime";
import { fleetStatus } from "../../src/work/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { CONN, googleWorld, type GoogleWorld } from "../google-world.ts";
import { until } from "../until.ts";

// The google module on the new core, through its real worker code against a fake Google: reads run with the
// invocation's own account, a search with no account runs in every account, and each write reaches Google as the named
// account exactly as signed and checked. Synthetic data only.

// Two worlds for the file, each booted once: the default one account, and two accounts for the tests that name them. A test
// starts from a clean vendor (no requests seen, the default answer) and reads only what its own calls sent.
let one: GoogleWorld;
let two: GoogleWorld;
let g: GoogleWorld;
const DRIVE = "https://www.googleapis.com/auth/drive";
const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
beforeAll(async () => {
  // `one` holds drive.file only: the optional broad Drive scope is not granted. `two` holds both, for the granted path.
  await Promise.all([googleWorld({ scopes: [DRIVE_FILE], board: "https://board.example" }).then((x) => (one = x)), googleWorld({ accounts: ["work", "home"], scopes: [DRIVE_FILE, DRIVE] }).then((x) => (two = x))]);
}, 120_000);
afterAll(async () => {
  await Promise.all([one?.close(), two?.close()]);
}, 30_000);
const fresh = (w: GoogleWorld) => {
  w.vendor.seen.length = 0;
  w.vendor.state.answer = () => ({ status: 200, body: {} });
  return w;
};

// A plain-text mail carries the footer without link markup.
const SIGNATURE = "Sent by assistant from AidenHQ (https://aidenhq.ai)";
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): unknown => JSON.parse(r?.body.toString("utf8") || "null");
const writes = (gw: GoogleWorld) => gw.vendor.seen.filter((r) => r.method !== "GET");
const thread = { id: "t-0001", messages: [{ id: "m1", threadId: "t-0001" }, { id: "m2", threadId: "t-0001" }] };

test("every tool is described with its input schema, and every write declares a checked send", async () => {
  g = fresh(one);
  const rows = await g.h.q("select tool, access, input_schema, sends, outside from core.tools where connection = $1", [CONN]);
  expect(rows.map((r) => r.tool)).toEqual(expect.arrayContaining(["gmail_search", "gmail_send"]));
  for (const r of rows) {
    // A service capability (`outside`) acts on the account its policy is bound to: no caller picks another.
    if (r.outside === null) expect(Object.keys((r.input_schema as { properties?: object }).properties ?? {})).toContain("account");
    if (r.access !== "read") expect((r.sends as { verify?: unknown }).verify).toBeDefined();
  }
}, 60_000);

test("gmail_label removing an absent label is a delivered no-op with no Google write or dead event", async () => {
  g = fresh(one);
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r).endsWith("/labels")) return { status: 200, body: { labels: [{ id: "INBOX", name: "Inbox", type: "system" }, { id: "Label_1", name: "Clients", type: "user" }] } };
    return { status: 500, body: { error: "unexpected request" } };
  };
  const deadEvents = async () => (await g.h.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).dead_events.items.filter((e) => e.why.includes("gmail_label"));
  const before = await deadEvents();
  const r = await g.call("gmail_label", { thread_id: "t-0001", remove: ["Aiden"] });
  expect(r).toEqual({ kind: "ok", result: null });
  expect(writes(g)).toEqual([]);
  expect(g.vendor.seen.map((x) => `${x.method} ${path(x)}`)).toEqual(["GET /gmail/v1/users/me/labels"]);
  const [row] = await g.h.q("select state, rendered from core.writes where connection = $1 and tool = 'gmail_label' order by created_at desc limit 1", [CONN]);
  expect(row).toMatchObject({ state: "delivered", rendered: { requests: [] } });
  expect(await g.h.q("select 1 from core.writes where connection = $1 and tool = 'gmail_label' and state = 'refused'", [CONN])).toEqual([]);
  expect(await deadEvents()).toEqual(before);
}, 60_000);

test("a search with no account runs in every account with its own credential; one lapsed account is a labelled error", async () => {
  g = fresh(two);
  g.vendor.state.answer = (r) => {
    if (r.headers.authorization !== "Bearer token-work") return { status: 401, body: { error: "expired" } };
    if (path(r).endsWith("/messages")) return { status: 200, body: { messages: [{ id: "m1", threadId: "t-0001" }] } };
    if (path(r).endsWith("/profile")) return { status: 200, body: { emailAddress: "work@corp.com", historyId: "1" } };
    return { status: 200, body: { id: "m1", threadId: "t-0001", snippet: "lunch?", payload: { headers: [{ name: "Subject", value: "Lunch" }] } } };
  };
  const r = await g.call("gmail_search", { query: "in:inbox" });
  expect(r.kind).toBe("ok");
  const rows = r.kind === "ok" ? (r.result as { accounts: { account: string; result?: { messages: { account: string; subject: string }[] }; error?: string }[] }).accounts : [];
  const work = rows.find((x) => x.account === "work");
  expect(work?.result?.messages).toMatchObject([{ account: "work", subject: "Lunch" }]);
  expect(rows.find((x) => x.account === "home")?.error).toContain("401");
}, 60_000);

test("google sends as the named account, signed, exactly as checked", async () => {
  g = fresh(two);
  g.vendor.state.answer = () => ({ status: 200, body: { id: "s1", threadId: "t-9" } });
  // The owner's own task under the default autonomy (full): the send needs no decision card, only the kernel's checks.
  const { h, agent } = g;
  h.bodies.set(agent, async (a) => (await a.tool("send", { connection: CONN, tool: "gmail_send", args: { account: "home", to: ["ann@example.test"], subject: "Plan", body: "See you at five." } }), {}));
  await h.task(agent);
  const gw = g;
  const send = await until("the send to reach Google", async () => writes(gw)[0], 30_000);
  expect(send).toMatchObject({ method: "POST", headers: { authorization: "Bearer token-home" } });
  expect(path(send)).toBe("/gmail/v1/users/me/messages/send");
  const body = json(send) as { raw: string };
  const m = await PostalMime.parse(Buffer.from(body.raw, "base64url"));
  expect(m.to?.map((a) => a.address)).toEqual(["ann@example.test"]);
  expect(m.text?.replace(/\r\n/g, "\n").trimEnd()).toBe(`See you at five.\n\n${SIGNATURE}`);
}, 60_000);

test("a calendar move with no description sends none and is bound to the event as read", async () => {
  g = fresh(one);
  const event = { id: "ev1", etag: '"e-7"', summary: "Sync", description: "Agenda: roadmap", start: { dateTime: "2026-12-10T10:00:00Z" }, end: { dateTime: "2026-12-10T10:30:00Z" } };
  g.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r).endsWith("/events")) return { status: 200, body: { items: [], timeZone: "UTC" } };
    if (path(r).endsWith("/users/me/profile")) return { status: 200, body: { emailAddress: "owner@example.test" } };
    return { status: 200, body: event };
  };
  const r = await g.call("calendar_update_event", { id: "ev1", start: "2026-12-10T11:00:00Z", end: "2026-12-10T11:30:00Z", send_updates: "none" });
  expect(r).toMatchObject({ kind: "ok" });
  const [patch] = writes(g);
  expect(patch).toMatchObject({ method: "PATCH", headers: { "if-match": '"e-7"' } });
  expect(json(patch)).not.toHaveProperty("description");
}, 60_000);

test("a notified title change with no description is refused with nothing sent", async () => {
  g = fresh(one);
  const event = { id: "ev1", etag: '"e-7"', summary: "Sync", description: "Agenda: roadmap", start: { dateTime: "2026-12-10T10:00:00Z" }, end: { dateTime: "2026-12-10T10:30:00Z" } };
  g.vendor.state.answer = () => ({ status: 200, body: event });
  const r = await g.call("calendar_update_event", { id: "ev1", title: "Roadmap sync", send_updates: "all" });
  expect(r).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(0);
}, 60_000);

test("archive acts on exactly the messages read, and a thread that changed since is refused with nothing sent", async () => {
  g = fresh(one);
  let current = thread;
  g.vendor.state.answer = (r) => {
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: current.messages } };
    if (r.method === "GET") return { status: 200, body: current };
    return { status: 204 };
  };
  expect(await g.call("gmail_archive", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "ok" });
  const [modify] = writes(g);
  expect(path(modify!)).toBe("/gmail/v1/users/me/messages/batchModify");
  expect(json(modify)).toEqual({ ids: ["m1", "m2"], removeLabelIds: ["INBOX"] });
  current = { ...thread, messages: [...thread.messages, { id: "m3", threadId: "t-0001" }] };
  const again = await g.call("gmail_archive", { thread_id: "t-0001", message_ids: ["m1", "m2"] });
  expect(again).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(1);
}, 60_000);

// Gmail's batchModify answers 204 either way; `labels` is what each moved message holds when read back (null leaves it unreadable).
function trashFake(labels: Record<string, string[] | null>) {
  const w = fresh(one);
  w.vendor.state.answer = (r) => {
    if (r.method === "GET" && path(r) === "/gmail/v1/users/me/messages") return { status: 200, body: { messages: thread.messages } };
    if (r.method === "GET" && path(r) === "/gmail/v1/users/me/threads/t-0001") return { status: 200, body: thread };
    const id = /^\/gmail\/v1\/users\/me\/messages\/(m\d+)$/.exec(path(r))?.[1];
    if (r.method === "GET" && id) {
      const held = labels[id] ?? ["INBOX"];
      return held === null ? { status: 200, body: "not json" } : { status: 200, body: { id, labelIds: held } };
    }
    if (r.method === "POST" && path(r) === "/gmail/v1/users/me/messages/batchModify") return { status: 204 };
    return { status: 500, body: { error: "unexpected request" } };
  };
  return w;
}

test("gmail_trash fails when Gmail's 204 left every targeted message in the Inbox", async () => {
  g = trashFake({ m1: ["INBOX", "UNREAD"], m2: ["INBOX", "UNREAD"] });
  expect(await g.call("gmail_trash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "failed", error: expect.stringContaining("Gmail did not move the thread to Trash") });
}, 60_000);

test("gmail_trash stays unknown when the read-back shows only part of the move", async () => {
  for (const labels of [
    { m1: ["TRASH", "INBOX"], m2: ["TRASH", "INBOX"] },
    { m1: ["UNREAD"], m2: ["UNREAD"] },
    { m1: ["TRASH"], m2: ["INBOX", "UNREAD"] },
  ]) {
    g = trashFake(labels);
    expect(await g.call("gmail_trash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toEqual({ kind: "unknown" });
  }
}, 60_000);

test("gmail_trash succeeds only when every targeted message reads back with TRASH and no INBOX", async () => {
  g = trashFake({ m1: ["TRASH"], m2: ["TRASH"] });
  expect(await g.call("gmail_trash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "ok" });
  const seen = g.vendor.seen;
  const modify = seen.findIndex((r) => r.method === "POST" && path(r) === "/gmail/v1/users/me/messages/batchModify");
  for (const id of ["m1", "m2"]) {
    const read = seen.findIndex((r, i) => i > modify && r.method === "GET" && path(r) === `/gmail/v1/users/me/messages/${id}`);
    expect(read).toBeGreaterThan(modify);
    expect(seen[read]?.path).toContain("format=minimal");
  }
  expect(writes(g).map(json)).toEqual([{ ids: ["m1", "m2"], addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] }]);
}, 60_000);

test("gmail_trash stays unknown when its read-back is unreadable", async () => {
  g = trashFake({ m1: ["TRASH"], m2: null });
  expect(await g.call("gmail_trash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toEqual({ kind: "unknown" });
}, 60_000);

test("restore-to-Inbox adds INBOX to exactly the messages read, reads one of them back, and only a message gone since is refused", async () => {
  g = fresh(one);
  let current = thread;
  // The labels each message holds after the write; Gmail leaves out the labels of a message that has none.
  let labels: Record<string, string[]> = { m1: ["INBOX"] };
  g.vendor.state.answer = (r) => {
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: current.messages } };
    const one = /\/messages\/(m\d)$/.exec(path(r))?.[1];
    if (r.method === "GET" && one) return { status: 200, body: { id: one, ...(labels[one] ? { labelIds: labels[one] } : {}) } };
    if (r.method === "GET") return { status: 200, body: current };
    return { status: 204 };
  };
  expect(await g.call("gmail_restore_to_inbox", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "ok" });
  const [modify] = writes(g);
  expect(path(modify!)).toBe("/gmail/v1/users/me/messages/batchModify");
  expect(json(modify)).toEqual({ ids: ["m1", "m2"], addLabelIds: ["INBOX"] });
  // The read-back is a message the write named, never the whole thread.
  const seen = g.vendor.seen;
  expect(seen.slice(seen.indexOf(modify!) + 1).filter((r) => r.method === "GET" && path(r) === "/gmail/v1/users/me/messages/m1" && r.path.includes("format=minimal"))).toHaveLength(1);
  // A thread that gained a reply since the read is still restored: only a lost message is refused.
  current = { ...thread, messages: [...thread.messages, { id: "m3", threadId: "t-0001" }] };
  expect(await g.call("gmail_restore_to_inbox", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "ok" });
  expect(writes(g).map(json)).toEqual([{ ids: ["m1", "m2"], addLabelIds: ["INBOX"] }, { ids: ["m1", "m2"], addLabelIds: ["INBOX"] }]);
  // That reply being in the Inbox proves nothing about the messages written: still archived, the restore fails.
  labels = { m3: ["INBOX"] };
  expect(await g.call("gmail_restore_to_inbox", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "failed" });
  // A message read and gone since is refused with nothing sent.
  current = { ...thread, messages: thread.messages.filter((m) => m.id !== "m2") };
  expect(await g.call("gmail_restore_to_inbox", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(3);
}, 60_000);

test("untrash restores exactly the messages read; a reply that arrived since refuses nothing, a message gone since is refused", async () => {
  g = fresh(one);
  let current = { ...thread, messages: [...thread.messages, { id: "m3", threadId: "t-0001" }] };
  g.vendor.state.answer = (r) => {
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: current.messages } };
    // The read-back is one written message, never the whole thread: the untrash put each one back in the Inbox.
    const one = /\/messages\/(m\d)$/.exec(path(r))?.[1];
    if (r.method === "GET" && one) return { status: 200, body: { id: one, threadId: "t-0001", labelIds: ["INBOX"] } };
    if (r.method === "GET") return { status: 200, body: current };
    return { status: 204 };
  };
  expect(await g.call("gmail_untrash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "ok" });
  expect(writes(g).map(json)).toEqual([{ ids: ["m1", "m2"], removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] }]);
  current = { ...thread, messages: thread.messages.filter((m) => m.id !== "m2") };
  expect(await g.call("gmail_untrash", { thread_id: "t-0001", message_ids: ["m1", "m2"] })).toMatchObject({ kind: "refused" });
  expect(writes(g)).toHaveLength(1);
}, 60_000);

// Two threads of one message each; `labels` is what each message holds after the write (Gmail's batchModify reports 200 either way).
function twoThreads(labels: Record<string, string[]>) {
  g = fresh(one);
  const threads: Record<string, { id: string; messages: { id: string; threadId: string }[] }> = {
    "t-aaa": { id: "t-aaa", messages: [{ id: "ma1", threadId: "t-aaa" }] },
    "t-bbb": { id: "t-bbb", messages: [{ id: "mb1", threadId: "t-bbb" }] },
  };
  g.vendor.state.answer = (r) => {
    const thread = decodeURIComponent(new URL(r.path, "http://x").searchParams.get("q") ?? "").replace(/^thread:/, "");
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: threads[thread]?.messages ?? [] } };
    const one = /\/messages\/(m[ab]1)$/.exec(path(r))?.[1];
    if (r.method === "GET" && one) return { status: 200, body: { id: one, labelIds: labels[one] } };
    const resource = /\/threads\/([^/]+)$/.exec(path(r))?.[1];
    if (r.method === "GET" && resource) return { status: 200, body: threads[resource] ?? { id: resource, messages: [] } };
    if (r.method === "GET") return { status: 200, body: { messages: [] } };
    return { status: 204 };
  };
  return g;
}

test("a batch restore verifies each thread: one left archived fails naming that thread, not the batch's first id", async () => {
  const w = twoThreads({ ma1: ["INBOX"], mb1: ["UNREAD"] });
  const r = await w.call("gmail_restore_to_inbox", { threads: [{ thread_id: "t-aaa", message_ids: ["ma1"] }, { thread_id: "t-bbb", message_ids: ["mb1"] }] });
  expect(r.kind).toBe("failed");
  // The failure names the thread Gmail left archived, so a success never hides it.
  expect(JSON.stringify(r)).toContain("t-bbb");
  expect(JSON.stringify(r)).not.toContain("thread t-aaa");
}, 60_000);

test("a batch restore leaves out a thread that lost a message you read and says so in its result; the rest is restored", async () => {
  const w = twoThreads({ ma1: ["INBOX"], mb1: ["INBOX"] });
  // t-bbb lost mb2, which the caller read: it is reported, never a refusal of the batch.
  const r = await w.call("gmail_untrash", { threads: [{ thread_id: "t-aaa", message_ids: ["ma1"] }, { thread_id: "t-bbb", message_ids: ["mb1", "mb2"] }] });
  expect(r).toMatchObject({ kind: "ok", result: { untrashed: ["t-aaa"], failed: [{ thread_id: "t-bbb", reason: expect.stringContaining("gone from the thread") }] } });
  expect(writes(w).map(json)).toEqual([{ ids: ["ma1"], removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] }]);
  // Every thread failing is refused, naming each.
  expect(await w.call("gmail_restore_to_inbox", { threads: [{ thread_id: "t-bbb", message_ids: ["mb1", "mb2"] }] })).toMatchObject({ kind: "refused", why: expect.stringContaining("nothing was restored: t-bbb could not be restored") });
  expect(writes(w)).toHaveLength(1);
}, 60_000);

test("restore-to-Inbox fails when Gmail's 200 left the thread archived, never reporting success", async () => {
  g = fresh(one);
  g.vendor.state.answer = (r) => {
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: thread.messages } };
    // The message read back is still archived, with only its other labels.
    if (r.method === "GET" && path(r).endsWith("/messages/m1")) return { status: 200, body: { id: "m1", labelIds: ["UNREAD"] } };
    if (r.method === "GET") return { status: 200, body: thread };
    return { status: 204 };
  };
  const r = await g.call("gmail_restore_to_inbox", { thread_id: "t-0001", message_ids: ["m1", "m2"] });
  expect(r.kind).toBe("failed");
  expect(JSON.stringify(r)).toContain("Gmail did not put the thread back in the Inbox");
}, 60_000);

test("a share mails no one: a person's grant carries sendNotificationEmail=false", async () => {
  g = fresh(one);
  g.vendor.state.answer = () => ({ status: 200, body: { id: "p1", role: "reader" } });
  expect(await g.call("sheets_share", { file: "https://docs.google.com/spreadsheets/d/sheet123/edit", role: "reader", type: "user", emails: ["ann@example.test"] })).toMatchObject({ kind: "ok" });
  const [grant] = writes(g);
  expect(grant?.path).toContain("sendNotificationEmail=false");
  expect(json(grant)).toMatchObject({ type: "user", emailAddress: "ann@example.test", role: "reader" });
}, 60_000);

test("a new Doc keeps the Markdown's hyphens and list items", async () => {
  g = fresh(one);
  g.vendor.state.answer = (r) => ({ status: 200, body: r.path.endsWith("/v1/documents") ? { documentId: "doc1" } : {} });
  expect(await g.call("docs_write", { change: { op: "create", title: "Plan", markdown: "Plan\n- well-known risk, due 2026-12-02" } })).toMatchObject({ kind: "ok" });
  const fill = writes(g).at(-1);
  expect(path(fill!)).toBe("/v1/documents/doc1:batchUpdate");
  const sent = JSON.stringify(json(fill));
  expect(sent).toContain("well-known risk, due 2026-12-02");
  expect(sent).toContain("createParagraphBullets");
}, 60_000);

test("without the optional drive scope both comment writes refuse before sending, naming the scope and the connection", async () => {
  g = fresh(one);
  const doc = "https://docs.google.com/document/d/shared1/edit";
  for (const [tool, args] of [
    ["docs_comment_create", { document: doc, content: "Please check this." }],
    ["docs_reply", { document: doc, comment_id: "c1", content: "Thanks, done." }],
  ] as const) {
    const r = await g.call(tool, args);
    expect(r.kind).toBe("failed");
    const why = r.kind === "failed" ? r.error : "";
    expect(why).toContain("Full Drive access");
    expect(why).toContain(DRIVE);
    expect(why).toContain("https://board.example/#/connections?connect=google_workspace");
    expect(why).toContain("Docs AidenHQ created or uploaded work without it");
  }
  expect(g.vendor.seen).toHaveLength(0);
}, 60_000);

test("with the optional drive scope granted both comment writes reach Google", async () => {
  g = fresh(two);
  g.vendor.state.answer = () => ({ status: 200, body: { id: "c2" } });
  const doc = "https://docs.google.com/document/d/doc9/edit";
  expect(await g.call("docs_comment_create", { document: doc, content: "Please check this.", account: "work" })).toMatchObject({ kind: "ok" });
  expect(await g.call("docs_reply", { document: doc, comment_id: "c1", content: "Thanks, done.", account: "work" })).toMatchObject({ kind: "ok" });
  const posts = writes(g);
  expect(posts.map((r) => path(r))).toEqual(["/drive/v3/files/doc9/comments", "/drive/v3/files/doc9/comments/c1/replies"]);
  expect(posts.every((r) => r.headers.authorization === "Bearer token-work")).toBe(true);
}, 60_000);

test("a whole tab read by name continues where its page stopped", async () => {
  g = fresh(one);
  const rows = Array.from({ length: 3000 }, (_, i) => [`row ${i + 1}`, "x".repeat(20)]);
  g.vendor.state.answer = (r) => (r.path.includes("/values/") ? { status: 200, body: { range: "'Pricing'!A1:B3000", values: rows } } : { status: 200, body: { spreadsheetId: "s1", sheets: [] } });
  const r = await g.call("sheets_read", { spreadsheet: "sheet-0001", range: "'Pricing'" });
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  const page = r.kind === "ok" ? (r.result as { values: string[][]; next_range?: string; truncated: boolean }) : undefined;
  expect(page?.truncated).toBe(true);
  expect(page?.next_range).toBe(`'Pricing'!A${(page?.values.length ?? 0) + 1}:B3000`);
}, 60_000);

test("restore-to-Inbox stays unknown when its read-back answers nothing readable: an answer that proves nothing is not a failure", async () => {
  g = fresh(one);
  g.vendor.state.answer = (r) => {
    if (path(r).endsWith("/messages") && r.method === "GET") return { status: 200, body: { messages: thread.messages } };
    if (r.method === "GET" && r.path.includes("format=minimal")) return { status: 200, body: {} };
    if (r.method === "GET") return { status: 200, body: thread };
    return { status: 204 };
  };
  const gw = g;
  const before = (await gw.h.q("select 1 from core.writes where tool = 'gmail_restore_to_inbox'")).length;
  gw.h.bodies.set(gw.agent, async (a) => (await a.tool("restore", { connection: "google_workspace", tool: "gmail_restore_to_inbox", args: { thread_id: "t-0001", message_ids: ["m1", "m2"] } }), {}));
  await gw.h.task(gw.agent);
  const row = await until("the write to settle", async () => {
    const rows = await gw.h.q("select state from core.writes where tool = 'gmail_restore_to_inbox' order by created_at");
    const state = rows.length > before ? rows[rows.length - 1]?.state : undefined;
    return typeof state === "string" && ["unknown", "delivered", "failed"].includes(state) ? state : undefined;
  });
  expect(row).toBe("unknown");
}, 60_000);
