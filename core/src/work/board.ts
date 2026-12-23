import { z } from "zod";
import { maskOwnerText, TaskId, UserId, refuse, type Actor, type Refusal } from "../kinds/index.ts";
import { dayIn, zoneOr } from "../schedule/index.ts";
import { operatorAskOf } from "./chats.ts";
import { authorityFor, close, emit, lockQuestions, type W } from "./tasks.ts";
import { lockHead } from "../events/index.ts";
import { lockBlockers } from "../store/index.ts";

// What the Board keeps on a task and per user. Each entry validates under the task locks and returns a Refusal before
// its first write, so a refusal leaves nothing behind.

export const BUCKETS = ["triage", "today", "tomorrow", "later", "backlog"] as const;
export type Bucket = (typeof BUCKETS)[number];
/** A task's owner Board bucket: agent tasks have none; an elapsed planned date is Today; otherwise its column, New when unset. */
export const taskBucket = (r: { assignee_user_id: string | null; plan_on: string | null; bucket: Bucket | null }, today: string): Bucket | null =>
  r.assignee_user_id ? (r.plan_on && r.plan_on <= today ? "today" : (r.bucket ?? "triage")) : null;
/** The Board bucket rule over SQL aliases, for task_list's filter and displayed bucket. */
export const taskBucketSql = (t: string | undefined, today: string): string => {
  const col = (name: string) => (t ? `${t}.${name}` : name);
  return `(case when ${col("assignee_user_id")} is null then null when ${col("plan_on")} is not null and ${col("plan_on")} <= ${today}::date then 'today' else coalesce(${col("bucket")}, 'triage') end)`;
};
export const PRIORITIES = ["none", "low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];
// `since`: the day a moved task entered its bucket (YYYY-MM-DD); absent, the owner's today. Undo passes the old one back,
// so a task returned to Today keeps its carried-over count.
export type Plan = { bucket?: Bucket | null; planOn?: string | null; rank?: number | null; labels?: string[]; priority?: Priority; since?: string | null };
// What `plan` replaced, in the shape `plan` takes, so Undo is one more `plan` with it.
export type Planned = { bucket: Bucket | null; planOn: string | null; rank: number | null; labels: string[]; priority: Priority; since: string | null };

const Row = z.object({
  id: TaskId,
  number: z.coerce.number(),
  assignee_user_id: UserId.nullable(),
  bucket: z.enum(BUCKETS).nullable(),
  bucket_rank: z.number().nullable(),
  bucket_since: z.string().nullable(),
  plan_on: z.string().nullable(),
  labels: z.array(z.string()),
  priority: z.enum(PRIORITIES),
  merged_into: TaskId.nullable(),
  status: z.string(),
});
// A real calendar day, YYYY-MM-DD: the format alone lets 2026-02-30 reach the date column.
const isDay = (s: string) => z.iso.date().safeParse(s).success;
// The owner's calendar day, as the Board reads it: the `timezone` setting, UTC when unset or unknown.
async function ownerToday(w: W): Promise<string> {
  const { rows } = await w.tx.query("select value #>> '{}' as tz from core.settings where workspace_id = $1 and key = 'timezone'", [w.ws]);
  return dayIn(zoneOr(rows[0]?.tz), w.now());
}

async function lockTasks(w: W, ids: string[]) {
  const { rows } = await w.tx.query(
    `select id, number, assignee_user_id, bucket, bucket_rank, bucket_since::text, plan_on::text, labels, priority, merged_into, status
     from core.tasks where workspace_id = $1 and id = any($2::uuid[]) order by id for no key update`,
    [w.ws, ids],
  );
  return rows.map((r) => Row.parse(r));
}

export async function plan(w: W, task: TaskId, b: Plan, by: Actor): Promise<{ undo: Planned } | Refusal> {
  const [t] = await lockTasks(w, [task]);
  if (!t) return refuse("not_found", "no such task");
  if (b.bucket && t.assignee_user_id === null) return refuse("owner_task_only", "only a task assigned to a person has a planning bucket");
  if (b.planOn !== undefined && b.planOn !== null && !isDay(b.planOn)) return refuse("bad_day", "the planned day is a date, YYYY-MM-DD");
  if (b.since !== undefined && b.since !== null && !isDay(b.since)) return refuse("bad_day", "the bucket's start is a date, YYYY-MM-DD");
  if (b.rank !== undefined && b.rank !== null && !Number.isFinite(b.rank)) return refuse("bad_rank", "the rank is a finite number");
  const labels = b.labels ? [...new Set(b.labels.map((l) => l.trim()))] : undefined;
  if (labels?.some((l) => l.length < 1 || l.length > 60)) return refuse("bad_label", "a label is 1 to 60 characters");
  const bucket = b.bucket === undefined ? t.bucket : b.bucket;
  const moved = bucket !== t.bucket;
  // A new bucket starts a new carried-over count; without a rank the task goes last in it.
  const rank = b.rank !== undefined ? b.rank : moved ? null : t.bucket_rank;
  const planOn = b.planOn === undefined ? t.plan_on : b.planOn;
  const before: Planned = { bucket: t.bucket, planOn: t.plan_on, rank: t.bucket_rank, labels: t.labels, priority: t.priority, since: t.bucket_since };
  const since = moved && bucket !== null ? (b.since ?? (await ownerToday(w))) : null;
  if (labels) for (const name of [...labels].sort()) await w.tx.query("insert into core.labels (workspace_id, name) values ($1, $2) on conflict do nothing", [w.ws, name]);
  await w.tx.query(
    `update core.tasks set bucket = $3, bucket_rank = $4, plan_on = $5, labels = $6, priority = $7, updated_at = now(),
       bucket_since = case when $8 then $9::date else bucket_since end
     where workspace_id = $1 and id = $2`,
    [w.ws, task, bucket, rank, planOn, labels ?? t.labels, b.priority ?? t.priority, moved, since],
  );
  await emit(w, "task.planned", { actor: by, task, body: { from: before } });
  return { undo: before };
}

/**
 * Puts the owner's tasks in `ids` in that order: rank 0, 1, 2… The Board reads one order per owner and splits it by bucket, so a list
 * need not share a stored bucket. `move` plans `task` first (a drop from another column), in the same write: a refusal of either leaves nothing.
 * Answers what the move replaced (the web's Undo), or null.
 */
export async function order(w: W, ids: TaskId[], by: Actor, move?: { task: TaskId; plan: Plan }): Promise<{ undo: Planned | null } | Refusal> {
  if (new Set(ids).size !== ids.length) return refuse("bad_order", "a task is listed once");
  if (move && !ids.includes(move.task)) return refuse("bad_order", "the moved task is in the list");
  const rows = await lockTasks(w, ids);
  if (rows.length !== ids.length) return refuse("not_found", "no such task");
  if (rows.some((r) => r.assignee_user_id === null || r.merged_into !== null || (r.status !== "open" && r.status !== "waiting_owner"))) return refuse("bad_order", "only the owner's own open tasks can be ranked");
  let undo: Planned | null = null;
  if (move) {
    const moved = await plan(w, move.task, move.plan, by);
    if ("kind" in moved) return moved;
    undo = moved.undo;
  }
  const was = new Map(rows.map((r) => [r.id, r]));
  await w.tx.query(
    `update core.tasks t set bucket_rank = o.pos - 1, updated_at = now() from unnest($2::uuid[]) with ordinality as o(id, pos)
     where t.workspace_id = $1 and t.id = o.id and t.bucket_rank is distinct from (o.pos - 1)`,
    [w.ws, ids],
  );
  for (const [i, id] of ids.entries()) {
    const r = was.get(id);
    if (r && r.bucket_rank !== i && id !== move?.task) await emit(w, "task.planned", { actor: by, task: id, body: { from: { bucket: r.bucket, planOn: r.plan_on, rank: r.bucket_rank, labels: r.labels, priority: r.priority, since: r.bucket_since } } });
  }
  return { undo };
}

/** A task's own words, project and model: `title`, `body`, `project` (a project's name; null clears it) and `executor` (the model and effort this task runs on instead of its agent's; null clears it) as given, the rest kept. */
export async function edit(w: W, task: TaskId, b: { title?: string; body?: string; project?: string | null; executor?: { model?: string | undefined; effort?: string | undefined; provider?: string | undefined } | null }, by: Actor): Promise<{ ok: true } | Refusal> {
  const [t] = await lockTasks(w, [task]);
  if (!t) return refuse("not_found", "no such task");
  if ((b.title !== undefined || b.body !== undefined) && by.kind === "agent") {
    const filing = await operatorAskOf(w, task, b.title);
    if (filing && filing.settler !== by.agent) return refuse("not_operator_ask", "an Operator ask's title and body are the Fleet Steward's to set");
  }
  if (b.title !== undefined && (b.title.trim().length < 1 || b.title.length > 200)) return refuse("bad_title", "a title is 1 to 200 characters");
  if (b.executor && ((b.executor.model !== undefined && (b.executor.model.trim().length < 1 || b.executor.model.length > 200)) || (b.executor.effort !== undefined && !/^[a-z]{1,20}$/.test(b.executor.effort)))) return refuse("bad_executor", "a model id and an effort level such as low, medium or high");
  // The owner's own typed words are masked, as when a task is made or commented on; an agent's edit is not the owner's.
  if (by.kind === "user" || by.kind === "connector") b = { ...b, ...(b.title === undefined ? {} : { title: maskOwnerText(b.title) }), ...(b.body === undefined ? {} : { body: maskOwnerText(b.body) }) };
  let project: string | null | undefined;
  if (b.project !== undefined && b.project !== null) {
    const { rows } = await w.tx.query("select id from core.projects where workspace_id = $1 and name = $2", [w.ws, b.project]);
    project = z.string().optional().parse(rows[0]?.id);
    if (!project) return refuse("unknown_project", `no project named ${b.project.slice(0, 60)}`);
  } else if (b.project === null) project = null;
  await w.tx.query(
    `update core.tasks set title = coalesce($3, title), body = coalesce($4, body), project_id = case when $5 then $6::uuid else project_id end,
       executor = case when $7 then $8::jsonb else executor end, updated_at = now()
     where workspace_id = $1 and id = $2`,
    [w.ws, task, b.title?.trim() ?? null, b.body ?? null, project !== undefined, project ?? null, b.executor !== undefined, b.executor && Object.keys(b.executor).length ? JSON.stringify(b.executor) : null],
  );
  await emit(w, "task.edited", { actor: by, task, body: { fields: Object.entries(b).flatMap(([k, v]) => (v === undefined ? [] : [k])) } });
  return { ok: true };
}

export async function merge(w: W, from: TaskId, into: TaskId, by: Actor): Promise<{ ok: true } | Refusal> {
  if (from === into) return refuse("self_merge", "a task cannot merge into itself");
  const rows = await lockTasks(w, [from, into]);
  const f = rows.find((r) => r.id === from);
  const i = rows.find((r) => r.id === into);
  if (!f || !i) return refuse("not_found", "no such task");
  if (f.merged_into) return refuse("already_merged", "that task is already merged");
  if (i.merged_into) return refuse("target_merged", "the target task is itself merged");
  // Comments move first, so the two notes below stay where they are written.
  await w.tx.query("update core.comments set task_id = $3 where workspace_id = $1 and task_id = $2", [w.ws, from, into]);
  await w.tx.query("update core.attachments set task_id = $3 where workspace_id = $1 and task_id = $2", [w.ws, from, into]);
  const authority = await authorityFor(w, by);
  const note = (task: TaskId, body: string) =>
    w.tx.query("insert into core.comments (workspace_id, task_id, author, authority, body, kind) values ($1, $2, $3, $4, $5, 'notice')", [w.ws, task, JSON.stringify(by), authority, body]);
  await note(into, `Merged #${f.number} into this task: its comments and attachments are here.`);
  await note(from, `Merged into #${i.number}: its comments and attachments moved there.`);
  // The children a close expires (task rows first, as every task transition takes them), the graph lock block() takes, the head, then edges.
  await lockQuestions(w, from);
  await lockBlockers(w.tx, w.ws);
  await lockHead(w.tx, w.ws);
  // Merged before the close, so the dependents it releases hear where the work went.
  await w.tx.query("update core.tasks set merged_into = $3 where workspace_id = $1 and id = $2", [w.ws, from, into]);
  // The work goes on in `into`: what waited on `from` waits on `into` now, unless it already does, or `into` waits on it (a cycle).
  // A closed `into`, and each skipped edge, releases through the close below with where the work went.
  if (i.status !== "done" && i.status !== "cancelled") {
    const reach = (
      await w.tx.query(
        `with recursive up(id) as (select blocker_id from core.task_blockers where workspace_id = $1 and task_id = $2
           union select b.blocker_id from core.task_blockers b join up on b.workspace_id = $1 and b.task_id = up.id)
         select id from up`,
        [w.ws, into],
      )
    ).rows.map((r) => TaskId.parse(r.id));
    await w.tx.query(
      `update core.task_blockers b set blocker_id = $3 where b.workspace_id = $1 and b.blocker_id = $2 and b.task_id <> $3 and b.task_id <> all($4::uuid[])
         and not exists (select 1 from core.task_blockers x where x.workspace_id = $1 and x.task_id = b.task_id and x.blocker_id = $3)`,
      [w.ws, from, into, reach],
    );
  }
  await close(w, from, "cancelled", by);
  await emit(w, "task.merged", { actor: by, task: into, body: { from } });
  return { ok: true };
}

const ownUser = async (w: W, user: UserId) => (await w.tx.query("select 1 from core.users where workspace_id = $1 and id = $2", [w.ws, user])).rowCount === 1;

// Per-user view state emits no event: the log feeds agents' wildcard subscriptions and the search indexer, and a read
// or a snooze is neither work nor a change to a task.
export async function markRead(w: W, user: UserId, task: TaskId): Promise<{ ok: true } | Refusal> {
  const t = await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2", [w.ws, task]);
  if (!t.rowCount || !(await ownUser(w, user))) return refuse("not_found", "no such task or user");
  await w.tx.query(
    "insert into core.task_reads (workspace_id, user_id, task_id, at) values ($1, $2, $3, $4) on conflict (workspace_id, user_id, task_id) do update set at = excluded.at",
    [w.ws, user, task, w.now()],
  );
  return { ok: true };
}

const Ref = /^(task|decision|write|question):[0-9a-f-]{36}$/;
// `until: null` wakes it again at once.
export async function snooze(w: W, user: UserId, ref: string, until: Date | null): Promise<{ ok: true } | Refusal> {
  if (!Ref.test(ref)) return refuse("bad_ref", "a snooze names task:<id>, decision:<id>, write:<id> or question:<id>");
  if (until && !(until.getTime() > w.now().getTime())) return refuse("bad_until", "a snooze ends in the future");
  if (!(await ownUser(w, user))) return refuse("not_found", "no such user");
  if (!until) await w.tx.query("delete from core.snoozes where workspace_id = $1 and user_id = $2 and ref = $3", [w.ws, user, ref]);
  else {
    await w.tx.query(
      "insert into core.snoozes (workspace_id, user_id, ref, until) values ($1, $2, $3, $4) on conflict (workspace_id, user_id, ref) do update set until = excluded.until",
      [w.ws, user, ref, until],
    );
  }
  return { ok: true };
}

// The position only moves forward.
export async function seen(w: W, user: UserId, position: bigint): Promise<{ ok: true } | Refusal> {
  if (position < 0n) return refuse("bad_position", "a position is not negative");
  if (!(await ownUser(w, user))) return refuse("not_found", "no such user");
  await w.tx.query(
    `insert into core.user_seen (workspace_id, user_id, position) values ($1, $2, $3)
     on conflict (workspace_id, user_id) do update set position = greatest(core.user_seen.position, excluded.position)`,
    [w.ws, user, position.toString()],
  );
  return { ok: true };
}

// A Get started step the user set aside (or brought back); the model step can't be skipped.
/** Home's Tips: `hidden` hides (or brings back) the whole card, `dismiss` retires one tip by its id. */
export async function tips(w: W, user: UserId, b: { hidden?: boolean | undefined; dismiss?: string | undefined }): Promise<{ ok: true } | Refusal> {
  if (!(await ownUser(w, user))) return refuse("not_found", "no such user");
  if (b.dismiss !== undefined && !/^[a-z][a-z0-9-]{0,30}$/.test(b.dismiss)) return refuse("bad_tip", "a tip id is lowercase letters, digits and dashes");
  await w.tx.query(
    `insert into core.get_started (workspace_id, user_id, tips_hidden, tips_dismissed) values ($1, $2, coalesce($3, false), case when $4::text is null then '{}' else array[$4::text] end)
     on conflict (workspace_id, user_id) do update set tips_hidden = coalesce($3, core.get_started.tips_hidden),
       tips_dismissed = case when $4::text is null then core.get_started.tips_dismissed else array(select distinct t from unnest(core.get_started.tips_dismissed || $4::text) t order by t) end`,
    [w.ws, user, b.hidden ?? null, b.dismiss ?? null],
  );
  return { ok: true };
}

export async function skipStep(w: W, user: UserId, step: "teammate" | "reach", skipped: boolean): Promise<{ ok: true } | Refusal> {
  if (!(await ownUser(w, user))) return refuse("not_found", "no such user");
  await w.tx.query(
    `insert into core.get_started (workspace_id, user_id, skipped) values ($1, $2, case when $4 then array[$3] else '{}' end)
     on conflict (workspace_id, user_id) do update set skipped = case when $4 then array(select distinct unnest(core.get_started.skipped || $3::text)) else array_remove(core.get_started.skipped, $3::text) end`,
    [w.ws, user, step, skipped],
  );
  return { ok: true };
}
