import { afterEach, expect, spyOn, test } from "bun:test";
import { drain, forgetDrain, markDrain } from "../../src/lifecycle/index.ts";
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

// A kernel the updater already drained spends only what is left of the grace on SIGTERM.
test("the SIGTERM drain takes the grace left since /v1/drain began", async () => {
  const never = { pause() {}, close: () => new Promise<void>(() => undefined) };
  markDrain(performance.now() - 700);
  const t = performance.now();
  await drain(never, 1_000);
  expect(performance.now() - t).toBeLessThan(600);
  forgetDrain();
  const t2 = performance.now();
  await drain(never, 400);
  expect(performance.now() - t2).toBeGreaterThanOrEqual(380);
  forgetDrain();
  markDrain(performance.now() - 5_000);
  const t3 = performance.now();
  await drain(never, 1_000);
  expect(performance.now() - t3).toBeLessThan(200);
});
