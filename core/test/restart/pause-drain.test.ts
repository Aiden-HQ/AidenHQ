import { afterEach, expect, spyOn, test } from "bun:test";
import { drain, forgetDrain, markDrain } from "../../src/lifecycle/index.ts";
import { serialLane } from "../../src/work/loop.ts";
import { world, type World } from "../fixture.ts";

let w: World | undefined;
afterEach(async () => {
  forgetDrain();
  await w?.close();
  w = undefined;
});

// A pause starts nothing: a pass asked for after it runs no scheduler step, so the grace goes only to work already running.
test("a pause stops the scheduler's passes", async () => {
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  try {
    w = await world();
    const steps = () => info.mock.calls.filter((c) => String(c[0]).includes('"scheduler step"')).length;
    await w.core.pass();
    const ran = steps();
    expect(ran).toBeGreaterThan(0);
    w.core.pause();
    await w.core.pass();
    expect(steps()).toBe(ran);
  } finally {
    info.mockRestore();
  }
});

// A kernel the updater already drained spends only what is left of the grace on SIGTERM: the timer it sets is that long.
test("the SIGTERM drain takes the grace left since /v1/drain began", async () => {
  const never = { pause() {}, close: () => new Promise<void>(() => undefined) };
  const delays: number[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => (delays.push(ms ?? 0), fn(), 0)) as never);
  try {
    markDrain(performance.now() - 700);
    await drain(never, 1_000);
    forgetDrain();
    await drain(never, 400);
    forgetDrain();
    markDrain(performance.now() - 5_000);
    await drain(never, 1_000);
  } finally {
    timer.mockRestore();
  }
  expect(delays[0]).toBeGreaterThan(200);
  expect(delays[0]).toBeLessThanOrEqual(300);
  expect(delays[1]).toBeCloseTo(400, 0);
  expect(delays[2]).toBe(0);
});

// A close starts nothing: a pass queued behind the running one never begins, though the running one finishes.
test("a closed serial lane never starts its queued pass", async () => {
  let release = () => {};
  const first = new Promise<void>((r) => (release = r));
  let passes = 0;
  const lane = serialLane("test", async () => {
    if (passes++ === 0) await first;
    return false;
  });
  lane.kick();
  await Promise.resolve();
  lane.kick();
  const closed = lane.close();
  release();
  await closed;
  expect(passes).toBe(1);
});
