import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { comment, resumeWait, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
afterEach(async () => w?.close());
const Exit = z.object({ exit: z.string() });
const assigned = (a: AttemptCtx) => a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success);
const waitingOnSandbox = (task: string) =>
  until("the attempt waits on its sandbox", async () => (await w.q("select 1 from core.attempts where task_id = $1 and waiting->>'kind' = 'sandbox'", [task])).length === 1);

test("sandbox wait resumes only on its exit", async () => {
  w = await world();
  const a = await w.agent("a");
  let origKey = "";
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    origKey = ctx.origKey;
    got.push(await ctx.waitOn("sbx_x", { kind: "sandbox", expiresAt: new Date(Date.now() + 10_000), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  await waitingOnSandbox(task);
  const [first] = await w.attempts(task);
  const before = (await w.pending(a, task)).revision;

  // An owner comment is new input for the next work item; another wait's result is not this wait's.
  await w.tx((x) => comment(x, task, { body: "meanwhile", by: w.owner }));
  expect(await w.tx((x) => resumeWait(x, `${origKey}:reply:sbx_x`, { exit: "wrong" }))).toBe("resumed");
  await Bun.sleep(300);
  expect((await w.attempts(task)).map((r) => r.state)).toEqual(["running"]);
  expect((await w.pending(a, task)).revision).toBe(String(BigInt(before) + 1n));

  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_x`, { exit: "done" }))).toBe("resumed");
  await w.settled(task);
  const runs = await w.attempts(task);
  expect(runs[0]?.id).toBe(first?.id);
  expect(runs[0]?.state).toBe("done");
  expect(got[0]).toEqual({ exit: "done" });
  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_x`, { exit: "later" }))).toBe("already");
});

test("a pruned sandbox event still resumes", async () => {
  w = await world();
  const a = await w.agent("a");
  const gate = Promise.withResolvers<void>();
  const keyed = Promise.withResolvers<string>();
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    keyed.resolve(ctx.origKey);
    await gate.promise;
    got.push(await ctx.waitOn("sbx_y", { kind: "sandbox", expiresAt: new Date(Date.now() + 10_000), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  const origKey = await keyed.promise;
  // The exit commits and its engine event is pruned before the run ever waits: the stored result still resumes it.
  await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_y`, { exit: "done" }));
  await w.q("select absurd.cleanup_events('runs', 0)");
  expect((await w.q("select count(*)::int as n from absurd.e_runs"))[0].n).toBe(0);
  gate.resolve();
  await w.settled(task);
  expect(got).toEqual([{ exit: "done" }]);
});

test("an unanswered sandbox wait expires", async () => {
  w = await world();
  const a = await w.agent("a");
  const got: unknown[] = [];
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    got.push(await ctx.waitOn("sbx_z", { kind: "sandbox", expiresAt: new Date(Date.now() + 500), schema: Exit }));
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  expect(got).toEqual(["expired"]);
  expect((await w.q("select waiting from core.attempts where task_id = $1", [task]))[0].waiting).toBeNull();
});

test("a sandbox wait's expiry is the item's result", async () => {
  w = await world();
  const a = await w.agent("a");
  let origKey = "";
  w.bodies.set(a, async (ctx) => {
    if (!assigned(ctx)) return {};
    origKey = ctx.origKey;
    await ctx.waitOn("sbx_e", { kind: "sandbox", expiresAt: new Date(Date.now() + 300), schema: Exit });
    return {};
  });
  const task = await w.task(a);
  await w.settled(task);
  // A late exit finds the expiry already stored: a retry or successor sees what its predecessor acted on.
  expect(await w.tx((x) => resumeWait(x, `${origKey}:sandbox:sbx_e`, { exit: "done" }))).toBe("already");
});
