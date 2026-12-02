// The poll loop's per-update handling: a voice transcript is only forwarded once its echo is confirmed in Telegram (a reply that
// fails keeps the transcript cached for a retry, never delivered unseen); a voice update the kernel permanently refuses drops
// its cached transcript instead of keeping it.
import { afterEach, describe, expect, it } from "bun:test";
import { KernelError } from "@aidenhq/sdk/kernel-client";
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
    const out = answer(method, body);
    return new Response(out instanceof Uint8Array ? new Blob([out as BlobPart]) : JSON.stringify(out));
  }) as unknown as typeof fetch;
  return calls;
}
/** Runs the poll over `updates` until it has handled them and gone quiet, then stops it. */
async function run(o: { updates: unknown[]; deliver?: (m: unknown) => Promise<void>; echo?: () => boolean; ms?: number; answer?: (method: string, body: any) => any }) {
  const store = openStore(":memory:");
  const delivered: unknown[] = [];
  const replies: string[] = [];
  const calls = telegram(o.updates, o.answer ?? ((m) => (m === "sendMessage" ? { ok: true, result: { message_id: 7 } } : { ok: true, result: true })));
  const stop = new AbortController();
  const p = startTelegramPoll(cfg, store, o.deliver ?? (async (m) => void delivered.push(m)), quiet as never, {
    command: async () => null,
    transcribe: async () => "call Sam",
    reply: async (r) => (replies.push(r.text), o.echo ? o.echo() : true) as unknown,
  }, AbortSignal.any([stop.signal, AbortSignal.timeout(o.ms ?? 2_000)])); // the test's own stop, and a fail-safe so a hung retry can't stall the file
  await new Promise((r) => setTimeout(r, 80));
  stop.abort(new Error("done"));
  await p.catch(() => {});
  (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  return { store, delivered, calls, replies };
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

describe("a photo or document in the owner chat", () => {
  const photo = { update_id: 9, message: { message_id: 3, chat: { id: 42 }, caption: "see this", photo: [{ file_id: "small", file_size: 10 }, { file_id: "big", file_size: 3 }, { file_id: "huge", file_size: 900 }] } };
  const served = (method: string, body: any) => (method === "getFile" ? { ok: true, result: { file_path: "photos/a.jpg", file_size: 3 } } : method === "a.jpg" ? new Uint8Array([1, 2, 3]) : { ok: true, result: true });
  it("is downloaded (the largest size) and delivered with its caption and bytes", async () => {
    const { delivered } = await run({ updates: [photo], answer: served });
    expect(delivered).toEqual([{ source: "telegram", text: "see this", key: "t:9", file: { name: "photo-9.jpg", type: "image/jpeg", data: "AQID" } }]);
  });
  it("without a caption is still delivered, as a forward keeps its fence", async () => {
    const doc = { update_id: 10, message: { message_id: 4, chat: { id: 42 }, document: { file_id: "d", file_name: "plan`\n.pdf", mime_type: "application/pdf", file_size: 3 }, forward_origin: { type: "user", sender_user: { first_name: "Bo" }, date: 1 } } };
    const { delivered } = await run({ updates: [doc], answer: served });
    expect(delivered).toMatchObject([{ text: "", forward: { from: "Bo" }, file: { name: "plan .pdf", type: "application/pdf", data: "AQID" } }]);
  });
  it("an image over the agent's 5 MB view limit is told to the owner, not attached unreadably", async () => {
    const big = { update_id: 12, message: { message_id: 6, chat: { id: 42 }, document: { file_id: "d", file_name: "photo.jpg", mime_type: "image/jpeg", file_size: 6 * 1024 * 1024 } } };
    const { delivered, replies } = await run({ updates: [big], answer: served });
    expect(delivered).toEqual([]);
    expect(replies.join()).toMatch(/image is over 5 MB/);
  });
  it("a document that is not an image keeps the task's 10 MB limit", async () => {
    const six = { update_id: 13, message: { message_id: 7, chat: { id: 42 }, document: { file_id: "d", file_name: "notes.pdf", mime_type: "application/pdf", file_size: 6 * 1024 * 1024 } } };
    const bytes = new Uint8Array(6 * 1024 * 1024);
    const { delivered, replies } = await run({ updates: [six], answer: (m) => (m === "getFile" ? { ok: true, result: { file_path: "d/p.pdf", file_size: bytes.length } } : m === "p.pdf" ? bytes : { ok: true, result: true }) });
    expect(replies).toEqual([]);
    expect(delivered).toMatchObject([{ file: { name: "notes.pdf", type: "application/pdf" } }]);
  });
  it("an image format the reader can't show (HEIC) is told to the owner, not delivered unreadable", async () => {
    const heic = { update_id: 14, message: { message_id: 8, chat: { id: 42 }, document: { file_id: "d", file_name: "IMG.HEIC", mime_type: "image/heic", file_size: 3 } } };
    const { delivered, replies } = await run({ updates: [heic], answer: served });
    expect(delivered).toEqual([]);
    expect(replies.join()).toMatch(/JPEG, PNG, GIF and WebP/);
  });
  it("too big for a bot is told to the owner, not dropped silently", async () => {
    const big = { update_id: 11, message: { message_id: 5, chat: { id: 42 }, document: { file_id: "d", file_name: "movie.mp4", file_size: 12 * 1024 * 1024 } } };
    const { delivered, replies } = await run({ updates: [big], answer: served });
    expect(delivered).toEqual([]);
    expect(replies.join()).toMatch(/over 10 MB/);
  });
});
