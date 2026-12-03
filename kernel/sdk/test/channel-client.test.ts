import { test } from "node:test";
import assert from "node:assert/strict";
import { kernelClient } from "../src/kernel-client.ts";
import { channelClient } from "../src/channel-client.ts";
import { cardLines, decidedWords, plain } from "../src/owner-chat.ts";

/** A kernel that answers every call with `status` and `body`. */
const kernelAt = (status: number, body: unknown = {}) => kernelClient("http://k", "t", { fetcher: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch });
const warned: string[] = [];
const client = (status: number, retry: "outbox" | "owner", body?: unknown) => channelClient(kernelAt(status, body), { connection: "c", retry, warn: (m) => warned.push(m) });

test("channel-client: the outbox policy throws a transient answer for its retry; the owner policy answers it in words", async () => {
  await assert.rejects(client(502, "outbox").decide({ token: "x", sender: "owner", reply: true }), /502/);
  assert.deepEqual(await client(502, "owner").decide({ token: "x", sender: "owner" }), { ok: false, reason: "couldn't reach the approval service (the kernel said 502); try again, or decide it on the board" });
  // A refusal for good: the outbox drops the owner message (a retry would block every row behind it); the owner's chat is told.
  assert.equal(await client(404, "outbox").ownerMessage({ sender: "owner", text: "hi" }), undefined);
  assert.ok(warned.includes("the kernel refused an owner message; dropped"));
  await assert.rejects(client(404, "owner").ownerMessage({ sender: "owner", text: "hi" }), /404/);
  await assert.rejects(client(503, "outbox").ownerMessage({ sender: "owner", text: "hi" }), /503/);
  // A release the kernel couldn't take now is retried (the claim never stays held); one refused for good is dropped.
  await assert.rejects(client(503, "outbox").releaseAnswer("T-1", "s"), /503/);
  await client(404, "outbox").releaseAnswer("T-1", "s");
  await assert.rejects(client(500, "owner").releaseAnswer("T-1", "s"), /500/);
  await assert.rejects(client(404, "outbox").claimAnswer("T-1", "s"), (e: Error & { status?: number }) => e.status === 404);
  assert.equal(await client(409, "owner", { error: "taken" }).claimAnswer("T-1", "s"), "taken");
  assert.equal(await client(200, "owner", { cards: [{ id: "other" }] }).card("c1"), null, "a token minted for another card is never used");
});

test("owner-chat: one plain line, a card's facts in order, the decision's words", () => {
  assert.equal(plain("Deploy\nnow: see https://x.example/a *bold*", 100, (s) => s.replace(/[*]/g, "")), "Deploy now: see [link removed] bold");
  assert.equal(plain("🙂".repeat(5), 3), "🙂🙂…");
  const card = { id: "c", identifier: "T-1", sentence: "Send it", changes: "one message", reads: "none", cost: "free", requestedBy: "Aiden", replaced: false, reason: "you own the account", review: "fine" };
  assert.deepEqual(cardLines(card).map((l) => l.key), ["sentence", "from", "why", "changes", "reads", "cost", "review"]);
  assert.equal(decidedWords({ ok: false, reason: "expired" }, "T-1"), "Not decided (T-1): expired.");
  assert.equal(decidedWords({ ok: true, id: "c", identifier: "T-1", sentence: "Send it.", state: "rejected" }, "T-1"), "Rejected: Send it. Nothing will run.");
});
