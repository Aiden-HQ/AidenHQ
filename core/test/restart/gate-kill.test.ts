import { afterEach, expect, test } from "bun:test";
import { until } from "../until.ts";
import { gateWaits } from "./gate-kit.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const { ended, writeIn, writeOf } = gateWaits(() => g);

const STEPS = ["model#1", "read#1", "model#2", "read#2", "model#3"];

test("kill mid-step resumes", async () => {
  g = await gate();
  // Every step once, in order: a kill lands in each of them.
  for (const [trial, at] of STEPS.entries()) {
    await g.q("truncate public.test_counts, public.test_markers");
    const release = await g.hold(`w:${at}`);
    const first = await g.start();
    const task = await g.task(`steps5 trial ${trial}`);
    await g.marker(`in:w:${at}`);
    const [run] = await g.attempt(task);
    await g.kill(first);
    // The kill landed inside the step: the first process left no checkpoint for it.
    expect(await g.q("select 1 from absurd.c_runs where task_id = $1 and checkpoint_name = $2", [run.id, at])).toEqual([]);
    await release();
    const second = await g.start();
    const done = await ended(task);
    expect([trial, done.state]).toEqual([trial, "done"]);
    const counts = await g.counts();
    expect(STEPS.map((s) => counts[s])).toEqual(STEPS.map((s) => (s === at ? 2 : 1)));
    const p = (await g.q("select revision, acked from core.pending where task_id = $1", [task]))[0];
    expect(p.acked).toBe(p.revision);
    await g.stop(second);
  }
}, 60_000);

test("crash after send never re-sends", async () => {
  g = await gate();
  for (let trial = 0; trial < 2; trial++) {
    await g.q("truncate public.test_markers");
    const release = await g.hold("w:after-vendor:send");
    const first = await g.start();
    const task = await g.task(`send trial ${trial}`);
    await g.marker("in:w:after-vendor:send");
    await g.kill(first);
    await release();
    const second = await g.start();
    await writeIn(task, "unknown");
    // The write stays unknown, the run goes on (nothing waits on the owner), and recovery never sends it again.
    await until("the run ended past its unknown write", async () => (await g?.q("select 1 from core.attempts where task_id = $1 and state = 'done'", [task]))?.length === 1, 30_000);
    expect([trial, await g.vendorCalls(), (await writeOf(task)).state]).toEqual([trial, trial + 1, "unknown"]);
    await g.stop(second);
  }
}, 60_000);

test("killed before the claim sends exactly once", async () => {
  g = await gate();
  // The claim's transaction holds no injected code, so this latch is a trigger on the claim itself.
  await g.db.owner.pool.query(`create function public.before_claim() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:before-claim')); perform pg_advisory_unlock(hashtext('latch:w:before-claim')); return new; end $$;
    create trigger before_claim before update on core.writes for each row when (new.state = 'sending') execute function public.before_claim()`);
  const release = await g.hold("w:before-claim");
  const first = await g.start();
  const task = await g.task("send once");
  await g.waitingOn("w:before-claim");
  await g.kill(first);
  expect((await writeOf(task)).state).toBe("intent");
  await release();
  await g.start();
  await writeIn(task, "delivered");
  expect(await g.vendorCalls()).toBe(1);
}, 60_000);

test("killed after the claim resolves unknown, not resent", async () => {
  g = await gate();
  for (const status of ["", "failed"]) {
    const release = await g.hold("w:after-claim:send");
    const first = await g.start();
    const task = await g.task(`send after claim ${status}`);
    await g.marker("in:w:after-claim:send");
    await g.kill(first);
    await release();
    const second = await g.start({ STATUS: status });
    await writeIn(task, status ? "failed" : "unknown");
    expect(await g.vendorCalls()).toBe(0);
    await g.stop(second);
    await g.q("truncate public.test_markers");
  }
}, 60_000);
