import assert from "node:assert/strict";
import { test } from "node:test";
import { factEmitter, kernelClient } from "../src/kernel-client.ts";

const fact = (n: number) => ({ type: "pr.opened", subject: `pr:acme/x#${n}`, version: "1", at: "2026-01-01T00:00:00Z", data: { number: n } });

/** A kernel whose `POST /v1/facts` answers only when the test releases it: it records each batch as it is called. */
function heldKernel() {
  const calls: unknown[][] = [];
  let release: (() => void) | undefined;
  let first: (() => void) | undefined;
  const started = new Promise<void>((ok) => (first = ok));
  const fetcher = (async (_url: string, init: { body?: string }) => {
    calls.push(JSON.parse(String(init.body ?? "{}")).facts);
    // Only the first call is held: the batch after it is answered at once.
    if (calls.length === 1) { first?.(); await new Promise<void>((ok) => (release = ok)); }
    return new Response(JSON.stringify({ recorded: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  return { client: kernelClient("http://kernel", "t", { fetcher }), calls, started, release: () => release?.() };
}

test("a flush waits for the flush already on the wire instead of skipping it, so an exit after it never drops that batch", async () => {
  const k = heldKernel();
  const e = factEmitter(k.client, () => {});
  e.emit(fact(1));
  // The periodic flush starts and is awaiting the kernel; a second fact is queued meanwhile.
  const periodic = e.flush();
  await k.started;
  e.emit(fact(2));
  // Shutdown's flush must not return while the first batch is unanswered.
  let shutdownDone = false;
  const shutdown = e.flush().then(() => { shutdownDone = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(shutdownDone, false, "the shutdown flush is still waiting on the in-flight batch");
  k.release();
  await Promise.all([periodic, shutdown]);
  assert.equal(k.calls[0]?.[0] && (k.calls[0][0] as { subject: string }).subject, "pr:acme/x#1", "the in-flight batch went once, not resent");
  assert.deepEqual(k.calls.map((b) => b.length), [1, 1], "and the fact queued during it follows in its own batch");
});

test("a flush sends what is queued while it waits, and returns when nothing is left", async () => {
  const sent: unknown[][] = [];
  let gate: (() => void) | undefined;
  const fetcher = (async (_url: string, init: { body?: string }) => {
    sent.push(JSON.parse(String(init.body ?? "{}")).facts);
    if (sent.length === 1) await new Promise<void>((ok) => (gate = ok));
    return new Response(JSON.stringify({ recorded: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  const e = factEmitter(kernelClient("http://kernel", "t", { fetcher }), () => {});
  e.emit(fact(1));
  const first = e.flush();
  while (!gate) await new Promise((r) => setTimeout(r, 5));
  e.emit(fact(2));
  const both = e.flush();
  gate!();
  await Promise.all([first, both]);
  assert.deepEqual(sent.map((b) => b.length), [1, 1], "the fact queued during the first send goes in a second batch");
  await e.flush();
  assert.equal(sent.length, 2, "nothing left to send: the last flush makes no call");
});

test("a flush that waits on a failed send stops after it, never retries back-to-back", async () => {
  let calls = 0;
  let fail: (() => void) | undefined;
  const fetcher = (async () => {
    calls++;
    await new Promise<void>((ok) => (fail = ok));
    throw new Error("kernel down");
  }) as unknown as typeof fetch;
  const e = factEmitter(kernelClient("http://kernel", "t", { fetcher }), () => {});
  e.emit(fact(1));
  const first = e.flush();
  while (!fail) await new Promise((r) => setTimeout(r, 5));
  const second = e.flush();
  fail!();
  await Promise.all([first, second]);
  assert.equal(calls, 1, "the waiter never sends again after the send it awaited failed");
});
