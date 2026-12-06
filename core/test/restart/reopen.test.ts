import { afterEach, expect, test } from "bun:test";
import { Actor } from "../../src/kinds/index.ts";
import { append } from "../../src/events/index.ts";
import { until } from "../until.ts";
import { aidenhq, freePort } from "./cli.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const cli = (args: string[], port?: number) => aidenhq(args, { DATABASE_URL: g?.db.url ?? "", ...(port ? { AIDENHQ_PORT: String(port) } : {}) });
const get = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.status, () => 0);
const webhook = (port: number) => fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST" }).then((r) => r.status, () => 0);

test("held until reopened", async () => {
  g = await gate();
  const port = freePort();
  const fixture = (await import("../fixtures/slack-message.json", { with: { type: "json" } })).default;
  // Due work, a due schedule slot and an unconsumed subscription event, all waiting before the kernel starts.
  const dueTask = await g.task("last held");
  await g.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, '* * * * *', 'UTC', now() - interval '1 hour')", [g.ws, g.agent, JSON.stringify({ title: "last scheduled" })]);
  const intake = await g.task("intake inbox");
  await g.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, '{slack}')", [g.ws, g.agent, intake]);
  const e = fixture.input;
  await g.tx((w) => append(w.tx, w.ws, { source: e.source, sourceId: e.sourceId, kind: e.kind, actor: Actor.parse(e.actor), body: e.body }));

  await g.start({ AIDENHQ_RELEASE: "next", HTTP_PORT: String(port) });
  expect((await cli(["prepared"], port)).code).toBe(0);
  expect((await cli(["ready"], port)).code).toBe(1);
  await Bun.sleep(10_000);
  expect(await g.q("select 1 from core.attempts")).toEqual([]);
  expect(await g.q("select 1 from core.schedules where last_slot is not null")).toEqual([]);
  expect((await g.q("select position from core.subscriptions"))[0]?.position).toBe("0");
  expect(await g.q("select 1 from core.inputs where key like 'event:%'")).toEqual([]);
  expect([await webhook(port), await get(port, "/ready"), await get(port, "/live")]).toEqual([503, 503, 200]);
  expect(await g.vendorCalls()).toBe(0);

  expect((await cli(["open", "--release", "next"])).code).toBe(0);
  await until("the claim loop, the scheduler, the consumer and the doors to open", async () => {
    const ok = [
      (await g?.q("select 1 from core.attempts where task_id = $1", [dueTask]))?.length === 1,
      (await g?.q("select 1 from core.schedules where last_slot is not null"))?.length === 1,
      (await g?.q("select position from core.subscriptions"))?.[0]?.position !== "0",
      (await webhook(port)) === 200,
      (await get(port, "/ready")) === 200,
    ];
    return ok.every(Boolean) || undefined;
  }, 2_500);
}, 60_000);

test("crash right after the first send", async () => {
  g = await gate();
  const port = freePort();
  await cli(["open", "--release", "cur"]);
  const release = await g.hold("w:after-vendor:send");
  const first = await g.start({ AIDENHQ_RELEASE: "cur", HTTP_PORT: String(port) });
  const task = await g.task("send once");
  await g.marker("in:w:after-vendor:send");
  // The vendor recorded the send; the kernel dies the moment it did.
  expect(await g.vendorCalls()).toBe(1);
  await g.kill(first);
  await release();
  // The restart has no `open` call: the row makes it open at once.
  const port2 = freePort();
  await g.start({ AIDENHQ_RELEASE: "cur", HTTP_PORT: String(port2) });
  await until("the restarted kernel to open from the row", async () => (await get(port2, "/ready")) === 200 || undefined, 3_000);
  const write = await until("the write to settle", async () => (await g?.q("select state from core.writes where task_id = $1 and state in ('delivered', 'unknown')", [task]))?.[0]);
  expect(["delivered", "unknown"]).toContain(write.state);
  await Bun.sleep(1_500);
  expect(await g.vendorCalls()).toBe(1);

  // Killed right after `open` returns and before the kernel opened: the restart opens from the row.
  const third = await g.start({ AIDENHQ_RELEASE: "r2", HTTP_PORT: String(freePort()) });
  expect((await cli(["open", "--release", "r2"])).code).toBe(0);
  await g.kill(third);
  const port4 = freePort();
  await g.start({ AIDENHQ_RELEASE: "r2", HTTP_PORT: String(port4) });
  await until("the restart to open from the row", async () => (await get(port4, "/ready")) === 200 || undefined, 3_000);
  const after = await g.task("last after open");
  await until("work on the opened kernel", async () => (await g?.attempt(after))?.find((r) => r.state === "done"), 20_000);
}, 90_000);

test("drain stops claiming within a second and exits within 30", async () => {
  g = await gate();
  const port = freePort();
  await cli(["open", "--release", "cur"]);
  const release = await g.hold("w:model#1");
  // A lease longer than the drain grace, as in production (120 s): the grace ends the wait, not the engine's lease fence.
  const kernel = await g.start({ AIDENHQ_RELEASE: "cur", HTTP_PORT: String(port), LEASE_SECONDS: "60" });
  const busy = await g.task("steps5 busy");
  await g.marker("in:w:model#1");
  const termAt = Date.now();
  kernel.kill("SIGTERM");
  await Bun.sleep(300);
  // A task filed after SIGTERM is not claimed while the busy step still holds its latch.
  const late = await g.task("last late");
  await Bun.sleep(1_000);
  expect(await g.attempt(late)).toEqual([]);
  await kernel.exited;
  expect([kernel.exitCode, Date.now() - termAt < 30_000]).toEqual([0, true]);
  await release();
  expect((await g.attempt(busy)).length).toBe(1);
}, 60_000);
