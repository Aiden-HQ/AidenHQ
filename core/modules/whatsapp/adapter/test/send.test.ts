import { expect, test } from "bun:test";
import { sendPacer } from "@aidenhq/core-sdk/adapter";
import { sender } from "../src/send.js";
import { WaError } from "../src/wa.js";
import { message, ME, scriptedWa, setup, tmp } from "./helpers.js";

const CHAT = "5551@s.whatsapp.net";
const GROUP = "120363-1@g.us";

function world(o: { exclude?: string[]; answers?: Parameters<typeof scriptedWa>[0] } = {}) {
  const s = setup(o);
  let n = 0;
  const send = sender({ onSent: s.handle.sent, onEdited: s.handle.edited, onRevoked: s.handle.revoke, wa: () => s.wa.client, store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME, id: () => `ID${++n}` });
  return { ...s, send };
}

test("wa's typed refusal is failed; any other error, a timeout or a dropped child leaves the outcome unknown", async () => {
  const refused = world({ answers: { send: () => { throw new WaError("bad_jid", "no"); } } });
  expect(await refused.send.dispatch("send", { chat_id: CHAT, text: "x" })).toEqual({ outcome: "failed", error: "WhatsApp refused: no" });
  // A library error after the message may have been transmitted (a connection dropped before the ack) is not a refusal.
  const generic = world({ answers: { send: () => { throw new WaError("error", "write: broken pipe"); } } });
  expect((await generic.send.dispatch("send", { chat_id: CHAT, text: "x" })).outcome).toBe("unknown");
  const slow = world({ answers: { send: () => { throw new WaError("timeout", "slow"); } } });
  expect((await slow.send.dispatch("send", { chat_id: CHAT, text: "x" })).outcome).toBe("unknown");
  const gone = world({ answers: { send: () => { throw new WaError("closed", "gone"); } } });
  expect((await gone.send.dispatch("send", { chat_id: CHAT, text: "x" })).outcome).toBe("unknown");
  const odd = world({ answers: { send: () => { throw new Error("socket"); } } });
  expect((await odd.send.dispatch("send", { chat_id: CHAT, text: "x" })).outcome).toBe("unknown");
});

test("edit and delete act only on the owner's own stored messages", async () => {
  const w = world();
  w.handle(message(CHAT, { id: "THEIRS", sender: CHAT }));
  w.handle(message(CHAT, { id: "MINE", from_me: true, sender: ME.jid }));
  expect((await w.send.dispatch("edit", { chat_id: CHAT, message_id: "THEIRS", text: "x" })).outcome).toBe("failed");
  expect((await w.send.dispatch("delete", { chat_id: CHAT, message_id: "THEIRS" })).outcome).toBe("failed");
  expect((await w.send.dispatch("delete", { chat_id: CHAT, message_id: "NEVER" })).outcome).toBe("failed");
  expect(w.wa.calls.filter((c) => c.call === "edit" || c.call === "revoke")).toEqual([]);
  expect((await w.send.dispatch("edit", { chat_id: CHAT, message_id: "MINE", text: "*new*" })).outcome).toBe("delivered");
  expect((await w.send.dispatch("delete", { chat_id: CHAT, message_id: "MINE" })).outcome).toBe("delivered");
  expect(w.wa.calls.filter((c) => c.call === "edit" || c.call === "revoke")).toMatchObject([{ call: "edit", args: { chat: CHAT, target: "MINE", text: "*new*" } }, { call: "revoke", args: { chat: CHAT, target: "MINE" } }]);
});

test("a notice goes to the Aiden chat, a group created once that holds only the owner", async () => {
  const members = [{ jid: ME.jid, lid: ME.lid }];
  const w = world({ answers: { group_create: () => ({ jid: "999-1@g.us" }), group_info: () => ({ members }) } });
  expect(await w.send.dispatch("notice", { text: "Approval needed" })).toEqual({ outcome: "delivered", result: { message_id: "ID1" } });
  // A kernel notice carries its options: they follow the words as a numbered list.
  await w.send.dispatch("notice", { text: "Which one?", questions: ["Staging", "Production"] });
  expect(w.wa.calls.filter((c) => c.call === "send").at(-1)?.args.text).toBe("Aiden: Which one?\n1. Staging\n2. Production");
  // An approval's request goes out exactly as written: a `**literal**` in a value is not turned into bold.
  await w.send.dispatch("notice", { text: "Send **literal**", decision: { write: "w" } });
  expect(w.wa.calls.filter((c) => c.call === "send").at(-1)?.args.text).toBe("Aiden: Send **literal**");
  // Its echo, a message of the owner's own account, is told from the owner's words by this record.
  expect(w.store.getKv("notice:ID1")).toBe("1");
  await w.send.dispatch("notice", { text: "again" });
  expect(w.wa.calls.filter((c) => c.call === "group_create")).toHaveLength(1);
  expect(w.wa.calls.filter((c) => c.call === "send").map((c) => c.args.text)).toEqual(["Aiden: Approval needed", "Aiden: Which one?\n1. Staging\n2. Production", "Aiden: Send **literal**", "Aiden: again"]);
  // Someone else joins: nothing private goes there.
  members.push({ jid: "5551@s.whatsapp.net", lid: "" });
  w.wa.calls.length = 0;
  expect((await w.send.dispatch("notice", { text: "secret" })).outcome).toBe("failed");
  expect(w.wa.calls.some((c) => c.call === "send")).toBe(false);
});

test("an account's actions keep their pace: 30 an hour and one per chat per 10 s; the Aiden chat notice is paced too", async () => {
  let t = 1_800_000_000_000;
  const w = world();
  const pacer = sendPacer(tmp("pacing.sqlite"), { capPerHour: 30, gapMs: 10_000, now: () => t });
  const s = sender({ wa: () => w.wa.client, store: w.store, aliases: w.names, excluded: w.excluded, me: () => ME, pacer });
  expect((await s.dispatch("send", { chat_id: CHAT, text: "one" })).outcome).toBe("delivered");
  expect(await s.dispatch("send", { chat_id: CHAT, text: "two" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("one action per chat every 10 s") });
  expect(w.wa.calls.filter((c) => c.call === "send")).toHaveLength(1); // the refused one never reached wa
  // The Aiden chat notice is an action on the account too.
  const members = [{ jid: ME.jid }];
  const notice = world({ answers: { group_create: () => ({ jid: "999-1@g.us" }), group_info: () => ({ members }) } });
  const paced = sender({ wa: () => notice.wa.client, store: notice.store, aliases: notice.names, excluded: notice.excluded, me: () => ME, pacer: sendPacer(tmp("p2.sqlite"), { capPerHour: 30, gapMs: 10_000, now: () => t }) });
  expect((await paced.dispatch("notice", { text: "one" })).outcome).toBe("delivered");
  t += 11_000;
  // Once the group exists, a notice and an ordinary send to it share one chat's pace, and a notice refused for the group's members takes no place.
  expect((await paced.dispatch("notice", { text: "two" })).outcome).toBe("delivered");
  expect(await paced.dispatch("send", { chat_id: "999-1@g.us", text: "x" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("one action per chat") });
  t += 11_000;
  members.push({ jid: "5551@s.whatsapp.net" });
  expect((await paced.dispatch("notice", { text: "three" })).outcome).toBe("failed"); // someone else is in the group: refused, and it took no place
  members.pop();
  expect((await paced.dispatch("notice", { text: "four" })).outcome).toBe("delivered");
  for (let i = 0; i < 29; i++) {
    t += 11_000;
    expect((await s.dispatch("send", { chat_id: `${1000 + i}@s.whatsapp.net`, text: "x" })).outcome, `action ${i}`).toBe("delivered");
  }
  t += 11_000;
  expect(await s.dispatch("send", { chat_id: "9999@s.whatsapp.net", text: "x" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("30 an hour") });
});

test("a sent message is stored and queued together: if the queue write fails, the message is not stored either", async () => {
  const s = setup();
  const send = sender({ onSent: () => { throw new Error("crash"); }, wa: () => s.wa.client, store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME, id: () => "ID9" });
  await send.dispatch("send", { chat_id: CHAT, text: "x" });
  expect(s.store.db.prepare("SELECT COUNT(*) AS n FROM message WHERE id = 'ID9'").get()).toEqual({ n: 0 });
});

test("an outgoing edit and revoke reach the feed and the retained history like the same change made on the phone", async () => {
  const w = world();
  w.handle(message(CHAT, { id: "M1", from_me: true, sender: ME.jid, text: "old" }));
  const queued = () => (w.store.db.prepare("select body from updates order by seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as { kind: string; text?: string });
  const before = queued().length;
  expect((await w.send.dispatch("edit", { chat_id: CHAT, message_id: "M1", text: "new" })).outcome).toBe("delivered");
  expect(queued().slice(before)).toMatchObject([{ kind: "edit", text: "new" }]);
  expect(JSON.parse((w.store.db.prepare("select update_body from message where id = 'M1'").get() as { update_body: string }).update_body).text).toBe("new");
  expect((await w.send.dispatch("delete", { chat_id: CHAT, message_id: "M1" })).outcome).toBe("delivered");
  expect(queued().slice(before + 1)).toMatchObject([{ kind: "revoke" }]);
  expect(w.store.db.prepare("select text, update_body, deleted from message where id = 'M1'").get()).toEqual({ text: null, update_body: null, deleted: 1 });
});
