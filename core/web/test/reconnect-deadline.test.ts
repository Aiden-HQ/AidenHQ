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
    return path === "/api/board" || path === "/api/agents" ? new Response("Bad Gateway", { status: 502 }) : new Response('{"n":1}');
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
    const { api } = await import("../src/kernel");
    let outcome = "pending";
    void api("GET /api/board").then(
      () => (outcome = "ok"),
      () => (outcome = "gave up"),
    );
    // A healthy read lands every 10 s, as a polling page would.
    const healthy = (t: number) => (t % 10_000 === 0 ? api("GET /api/home").then(() => {}) : undefined);
    await advance(88_000, healthy);
    expect(outcome).toBe("pending");
    expect(calls["/api/board"]).toBe(45);
    await advance(12_000, healthy);
    expect(outcome).toBe("gave up");
    expect(calls["/api/board"]).toBe(46);
  }));

it("a poll of the failing path after its window is spent fails at once instead of waiting another 90 s", () =>
  withFakeBoard(async () => {
    const { api, reconnecting } = await import("../src/kernel");
    const polls = (t: number) => (t % 2_000 === 0 ? void api("GET /api/agents").catch(() => {}) : undefined);
    await advance(88_000, polls);
    expect(reconnecting.get()).toBe(true);
    await advance(30_000, polls);
    expect(reconnecting.get()).toBe(false);
  }));
