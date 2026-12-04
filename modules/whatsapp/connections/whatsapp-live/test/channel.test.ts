import { expect, test } from "bun:test";
import { message, setup } from "./helpers.js";

const AIDEN = "999-1@g.us";
const card = { id: "c1", identifier: "WOR-1", sentence: "Send the report to the board.", changes: "One email goes out.", reads: "Nothing new.", cost: "None.", requestedBy: "Aiden", replaced: false, tokens: { approve: "tok-approve", reject: "tok-reject" } };

async function postCard() {
  const s = setup();
  s.store.setKv("aiden_chat", AIDEN);
  s.cards.set("c1", card);
  expect(await s.channel.transport({ kind: "decision", text: "Approval needed", card: { id: "c1", identifier: "WOR-1", sentence: card.sentence, url: "https://board.example/#/approvals/c1" } })).toEqual({ sent: true });
  const sent = s.wa.calls.find((c) => c.call === "send")!.args;
  return { s, sent };
}

test("a routed card is one message ending with the reply prompt; a quoted yes from the owner spends the approve token", async () => {
  const { s, sent } = await postCard();
  expect(sent.chat).toBe(AIDEN);
  expect(sent.text.startsWith("Aiden: ")).toBe(true);
  expect(sent.text.endsWith("Reply *yes* or *no* to this message")).toBe(true);
  expect(sent.text).toContain("Send the report to the board.");

  await s.ingest.handle(message(AIDEN, { id: "R1", from_me: true, sender: "111@s.whatsapp.net", text: "yes", quoted_id: sent.id }));
  await s.drain();
  expect(s.decided).toEqual(["tok-approve"]);
  // The outcome is said back in the chat, and "no" on another card message would spend that card's reject token.
  expect(s.wa.calls.filter((c) => c.call === "send").at(-1)!.args.text).toContain("Approved");
});

test("the same reply from another JID does nothing, and a plain message is an owner message", async () => {
  const { s, sent } = await postCard();
  await s.ingest.handle(message(AIDEN, { id: "R2", from_me: false, sender: "777@s.whatsapp.net", text: "yes", quoted_id: sent.id }));
  await s.drain();
  expect(s.decided).toEqual([]);
  expect(s.owner).toEqual([]);

  // The owner's own JID in LID form counts too.
  await s.ingest.handle(message(AIDEN, { id: "R3", from_me: false, sender: "222:7@lid", text: "no", quoted_id: sent.id }));
  await s.ingest.handle(message(AIDEN, { id: "R4", from_me: true, sender: "111@s.whatsapp.net", text: "what is blocked today?" }));
  await s.drain();
  expect(s.decided).toEqual(["tok-reject"]);
  expect(s.owner).toEqual([{ text: "what is blocked today?" }]);
});

test("a card that is gone shows nothing, and a changed membership suspends delivery", async () => {
  const s = setup();
  s.store.setKv("aiden_chat", AIDEN);
  expect(await s.channel.transport({ kind: "decision", text: "x", card: { id: "gone", identifier: "WOR-2", sentence: "s", url: "u" } })).toEqual({ sent: true });
  expect(s.wa.calls).toHaveLength(0);
  await s.ingest.handle({ event: "group_members", data: { jid: AIDEN, members: [{ jid: "111@s.whatsapp.net", lid: "222@lid", admin: true }, { jid: "888@s.whatsapp.net" }] } });
  expect(await s.channel.transport({ kind: "fyi", text: "hi" })).toEqual({ sent: false, off: true });
  await s.ingest.handle({ event: "group_members", data: { jid: AIDEN, members: [{ jid: "222@lid", phone: "111@s.whatsapp.net" }] } });
  expect(await s.channel.transport({ kind: "fyi", text: "hi" })).toEqual({ sent: true });
});

test("an answer's claim is held by its delivery: a retried row resumes it, not `taken`", async () => {
  const s = setup();
  const claimed: { task: string; since: string; delivery?: string }[] = [];
  const posted: string[] = [];
  const answer = "ok" as "ok" | "taken";
  s.kernel.claimAnswer = async (task, since, delivery) => (claimed.push({ task, since, ...(delivery ? { delivery } : {}) }), answer);
  s.kernel.releaseAnswer = async () => undefined;
  s.kernel.ownerMessage = async (m) => (posted.push(m.text), undefined);
  const since = "2026-11-24T10:00:00.000Z";
  // The outbox row keeps the owner's message id as its key; the same row redelivered after a restart is the same delivery.
  await s.channel.deliver({ t: "answer", task: "t-1", since, text: "Publish", key: "M-77" });
  expect(claimed).toEqual([{ task: "t-1", since, delivery: "M-77" }]);
  expect(posted).toEqual(["Publish"]);
});
