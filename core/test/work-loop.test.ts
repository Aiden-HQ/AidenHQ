import { expect, test } from "bun:test";
import { holdLoops, inLoopScope, serialPass } from "../src/work/index.ts";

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
  loop.kick(); // a kick starts its pass synchronously unless held
  expect(passes).toBe(1);
  let ran = false;
  const asked = loop.run().then(() => (ran = true)); // an explicit pass waits for the release too
  await Promise.resolve();
  expect(ran).toBe(false);
  release();
  await asked;
  expect(log.slice(0, 4)).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  await loop.close();
});

test("holdLoops holds every loop started in the scope, later ones too, and one release lets them all run again", async () => {
  const ran: string[] = [];
  const loops = new Set<{ hold(): Promise<() => void> }>();
  const a = inLoopScope(loops, () => serialPass("a", async () => void ran.push("a"), 60_000));
  const b = await inLoopScope(loops, async () => {
    await Promise.resolve(); // a loop started later in the scope registers too
    return serialPass("b", async () => void ran.push("b"), 60_000);
  });
  const outside = serialPass("c", async () => void ran.push("c"), 60_000);
  await outside.run();
  await a.run();
  await b.run();
  ran.length = 0;
  const release = await holdLoops(loops);
  a.kick();
  b.kick();
  expect(ran).toEqual([]);
  release(); // the kicks made during the hold run on the release itself
  while (!ran.includes("a") || !ran.includes("b")) await Bun.sleep(1);
  expect([...new Set(ran)].sort()).toEqual(["a", "b"]);
  await a.close();
  await b.close();
  await outside.close();
});
