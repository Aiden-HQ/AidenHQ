// The poll loop's per-update handling: a voice transcript is only forwarded once its echo is confirmed in Telegram (a reply that
// fails keeps the transcript cached for a retry, never delivered unseen); a voice update the kernel permanently refuses drops
// its cached transcript instead of keeping it.
import { afterEach, describe, expect, it } from "bun:test";
import { KernelError } from "../src/aidenhq-sdk/kernel-client.js";
import { startTelegramPoll } from "../src/chat.js";
import { openStore } from "../src/store.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const quiet = { info() {}, warn() {} };
const cfg = { telegramToken: "t", telegramChatId: "42" };
/** Telegram's API: getUpdates hands out `updates` once (then waits), every other call answers `answer`. */
function telegram(updates: unknown[], answer: (method: string, body: any) => any) {
  const calls: { method: string; body: any }[] = [];
  let handed = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split("?")[0]!.split("/").pop()!;

    if (method === "getUpdates") {
      if (handed)
        return new Promise<Response>((_, reject) => {
          if (init?.signal?.aborted) return reject((init.signal as AbortSignal).reason);
          init?.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason));
        });
      handed = true;
      return new Response(JSON.stringify({ ok: true, result: updates }));
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, body });
    return new Response(JSON.stringify(answer(method, body)));
  }) as unknown as typeof fetch;
  return calls;
}
/** Runs the poll over `updates` until it has handled them and gone quiet, then stops it. */
async function run(o: { updates: unknown[]; deliver?: (m: unknown) => Promise<void>; echo?: () => boolean; ms?: number }) {
  const store = openStore(":memory:");
  const delivered: unknown[] = [];
  const calls = telegram(o.updates, (m) => (m === "sendMessage" ? { ok: true, result: { message_id: 7 } } : { ok: true, result: true }));
  const stop = new AbortController();
  const p = startTelegramPoll(cfg, store, o.deliver ?? (async (m) => void delivered.push(m)), quiet as never, {
    command: async () => null,
    transcribe: async () => "call Sam",
    reply: async () => (o.echo ? o.echo() : true) as unknown,
  }, AbortSignal.any([stop.signal, AbortSignal.timeout(o.ms ?? 2_000)])); // the test's own stop, and a fail-safe so a hung retry can't stall the file
  await new Promise((r) => setTimeout(r, 80));
  stop.abort(new Error("done"));
  await p.catch(() => {});
  (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  return { store, delivered, calls };
}
const voice = (id: number) => ({ update_id: id, message: { message_id: 3, chat: { id: 42 }, voice: { file_id: "f1" } } });

describe("a voice note's echo", () => {
  it("forwards the transcript only after its echo is confirmed, and drops the cache once it is delivered", async () => {
    const { store, delivered } = await run({ updates: [voice(1)] });
    expect(delivered).toEqual([{ source: "telegram", text: "call Sam", voice: true, key: "t:1:voice" }]);
    expect(store.getKv("heard:1")).toBe("");
    expect(store.getKv("echoed:1")).toBe("");
  });

  it("does not forward a transcript whose echo failed; it stays cached and the update is retried", async () => {
    // The retry it schedules after a failed update sleeps 10 s: the test stops the poll at its own 1 s fail-safe first.
    const { store, delivered } = await run({ updates: [voice(2)], echo: () => false, ms: 1_000 });
    expect(delivered).toEqual([]); // the transcript the owner never saw is not delivered
    expect(store.getKv("heard:2")).toBe("call Sam"); // kept for the retry
    expect(store.getKv("tg_offset")).toBeUndefined(); // not advanced past
  });
});

describe("a permanent refusal", () => {
  it("drops the cached transcript of an update the kernel refuses for good", async () => {
    const { store } = await run({ updates: [voice(5)], deliver: async () => { throw new KernelError(404, "gone"); } });
    expect(store.getKv("heard:5")).toBe("");
    expect(store.getKv("echoed:5")).toBe("");
    expect(store.getKv("tg_offset")).toBe("6");
  });
});
