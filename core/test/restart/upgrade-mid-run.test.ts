import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { comment } from "../../src/work/index.ts";
import { until } from "../until.ts";
import { aidenhq, freePort } from "./cli.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const extra = join(fileURLToPath(new URL(".", import.meta.url)), "migrations-extra");

// The upgrade as the updater runs it: SIGTERM the old kernel, `aidenhq migrate` from the new image (with one more migration),
// start the new kernel held, `aidenhq prepared`, then `aidenhq open --release next`. Owed work survives it.
test("upgrade mid run", async () => {
  g = await gate();
  const db = g.db.url;
  const cli = (args: string[], env: Record<string, string> = {}) => aidenhq(args, { DATABASE_URL: db, ...env });
  expect((await cli(["open", "--release", "cur"])).code).toBe(0);
  const curPort = freePort();
  let kernel = await g.start({ AIDENHQ_RELEASE: "cur", HTTP_PORT: String(curPort) });

  // C: a write whose vendor call returned no proof (the kernel died after the vendor recorded it).
  const releaseC = await g.hold("w:after-vendor:send");
  const c = await g.task("send c");
  await g.marker("in:w:after-vendor:send");
  await g.kill(kernel);
  await releaseC();
  // The drain's grace is short here: the latch holds B's step, so the kernel leaves at the limit (the drain test covers 20 s).
  kernel = await g.start({ AIDENHQ_RELEASE: "cur", HTTP_PORT: String(freePort()), DRAIN_MS: "1000" });
  await until("C unknown", async () => (await g?.q("select 1 from core.writes where task_id = $1 and state = 'unknown'", [c]))?.[0]);
  await until("C waits on its delivery", async () => (await g?.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'delivery'", [c]))?.length === 1, 30_000);

  // A: suspended on an owner reply. B: mid-step in a model call held by a latch, with a comment adding revision r2.
  const a = await g.task("sendask a");
  await until("A's reply wait", async () => (await g?.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'reply'", [a]))?.length === 1, 30_000);
  const releaseB = await g.hold("w:model#1");
  const b = await g.task("steps5 b");
  await g.marker("in:w:model#1");
  await g.tx((w) => comment(w, b, { body: "one more thing", by: g!.owner }));

  // SIGTERM: the old kernel drains (the latch holds B's step, so it exits at the grace limit) and the new image migrates.
  kernel.kill("SIGTERM");
  await kernel.exited;
  expect(kernel.exitCode).toBe(0);
  await releaseB();
  const migrated = await cli(["migrate"], { AIDENHQ_MIGRATIONS_EXTRA: extra });
  expect([migrated.code, migrated.out]).toEqual([0, expect.stringContaining("0100_upgrade_probe.sql")]);
  expect((await g.db.owner.pool.query("select name from core_meta.migrations where name = $1", ["0100_upgrade_probe.sql"])).rows).toEqual([{ name: "0100_upgrade_probe.sql" }]);
  const [owed] = await g.q("select revision, acked from core.pending where task_id = $1", [b]);
  expect(BigInt(owed.revision) > BigInt(owed.acked)).toBe(true);

  const nextPort = freePort();
  const next = { AIDENHQ_RELEASE: "next", HTTP_PORT: String(nextPort), AIDENHQ_MIGRATIONS_EXTRA: extra };
  await g.start(next);
  expect((await cli(["prepared"], { AIDENHQ_PORT: String(nextPort) })).code).toBe(0);
  // Held: nothing of B's runs yet.
  expect((await g.counts())["model#1"]).toBe(1);
  expect((await cli(["open", "--release", "next"], { AIDENHQ_MIGRATIONS_EXTRA: extra })).code).toBe(0);

  // A is still suspended and resumes on the reply.
  expect((await g.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'reply'", [a])).length).toBe(1);
  await g.tx((w) => comment(w, a, { body: "the first one", by: g!.owner }));
  await until("A to finish", async () => (await g?.attempt(a))?.find((r) => r.state === "done"), 30_000);
  // B's interrupted step reruns once in its resumed run, and r2 stays owed until a later attempt acknowledges it: the first
  // attempt acked only r1, so a second runs for r2.
  await until("r2 acknowledged", async () => {
    const [p] = (await g?.q("select revision, acked from core.pending where task_id = $1", [b])) ?? [];
    return p && p.acked === p.revision && p.revision === "2" ? true : undefined;
  }, 30_000);
  expect((await g.attempt(b)).filter((r) => r.state === "done")).toHaveLength(2);
  // model#1 ran in the interrupted run, again in its resume, and once more in r2's attempt.
  expect((await g.counts())["model#1"]).toBe(3);
  // C stays unknown and its task still waits on the delivery.
  expect(await g.q("select state from core.writes where task_id = $1", [c])).toEqual([{ state: "unknown" }]);
  expect((await g.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'delivery'", [c])).length).toBe(1);
  // The vendor saw exactly one send per effect key (C's and A's).
  expect(await g.q("select effect_key, count(*)::int as n from public.vendor_calls group by 1")).toEqual([
    { effect_key: expect.any(String), n: 1 },
    { effect_key: expect.any(String), n: 1 },
  ]);
  // No attempt is left running once its lease has expired: what still reads `running` is parked on a wait (C's delivery).
  await until("no attempt running", async () => ((await g?.q("select 1 from core.attempts where state = 'running' and waiting is null"))?.length === 0 ? true : undefined), 15_000);
  expect((await g.q("select task_id from core.attempts where state = 'running'")).map((r) => r.task_id)).toEqual([c]);
}, 180_000);
