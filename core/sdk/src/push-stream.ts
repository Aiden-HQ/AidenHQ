import { z } from "zod";
import { backoff } from "./retry.ts";
import type { Envelope } from "./source.ts";
import type { ListenCtx } from "./source-module.ts";

const Closed = z.object({ closed: z.string() });
const Pushed = z.object({ committed: z.literal(true) });
const BACKOFF = { firstMs: 1000, maxMs: 60_000 };

/**
 * A `listen` that holds a vendor stream: `connect` opens it (sending each frame to `onFrame`, resuming after `position`);
 * `toEnvelope` turns one frame into the envelope to push and the position it resumes from, or undefined for a frame to skip.
 * Frames are pushed one at a time, in order, each through `sources.push` only after the one before it committed. A frame that
 * does not commit (a lost lease, a refused push) stops the listen with an error, so the next holder resumes from the last
 * committed position and never past it. A stream that ends (the host's `{ closed }` frame) or will not open is opened again
 * with the last committed position, at a doubling pace that a committed frame resets. Returns when the call is cancelled.
 */
export async function pushStream(
  ctx: Pick<ListenCtx, "call" | "host">,
  position: string | null,
  connect: (onFrame: (raw: unknown) => void, position: string | null) => Promise<unknown>,
  toEnvelope: (raw: unknown) => { envelope: Envelope; position?: string | undefined } | undefined,
): Promise<void> {
  const signal = ctx.call.signal;
  let pos = position;
  let tries = 0;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  while (!signal.aborted) {
    let chain: Promise<void> = Promise.resolve();
    let failure: Error | undefined;
    let ended: (why: string) => void = () => undefined;
    const closed = new Promise<string>((resolve) => (ended = resolve));
    const onFrame = (raw: unknown) => {
      const end = Closed.safeParse(raw);
      if (end.success) return void chain.then(() => ended(end.data.closed));
      chain = chain.then(async () => {
        if (failure) return;
        let frame: ReturnType<typeof toEnvelope>;
        try {
          frame = toEnvelope(raw);
        } catch (err) {
          failure = err instanceof Error ? err : new Error(String(err));
          ended("a frame could not be read");
          return;
        }
        if (!frame) return;
        let answer: unknown;
        try {
          answer = await ctx.host("sources.push", frame.envelope);
        } catch (err) {
          // The host refused the push: the same stop as a push that did not commit.
          answer = { refused: err instanceof Error ? err.message : String(err) };
        }
        if (!Pushed.safeParse(answer).success) {
          failure = new Error("a pushed frame did not commit");
          ended("a frame did not commit");
          return;
        }
        pos = frame.position ?? pos;
        tries = 0;
      });
    };
    try {
      await connect(onFrame, pos);
      await Promise.race([closed, new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cancelled"), { once: true }))]);
    } catch {
      // A stream that would not open waits at the backoff's pace.
    }
    await chain.catch((err: unknown) => void (failure ??= err instanceof Error ? err : new Error(String(err))));
    if (failure) throw failure;
    if (signal.aborted) return;
    await sleep(backoff(tries++, BACKOFF));
  }
}
