import { expect, test } from "bun:test";
import { holdAll, serialPass } from "../src/work/index.ts";

// A world puts its database back inside `hold`: a pass that began before it finishes first, and none starts until the release.
test("hold waits out a pass in flight, keeps kicks until the release, then runs the pass they asked for", async () => {
  const log: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let passes = 0;
  const loop = serialPass("test", async () => {
    const n = ++passes;
    log.push(`start ${n}`);
    if (n === 1) await gate;
    log.push(`end ${n}`);
  }, 60_000);
  while (passes < 1) await Bun.sleep(1);
  loop.kick(); // asks for one more pass while the first runs
  const held = loop.hold();
  open();
  const release = await held;
  expect(log).toEqual(["start 1", "end 1"]); // the pass in flight ended, the kicked one did not start
  loop.kick();
  await Bun.sleep(20);
  expect(passes).toBe(1);
  release();
  while (passes < 2 || log.length < 4) await Bun.sleep(1);
  expect(log).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  await loop.close();
});

test("holdAll holds every loop and one release lets them all run again", async () => {
  const ran: string[] = [];
  const a = serialPass("a", async () => void ran.push("a"), 60_000);
  const b = serialPass("b", async () => void ran.push("b"), 60_000);
  await a.run();
  await b.run();
  ran.length = 0;
  const release = await holdAll([a, undefined, b]);
  a.kick();
  b.kick();
  await Bun.sleep(20);
  expect(ran).toEqual([]);
  release();
  while (ran.length < 2) await Bun.sleep(1);
  expect(ran.sort()).toEqual(["a", "b"]);
  await a.close();
  await b.close();
});
