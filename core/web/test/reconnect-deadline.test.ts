// Each read waits out a restart for its own 90 s; another read landing does not extend it, and polls of one path share a single wait.
import { expect, it, jest } from "bun:test";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const advance = async (ms: number, each: (t: number) => Promise<void> | void = () => {}) => {
  for (let t = 0; t < ms; t += 1_000) {
    await each(t);
    jest.advanceTimersByTime(1_000);
    await flush();
  }
};

async function withFakeBoard(run: (calls: Record<string, number>) => Promise<void>) {
  const { reconnect } = await import("../src/kernel");
  expect(reconnect.forMs).toBe(90_000);
  jest.useFakeTimers();
  const orig = globalThis.fetch;
  const calls: Record<string, number> = {};
  globalThis.fetch = (async (path: string) => {
    calls[path] = (calls[path] ?? 0) + 1;
    return path.startsWith("/api/bad") ? new Response("Bad Gateway", { status: 502 }) : new Response('{"n":1}');
  }) as unknown as typeof fetch;
  try {
    await run(calls);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = orig;
  }
}

it("gives a failing read up at its own 90 s while another read keeps succeeding", () =>
  withFakeBoard(async (calls) => {
    const { kernel } = await import("../src/kernel");
    let outcome = "pending";
    void kernel.get("/api/bad").then(
      () => (outcome = "ok"),
      () => (outcome = "gave up"),
    );
    // A healthy read lands every 10 s, as a polling page would.
    const healthy = (t: number) => (t % 10_000 === 0 ? kernel.get("/api/good").then(() => {}) : undefined);
    await advance(88_000, healthy);
    expect(outcome).toBe("pending");
    expect(calls["/api/bad"]).toBe(45);
    await advance(12_000, healthy);
    expect(outcome).toBe("gave up");
    expect(calls["/api/bad"]).toBe(46);
  }));

it("holds one wait for a path polled every 2 s, and the Reconnecting line clears at the deadline", () =>
  withFakeBoard(async (calls) => {
    const { kernel, reconnecting } = await import("../src/kernel");
    const polls = (t: number) => (t % 2_000 === 0 ? void kernel.get("/api/bad?poll").catch(() => {}) : undefined);
    await advance(88_000, polls);
    expect(reconnecting.get()).toBe(true);
    await advance(4_000, () => {});
    expect(reconnecting.get()).toBe(false);
    expect(calls["/api/bad?poll"]).toBeLessThanOrEqual(46);
  }));
