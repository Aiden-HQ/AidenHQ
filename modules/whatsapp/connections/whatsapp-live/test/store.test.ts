// whatsapp-live's sqlite on the SDK (node:sqlite): a file written by the release before (its native driver) opens in place, and the
// owner drain keeps a decision the kernel couldn't take yet (503) and decides it exactly once on the retry.
import { expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "../src/kernel.js";
import { sender } from "../src/send.js";
import { openStore, type Store } from "../src/store.js";
import { log, message, ME, setup, tmpDir } from "./helpers.js";

// Written by the release before this one: the owner, the Aiden chat and a card posted in it (P9), an alias, a message K1 whose
// kernel event is queued, a warehouse row, an owner message and a decision queued for the kernel, a send a restart cut off
// (k-sending), a finished one (k-done) and their send_log rows (the last 5 s before NOW_MS).
const FIXTURE = fileURLToPath(new URL("fixtures/whatsapp-live-before-sdk.db", import.meta.url));
const AIDEN = "999-1@g.us";
const CHAT = "5551@s.whatsapp.net";
const open = () => {
  const path = join(tmpDir(), "whatsapp-live.sqlite");
  copyFileSync(FIXTURE, path);
  return openStore(path);
};
const rows = (store: Store, target: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE target = ? AND dead = 0`).get(target) as { n: number }).n;
const sends = (s: ReturnType<typeof setup>) => s.wa.calls.filter((c) => c.call === "send").map((c) => c.args.text as string);

test("an earlier release's file opens in place: its queues go out once, its card takes a reply, its sends replay", async () => {
  const s = setup({ store: open() });
  expect(s.store.getKv("aiden_chat")).toBe(AIDEN);
  expect(s.names.canon("333@lid")).toBe(CHAT);

  await s.drain();
  await s.drain();
  expect(s.events.map((e) => e.id)).toEqual([`${CHAT}:K1`]);
  expect(s.owner).toEqual([{ text: "queued owner message" }]);
  expect(s.decided).toEqual(["tok-old"]);
  expect(sends(s)).toEqual(["Aiden: Approved: Do the thing. It runs now; the result shows on the board."]);
  expect([rows(s.store, "kernel"), rows(s.store, "owner"), rows(s.store, "warehouse")]).toEqual([0, 0, 1]);

  // The owner's quoted yes to the card posted before the upgrade spends its approve token.
  await s.ingest.handle(message(AIDEN, { id: "R9", from_me: true, sender: ME.jid, text: "yes", quoted_id: "P9" }));
  await s.drain();
  expect(s.decided).toEqual(["tok-old", "tok-a9"]);

  // The send guard reads the old rows: a cut-off send is an unknown outcome, a finished one replays, the chat's gap still holds.
  const ex = sender({ wa: () => s.wa.client, store: s.store, aliases: s.names, excluded: s.settings.exclude, now: () => s.clock.t });
  const rec = (id: string) => ({ id, kind: "whatsapp.send", digest: "d", idempotency_key: "i", args: { action: "send", chat_id: CHAT, text: "hi", agent: "Aiden" } });
  expect(await ex.execute(rec("k-sending"))).toEqual({ ok: false, text: "Outcome unknown: AidenHQ restarted while sending. Check the chat in WhatsApp before asking again." });
  expect(await ex.execute(rec("k-done"))).toEqual({ ok: true, text: "Sent to Alice (message M1)." });
  expect((await ex.execute(rec("k-new"))).text).toContain("one action per chat every 10 s");
  expect(sends(s)).toHaveLength(2);
});

test("a decision the kernel answers 503 stays queued, and the retry decides it exactly once", async () => {
  const card = { id: "c1", identifier: "WOR-1", sentence: "Send the report.", changes: "One email.", reads: "Nothing.", cost: "None.", requestedBy: "Aiden", replaced: false, tokens: { approve: "tok-approve", reject: "tok-reject" } };
  const decided: string[] = [];
  let decideCalls = 0;
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/channel/cards" && u.searchParams.get("card") === "c1") return Response.json({ cards: [card] });
    if (u.pathname === "/v1/channel/decide") {
      if (++decideCalls === 1) return Response.json({}, { status: 503 });
      decided.push(JSON.parse(String(init?.body)).token);
      return Response.json({ id: "c1", identifier: "WOR-1", sentence: "Send the report.", state: "approved" });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const s = setup({ kernel: createKernel({ url: "http://kernel.test", token: "t", log, fetcher }) });
  s.store.setKv("aiden_chat", AIDEN);
  expect(await s.channel.transport({ kind: "decision", text: "Approval needed", card: { id: "c1", identifier: "WOR-1", sentence: card.sentence, url: "https://board.example/#/approvals/c1" } })).toEqual({ sent: true });
  const posted = s.wa.calls.find((c) => c.call === "send")!.args;
  await s.ingest.handle(message(AIDEN, { id: "Y1", from_me: true, sender: ME.jid, text: "yes", quoted_id: posted.id }));

  await expect(s.drain()).rejects.toThrow("503");
  expect(rows(s.store, "owner")).toBe(1);
  expect(sends(s)).toHaveLength(1);

  await s.drain();
  await s.drain();
  expect(decided).toEqual(["tok-approve"]);
  expect(decideCalls).toBe(2);
  expect(rows(s.store, "owner")).toBe(0);
  expect(sends(s).slice(1)).toEqual(["Aiden: Approved: Send the report. It runs now; the result shows on the board."]);
});
