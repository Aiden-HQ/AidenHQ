// The box's calls to the kernel's listener, with the box's one credential: the live preview of a run's streamed text (`POST /stream`)
// and its inbox of comments that arrive while it runs (`GET /input`, `POST /input/ack`).
import { z } from "zod";
import { SANDBOX_ENDED } from "../../launcher/protocol.ts";
import type { Inbox } from "./harness.ts";

/** How long streamed text gathers before it goes to the kernel in one post, and the most one post carries. */
const STREAM_MS = 250;
const STREAM_CHARS = 16_000;
/**
 * The kernel's live preview of this run (`POST /stream`): text gathers for a moment and goes in order, one post at a time. A post
 * that fails is dropped: the preview is never the record (the run's final words are).
 */
export function kernelStream(url: string, token: string): { delta(text: string): void; end(): Promise<void> } {
  let held = "";
  let sending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = async () => {
    timer = undefined;
    if (sending || !held) return;
    let done!: () => void;
    sending = new Promise((ok) => (done = ok));
    const text = held.slice(0, STREAM_CHARS);
    held = held.slice(text.length);
    try {
      const res = await fetch(`${url}/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel();
    } catch {
      // ignore: a lost preview post is only a gap in the preview
    } finally {
      sending = undefined;
      done();
      if (held) timer ??= setTimeout(() => void send(), STREAM_MS);
    }
  };
  return {
    delta(text) {
      held += text;
      timer ??= setTimeout(() => void send(), STREAM_MS);
    },
    // What is still held goes now, before the run's result is written (the runner exits right after); a few seconds at most.
    async end() {
      const until = Date.now() + 3_000;
      while ((held || sending) && Date.now() < until) {
        clearTimeout(timer);
        timer = undefined;
        await (sending ?? send());
      }
    },
  };
}

const Comments = z.object({ comments: z.array(z.object({ id: z.string(), text: z.string() })) });
/** The kernel's inbox for this box (`GET /input`, held open; `POST /input/ack`), as the box's one credential reaches it. */
export function kernelInbox(url: string, token: string): Inbox {
  const headers = { authorization: `Bearer ${token}` };
  return {
    async poll(signal) {
      const res = await fetch(`${url}/input?wait=20`, { headers, signal });
      if (!res.ok) {
        const said = await res.text().catch(() => "");
        // This box's session is over: no comment can come; the poll waits out the run's stop instead of asking again.
        if (res.status === 410 && said.includes(SANDBOX_ENDED)) {
          await new Promise<void>((ok) => (signal.aborted ? ok() : signal.addEventListener("abort", () => ok(), { once: true })));
          return [];
        }
        throw new Error(`the kernel answered ${res.status}`);
      }
      return Comments.parse(await res.json()).comments;
    },
    async read(ids) {
      const res = await fetch(`${url}/input/ack`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ids }), signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`the kernel answered ${res.status}`);
    },
    async rotated() {
      const res = await fetch(`${url}/input/rotated`, { method: "POST", headers, signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`the kernel answered ${res.status}`);
    },
  };
}
