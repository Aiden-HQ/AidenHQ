import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { TaskId, UserId } from "../../src/kinds/index.ts";
import { assign, comment, createTask, markRead, merge, plan, seen, snooze, startScheduler } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";

let w: World;
afterEach(async () => w?.close());

const mine = (title: string) => w.tx((x) => createTask(x, { title, assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
const row = async (id: TaskId) => (await w.q("select bucket, bucket_rank, bucket_since::text, plan_on::text, labels, priority, merged_into, status, stale_at from core.tasks where id = $1", [id]))[0];
const DAY = 86_400_000;

test("plan moves a task between buckets and Undo moves it back", async () => {
  w = await world();
  const t = await mine("write the brief");
  const moved = await w.tx((x) => plan(x, t, { bucket: "today", planOn: "2026-12-07", labels: ["ops", "ops"], priority: "high", rank: 2 }, w.owner));
  expect(moved).toHaveProperty("undo");
  expect(await row(t)).toMatchObject({ bucket: "today", bucket_rank: 2, plan_on: "2026-12-07", labels: ["ops"], priority: "high" });
  const since = (await row(t)).bucket_since;
  expect(since).toBe(new Date().toISOString().slice(0, 10));
  if (!("undo" in moved)) throw new Error("refused");
  await w.tx((x) => plan(x, t, { bucket: moved.undo.bucket, planOn: moved.undo.planOn, rank: moved.undo.rank, labels: moved.undo.labels, priority: moved.undo.priority }, w.owner));
  expect(await row(t)).toMatchObject({ bucket: null, bucket_rank: null, bucket_since: null, plan_on: null, labels: [], priority: "none" });
  expect((await w.events("task.planned")).length).toBe(2);
  expect((await w.q("select name from core.labels")).map((r) => r.name)).toEqual(["ops"]);
});

test("a move within the same bucket keeps its day and carried-over start", async () => {
  w = await world();
  const t = await mine("t");
  await w.tx((x) => plan(x, t, { bucket: "today", rank: 1 }, w.owner));
  await w.q("update core.tasks set bucket_since = '2026-12-01' where id = $1", [t]);
  await w.tx((x) => plan(x, t, { bucket: "today", rank: 5 }, w.owner));
  expect(await row(t)).toMatchObject({ bucket: "today", bucket_rank: 5, bucket_since: "2026-12-01" });
});

test("a move starts its bucket on the owner's day, and Undo from an aged bucket restores its start", async () => {
  w = await world();
  const dayIn = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const utc = new Date().toISOString().slice(0, 10);
  // A zone whose date differs from UTC's right now.
  const tz = dayIn("Pacific/Kiritimati") !== utc ? "Pacific/Kiritimati" : "Pacific/Pago_Pago";
  await w.db.owner.tx((tx) => tx.query("insert into core.settings (workspace_id, key, value) values ($1, 'timezone', $2)", [w.ws, JSON.stringify(tz)]));
  const t = await mine("t");
  await w.tx((x) => plan(x, t, { bucket: "today" }, w.owner));
  expect((await row(t)).bucket_since).toBe(dayIn(tz));
  await w.q("update core.tasks set bucket_since = '2026-12-01' where id = $1", [t]);
  const out = await w.tx((x) => plan(x, t, { bucket: "later" }, w.owner));
  if (!("undo" in out)) throw new Error("refused");
  await w.tx((x) => plan(x, t, out.undo, w.owner));
  expect(await row(t)).toMatchObject({ bucket: "today", bucket_since: "2026-12-01" });
});

test("bucket only on owner tasks", async () => {
  w = await world();
  const agent = await w.agent("a");
  const t = await w.task(agent);
  expect(await w.tx((x) => plan(x, t, { bucket: "today" }, w.owner))).toMatchObject({ kind: "refused", code: "owner_task_only" });
  // Not a count of the whole log: the agent's own run appends events in the background.
  expect(await w.events("task.planned")).toEqual([]);
  // The CHECK holds even for a write that skips the entry.
  await expect(w.q("update core.tasks set bucket = 'today' where id = $1", [t])).rejects.toThrow(/tasks_bucket_owner/);
});

test("a refused plan leaves nothing behind, and handing a task to an agent clears its bucket", async () => {
  w = await world();
  const t = await mine("t");
  await w.tx((x) => plan(x, t, { bucket: "later", rank: 1 }, w.owner));
  const events = (await w.q("select count(*)::int as n from events.log"))[0].n;
  expect(await w.tx((x) => plan(x, t, { bucket: "today", labels: ["ok", "x".repeat(61)] }, w.owner))).toMatchObject({ code: "bad_label" });
  expect(await w.tx((x) => plan(x, t, { planOn: "tomorrow" }, w.owner))).toMatchObject({ code: "bad_day" });
  // A date that isn't on the calendar is refused like any other bad day, not left to the database.
  expect(await w.tx((x) => plan(x, t, { planOn: "2026-02-30" }, w.owner))).toMatchObject({ code: "bad_day" });
  expect(await w.tx((x) => plan(x, t, { planOn: "" }, w.owner))).toMatchObject({ code: "bad_day" });
  expect(await w.tx((x) => plan(x, t, { bucket: "today", since: "" }, w.owner))).toMatchObject({ code: "bad_day" });
  expect(await w.tx((x) => plan(x, t, { bucket: "today", since: "2026-04-31" }, w.owner))).toMatchObject({ code: "bad_day" });
  expect((await row(t)).bucket).toBe("later");
  expect((await w.q("select count(*)::int as n from core.labels"))[0].n).toBe(0);
  expect((await w.q("select count(*)::int as n from events.log"))[0].n).toBe(events);
  const agent = await w.agent("a");
  await w.tx((x) => assign(x, t, { to: { agent }, by: w.owner, authority: "owner" }));
  expect(await row(t)).toMatchObject({ bucket: null, bucket_rank: null, bucket_since: null });
});

test("merge keeps every comment and attachment, and the from task reads merged", async () => {
  w = await world();
  const from = await mine("duplicate");
  const into = await mine("original");
  await w.tx((x) => comment(x, from, { body: "from comment", by: w.owner }));
  await w.tx((x) => comment(x, into, { body: "into comment", by: w.owner }));
  await w.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, 'a.txt', 'text/plain', $3, 'x')", [w.ws, from, Buffer.from("hi")]);
  expect(await w.tx((x) => merge(x, from, into, w.owner))).toEqual({ ok: true });
  expect(await row(from)).toMatchObject({ status: "cancelled", merged_into: into });
  expect((await w.q("select body from core.comments where task_id = $1 and kind = 'comment' order by at", [into])).map((r) => r.body).sort()).toEqual(["from comment", "into comment"]);
  expect((await w.q("select count(*)::int as n from core.attachments where task_id = $1", [into]))[0].n).toBe(1);
  expect((await w.q("select count(*)::int as n from core.comments where task_id = $1 and kind = 'notice'", [from]))[0].n).toBe(1);
  expect((await w.q("select count(*)::int as n from core.comments where task_id = $1 and kind = 'notice'", [into]))[0].n).toBe(1);
  expect(await w.events("task.merged")).toHaveLength(1);
});

test("merge refuses before writing anything", async () => {
  w = await world();
  const a = await mine("a");
  const b = await mine("b");
  await w.tx((x) => comment(x, a, { body: "keep", by: w.owner }));
  expect(await w.tx((x) => merge(x, a, a, w.owner))).toMatchObject({ code: "self_merge" });
  expect(await w.tx((x) => merge(x, a, TaskId.parse(randomUUID()), w.owner))).toMatchObject({ code: "not_found" });
  await w.tx((x) => merge(x, a, b, w.owner));
  const after = (await w.q("select count(*)::int as n from core.comments"))[0].n;
  expect(await w.tx((x) => merge(x, a, b, w.owner))).toMatchObject({ code: "already_merged" });
  expect(await w.tx((x) => merge(x, b, a, w.owner))).toMatchObject({ code: "target_merged" });
  expect((await w.q("select count(*)::int as n from core.comments"))[0].n).toBe(after);
});

test("read, snooze and seen are per user, and seen only moves forward", async () => {
  w = await world();
  const t = await mine("t");
  expect(await w.tx((x) => markRead(x, w.ownerId, t))).toEqual({ ok: true });
  expect(await w.tx((x) => markRead(x, w.ownerId, TaskId.parse(randomUUID())))).toMatchObject({ code: "not_found" });
  const until = new Date(Date.now() + DAY);
  expect(await w.tx((x) => snooze(x, w.ownerId, `task:${t}`, until))).toEqual({ ok: true });
  expect(await w.tx((x) => snooze(x, w.ownerId, "nonsense", until))).toMatchObject({ code: "bad_ref" });
  expect(await w.tx((x) => snooze(x, w.ownerId, `task:${t}`, new Date(Date.now() - 1000)))).toMatchObject({ code: "bad_until" });
  expect((await w.q("select ref from core.snoozes")).length).toBe(1);
  await w.tx((x) => snooze(x, w.ownerId, `task:${t}`, null));
  expect((await w.q("select ref from core.snoozes")).length).toBe(0);
  await w.tx((x) => seen(x, w.ownerId, 10n));
  await w.tx((x) => seen(x, w.ownerId, 4n));
  expect((await w.q("select position::int as p from core.user_seen"))[0].p).toBe(10);
  expect(await w.tx((x) => seen(x, UserId.parse(randomUUID()), 1n))).toMatchObject({ code: "not_found" });
});

test("the stale pass marks once and moves after the next brief", async () => {
  w = await world();
  const t = await mine("old thing");
  const fresh = await mine("new thing");
  const scheduled = await mine("recurring");
  const deps = { engine: w.core.engine, now: () => new Date(Date.now() + w.clock.offsetMs), attests: () => false };
  const s = startScheduler(w.core.store, deps, { backstopMs: 3_600_000 });
  // The scheduler's first pass starts at once and runs the stale pass; wait it out so it cannot mark rows mid-setup.
  await s.pass();
  try {
    await w.q("update core.tasks set updated_at = now() - interval '15 days' where id = any($1::uuid[])", [[t, scheduled]]);
    const sched = (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"x\"}', '0 0 * * *', 'UTC', now() + interval '1 day') returning id", [w.ws, await w.agent("s")]))[0].id;
    await w.q("update core.tasks set schedule_id = $2 where id = $1", [scheduled, sched]);
    await s.stale();
    await s.stale();
    expect(await w.events("task.stale")).toHaveLength(1);
    expect((await row(t)).stale_at).not.toBeNull();
    expect((await row(fresh)).stale_at).toBeNull();
    expect((await row(scheduled)).stale_at).toBeNull();
    expect((await row(t)).bucket).toBeNull();
    // The day after the mention it moves to the top of Later, ahead of what is already there.
    await w.tx((x) => plan(x, fresh, { bucket: "backlog", rank: 3 }, w.owner));
    w.clock.offsetMs = 2 * DAY;
    await s.stale();
    expect(await row(t)).toMatchObject({ bucket: "backlog", bucket_rank: 2, stale_at: null, status: "open" });
    await s.stale();
    expect(await w.events("task.stale")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("the stale pass leaves a task that agent work waits on, whether it was marked before or not", async () => {
  w = await world();
  const plain = await mine("plain old thing");
  const awaited = await mine("agent waits on this");
  const marked = await mine("marked, then awaited");
  const child = await mine("owner child of an agent's task");
  const agent = await w.agent("waiter");
  const waiting = await w.task(agent, { title: "blocked on the owner" });
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => new Date(Date.now() + w.clock.offsetMs), attests: () => false }, { backstopMs: 3_600_000 });
  await s.pass();
  try {
    await w.q("update core.tasks set updated_at = now() - interval '15 days' where id = any($1::uuid[])", [[plain, awaited, marked, child]]);
    await w.q("update core.tasks set parent_id = $2 where id = $1", [child, waiting]);
    await s.stale();
    expect((await row(marked)).stale_at).not.toBeNull();
    for (const b of [awaited, marked]) await w.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'external') on conflict do nothing", [w.ws, waiting, b]);
    await s.stale();
    expect((await row(plain)).stale_at).not.toBeNull();
    for (const t of [awaited, marked, child]) expect((await row(t)).stale_at).toBeNull();
    w.clock.offsetMs = 2 * DAY;
    await s.stale();
    expect((await row(plain)).bucket).toBe("backlog");
    for (const t of [awaited, marked, child]) expect((await row(t)).bucket).toBeNull();
  } finally {
    await s.close();
  }
});

test("activity after the mention drops it", async () => {
  w = await world();
  const t = await mine("old thing");
  const s = startScheduler(w.core.store, { engine: w.core.engine, now: () => new Date(Date.now() + w.clock.offsetMs), attests: () => false }, { backstopMs: 3_600_000 });
  await s.pass();
  try {
    await w.q("update core.tasks set updated_at = now() - interval '15 days' where id = $1", [t]);
    await s.stale();
    expect((await row(t)).stale_at).not.toBeNull();
    await w.tx((x) => comment(x, t, { body: "still on it", by: w.owner }));
    w.clock.offsetMs = 2 * DAY;
    await s.stale();
    expect(await row(t)).toMatchObject({ bucket: null, stale_at: null });
  } finally {
    await s.close();
  }
});

test("removing a routine leaves its tasks, unlinked", async () => {
  w = await world();
  const t = await mine("from a routine");
  const sched = (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"y\"}', '0 0 * * *', 'UTC', now()) returning id", [w.ws, await w.agent("s2")]))[0].id;
  await w.q("update core.tasks set schedule_id = $2 where id = $1", [t, sched]);
  await w.q("delete from core.schedules where id = $1", [sched]);
  expect((await w.q("select schedule_id from core.tasks where id = $1", [t]))[0].schedule_id).toBeNull();
});
