import { expect, test } from "bun:test";
import { serialQueue } from "../../src/modhost/index.ts";

// A `serial` send group: one write's recheck and send finish before the next one's recheck starts, a failure frees the
// next, and other groups run beside it.
test("calls of one key run one after another, a failed one frees the next, and other keys run beside them", async () => {
  const run = serialQueue();
  const seen: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const a = run("slots", async () => {
    seen.push("a:start");
    await gate;
    seen.push("a:end");
    throw new Error("a");
  });
  const b = run("slots", async () => (seen.push("b"), "b"));
  const c = run("other", async () => (seen.push("c"), "c"));
  // Another key runs while the first call of "slots" is held; the second call of "slots" waits for it.
  expect(await c).toBe("c");
  expect(seen).toEqual(["a:start", "c"]);
  release();
  await expect(a).rejects.toThrow("a");
  expect(await b).toBe("b");
  expect(seen).toEqual(["a:start", "c", "a:end", "b"]);
});
