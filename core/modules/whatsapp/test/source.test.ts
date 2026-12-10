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

test("the link-time history sync is stored as baseline and never posted; a muted group posts only what tags or replies to the owner", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    const events = (await w.events()).map((e) => String(e.source_id));
    expect(events).not.toContain("5551@s.whatsapp.net:D0");
    expect(events).not.toContain("1203-1@g.us:G1");
    expect(events).toContain("1203-1@g.us:G3");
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
  const lid = { jid: "lid9@lid", type: "dm", name: null, muted: false, archived: false, member_count: null };
  const phone = { ...lid, jid: "5559@s.whatsapp.net" };
  const msg = { seq: 1, kind: "message", chat: lid, message_id: "X1", at: T0.toISOString(), sender: lid.jid, sender_name: null, outgoing: false, from_owner: false, text: "synthetic", media_kind: null, reply_to_message_id: null, thread_root_id: null, mentions_me: false, replies_to_me: false, history: false, agent_sent: false };
  const revoke = { seq: 2, kind: "revoke", chat: phone, message_id: "X1", lids: [lid.jid] };
  const ctx = { tools: { call: async (_c: string, tool: string) => ({ kind: "ok", result: tool === "whatsapp_notices" ? { notices: [] } : { updates: [msg, revoke], next: "2" } }) }, host: async () => ({ rows: [] }), notify: async () => undefined } as unknown as HostApi; // as: only the host functions the source calls are scripted
  const p = await whatsapp().fetch({ account: "a", scope: "chats" }, { token: "0" }, "live", {}, ctx);
  expect(p.items.filter((i) => i.tombstone).map((i) => i.row?.chat_jid)).toEqual([phone.jid, lid.jid]);
});

test("a history walk reports its whole range as lost and ends, without reading the queue", async () => {
  const from = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z" };
  const ctx = { tools: { call: async () => { throw new Error("the queue is not read"); } }, host: async () => ({}) } as unknown as HostApi;
  expect(await whatsapp().fetch({ account: "a", scope: "chats" }, from, "history", {}, ctx)).toEqual({ items: [], done: true, lost: [{ from: from.since, to: from.until }] });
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
