import { expect, test } from "bun:test";
import { pushStream } from "../src/index.ts";

const ctx = (push: (e: unknown) => unknown) => ({ call: { signal: new AbortController().signal }, host: (async (fn: string, e: unknown) => (fn === "sources.push" ? push(e) : undefined)) as never });
const envelope = (n: string) => ({ type: "t", payload: { n } });

test("a frame the mapper cannot read stops the listen with its error, and nothing behind it is pushed", async () => {
  const pushed: unknown[] = [];
  const run = pushStream(
    ctx((e) => (pushed.push(e), { committed: true })),
    null,
    async (onFrame) => {
      onFrame("a");
      onFrame("boom");
      onFrame("c");
    },
    (raw) => {
      if (raw === "boom") throw new Error("unreadable");
      return { envelope: envelope(String(raw)), position: String(raw) };
    },
  );
  await expect(run).rejects.toThrow("unreadable");
  expect(pushed).toEqual([envelope("a")]);
});

test("a push that does not commit stops the listen", async () => {
  const run = pushStream(ctx(() => ({ committed: false })), null, async (onFrame) => onFrame("a"), (raw) => ({ envelope: envelope(String(raw)) }));
  await expect(run).rejects.toThrow("did not commit");
});
