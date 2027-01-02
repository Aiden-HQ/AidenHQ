import { randomUUID } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { isPassCut, passRead, z, isMap } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { inPass, WRITE_RESERVE_MS } from "./pass.ts";
import { Refused, due, parse, who, type DueEffect } from "./util.ts";

// The build record: one row per app (or new teammate) being built or changed, the Studio's single source of stages. The App
// builder and the UI designer write it as they work, an app's owner for its changes, the Agent Architect a teammate's; app_list
// and the board read it.

export const STAGES = ["plan", "design", "build", "live"] as const;
/** A finished build is history this long after its last update. */
export const LIVE_KEPT_MS = 7 * 24 * 3600_000;
const link = z.string().max(500).regex(/^https?:\/\//, "a link starts with http:// or https://");

const BuildUpdate = z.strictObject({
  kind: z.enum(["app", "teammate"]).optional(),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: z.string().min(1).max(80).optional(),
  does: z.string().max(200).optional(),
  task: z.string().min(1).max(64).optional(),
  builder: z.enum(["fleet", "claude"]).optional(),
  stage: z.enum(STAGES).optional(),
  plan_url: link.optional(),
  designs: z.array(z.strictObject({ name: z.string().min(1).max(60), does: z.string().max(200), image: z.string().max(500) })).max(6).optional(),
  design_task: z.string().max(64).optional(),
  picked: z.string().max(60).optional(),
  pr: link.optional(),
  checks: z.strictObject({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).partial().optional(),
});

const Row = z.object({
  kind: z.enum(["app", "teammate"]),
  name: z.string(),
  title: z.string(),
  does: z.string().optional(),
  task: z.string(),
  builder: z.enum(["fleet", "claude"]),
  stage: z.enum(STAGES),
  plan_url: z.string().optional(),
  designs: z.array(z.object({ name: z.string(), does: z.string(), image: z.string() })).optional(),
  design_task: z.string().optional(),
  picked: z.string().optional(),
  pr: z.string().optional(),
  checks: z.object({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).optional(),
  updated_at: z.number(),
});
export type BuildRow = z.infer<typeof Row>;

/** The record after a merge-update; refuses a second builder on one name and a pick that is not one of the designs. */
function mergeBuild(prev: BuildRow | undefined, raw: unknown, now = Date.now()): BuildRow {
  const u = parse(BuildUpdate, raw, "app_build_update");
  const kind = u.kind ?? "app";
  if (kind === "app" && !/^[a-z][a-z0-9-]{1,30}$/.test(u.name)) throw new Refused(`${u.name} is not an app name: kebab, starts with a letter, 2 to 31 characters`);
  // A finished build is history, and one untouched for a week is abandoned: a request under another task starts a new record,
  // while the same task resumes its own (a design review can wait longer than a week).
  if (prev && now - prev.updated_at > LIVE_KEPT_MS && (prev.stage === "live" || (u.task && u.task !== prev.task))) prev = undefined;
  if (prev?.stage === "live" && u.task && u.task !== prev.task) prev = undefined;
  if (prev && prev.stage !== "live" && u.task && u.task !== prev.task) throw new Refused(`${u.name} is already being built under ${prev.task}: one active build per app`);
  if (prev?.builder && u.builder && u.builder !== prev.builder) throw new Refused(`${u.name} is already being built by ${prev.builder === "claude" ? "the owner's Claude" : "the fleet"}: one builder per app`);
  const set = Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined));
  const checks = u.checks || prev?.checks ? { checks: { code: false, review: false, setup: false, live: false, ...prev?.checks, ...u.checks } } : {};
  const next = { ...prev, ...set, ...checks, kind, stage: u.stage ?? prev?.stage ?? "plan", updated_at: now };
  for (const k of ["title", "task", "builder"] as const) if (!next[k]) throw new Refused(`${k} is required on the first update of ${u.name}`);
  const done = Row.parse(next);
  if (done.picked && !done.designs?.some((d) => d.name === done.picked)) throw new Refused(`picked ${done.picked} is not one of the designs`);
  return done;
}

const keyOf = (name: string, kind: string) => (kind === "teammate" ? `teammate:${name}` : name);
const TEAMMATE_WRITERS = ["architect"];
const APP_WRITERS = ["app-maintainer", "ui-designer"];

// The owner's own call (the kernel's OWNER_CALL; no agent key holds an @): the owner's Claude, building in Claude Code.
const OWNER = "@owner";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digitsOf = (task: string): string | undefined => {
  const digits = /([0-9]+)$/.exec(task.trim())?.[1];
  return digits ? digits.replace(/^0+(?=\d)/, "") : undefined;
};
/** The advisory lock a build under `task` and a cancellation of that task share: its uuid or its trailing number. */
function taskLock(task: string): string | undefined {
  const t = task.trim().toLowerCase();
  if (UUID.test(t)) return `task:uuid:${t}`;
  const digits = digitsOf(t);
  return digits ? `task:num:${digits}` : undefined;
}

type TaskState = { id: string; number: number; status: string };

/** The current state of the task a build record names: by its uuid, or by the number an identifier ends in. */
async function taskState(ctx: HostApi, task: string): Promise<TaskState | undefined> {
  const t = task.trim();
  if (UUID.test(t)) {
    const { tasks } = await ctx.host("tasks.find", { task: t.toLowerCase() });
    const found = tasks[0];
    return found ? { id: found.task, number: found.number, status: found.status } : undefined;
  }
  const digits = digitsOf(t);
  if (!digits) return undefined;
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  const { tasks } = await ctx.host("tasks.find", { number: n });
  const found = tasks[0];
  return found ? { id: found.task, number: found.number, status: found.status } : undefined;
}

/**
 * Creates or updates a build record (a merge). Who may: the Agent Architect for a teammate's; for an app's, the app builder, the
 * UI designer and the app's owner; and the owner's own Claude (the owner MCP's app_build_update) for either, always as builder `claude`.
 */
export async function buildUpdate(input: unknown, ctx: HostApi): Promise<unknown> {
  const me = await who(ctx);
  const owner = me.key === OWNER;
  if (owner && isMap(input)) input = { ...input, builder: "claude" };
  const u = parse(BuildUpdate, input, "app_build_update");
  const teammate = u.kind === "teammate";
  const { apps } = z.object({ apps: z.array(z.object({ name: z.string(), owner: z.string().optional() }).loose()) }).loose().parse(await ctx.host("apps.list", {}));
  const owned = !teammate && apps.some((a) => a.name === u.name && a.owner === me.key);
  const allowed = owner || (teammate ? TEAMMATE_WRITERS.includes(me.key) : APP_WRITERS.includes(me.key));
  if (!owned && !allowed) throw new Refused(teammate ? `${me.key} can't change ${u.name}'s build record: the Agent Architect writes a teammate's` : `${me.key} can't change ${u.name}'s build record: the app builder, the UI designer and the app's owner write it`);
  const key = keyOf(u.name, u.kind ?? "app");
  return ctx.db.tx(async ({ query }) => {
    // A cancellation of the task takes the same lock, so a first update cannot land after its cleanup.
    const taskKey = u.task ? taskLock(u.task) : undefined;
    if (taskKey) await query("select pg_advisory_xact_lock(hashtext($1))", [taskKey]);
    // Two first updates of one name wait for each other here (a row lock cannot: there is no row yet).
    await query("select pg_advisory_xact_lock(hashtext($1))", [`build:${key}`]);
    const prev = (await query("select body from builds where key = $1", [key])).rows[0];
    const prevRow = prev && isMap(prev.body) ? Row.parse(prev.body) : undefined;
    // A cancelled task's unfinished build record is gone or going: never create or change one under it. The task lock above
    // serializes a first update with cleanup; an update to an existing row is serialized by the build lock. A `live` record
    // stays history and may still be updated.
    const named = u.task ?? prevRow?.task;
    if (named) {
      const state = await taskState(ctx, named);
      if (state?.status === "cancelled" && (u.stage ?? prevRow?.stage ?? "plan") !== "live") throw new Refused(`${named} is cancelled: a cancelled task's build record cannot be changed`);
    }
    const b = mergeBuild(prevRow, input);
    await query("insert into builds (key, body, stage, updated_at) values ($1, $2, $3, $4) on conflict (key) do update set body = excluded.body, stage = excluded.stage, updated_at = excluded.updated_at", [keyOf(b.name, b.kind), JSON.stringify(b), b.stage, b.updated_at]);
    return b;
  }).then(async (b) => {
    // The pages that show a build (Apps, Team, Hire, a Studio) read it again; each write is its own change.
    await ctx.events.append({ kind: "app.changed", sourceId: `build:${key}:${randomUUID()}`, body: { app: b.name } });
    return b;
  });
}

const CoreEvent = z.object({ position: z.string(), kind: z.string() });

/**
 * `subscriber:apps-platform.on_core` (database only): a cancelled task asks the work pass to reconcile builds against task
 * state. The pass (`reconcileBuilds`) removes the unfinished records of tasks still cancelled and keeps resumed work.
 */
export const onCore = async (input: unknown): Promise<DueEffect[]> => {
  const events = z.object({ events: z.array(z.unknown()) }).catch({ events: [] }).parse(input).events.flatMap((v) => {
    const e = CoreEvent.safeParse(v);
    return e.success ? [e.data] : [];
  });
  const last = events.findLast((e) => e.kind === "task.cancelled");
  return last ? [due(last.position)] : [];
};

export const Changed = z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal("app.changed"), body: z.object({ app: z.string() }) });

/** SQL matching a build row's task identifier to a task's uuid or its trailing number; a uuid's own tail never matches a number. */
const matches = (task: string, n: string) => `(
  lower(btrim(body->>'task')) = lower(btrim(${task}))
  or (
    btrim(body->>'task') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and ltrim(substring(btrim(body->>'task') from '([0-9]+)$'), '0') = ${n}
  )
)`;

const PASS_BUILDS = 100;

/**
 * The work pass (the minute previews tick, `apps-platform.due`, and therefore every cancellation): removes unfinished builds
 * whose task is currently cancelled, including records left from before this subscription existed, and emits `app.changed`
 * for each. Live records stay as history, and a task reopened before the cleanup is confirmed keeps its build. Bounded per
 * pass; another due ask follows when more work remains. Host task lookups stay outside every transaction: the deletion's
 * task locks do not serialize with the kernel, so the task is looked up again after the delete and its records are put back
 * if it was reopened in between. Each deletion records its `app.changed` in the same transaction so the preview pass can
 * carry it durably.
 */
export async function reconcileBuilds(ctx: HostApi, by?: number): Promise<boolean> {
  if (!inPass(ctx, by)) return true;
  let after = "";
  let rows: Record<string, unknown>[];
  try {
    after = String((await passRead(ctx, "reading the build sweep's cursor", () => ctx.db.query("select after from builds_cursor where id"))).rows[0]?.after ?? "");
    rows = (
      await passRead(ctx, "reading builds to reconcile", () =>
        ctx.db.query(
          `select key, body->>'task' as task, body->>'name' as name from builds
           where stage <> 'live' and btrim(coalesce(body->>'task', '')) > $1
           order by btrim(coalesce(body->>'task', '')), key`,
          [after],
        ),
      )
    ).rows;
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  const groups = new Map<string, { key: string; app: string }[]>();
  for (const r of rows) {
    const task = typeof r.task === "string" ? r.task.trim() : "";
    if (!task) continue;
    const list = groups.get(task) ?? [];
    list.push({ key: String(r.key), app: String(r.name ?? "") });
    groups.set(task, list);
  }
  let gone = 0;
  let more = false;
  let cursor = after;
  for (const [task, builds] of groups) {
    if (gone >= PASS_BUILDS) {
      more = true;
      break;
    }
    if (!inPass(ctx, by)) {
      more = true;
      break;
    }
    let state: TaskState | undefined;
    try {
      state = await passRead(ctx, `checking ${task}'s build`, () => taskState(ctx, task));
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        cursor = task;
        break;
      }
      console.error(`apps: checking ${task}'s build failed`, err);
      cursor = task;
      continue;
    }
    if (!state || state.status !== "cancelled") {
      cursor = task;
      continue;
    }
    const cancelled = state;
    // The task lookup above is outside this transaction: lock the task and builds, delete only the matching records, and
    // record their app.changed effects in the same transaction.
    const batch = builds.slice(0, PASS_BUILDS - gone);
    const truncated = batch.length < builds.length;
    let removed: { builds: { key: string; app: string; body: unknown; stage: string; updated_at: number }[]; changeIds: number[] };
    try {
      removed = await passTx(ctx, `removing ${task}'s cancelled builds`, async (q) => {
        for (const lock of [`task:uuid:${cancelled.id.toLowerCase()}`, `task:num:${cancelled.number}`].sort()) await q("select pg_advisory_xact_lock(hashtext($1))", [lock]);
        for (const b of batch) await q("select pg_advisory_xact_lock(hashtext($1))", [`build:${b.key}`]);
        const { rows: deletedRows } = await q(
          `delete from builds where key = any($1::text[]) and stage <> 'live' and ${matches("$2", "$3")} returning key, body->>'name' as name, body, stage, updated_at`,
          [batch.map((b) => b.key), cancelled.id, String(cancelled.number)],
        );
        const deleted = deletedRows.map((r) => ({ key: String(r.key), app: String(r.name ?? ""), body: r.body, stage: String(r.stage), updated_at: Number(r.updated_at) }));
        let changeIds: number[] = [];
        if (deleted.length)
          changeIds = (await q("insert into build_changes (build_key, app) select * from unnest($1::text[], $2::text[]) returning id", [deleted.map((b) => b.key), deleted.map((b) => b.app)])).rows.map((r) => Number(r.id));
        return { builds: deleted, changeIds };
      });
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        cursor = task;
        break;
      }
      throw err;
    }
    // The task's lock does not serialize with the kernel reopening it: re-read the task after the delete, and put the
    // records back if it became active in between.
    if (removed.builds.length) {
      let now: TaskState | undefined;
      try {
        now = await passRead(ctx, `rechecking ${task}'s build`, () => taskState(ctx, task));
      } catch (err) {
        if (isPassCut(err)) {
          more = true;
          cursor = task;
          break;
        }
        throw err;
      }
      // The first lookup skipped anything not confirmed cancelled, so an unknown or no-longer-cancelled task keeps its
      // records; the next pass's lookup decides again.
      if (now?.status !== "cancelled") {
        try {
          await passTx(ctx, `restoring ${task}'s reopened builds`, async (q) => {
            for (const lock of [`task:uuid:${cancelled.id.toLowerCase()}`, `task:num:${cancelled.number}`].sort()) await q("select pg_advisory_xact_lock(hashtext($1))", [lock]);
            for (const b of removed.builds) await q("select pg_advisory_xact_lock(hashtext($1))", [`build:${b.key}`]);
            await q(
              "insert into builds (key, body, stage, updated_at) select * from unnest($1::text[], $2::jsonb[], $3::text[], $4::bigint[]) on conflict (key) do nothing",
              [removed.builds.map((b) => b.key), removed.builds.map((b) => JSON.stringify(b.body)), removed.builds.map((b) => b.stage), removed.builds.map((b) => b.updated_at)],
            );
            await q("delete from build_changes where id = any($1::bigint[])", [removed.changeIds]);
          });
        } catch (err) {
          if (isPassCut(err)) {
            more = true;
            cursor = task;
            break;
          }
          throw err;
        }
        cursor = task;
        continue;
      }
    }
    gone += removed.builds.length;
    if (truncated) {
      more = true;
      break;
    }
    cursor = task;
  }
  try {
    if (more)
      await passTx(ctx, "recording the build sweep's cursor", (q) => q("insert into builds_cursor (id, after) values (true, $1) on conflict (id) do update set after = excluded.after", [cursor]), {
        reserve: WRITE_RESERVE_MS,
      });
    else await passTx(ctx, "finishing the build sweep", (q) => q("delete from builds_cursor where id"), { reserve: WRITE_RESERVE_MS });
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  return more;
}
