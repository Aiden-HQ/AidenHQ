import { describe, expect, it } from "bun:test";
import type * as Td from "../src/tdlib-types.js";
import type { FakeTd } from "./fake-td.js";
import { READ_STATE_METHODS } from "../src/td.js";
import { NOW_MS, chat, ingestOn, msg, newMessage, openStore, outbox, scriptedTd, tmpDb, fakeKernel, fakeWarehouse } from "./helpers.js";

describe("ingest", () => {
  it("agent send fires nothing", async () => {
    const store = openStore(tmpDb());
    const group = chat(-100, "supergroup");
    const { td, methods } = scriptedTd([group], {});
    const ingest = ingestOn(store, td);
    ingest.markAgentSend(-100, 5, "k-1");
    // TDLib's temporary id first, then the final id once the server took it.
    td.emit(newMessage(msg(-100, 5, { outgoing: true, sending: true, text: "on it" })));
    td.emit({ _: "updateMessageSendSucceeded", old_message_id: 5, message: msg(-100, 1048576, { outgoing: true, text: "on it" }) });
    await ingest.idle();
    expect(outbox(store, "kernel")).toEqual([]);
    const messages = outbox(store, "warehouse").filter((i) => i.t === "message");
    expect(messages.map((i) => i.row.message_id)).toEqual(["1048576"]);
    expect(store.db.prepare(`SELECT message_id FROM agent_sent`).all()).toEqual([{ message_id: 1048576 }]);
    expect(store.db.prepare(`SELECT final_message_id FROM agent_pending`).get()).toEqual({ final_message_id: 1048576 });

    // The user's own message from another device is an event, labelled outgoing.
    td.emit(newMessage(msg(-100, 2097152, { outgoing: true, text: "I'll send the deck tomorrow" })));
    await ingest.idle();
    const events = outbox(store, "kernel");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ connection: "telegram_account", resource: "-100", id: "-100:2097152", kind: "message", labels: ["group", "outgoing"], data: { outgoing: true } });
    expect(methods.filter((m) => READ_STATE_METHODS.has(m))).toEqual([]);
    ingest.stop();
  });

  it("an agent send whose success update was lost fires nothing: matched on its text from the sending record", async () => {
    const t0 = NOW_MS - 60_000;
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(-100, "supergroup")], {});
    const ingest = ingestOn(store, td);
    store.db.prepare(`INSERT INTO writes (id, state, chat_id, at, body) VALUES ('k-1', 'sending', -100, ?, 'on it')`).run(t0);
    td.emit(newMessage(msg(-100, 1048576, { outgoing: true, text: "on it" })));
    await ingest.idle();
    expect(outbox(store, "kernel")).toEqual([]);
    td.emit(newMessage(msg(-100, 2097152, { outgoing: true, text: "something else" })));
    await ingest.idle();
    expect(outbox(store, "kernel")).toHaveLength(1);
    ingest.stop();
  });

  it("edits and deletes are events about their message; reactions store without one", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "dm")], {});
    const ingest = ingestOn(store, td);
    td.emit(newMessage(msg(7, 1, { text: "first" })));
    await ingest.idle();
    expect(outbox(store, "kernel")).toHaveLength(1);
    td.emit({ _: "updateMessageContent", chat_id: 7, message_id: 1, new_content: { _: "messageText", text: { _: "formattedText", text: "first, edited", entities: [] } } });
    td.emit({ _: "updateMessageEdited", chat_id: 7, message_id: 1, edit_date: 1_800_000_100 });
    const reacted = { _: "messageInteractionInfo", view_count: 0, forward_count: 0, reactions: { _: "messageReactions", reactions: [{ _: "messageReaction", type: { _: "reactionTypeEmoji", emoji: "👍" }, total_count: 1, is_chosen: false }] } };
    td.emit({ _: "updateMessageInteractionInfo", chat_id: 7, message_id: 1, interaction_info: reacted });
    td.emit({ _: "updateMessageInteractionInfo", chat_id: 7, message_id: 1, interaction_info: { ...reacted, view_count: 3 } }); // a view count: nothing new
    td.emit({ _: "updateDeleteMessages", chat_id: 7, message_ids: [1], is_permanent: true, from_cache: false });
    td.emit({ _: "updateDeleteMessages", chat_id: 7, message_ids: [99], is_permanent: true, from_cache: false }); // never ingested
    td.emit({ _: "updateMessageEdited", chat_id: 7, message_id: 98, edit_date: 1 }); // never ingested
    await ingest.idle();
    // The message, its edit (once per edit occurrence: a repeat of the same text adds none) and its delete, the last two about "7:1".
    const events = outbox(store, "kernel");
    expect(events.map((e) => e.id)).toEqual(["7:1", expect.stringMatching(/^7:1:edit:\d+:[0-9a-f]{12}$/), "7:1:deleted"]);
    expect(events[1]).toMatchObject({ object: "7:1", text: "first, edited", revision: events[1].id.split(":").pop() });
    expect(events[2]).toMatchObject({ object: "7:1", deleted: true });
    const items = outbox(store, "warehouse").filter((i) => i.t !== "chat");
    expect(items.map((i) => i.t)).toEqual(["message", "message", "message", "reaction", "tombstone"]);
    expect(items[1].row).toMatchObject({ message_id: "1", text: "first, edited" });
    expect(items[2].row.edited_at).toBe(new Date(1_800_000_100_000).toISOString());
    expect(items[3].row.reactions).toEqual([{ reaction: "👍", count: 1, mine: false }]);
    expect(items[4].row).toMatchObject({ chat_id: "7", message_id: "1", deleted: true, text: null });
    ingest.stop();
  });

  it("an edit back to an earlier text is a new event: A -> B -> A gets three ids, a retry of one edit still one", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "dm")], {});
    const ingest = ingestOn(store, td);
    const edit = (text: string) => td.emit({ _: "updateMessageContent", chat_id: 7, message_id: 1, new_content: { _: "messageText", text: { _: "formattedText", text, entities: [] } } });
    const dated = (editDate: number) => td.emit({ _: "updateMessageEdited", chat_id: 7, message_id: 1, edit_date: editDate });
    td.emit(newMessage(msg(7, 1, { text: "original" })));
    await ingest.idle();
    // TDLib sends each edit's content first and then its date. The dates here are within one second of each other,
    // as TDLib's are second-resolution: the id must not rely on them to tell the edits apart.
    edit("A"); dated(1_800_000_100);
    edit("B"); dated(1_800_000_100);
    edit("A"); dated(1_800_000_100);
    await ingest.idle();
    const editIds = () => outbox(store, "kernel").filter((e) => e.id.includes(":edit:")).map((e) => e.id);
    const ids = editIds();
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0].split(":")[4]).toBe(ids[2].split(":")[4]); // the same text...
    expect(ids[0]).not.toBe(ids[2]); // ...and a different edit, so a different id

    // A retry of the last edit, with or without its date again, is the same occurrence: the same id, so one kernel event.
    edit("A"); dated(1_800_000_100);
    edit("A");
    await ingest.idle();
    expect(new Set(editIds())).toEqual(new Set(ids));
    const kernel = fakeKernel();
    await ingest.drain({ warehouse: undefined, kernel: kernel as any });
    expect(kernel.ids.filter((id) => id.includes(":edit:"))).toEqual(ids);
    ingest.stop();
  });

  it("an edit after a disconnect never reuses an id from before it", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "dm")], {});
    const ingest = ingestOn(store, td);
    const edit = (t: FakeTd, text: string) => t.emit({ _: "updateMessageContent", chat_id: 7, message_id: 1, new_content: { _: "messageText", text: { _: "formattedText", text, entities: [] } } });
    td.emit(newMessage(msg(7, 1, { text: "original" })));
    await ingest.idle();
    edit(td, "A");
    edit(td, "B");
    await ingest.idle();
    const editIds = () => outbox(store, "kernel").filter((e) => e.id.includes(":edit:")).map((e) => e.id);
    const before = editIds();
    expect(before).toHaveLength(2);
    expect(new Set(before).size).toBe(2);
    ingest.stop();

    // A disconnect clears every per-account table (auth.ts) before the next sign-in; the occurrence counter must outlive it.
    for (const t of ["checkpoint", "backfill", "ingested", "message_edits", "msg_root", "agent_pending", "agent_sent", "outbox", "writes", "send_log", "summoned_chats"]) store.db.exec(`DELETE FROM ${t}`);
    const td2 = scriptedTd([chat(7, "dm")], {}).td;
    const again = ingestOn(store, td2);
    td2.emit(newMessage(msg(7, 1, { text: "B" }))); // the start reconcile reads the message back
    await again.idle();
    edit(td2, "A"); // the same text as the first edit, a different occurrence
    await again.idle();
    // The disconnect cleared the outbox with the rest, so only the post-reconnect edit is queued now; the two before it had
    // already reached the kernel, whose log is where an id must not repeat.
    const after = editIds();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]); // the same text as the first edit...
    expect(after[0].split(":")[4]).toBe(before[0].split(":")[4]); // ...and a later edit, so a new id
    expect(new Set([...before, ...after]).size).toBe(3);

    // A retry of the post-reconnect edit still reuses its id: one occurrence, one event.
    edit(td2, "A");
    await again.idle();
    expect(new Set(editIds())).toEqual(new Set(after));
    again.stop();
  });

  it("telegram: a warehouse write and its kernel enqueue commit together", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "dm")], {});
    const ingest = ingestOn(store, td);
    td.emit(newMessage(msg(7, 1, { text: "first" })));
    await ingest.idle();
    const queued = () => ({ warehouse: outbox(store, "warehouse").filter((i) => i.t === "tombstone").length, kernel: outbox(store, "kernel").filter((e) => e.deleted).length });
    // The kernel's half of the delete can't be written: the warehouse half rolls back with it.
    store.db.exec(`CREATE TRIGGER no_kernel_delete BEFORE INSERT ON outbox WHEN NEW.target = 'kernel' AND json_extract(NEW.payload, '$.deleted') = 1 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    td.emit({ _: "updateDeleteMessages", chat_id: 7, message_ids: [1], is_permanent: true, from_cache: false });
    await ingest.idle();
    expect(queued()).toEqual({ warehouse: 0, kernel: 0 });
    store.db.exec(`DROP TRIGGER no_kernel_delete`);
    td.emit({ _: "updateDeleteMessages", chat_id: 7, message_ids: [1], is_permanent: true, from_cache: false });
    await ingest.idle();
    expect(queued()).toEqual({ warehouse: 1, kernel: 1 });
    ingest.stop();
  });

  it("an incomplete rich message is fetched in full before it is stored", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "dm")], {});
    const rich = (blocks: unknown[], isFull: boolean) => ({ _: "messageRichMessage", message: { _: "richMessage", is_rtl: false, is_full: isFull, blocks } });
    const preview = rich([{ _: "pageBlockParagraph", text: { _: "richTexts", texts: [{ _: "richTextPlain", text: "Start of a long" }] } }], false);
    const full = rich([{ _: "pageBlockParagraph", text: { _: "richTexts", texts: [{ _: "richTextPlain", text: "Start of a long message" }] } }], true);
    td.on("getFullRichMessage", (full as { message: unknown }).message);
    const ingest = ingestOn(store, td);
    const m = { ...msg(7, 1), content: preview } as unknown as Td.message;
    td.emit(newMessage(m));
    await ingest.idle();
    expect(td.calls.filter((c) => c._ === "getFullRichMessage")).toEqual([{ _: "getFullRichMessage", chat_id: 7, message_id: 1 }]);
    const events = outbox(store, "kernel");
    expect(events[0]).toMatchObject({ text: "Start of a long message" });
    expect(outbox(store, "warehouse").find((i) => i.t === "message")!.row).toMatchObject({ text: "Start of a long message" });
    ingest.stop();
  });

  it("a row the warehouse rejects for good is set aside; the rows behind it still land, and a transient error still retries", async () => {
    const store = openStore(tmpDb());
    const { td } = scriptedTd([chat(7, "supergroup")], {});
    const ingest = ingestOn(store, td);
    const push = store.db.prepare(`INSERT INTO outbox (target, payload, created_at) VALUES ('warehouse', ?, 1)`);
    for (const id of ["bad", "good"]) push.run(JSON.stringify({ t: "chat", row: { chat_id: id } }));
    const wh = fakeWarehouse();
    let calls = 0;
    (wh.store as any).upsert = async (_t: unknown, row: any) => {
      calls++;
      if (row.chat_id === "bad") throw Object.assign(new Error("invalid byte sequence"), { code: "22021" });
      wh.writes.push({ table: "chat", row, baseline: false });
    };
    await ingest.drain({ warehouse: wh.store, kernel: fakeKernel() as any });
    expect(wh.writes.map((w) => w.row.chat_id)).toEqual(["good"]);
    expect(store.db.prepare(`SELECT dead FROM outbox WHERE target = 'warehouse'`).all()).toEqual([{ dead: 1 }]);
    store.db.prepare(`INSERT INTO outbox (target, payload, created_at) VALUES ('warehouse', ?, 1)`).run(JSON.stringify({ t: "chat", row: { chat_id: "t" } }));
    (wh.store as any).upsert = async () => { throw new Error("connection reset"); };
    await expect(ingest.drain({ warehouse: wh.store, kernel: fakeKernel() as any })).rejects.toThrow("connection reset");
    expect(calls).toBe(2);
    ingest.stop();
  });
});

it("an outbox from before the dead flag is migrated, queued rows kept", async () => {
  const path = tmpDb();
  const Database = (await import("better-sqlite3")).default;
  const old = new Database(path);
  old.exec(`CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL); INSERT INTO outbox (target, payload, created_at) VALUES ('kernel', '{}', 1);`);
  old.close();
  const store = openStore(path);
  expect(store.db.prepare(`SELECT dead FROM outbox`).all()).toEqual([{ dead: 0 }]);
});
