// The link's session leaves gap markers; the history reader serves a range from what was retained, in its original routing, and is done only
// once the session's offline sync is; a deleted message replays as a revoke, never as lost; rows from before the original update was kept are lost.
import { adapterGuard, effectLedger } from "@aidenhq/core-sdk/adapter";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createAuth } from "../src/auth.js";
import { historyPage, type HistoryPage } from "../src/history.js";
import { sender } from "../src/send.js";
import { buildServer } from "../src/server.js";
import { openStore } from "../src/store.js";
import { connect, log, ME, message, NOW_S, setup, tmp } from "./helpers.js";
const tmpPath = () => tmp("c.sqlite");

const CHAT = "5551@s.whatsapp.net";
const GROUP = "1203-1@g.us";
const updates = (s: ReturnType<typeof setup>) => s.feed.page(0, 100).updates as Record<string, any>[]; // as: the queue holds what events pushed
const range = (page?: string) => ({ since: new Date((NOW_S - 3600) * 1000).toISOString(), until: new Date(NOW_S * 1000).toISOString(), ...(page === undefined ? {} : { page }) });
const read = (s: ReturnType<typeof setup>, page?: string): HistoryPage => historyPage({ store: s.store, revoked: s.handle.revoked, synced: s.handle.synced, args: range(page) });
const NOT_CONNECTED = "WhatsApp isn't connected: link it from its setup page";

/** The adapter's MCP server as main.ts wires it: auth over the scripted client, events over the store, and the history reader. */
async function historyServer(o: { store?: ReturnType<typeof openStore>; hasSession?: boolean } = {}) {
  const s = setup({ ...(o.store ? { store: o.store } : {}), answers: { me: () => ME } });
  const auth = createAuth({ open: () => s.wa.client, hasSession: () => o.hasSession ?? true, dispatch: async (e) => void s.handle(e), store: s.store, dataDir: mkdtempSync(join(tmpdir(), "wa-data-")), log, exit: () => undefined });
  const keys = generateKeyPairSync("ed25519");
  const guard = adapterGuard({ workspace: "w", connection: "whatsapp_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")), account: () => (auth.status().state === "ok" && auth.me() ? `whatsapp:${ME.phone}` : undefined) });
  const send = sender({ wa: () => auth.wa(), store: s.store, aliases: s.names, excluded: s.excluded, me: () => auth.me() });
  const client = await connect(buildServer({ auth, guard, send, store: s.store, aliases: s.names, excluded: s.excluded, feed: s.feed, history: (args) => historyPage({ store: s.store, revoked: s.handle.revoked, synced: s.handle.synced, args }) }));
  const call = async (args: Record<string, unknown> = range()) => {
    const r = (await client.callTool({ name: "whatsapp_history", arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0]!.text };
  };
  return { ...s, auth, call };
}

test("a carried session reconnecting yields history until its offline sync, then serves the retained range; idle and halted still refuse", async () => {
  const path = tmpPath();
  const before = setup({ store: openStore(path) });
  before.handle({ event: "offline_sync", data: { done: true } });
  before.handle(message(CHAT, { id: "A1" }));
  before.store.db.close();

  const w = await historyServer({ store: openStore(path) });
  await w.auth.resume();
  expect(w.auth.deviceState()).toEqual({ state: "reconnecting" });
  const waiting = await w.call();
  expect(waiting.error).toBe(false);
  const yielded = JSON.parse(waiting.text) as HistoryPage;
  expect(yielded.updates).toEqual([]);
  expect(yielded.yield_ms).toBeGreaterThan(0);
  expect(yielded.next_page).toBeDefined();

  await w.wa.emit({ event: "connected", data: {} });
  await w.wa.emit({ event: "offline_sync", data: { done: true } });
  const served = await w.call(range(yielded.next_page));
  expect(served.error).toBe(false);
  const done = JSON.parse(served.text) as HistoryPage;
  expect(done.updates.filter((u) => u.kind === "message").map((u) => (u as { message_id: string }).message_id)).toContain("A1");
  expect(done.yield_ms).toBeUndefined();

  await w.wa.emit({ event: "banned" });
  expect(w.auth.status().state).toBe("expired");
  const halted = await w.call();
  expect(halted.error).toBe(true);
  expect(halted.text).toContain(NOT_CONNECTED);

  const none = await historyServer({ hasSession: false });
  await none.auth.resume();
  expect(none.auth.deviceState()).toEqual({ state: "idle" });
  const unlinked = await none.call();
  expect(unlinked.error).toBe(true);
  expect(unlinked.text).toContain(NOT_CONNECTED);
});

test("a session start and a dropped link each leave a gap marker, the second naming when the link was last alive", () => {
  const s = setup();
  s.handle({ event: "connected" });
  s.handle(message(CHAT, { id: "A1" }));
  s.store.setKv("alive_at", String((NOW_S - 900) * 1000));
  s.handle({ event: "disconnected", data: { reason: "closed" } });
  const gaps = updates(s).filter((u) => u.kind === "gap");
  expect(gaps).toHaveLength(2);
  expect(gaps[1]).toMatchObject({ from: new Date((NOW_S - 900) * 1000).toISOString() });
});

test("nothing is read until the session's offline sync is done; then the range is served from the retained updates, original routing intact", () => {
  const s = setup();
  s.handle({ event: "connected" });
  s.handle(message(CHAT, { id: "A1", text: "first" }));
  s.handle(message(GROUP, { id: "G1", sender: "5552@s.whatsapp.net", text: "tagged" }));
  const waiting = read(s);
  expect(waiting.updates).toEqual([]);
  expect(waiting.next_page).toBeDefined();
  expect(waiting.yield_ms).toBeGreaterThan(0);
  s.handle({ event: "offline_sync", data: { count: 0, done: true } });
  const done = read(s, waiting.next_page);
  expect(done.updates.filter((u) => u.kind === "message").map((u) => (u as { message_id: string }).message_id)).toEqual(["G1", "A1"]);
  expect(done.next_page).toBeUndefined();
});

test("a scan that began before a later sync starts over, so what that sync delivered behind its position is read", () => {
  const s = setup();
  s.handle({ event: "offline_sync", data: { done: true } });
  for (let i = 0; i < 250; i++) s.handle(message(CHAT, { id: `M${String(i).padStart(3, "0")}`, ts: NOW_S - 1000 + i }));
  const first = read(s);
  expect(first.next_page).toBeDefined();
  // The link drops and returns; its sync redelivers a message older than the scan's position.
  s.handle({ event: "disconnected" });
  s.handle({ event: "connected" });
  s.handle(message(CHAT, { id: "LATE", ts: NOW_S - 990 }));
  s.handle({ event: "offline_sync", data: { done: true } });
  const ids: string[] = [];
  let page = first.next_page;
  for (let n = 0; n < 10 && page; n++) {
    const r = read(s, page);
    ids.push(...r.updates.map((u) => (u as { message_id: string }).message_id));
    page = r.next_page;
  }
  expect(ids).toContain("LATE");
});

test("a new session is not synced until its own offline sync is, however many sessions came before", () => {
  const s = setup();
  s.handle({ event: "connected" });
  s.handle({ event: "offline_sync", data: { count: 0, done: true } });
  expect(s.handle.synced()).toBeDefined();
  s.handle({ event: "disconnected" });
  s.handle({ event: "connected" });
  expect(s.handle.synced()).toBeUndefined();
});

test("a deleted message replays as a revoke, not as lost; a row stored before the original update was kept is lost for its own span", () => {
  const s = setup();
  s.handle({ event: "offline_sync", data: { done: true } });
  s.handle(message(CHAT, { id: "A1" }));
  s.handle(message(CHAT, { id: "A2", ts: NOW_S - 120 }));
  s.handle({ event: "message", data: { chat: CHAT, id: "R1", sender: CHAT, from_me: false, ts: NOW_S - 30, is_revoke: true, revoke_target: "A1" } });
  s.store.db.prepare("UPDATE message SET update_body = NULL WHERE id = 'A2'").run(); // as an install before the body was kept holds it
  const r = read(s);
  expect(r.updates.map((u) => u.kind)).toEqual(["revoke"]);
  expect(r.lost).toEqual([{ from: new Date((NOW_S - 120) * 1000).toISOString(), to: new Date((NOW_S - 120) * 1000).toISOString(), why: expect.stringContaining("original update") }]);
  expect(r.next_page).toBeUndefined();
});

test("a long range pages by time, chat and id, and a page boundary inside one second drops nothing", () => {
  const s = setup();
  s.handle({ event: "offline_sync", data: { done: true } });
  for (let i = 0; i < 450; i++) s.handle(message(CHAT, { id: `M${String(i).padStart(3, "0")}`, ts: NOW_S - 1000 + Math.floor(i / 10) }));
  const seen: string[] = [];
  let page: string | undefined;
  for (let n = 0; n < 10; n++) {
    const r = read(s, page);
    seen.push(...r.updates.map((u) => (u as { message_id: string }).message_id));
    if (!r.next_page) break;
    page = r.next_page;
  }
  expect(new Set(seen).size).toBe(450);
  expect(seen).toHaveLength(450);
});

test("a message names whom it concerns: who it replies to and who it tags, never the owner", () => {
  const s = setup();
  s.handle(message(GROUP, { id: "G1", sender: "5552@s.whatsapp.net" }));
  s.handle({ event: "message", data: { chat: GROUP, id: "G2", sender: "5553@s.whatsapp.net", from_me: false, ts: NOW_S - 30, text: "see this", quoted_id: "G1", mentions: ["5554@s.whatsapp.net", "111@s.whatsapp.net"] } });
  expect(updates(s).find((u) => u.message_id === "G2")).toMatchObject({ reply_to_sender: "5552@s.whatsapp.net", mentions: ["5554@s.whatsapp.net"] });
});

test("an agent send to an unpaired LID is still the agent's when its echo arrives under the phone number", () => {
  const s = setup();
  s.store.sends.begin("abc@lid", "S1");
  s.handle(message("abc@lid", { id: "S1", from_me: true, sender: "abc@lid", sender_alt: "5551@s.whatsapp.net", chat_alt: "5551@s.whatsapp.net", text: "hi -- Aiden" }));
  expect(updates(s).filter((u) => u.kind === "message")).toMatchObject([{ message_id: "S1", agent_sent: true }]);
});

test("a corrupt unread queue entry does not stop the adapter from starting", () => {
  const path = tmpPath();
  const first = setup({ store: openStore(path) });
  first.store.db.prepare("INSERT INTO updates (body) VALUES (?)").run("{corrupt");
  first.store.db.close();
  expect(() => openStore(path)).not.toThrow();
});

test("an edit older than the one a message holds is announced but never written over the newer text; a range starts at its own first second", () => {
  const s = setup();
  s.handle({ event: "offline_sync", data: { done: true } });
  s.handle(message(CHAT, { id: "A1", ts: NOW_S - 600 }));
  const edit = (id: string, ts: number, text: string) => s.handle({ event: "message", data: { chat: CHAT, id, sender: CHAT, from_me: false, ts, is_edit: true, edit_target: "A1", text } });
  edit("E2", NOW_S - 100, "second");
  edit("E1", NOW_S - 200, "first");
  const edits = updates(s).filter((u) => u.kind === "edit");
  expect(edits.map((u) => [u.text, u.stale === true])).toEqual([["second", false], ["first", true]]);
  // A message one second before `since` is outside the range, whatever its chat.
  s.handle(message(GROUP, { id: "B1", ts: NOW_S - 3601 }));
  expect(read(s).updates.map((u) => (u as { message_id?: string }).message_id)).not.toContain("B1");
});
