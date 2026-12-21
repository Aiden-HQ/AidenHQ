import { expect, test } from "bun:test";
import { z } from "zod";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// A pass that finds several slots due (a kernel down across them): `catch_up` decides what files, and every run renders its own slot's date.
const fresh = sharedWorld(() => world());
type W = Awaited<ReturnType<typeof fresh>>;

const NOW = Date.UTC(2026, 11, 20, 12, 0);
const FIRST = new Date(Date.UTC(2026, 11, 17, 9, 0));
let n = 0;

// A daily 09:00 UTC routine whose first slot was the 17th; at NOW the 17th to the 20th are all due.
async function routine(w: W, template: Record<string, unknown>, o: { paused?: boolean } = {}) {
  const key = `r${++n}`;
  const agent = await w.agent(key);
  const sched = z.string().parse(
    (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, '0 9 * * *', 'UTC', $4, 'm', $5, $6) returning id", [w.ws, agent, JSON.stringify({ title: key, body: "Today is {{date}}.", ...template }), FIRST, `m.${key}`, o.paused ?? false]))[0]?.id,
  );
  return sched;
}
const filed = async (w: W, sched: string) =>
  (await w.q("select body from core.tasks where schedule_id = $1 order by created_at, body", [sched])).map((r) => z.string().parse(r.body)).sort();
const skipped = async (w: W, sched: string) => (await w.q("select body->>'why' as why from events.log where kind = 'schedule.skipped' and body->>'schedule' = $1", [sched])).map((r) => r.why);

test("catch-up files by period: omitted and `each` one run per missed slot, each dated its own; `latest` one; `none` none when late", async () => {
  const w = await fresh();
  w.clock.frozenAt = NOW;
  const omitted = await routine(w, {});
  const each = await routine(w, { catch_up: "each" });
  const latest = await routine(w, { catch_up: "latest" });
  const none = await routine(w, { catch_up: "none" });
  const paused = await routine(w, { catch_up: "latest" }, { paused: true });
  const active = await routine(w, { catch_up: "each", concurrency: "skip_if_active" });
  await w.core.pass();
  const days = ["Today is 2026-12-17.", "Today is 2026-12-18.", "Today is 2026-12-19.", "Today is 2026-12-20."];
  expect(await filed(w, omitted)).toEqual(days);
  expect(await filed(w, each)).toEqual(days);
  expect(await filed(w, latest)).toEqual(["Today is 2026-12-20."]);
  expect(await skipped(w, latest)).toEqual(["a later slot covers it", "a later slot covers it", "a later slot covers it"]);
  expect(await filed(w, none)).toEqual([]);
  // A held routine drops every slot, whatever its policy.
  expect(await filed(w, paused)).toEqual([]);
  // `skip_if_active` still wins: the first slot files and the rest pass while its run is active.
  expect(await filed(w, active)).toEqual(["Today is 2026-12-17."]);
});

test("`none` files a slot that is on time", async () => {
  const w = await fresh();
  w.clock.frozenAt = Date.UTC(2026, 11, 20, 9, 2);
  const key = `r${++n}`;
  const agent = await w.agent(key);
  const sched = z.string().parse((await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, '0 9 * * *', 'UTC', $4, 'm', $5, false) returning id", [w.ws, agent, JSON.stringify({ title: key, body: "Today is {{date}}.", catch_up: "none" }), new Date(Date.UTC(2026, 11, 20, 9, 0)), `m.${key}`]))[0]?.id);
  await w.core.pass();
  expect(await filed(w, sched)).toEqual(["Today is 2026-12-20."]);
});

test("a run's date is its slot's day in the routine's zone, across a DST change; {{timestamp}} is the filing time and {{slot}} the slot", async () => {
  const w = await fresh();
  // New York springs forward on 2026-03-08 at 07:00 UTC; the 21:00 local slots of the 7th and the 8th are 02:00 and 01:00 UTC the next days.
  w.clock.frozenAt = Date.UTC(2026, 2, 9, 12, 0);
  const key = `r${++n}`;
  const agent = await w.agent(key);
  const first = new Date(Date.UTC(2026, 2, 8, 2, 0));
  const sched = z.string().parse(
    (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, '0 21 * * *', 'America/New_York', $4, 'm', $5, false) returning id", [w.ws, agent, JSON.stringify({ title: key, body: "{{date}} {{slot}} {{timestamp}}", catch_up: "each" }), first, `m.${key}`]))[0]?.id,
  );
  await w.core.pass();
  expect(await filed(w, sched)).toEqual([
    `2026-03-07 ${first.toISOString()} ${new Date(w.clock.frozenAt).toISOString()}`,
    `2026-03-08 2026-03-09T01:00:00.000Z ${new Date(w.clock.frozenAt).toISOString()}`,
  ]);
});
