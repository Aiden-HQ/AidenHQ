// Cards decided with the kernel's single-use tokens: kept here, never in Telegram; a card routed here is shown once with its
// buttons, a button maps to its card, a typed reply to the one card waiting on its task.
import { describe, expect, it } from "bun:test";
import { approvalPress, decideByReply, decideCard, parseReply, showCard } from "../src/approvals.js";
import type { Card } from "../src/kernel.js";
import { openStore } from "../src/store.js";

const card = (id: string, identifier: string, extra: Partial<Card> = {}): Card => ({ id, identifier, kind: "push", tier: 2, digest: `d-${id}`, sentence: `Push ${identifier}.`, changes: "c", reads: "r", cost: "none", requestedBy: "Eng", replaced: false, ...extra });

/** The kernel's channel routes: the list carries no tokens; a card by its id comes with fresh ones each time. */
function fakeKernel(pending: Card[]) {
  const decided: { token: string; sender: string; reply?: true }[] = [];
  let n = 0;
  return {
    decided,
    cards: async () => ({ cards: pending, finished: [], ended: [] }),
    card: async (id: string) => {
      const c = pending.find((x) => x.id === id);
      return c ? { ...c, tokens: { approve: `ta-${id}-${++n}`, reject: `tr-${id}-${n}` } } : null;
    },
    decide: async (b: { token: string; sender: string; reply?: true }) => (decided.push(b), { ok: true as const, id: "x", identifier: "WOR-1", sentence: "Push.", state: b.token.startsWith("tr") ? "rejected" : "approved" }),
  };
}
const sender = () => {
  const sent: { text: string; markup: any }[] = [];
  return { sent, send: async (text: string, markup: unknown) => (sent.push({ text, markup }), sent.length) };
};
const press = (cb: string) => ({ callback_query: { data: cb, message: { chat: { id: 42 }, message_id: 9 } } });

describe("cards", () => {
  it("shows a routed card once with buttons; a press decides with the stored token, which never appears in Telegram", async () => {
    const store = openStore(":memory:");
    const k = fakeKernel([card("A00000001", "WOR-1")]);
    const { sent, send } = sender();
    expect(await showCard(k, store, "A00000001", send)).toBe(true);
    expect(await showCard(k, store, "A00000001", send)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain("ta-A00000001");
    const approve = sent[0]!.markup.inline_keyboard[0][0].callback_data;
    const p = approvalPress(press(approve), "42", store)!;
    expect(p).toMatchObject({ ids: ["A00000001"], decision: "approve" });
    expect(approvalPress(press(approve), "42", store)).toBeNull(); // one-shot
    expect(await decideCard(k, store, "A00000001", "approve", "owner")).toMatchObject({ ok: true, state: "approved" });
    expect(k.decided).toEqual([{ token: "ta-A00000001-1", sender: "owner" }]);
    expect(await decideCard(k, store, "A00000001", "reject", "owner")).toMatchObject({ ok: false }); // its tokens are gone
    // A card that no longer waits: answered as shown, nothing sent.
    expect(await showCard(k, store, "A00000009", send)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("an exact typed reply decides the one card shown here for that task, with tokens fetched now; a replaced request needs its tap", async () => {
    expect(parseReply("Apply wor-5.")).toEqual({ decision: "approve", task: "WOR-5" });
    const store = openStore(":memory:");
    const k = fakeKernel([card("A00000005", "WOR-5"), card("A00000006", "WOR-6", { replaced: true }), card("A00000007", "WOR-7")]);
    for (const id of ["A00000005", "A00000006"]) await showCard(k, store, id, sender().send);
    expect(await decideByReply(k, store, "WOR-5", "approve", "owner")).toMatchObject({ ok: true });
    expect(k.decided).toEqual([{ token: "ta-A00000005-3", sender: "owner", reply: true }]);
    expect(await decideByReply(k, store, "WOR-6", "approve", "owner")).toMatchObject({ ok: false, reason: expect.stringContaining("changed") });
    // Routed to another channel: never decided from here.
    expect(await decideByReply(k, store, "WOR-7", "approve", "owner")).toMatchObject({ ok: false, reason: expect.stringContaining("wasn't sent to this chat") });
    expect(await decideByReply(k, store, "WOR-9", "approve", "owner")).toMatchObject({ ok: false });
  });
});
