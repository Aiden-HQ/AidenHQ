// Each read waits out a restart for its own 90 s; another read landing does not extend it.
import { expect, it, jest } from "bun:test";

it("gives a failing read up after its own 90 s while another read keeps succeeding", async () => {
  const { kernel, reconnect } = await import("../src/kernel");
  expect(reconnect.forMs).toBe(90_000);
  jest.useFakeTimers();
  const orig = globalThis.fetch;
  let badCalls = 0;
  globalThis.fetch = (async (path: string) => {
    if (path === "/api/bad") return (badCalls++, new Response("Bad Gateway", { status: 502 }));
    return new Response('{"n":1}');
  }) as unknown as typeof fetch;
  try {
    let outcome = "pending";
    void kernel.get("/api/bad").then(
      () => (outcome = "ok"),
      () => (outcome = "gave up"),
    );
    // A healthy read lands every 10 s, as a polling page would.
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    for (let t = 0; t < 100_000; t += 1_000) {
      if (t % 10_000 === 0) await kernel.get("/api/good");
      jest.advanceTimersByTime(1_000);
      await flush();
    }
    expect(outcome).toBe("gave up");
    // 90 s at one try every 2 s: the first try plus 45 retries, no more.
    expect(badCalls).toBeLessThanOrEqual(46);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = orig;
  }
});
