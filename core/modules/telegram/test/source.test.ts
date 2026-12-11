import { expect, test } from "bun:test";
import { type HostApi } from "@aidenhq/core-sdk";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { telegram } from "../src/source.ts";
import { T0, telegramVendor } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
const suite: PortSuite<ReturnType<typeof telegramVendor>> = {
  module: "telegram",
  connection: "telegram_account",
  impl: telegram,
  vendor: () => telegramVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.live();
    await w.advance(MIN);
    await w.advance(MIN);
  },
  golden,
  relations,
};

portSuite(suite);

test("the first connect's history window is announced as Day 0 news, never posted by the module; a live message is read once", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const rows = await w.rows("message");
    expect(rows.filter((r) => ["1", "2", "5"].includes(String(r.message_id))).length).toBe(3);
    const events = await w.w.q("select body from events.log where source = 'telegram_account' and body->>'kind' = 'message' and body->>'object' is null order by position");
    const byId = new Map(events.map((e) => [String(e.body.id), e.body]));
    // The history window (messages 1 and 2) is recovered news: announced once, with recovered and day0 set, stored not baseline.
    for (const id of ["7:1", "7:2"]) expect(byId.get(id)).toMatchObject({ recovered: true, day0: true });
    expect((await w.w.q("select message_id, baseline from src_telegram.message where message_id in ('1', '2') order by message_id")).map((r) => r.baseline)).toEqual([false, false]);
    // What was already queued at connect (5) is baseline and a message without text (3) is stored: neither is announced.
    expect([...byId.keys()].filter((id) => ["7:5", "8:3"].includes(id))).toEqual([]);
    // A live message is announced once, as plain live news; no event is a duplicate and nothing is sent by the module.
    expect(byId.get("7:10")).not.toHaveProperty("recovered");
    expect(events.filter((e) => e.body.id === "7:10" && e.body.revision === undefined).length).toBe(1);
    const ids = events.map((e) => `${String(e.body.id)}/${String(e.body.revision ?? "")}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(w.requests.filter((r) => /send|post|write/i.test(r.tool))).toEqual([]);
  }), 120_000);

test("an agent's own send, a message without text and a muted channel under `tagged` are stored or left, never posted", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const events = (await w.events()).map((e) => String(e.source_id));
    expect(events).not.toContain("7:15");
    expect(events).not.toContain("8:11");
    expect((await w.rows("message")).map((r) => r.message_id)).toContain("15");
    // The delete of a message in a chat the policy skips finds nothing held, so it leaves no stub row and no event.
    expect((await w.rows("message")).map((r) => r.message_id)).not.toContain("13");
    expect(events).not.toContain("9:13:deleted");
  }), 120_000);

test("with telegram_muted = all, a muted channel is stored and its messages are posted", () =>
  withWorld({ ...suite, settings: { telegram_muted: "all" } }, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("message")).map((r) => r.message_id)).toContain("13");
    expect((await w.events()).map((e) => String(e.source_id))).toContain("9:13");
  }), 120_000);

test("a session notice is raised to the owner under its key, even while the queue is read", () =>
  withWorld(suite, async (w, v) => {
    v.notices.push({ key: "telegram:session:1", kind: "alert", text: "Telegram signed AidenHQ out." });
    await suite.play(w, v);
    expect(w.notices.at(-1)).toEqual({ text: "Telegram signed AidenHQ out.", key: "telegram:session:1", kind: "alert" });
  }), 120_000);

test("a cursor the adapter's queue never held is dead and the walk starts over from the queue", () =>
  withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect((await w.events()).map((e) => String(e.source_id))).toContain("7:10");
    },
    { wrap: (vendor) => { let lied = false; return (tool, args) => (tool === "telegram_updates" && !lied && Number(args.after) > 0 ? ((lied = true), { updates: [], next: "0", reset: true }) : vendor(tool, args)); } },
  ), 120_000);

// The history walk's waits and losses are the page's own fields (the runner honours them): checked on `fetch` directly.
const stub = (answer: unknown): HostApi => {
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "telegram_notices" ? { notices: [] } : answer }) }, host: async () => ({}), notify: async () => undefined };
  return ctx as unknown as HostApi; // as: only the host functions the source calls are scripted
};
const window = { since: new Date(T0.getTime() - 30 * 86_400_000).toISOString(), until: T0.toISOString() };
const scope = { account: "a", scope: "chats" };

test("a history page's wait holds this scope's walk only, never the account, and the walk's position is the next page", async () => {
  const p = await telegram().fetch(scope, { ...window }, "history", {}, stub({ updates: [], next_page: "{\"i\":1}", yield_ms: 5000 }));
  expect(p).toMatchObject({ done: false, yieldMs: 5000, next: { kind: "token", page: "{\"i\":1}" } });
  expect(p).not.toHaveProperty("retryAfterMs");
});

test("what the adapter could not reach is the page's lost range, with its exact bounds and reason", async () => {
  const lost = [{ from: window.since, to: window.until, why: "chat 8: CHAT_NOT_FOUND" }];
  const p = await telegram().fetch(scope, { ...window }, "history", {}, stub({ updates: [], lost }));
  expect(p).toMatchObject({ done: true, lost });
});

// A delete reaches a message this same page stored, which no read of the warehouse can see before the page commits.
test("a delete after a post in the same page, in a chat muted by then, is applied", async () => {
  const chat = { id: "9", type: "channel", title: "Synthetic Feed", folders: [], archived: false };
  const post = { seq: 1, kind: "message", chat: { ...chat, muted: false }, message_id: "5", at: T0.toISOString(), sender_id: "20", outgoing: false, from_owner: false, bot: false, text: "synthetic", media: null, reply_to_message_id: null, thread_root_id: null, topic_id: null, mentions_me: false, replies_to_me: false, agent_sent: false };
  const gone = { seq: 2, kind: "delete", chat: { ...chat, muted: true }, message_ids: ["5"] };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "telegram_notices" ? { notices: [] } : { updates: [post, gone], next: "2" } }) }, host: async (fn: string) => (fn === "sources.read" ? { rows: [] } : {}), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await telegram().fetch(scope, { token: "0" }, "live", {}, ctx);
  expect(p.items.map((i) => (i.tombstone ? "tombstone" : i.table))).toEqual(["chat", "message", "message"].map((t, i) => (i === 2 ? "tombstone" : t)));
});

test("a record that is not the shape the source reads is reported as invalid, and the records behind it still land", async () => {
  const bad = { seq: 1, kind: "reaction", chat: { id: "7", type: "dm", title: "t", muted: false, folders: [], archived: false }, message_id: "5", reactions: [{ reaction: "x", count: "many", mine: false }] };
  const user = { seq: 2, kind: "user", user_id: "20", handle: null, display_name: null, is_bot: false };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "telegram_notices" ? { notices: [] } : { updates: [bad, user], next: "2" } }) }, host: async () => ({}), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await telegram().fetch(scope, { token: "0" }, "live", {}, ctx);
  expect(p).toMatchObject({ done: true, next: { token: "2" } });
  expect(p.items.map((i) => i.table)).toEqual(["users"]);
  expect(p.invalid).toEqual([{ ref: "1", why: expect.stringContaining("not the shape") }]);
});

// A malformed record and a corrupt stored body each become a payload-free invalid_item disposition; the good items commit and the cursor passes both.
test("a malformed record and a corrupt body are visible invalid_item dispositions with no payload, and the cursor moves past them", () =>
  withWorld(suite, async (w, v) => {
    v.db.exec(`insert into updates (body) values ('{"kind":"message","secret":"SECRET-PAYLOAD"}')`);
    v.db.exec(`insert into updates (body) values ('{corrupt SECRET-BODY')`);
    await suite.play(w, v);
    const bad = (await w.dispositions()).filter((d) => d.outcome === "invalid_item");
    expect(bad).toHaveLength(2);
    expect(bad.map((d) => Object.keys(d.detail as object))).toEqual([["ref"], ["ref"]]);
    expect(JSON.stringify(bad)).not.toContain("SECRET");
    expect((await w.events()).map((e) => String(e.source_id))).toContain("7:10");
    // Read past, not re-read: another pass adds no disposition.
    await w.advance(MIN);
    expect((await w.dispositions()).filter((d) => d.outcome === "invalid_item")).toHaveLength(2);
  }), 120_000);

// Recovery, end to end through the real source and the kernel's walk: the adapter reports a gap in its feed, the kernel owes the range and reads it back.
const ms = (m: number) => new Date(T0.getTime() + m * MIN).toISOString();
const dm = (id: string, m: number, extra: Record<string, unknown> = {}) => ({
  kind: "message", chat: { id: "70", type: "dm", title: "New Contact", muted: false, folders: [], archived: false }, message_id: id, at: ms(m), sender_id: "70", outgoing: false, from_owner: false, bot: false,
  text: `synthetic missed ${id}`, media: null, reply_to_message_id: null, thread_root_id: null, topic_id: null, mentions_me: false, replies_to_me: false, agent_sent: false, ...extra,
});
const announced = async (w: Parameters<Parameters<typeof withWorld>[1]>[0]) => (await w.w.q("select body from events.log where source = 'telegram_account' and body->>'kind' = 'message' order by position")).map((e) => e.body as Record<string, unknown>);

test("a reconnect gap with a brand-new DM: every missed message is announced once as recovered, live news arrives meanwhile, and a second gap announces nothing again", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    // Two messages from a chat the account has never held arrived while TDLib was away; one live message comes through the queue as well.
    v.history.push(dm("1", 1), dm("2", 1.2));
    v.gap(ms(0.5));
    v.push({ ...dm("3", 1.5), message_id: "9" }); // a live one, in the same stretch
    await w.advance(MIN);
    await w.advance(MIN);
    let events = await announced(w);
    const of = (id: string) => events.filter((e) => e.id === id);
    expect(of("70:1")).toMatchObject([{ recovered: true }]);
    expect(of("70:2")).toMatchObject([{ recovered: true }]);
    expect(of("70:9")).toHaveLength(1);
    expect(of("70:9")[0]).not.toHaveProperty("recovered");
    // The walk read what it was owed: a window from the gap on, never a fixed floor.
    const read = v.reads.at(-1)!;
    expect(Date.parse(read.since)).toBeGreaterThanOrEqual(T0.getTime());
    // A second gap over the same stretch re-reads the same messages: nothing is announced again.
    v.gap(ms(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    events = await announced(w);
    expect(events.filter((e) => e.id === "70:1" || e.id === "70:2")).toHaveLength(2);
    expect(v.reads.length).toBeGreaterThan(2);
  }), 120_000);

test("a walk that waits (a flood wait on a chat) is not done, and finishes when the wait is over", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    v.history.push(dm("5", 1));
    v.yieldOnce = 3_000;
    v.gap(ms(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    await w.advance(MIN);
    expect((await announced(w)).filter((e) => e.id === "70:5")).toMatchObject([{ recovered: true }]);
    expect(v.yieldOnce).toBeUndefined();
  }), 120_000);

test("a stretch the adapter could not reach closes as a visible window_expired with its bounds, never as covered", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    v.lost.push({ from: ms(0.5), to: ms(1.5), why: "chat 8: CHAT_NOT_FOUND" });
    v.gap(ms(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    const gone = (await w.dispositions()).filter((d) => d.outcome === "window_expired");
    expect(gone.length).toBeGreaterThan(0);
    expect(JSON.stringify(gone[0]?.detail)).toContain("2026-12-06T");
  }), 120_000);

test("an event names whom the message concerns: the other person in a private chat; in a group, who it replies to and who it tags", async () => {
  const base = { kind: "message", at: T0.toISOString(), outgoing: true, from_owner: true, bot: false, text: "please send me the deck", media: null, reply_to_message_id: null, thread_root_id: null, topic_id: null, mentions_me: false, replies_to_me: false, agent_sent: false };
  const dmMsg = { ...base, seq: 1, chat: { id: "7", type: "dm", title: "Sam", muted: false, folders: [], archived: false }, message_id: "1", sender_id: "42" };
  const group = { ...base, seq: 2, chat: { id: "-100", type: "group", title: "Crew", muted: false, folders: [], archived: false }, message_id: "2", sender_id: "42", reply_to_sender: "31", mentioned: ["32"] };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "telegram_notices" ? { notices: [] } : { updates: [dmMsg, group], next: "2" } }) }, host: async () => ({}), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await telegram().fetch(scope, { token: "0" }, "live", {}, ctx);
  const parties = p.items.flatMap((i) => i.events ?? []).map((e) => [e.id, e.parties]);
  expect(parties).toEqual([["7:1", ["7"]], ["-100:2", ["31", "32"]]]);
});

test("the walk reads only the chats the storage policy keeps: a muted channel is never asked for under `tagged`, and is under `all`", async () => {
  await withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect(v.selected).toEqual(["7", "8"]);
  }, {});
  await withWorld({ ...suite, settings: { telegram_muted: "all" } }, async (w, v) => {
    await suite.play(w, v);
    expect(v.selected).toEqual(["7", "8", "9"]);
  }, {});
}, 120_000);

test("a recovery walk's edit, reaction and delete carry no queue number and are applied, not discarded as invalid", async () => {
  const chat = { id: "7", type: "dm", title: "t", muted: false, folders: [], archived: false };
  const updates = [
    { kind: "edit", chat, message_id: "5", text: "edited", media: null, edit_date: T0.toISOString(), revision: "1:abcd1234" },
    { kind: "reaction", chat, message_id: "5", reactions: [{ reaction: "+", count: 1, mine: false }] },
    { kind: "delete", chat, message_ids: ["4"] },
  ];
  const p = await telegram().fetch(scope, { ...window }, "history", {}, stub({ updates }));
  expect(p.invalid ?? []).toEqual([]);
  expect(p.items.map((i) => i.table)).toEqual(["message", "reaction", "message"]);
});

test("a message carries its addressing as Telegram says it: a mention or a reply of the owner, the users it tags; the rest unknown", async () => {
  const { addressingOf } = await import("../src/map.ts");
  const chat = (type: "dm" | "group" | "channel") => ({ id: "8", type, title: "Synthetic", muted: false, folders: [], archived: false });
  const msg = (type: "dm" | "group" | "channel", o: Record<string, unknown> = {}) => ({ kind: "message" as const, chat: chat(type), message_id: "1", at: T0.toISOString(), sender_id: "20", outgoing: false, from_owner: false, bot: false, text: "synthetic", media: null, reply_to_message_id: null, thread_root_id: null, topic_id: null, mentions_me: false, replies_to_me: false, agent_sent: false, mentioned: [], reply_to_sender: null, edit_date: 0, ...o });
  expect(addressingOf(msg("group", { mentioned: ["30"] }))).toEqual({ conversation: "group", conversation_size: null, mentions_owner: false, mentions_others: true, group_mention: null, reply_to_owner: false, owner_in_thread: null, owner_active_recent: null, external: null });
  expect(addressingOf(msg("dm", { replies_to_me: true }))).toMatchObject({ conversation: "direct", conversation_size: 2, reply_to_owner: true });
  expect(addressingOf(msg("channel", { mentions_me: true }))).toMatchObject({ conversation: "channel", mentions_owner: true });
});
