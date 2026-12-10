import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { portSuite, withWorld, type PortSuite } from "../../../test/fixtures/port-suite.ts";
import relations from "./tapes/relations.legacy.json" with { type: "json" };

import { whatsapp } from "../src/source.ts";
import { T0, whatsappVendor } from "./vendor.ts";

const golden = readGolden(new URL("./tapes/scenario.legacy.json", import.meta.url).pathname);
const MIN = 60_000;
const suite: PortSuite<ReturnType<typeof whatsappVendor>> = {
  module: "whatsapp",
  connection: "whatsapp_account",
  impl: whatsapp,
  vendor: () => whatsappVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.live();
    for (let i = 0; i < 4; i++) await w.advance(MIN);
  },
  golden,
  relations,
};

portSuite(suite);

test("the link-time history sync is Day 0 news read back from the adapter's retained messages, announced once as recovered; a muted group posts only what tags or replies to the owner", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const events = await w.w.q("select body from events.log where source = 'whatsapp_account' and body->>'kind' = 'message' order by position");
    const byId = new Map(events.filter((e) => e.body.revision === undefined).map((e) => [String(e.body.id), e.body]));
    expect(byId.get("5551@s.whatsapp.net:D0")).toMatchObject({ recovered: true, day0: true });
    expect(byId.has("1203-1@g.us:G1")).toBe(false);
    expect(byId.has("1203-1@g.us:G3")).toBe(true);
    expect((await w.rows("message")).map((r) => r.message_id)).toContain("D0");
  }), 120_000);

test("a revoke blanks the message under the addresses it is stored under, and only those", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const rows = await w.rows("message");
    expect(rows.find((r) => r.chat_jid === "lid9@lid" && r.message_id === "X1")).toMatchObject({ deleted: true, text: "" });
    expect(rows.some((r) => r.chat_jid === "lid0@lid")).toBe(false);
  }), 120_000);

test("a session notice is raised to the owner under its key", () =>
  withWorld(suite, async (w, v) => {
    v.notices.push({ key: "whatsapp:session:1", kind: "alert", text: "WhatsApp ended the link." });
    await suite.play(w, v);
    expect(w.notices.at(-1)).toEqual({ text: "WhatsApp ended the link.", key: "whatsapp:session:1", kind: "alert" });
  }), 120_000);

// A revoke reaches the LID a message was stored under in the same page, which no read of the warehouse can see before the page commits.
test("a revoke after a message under a LID in the same page blanks that address too", async () => {
  const lid = { jid: "lid9@lid", key: "lid9@lid", type: "dm", name: null, muted: false, archived: false, member_count: null };
  const phone = { ...lid, jid: "5559@s.whatsapp.net" };
  const msg = { seq: 1, kind: "message", chat: lid, message_id: "X1", at: T0.toISOString(), sender: lid.jid, sender_name: null, outgoing: false, from_owner: false, text: "synthetic", media_kind: null, reply_to_message_id: null, thread_root_id: null, mentions_me: false, replies_to_me: false, history: false, agent_sent: false };
  const revoke = { seq: 2, kind: "revoke", chat: phone, message_id: "X1", lids: [] };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "whatsapp_notices" ? { notices: [] } : { updates: [msg, revoke], next: "2" } }) }, host: async () => ({ rows: [] }), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await whatsapp().fetch({ account: "a", scope: "chats" }, { token: "0" }, "live", {}, ctx);
  expect(p.items.filter((i) => i.tombstone).map((i) => i.row?.chat_jid)).toEqual([lid.key]);
});

test("a history read is the adapter's retained range: its waits hold this walk only, and what it could not serve is the page's lost range", async () => {
  const from = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z" };
  const answer = (a: unknown) => ({ tools: { call: async () => ({ kind: "ok", result: a }) }, host: async () => ({}) }) as unknown as HostApi; // as: only the host functions the source calls are scripted
  expect(await whatsapp().fetch({ account: "a", scope: "chats" }, from, "history", {}, answer({ updates: [], next_page: "{}", yield_ms: 15_000 }))).toMatchObject({ done: false, yieldMs: 15_000, next: { page: "{}" } });
  const lost = [{ from: from.since, to: from.until, why: "stored before the adapter kept each message's original update" }];
  expect(await whatsapp().fetch({ account: "a", scope: "chats" }, from, "history", {}, answer({ updates: [], lost }))).toMatchObject({ done: true, lost });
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
    expect((await w.rows("message")).map((r) => r.message_id)).toContain("D0");
    // Read past, not re-read: another pass adds no disposition.
    await w.advance(MIN);
    expect((await w.dispositions()).filter((d) => d.outcome === "invalid_item")).toHaveLength(2);
  }), 120_000);

// Recovery end to end through the real source and the kernel's walk: the adapter's gap marker owes the range, which is served from what it retained.
const minute = (m: number) => new Date(T0.getTime() + m * MIN).toISOString();
const retainedDm = (id: string, m: number, extra: Record<string, unknown> = {}) => ({
  kind: "message", chat: { jid: "5599@s.whatsapp.net", key: "5599@s.whatsapp.net", type: "dm", name: "New Contact", muted: false, archived: false, member_count: null }, message_id: id, at: minute(m), sender_name: null, sender: "5599@s.whatsapp.net",
  outgoing: false, from_owner: false, text: `synthetic missed ${id}`, media_kind: null, reply_to_message_id: null, thread_root_id: null, mentions_me: false, replies_to_me: false, history: false, agent_sent: false, ...extra,
});
const announcedIds = async (w: Parameters<Parameters<typeof withWorld>[1]>[0]) => (await w.w.q("select body from events.log where source = 'whatsapp_account' and body->>'kind' = 'message' order by position")).map((e) => e.body as Record<string, unknown>);

test("a gap is read back from what the adapter retained: a message only the retained copy holds is announced once as recovered, and a second gap announces nothing again", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    v.retained.push(retainedDm("N1", 1), retainedDm("N2", 1.2, { history: true }));
    v.gap(minute(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    const once = (await announcedIds(w)).filter((e) => String(e.id).endsWith(":N1") || String(e.id).endsWith(":N2"));
    expect(once).toMatchObject([{ recovered: true }, { recovered: true }]);
    v.gap(minute(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    expect((await announcedIds(w)).filter((e) => String(e.id).endsWith(":N1") || String(e.id).endsWith(":N2"))).toHaveLength(2);
    expect(v.reads.length).toBeGreaterThan(2);
  }), 120_000);

test("a walk that waits for the session's offline sync is not done, and a stretch the adapter could not serve is a visible window_expired", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    v.waitOnce = 3_000;
    v.lost.push({ from: minute(0.5), to: minute(1.5), why: "stored before the adapter kept each message's original update" });
    v.gap(minute(0.5));
    await w.advance(MIN);
    await w.advance(MIN);
    await w.advance(MIN);
    expect(v.waitOnce).toBeUndefined();
    expect((await w.dispositions()).filter((d) => d.outcome === "window_expired").length).toBeGreaterThan(0);
  }), 120_000);

test("an event names whom the message concerns: the other person of a private chat; in a group, who it replies to and who it tags", async () => {
  const group = { jid: "1203-1@g.us", key: "1203-1@g.us", type: "group", name: "Crew", muted: false, archived: false, member_count: 4 };
  const dmMsg = retainedDm("P1", 0);
  const groupMsg = { ...retainedDm("P2", 0), chat: group, sender: "5552@s.whatsapp.net", reply_to_sender: "5553@s.whatsapp.net", mentions: ["5554@s.whatsapp.net"] };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "whatsapp_notices" ? { notices: [] } : { updates: [{ seq: 1, ...dmMsg }, { seq: 2, ...groupMsg }], next: "2" } }) }, host: async () => ({}), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await whatsapp().fetch({ account: "a", scope: "chats" }, { token: "0" }, "live", {}, ctx);
  expect(p.items.flatMap((i) => i.events ?? []).map((e) => [e.id, e.parties])).toEqual([["5599@s.whatsapp.net:P1", ["5599@s.whatsapp.net"]], ["1203-1@g.us:P2", ["5553@s.whatsapp.net", "5554@s.whatsapp.net"]]]);
});

test("a stale edit is no news: it emits no event and writes no row, so it can neither put older text over a newer one nor read as the newest revision", async () => {
  const chat = { jid: "5599@s.whatsapp.net", key: "5599@s.whatsapp.net", type: "dm", name: "N", muted: false, archived: false, member_count: null };
  const edit = (stale: boolean) => ({ seq: 1, kind: "edit", chat, message_id: "A1", text: "older", at: minute(1), revision: "1:abcd1234", ...(stale ? { stale: true } : {}) });
  const run = async (u: object) => whatsapp().fetch({ account: "a", scope: "chats" }, { token: "0" }, "live", {}, { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "whatsapp_notices" ? { notices: [] } : { updates: [u], next: "1" } }) }, host: async () => ({}), notify: async () => undefined } as unknown as HostApi); // as: only the host functions the source calls are scripted
  expect((await run(edit(true))).items).toEqual([]);
  expect((await run(edit(false))).items.map((i) => i.table)).toEqual(["message"]);
});

// A late, older edit is not news: the newer revision stays the newest the log holds, so a consumer keyed by revision never retires the newer item for it.
test("a stale edit arriving after a newer one announces nothing: the log's newest revision stays the newer edit", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const chat = retainedDm("E1", 0).chat;
    const edit = (seq: number, m: number, text: string, revision: string, stale: boolean) => ({ seq, kind: "edit", chat, message_id: "E1", text, at: minute(m), revision, ...(stale ? { stale: true } : {}) });
    v.push(edit(0, 20, "newer", "1200:aaaaaaaa", false));
    v.push(edit(0, 10, "older", "600:bbbbbbbb", true));
    await w.advance(MIN);
    await w.settle();
    const edits = (await announcedIds(w)).filter((b) => b.id === "5599@s.whatsapp.net:E1");
    expect(edits.map((b) => [b.text, b.revision])).toEqual([["newer", "1200:aaaaaaaa"]]);
  }), 120_000);
