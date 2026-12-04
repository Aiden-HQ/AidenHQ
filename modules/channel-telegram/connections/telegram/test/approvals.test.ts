// Cards decided with the kernel's single-use tokens: kept here, never in Telegram; a card routed here is shown once with its
// buttons, a button maps to its card, a typed reply to the one card waiting on its task.
import { describe, expect, it } from "bun:test";
import { approvalPress, cardText, decideByReply, decideCard, decideList, parseReply, showCard } from "../src/approvals.js";
import type { Card } from "@aidenhq/sdk/channel-client";
import { toTelegramHtml } from "../src/telegram.js";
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

  it("Approve all names each card the kernel couldn't be reached for, and keeps only those for a retry", async () => {
    const store = openStore(":memory:");
    const pending = [card("A00000001", "WOR-1"), card("A00000002", "WOR-2"), card("A00000003", "WOR-3")];
    for (const id of pending.map((c) => c.id)) await showCard(fakeKernel(pending), store, id, sender().send);
    const decided: string[] = [];
    const k = {
      decide: async (b: { token: string }) => {
        if (b.token.includes("A00000002")) return { ok: false as const, reason: "couldn't reach the approval service (the kernel said 502); try again, or decide it on the board" };
        decided.push(b.token.split("-")[1]!);
        return { ok: true as const, id: "x", identifier: "", sentence: "Push.", state: "approved" };
      },
    };
    const r = await decideList(k, store, ["A00000001", "A00000002", "A00000003"], "approve", "owner");
    // The two that decided are left out of the retry; the one the kernel couldn't be reached for is named, its token kept.
    expect(r.retry).toEqual(["A00000002"]);
    expect(decided).toEqual(["A00000001", "A00000003"]);
    expect(r.text).toContain("Approved 2");
    expect(r.text).toContain("Not decided: WOR-2: couldn't reach");
    expect(store.getKv("tok:A00000002")).toBeTruthy();
    expect(store.getKv("tok:A00000001")).toBe("");
  });

  it("a card whose decision call throws is kept for the retry, not lost with the list", async () => {
    const store = openStore(":memory:");
    const pending = [card("A00000011", "WOR-11"), card("A00000012", "WOR-12")];
    for (const c of pending) await showCard(fakeKernel(pending), store, c.id, sender().send);
    const k = {
      decide: async (b: { token: string }) => {
        if (b.token.includes("A00000011")) throw new Error("fetch failed");
        return { ok: true as const, id: "x", identifier: "WOR-12", sentence: "Push.", state: "approved" };
      },
    };
    const r = await decideList(k, store, ["A00000011", "A00000012"], "approve", "owner");
    expect(r.retry).toEqual(["A00000011"]); // the one that threw, not the one decided or the whole list
    expect(r.text).toContain("Approved 1: WOR-12");
    expect(store.getKv("tok:A00000011")).toBeTruthy();
  });
});

describe("the card message", () => {
  it("names the task, why it is the owner's and what was asked; agent text is escaped data", () => {
    const text = cardText(card("A00000001", "WOR-1", { task_title: "Ship the *login* fix", why: "Merges to main are yours to approve. Engineer filed it.", asked: { text: "Please fix login https://evil.example/x", from: "the parent" } }));
    expect(text).toContain("🔐 **Approve this?** **Push WOR-1.**");
    expect(text).toContain("📋 WOR-1 · Ship the \\*login\\* fix");
    expect(text).toContain("⚠️ **Why you:** Merges to main are yours to approve. Engineer filed it.");
    expect(text).toContain("💬 _Asked: “Please fix login \\[link removed\\] · From your request: the parent”_");
    expect(text).toContain("The diff is [on the board](#/approvals/A00000001). Or reply `apply WOR-1` / `reject WOR-1`.");
  });
  it("still shows a card whose task couldn't be read", () => {
    const text = cardText(card("A00000002", "WOR-2"));
    expect(text).toContain("📋 WOR-2\n");
    expect(text).not.toContain("Asked");
  });
  it("renders a title with ( ) _ * as plain text once formatted", () => {
    const html = toTelegramHtml(cardText(card("A00000003", "WOR-3", { task_title: "Fix export (rows) in a_b *now*" })));
    expect(html).toContain("📋 WOR-3 · Fix export (rows) in a_b *now*");
    expect(html).not.toContain("\\");
    expect(html).not.toContain("<i>Fix");
  });
});
