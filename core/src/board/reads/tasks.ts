import { lastFailure } from "./failure.ts";
import { z } from "zod";
import { askForm, type UserId, type WorkspaceId, CLOSED_TASK, FAILED, OPEN_TASK } from "../../kinds/index.ts";
import { isEnvelope, openTaskSpend, spent, TASK_USD, type Limits } from "../../policy/index.ts";
import { taskBucket } from "../../work/index.ts";
import type { Tx } from "../../store/index.ts";
import type { Registry } from "../../modhost/index.ts";
import { Bucket, type Assignee, type Board, type Card, type CommentView, type IssueView, type Label, type Lane, type Lineage, type LineageRow, type SpendNow, type WorkCard } from "../contract.ts";
import { jobOf } from "./agents.ts";
import { decisionRows } from "./decisions.ts";
import { questionsOf } from "../../notify/index.ts";
import { questionView } from "./questions.ts";
import { dayIn, zoneOr } from "../../schedule/index.ts";
import { agentRef, identifier, iso, isoOrNull, modelPauseOf, Num, revsOf, revsSql, taskRef, taskRefOf, waitingSql, workdaysBetween } from "./common.ts";

type TaskFacts = { status: "open" | "waiting_owner" | "done" | "cancelled"; needsOwner: boolean };

/**
 * The lane an agent task shows in. A closed task is `done_today` (the query bounds it to today); one waiting on the owner
 * is `needs_you`; one waiting on another agent, or holding open child tasks or blockers (`waits`) with no live run, is `blocked`; a live run is
 * `working`; everything else open is `queued` (work owed, failed and waiting for a retry, or idle).
 */
function laneOf(t: TaskFacts, attempt: { state: string } | null, waits: number): Lane {
  if (t.status === "done" || t.status === "cancelled") return "done_today";
  if (t.status === "waiting_owner") return t.needsOwner ? "needs_you" : "blocked";
  if (attempt?.state === "running") return "working";
  if (waits > 0) return "blocked";
  return "queued";
}

// SQL: a routine's definition task (aliases `s` the schedule, `t` the task): a keyless schedule whose template body names the task as its definition.
const DEFINES = `(s.key is null and s.task_template->>'body' like 'Definition: task #' || t.number || E'.\n%')`;
const Executor = z.object({ model: z.string().optional(), effort: z.string().optional(), provider: z.string().optional() });
export const Row = z.object({
  id: z.string(),
  number: Num,
  title: z.string(),
  body: z.string().optional(),
  status: z.enum(["open", "waiting_owner", "done", "cancelled"]),
  priority: z.enum(["none", "low", "medium", "high", "urgent"]),
  labels: z.array(z.string()),
  assignee_agent_id: z.string().nullable(),
  assignee_user_id: z.string().nullable(),
  agent_name: z.string().nullable(),
  filed_by: z.string().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
  bucket: Bucket.nullable(),
  bucket_since: z.string().nullable(),
  plan_on: z.string().nullable(),
  executor: Executor.nullable(),
  project_id: z.string().nullable(),
  parent_id: z.string().nullable(),
  schedule_id: z.string().nullable(),
  merged_into: z.string().nullable(),
  live_run: z.string().nullable(),
  owed: z.boolean(),
  failed: z.boolean(),
  run_state: z.string().nullable(),
  run_started: z.date().nullable(),
  open_children: Num,
  blockers: Num,
  needs_owner: z.boolean(),
  unread: z.boolean(),
  cron: z.string().nullable(),
  tz: z.string().nullable(),
  next_at: z.date().nullable(),
  paused: z.boolean().nullable(),
  defines: z.boolean().nullable(),
});
export type Row = z.infer<typeof Row>;

// $1 workspace, $2 the viewing user; callers append their own `where`. A card list leaves the description out.
const cardSql = (body: boolean) => `select t.id, t.number, t.title, ${body ? "t.body, " : ""}t.status, t.priority, t.labels, t.assignee_agent_id, t.assignee_user_id, g.name as agent_name,
    (select f.name from core.agents f where f.workspace_id = t.workspace_id and f.id = case when t.created_by->>'agent' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (t.created_by->>'agent')::uuid end) as filed_by,
    t.created_at, t.updated_at, t.bucket, t.bucket_since::text as bucket_since, t.plan_on::text as plan_on, t.executor, t.project_id, t.parent_id, t.schedule_id, t.merged_into,
    p.live_run, coalesce(p.revision > p.acked, false) as owed, coalesce(${FAILED("p")}, false) as failed,
    r.state as run_state, r.started_at as run_started,
    (select count(*) from core.tasks c where c.workspace_id = t.workspace_id and c.parent_id = t.id and ${OPEN_TASK("c")}) as open_children,
    (select count(*) from core.task_blockers b where b.workspace_id = t.workspace_id and b.task_id = t.id) as blockers,
    coalesce(t.waiting_on->>'kind' <> 'reply' or t.waiting_on->'requester'->>'kind' = 'owner', false) as needs_owner,
    coalesce(tr.at < t.updated_at, true) as unread, s.cron, s.tz, s.next_at, s.paused,
    ${DEFINES} as defines
  from core.tasks t
  left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
  left join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id
  left join core.attempts r on r.workspace_id = t.workspace_id and r.id = p.live_run and r.state = 'running'
  left join core.task_reads tr on tr.workspace_id = t.workspace_id and tr.task_id = t.id and tr.user_id = $2
  left join core.schedules s on s.workspace_id = t.workspace_id and s.id = t.schedule_id`;
// The lists carry no description: only a task's own page reads it.
export const CARD = cardSql(false);

type Ctx = { today: string; labels: Map<string, string> };

export function cardOf(r: Row, c: Ctx): Card {
  const bucket = taskBucket(r, c.today);
  const carried = bucket === "today" && r.bucket_since ? workdaysBetween(r.bucket_since, c.today) : 0;
  return {
    id: r.id,
    identifier: identifier(r.number),
    title: r.title,
    status: r.status,
    priority: r.priority,
    labels: r.labels.map((name) => ({ name, color: c.labels.get(name) ?? "gray" })),
    assignee: r.assignee_agent_id ?? (r.assignee_user_id ? "me" : null),
    assigneeName: r.agent_name ?? "You",
    filedBy: r.filed_by,
    ...(r.executor ? { executor: r.executor } : {}),
    unread: r.unread,
    createdAt: iso(r.created_at),
    activityAt: iso(r.updated_at),
    ...(r.plan_on ? { scheduled: { date: r.plan_on, bucket: bucket ?? "later" } } : {}),
    ...(carried > 0 ? { carried } : {}),
    ...(r.run_state === "running" ? { working: { agent: r.agent_name ?? "", since: isoOrNull(r.run_started), queued: false } } : r.assignee_agent_id && r.status === "open" && (r.owed || r.live_run) ? { working: { agent: r.agent_name ?? "", since: null, queued: true } } : {}),
    ...(r.schedule_id && r.cron && r.tz ? { recurring: { schedule: r.schedule_id, cron: r.cron, tz: r.tz, nextRunAt: r.paused ? null : isoOrNull(r.next_at), paused: r.paused ?? false, definition: r.defines ?? false } } : {}),
    projectId: r.project_id,
    parent: r.parent_id,
  };
}

const workCard = (r: Row, c: Ctx): WorkCard => ({
  ...cardOf(r, c),
  lane: laneOf({ status: r.status, needsOwner: r.needs_owner }, r.run_state ? { state: r.run_state } : null, r.open_children + r.blockers),
  failed: r.failed,
  openChildren: r.open_children,
  closedAt: r.status === "done" || r.status === "cancelled" ? iso(r.updated_at) : null,
});

// The owner's labels and the ones modules declare, one row per name (the owner's color wins).
async function labelColors(tx: Tx, ws: WorkspaceId): Promise<Label[]> {
  const { rows } = await tx.query(
    `select distinct on (name) name, color from (
       select name, color, 0 as rank from core.labels where workspace_id = $1
       union all select name, color, 1 from core.module_labels where workspace_id = $1
     ) l order by name, rank`,
    [ws],
  );
  return rows.map((r) => z.object({ name: z.string(), color: z.string() }).parse(r));
}

/** The install's spend against its two limits, and the open tasks nearest the per-task cap, as policy counts them. */
export async function spendNow(tx: Tx, ws: WorkspaceId, limits: Limits, now: Date): Promise<SpendNow> {
  const s = await spent(tx, limits);
  const top = await openTaskSpend(tx, ws, { now, timezone: limits.timezone ?? "UTC", limit: 5 });
  const refs = new Map((await tx.query("select id, number, title from core.tasks where workspace_id = $1 and id = any($2::uuid[])", [ws, top.map((t) => t.task)])).rows.map((r) => [z.string().parse(r.id), taskRefOf(r)]));
  const tasks = top.flatMap((t) => {
    const task = refs.get(t.task);
    return task ? [{ task, spent: t.spent }] : [];
  });
  // What has been charged today, as the ledger counts it: never a hold the limit counts, nor a call left at its estimate.
  const billed = await tx.query(
    `select coalesce(sum(case when s.status = 'estimated' then 0 else s.cost_usd end), 0)::float8 as usd from core.spend s
       where s.workspace_id = $1 and s.status <> 'reserved' and not ${isEnvelope("s")} and s.at >= date_trunc('day', $2::timestamptz at time zone $3) at time zone $3`,
    [ws, now, limits.timezone ?? "UTC"],
  );
  return { day: { spent: s.spentDay, billed: z.number().parse(billed.rows[0]?.usd), cap: s.limitDay }, month: { spent: s.spentMonth, cap: s.limitMonth }, task: { cap: limits.taskUsd ?? TASK_USD, tasks } };
}

// A schedule's settings revisions, the base a save of each field sends.
export const SCHEDULE_FIELDS = ["paused", "cron", "tz", "model"] as const;
export const ScheduleRevs = revsOf(SCHEDULE_FIELDS);

export type BoardIn = {
  ws: WorkspaceId;
  user: UserId;
  now: Date;
  tz: string;
  timeFormat: "12h" | "24h";
  limits: Limits | undefined;
  reg?: Registry | undefined;
};

/** What each open agent card points at, read for the cards of one board: the write whose card waits on the owner, the run that failed, the task it waits on. */
async function attentionOf(tx: Tx, ws: WorkspaceId, cards: WorkCard[], now: Date): Promise<Map<string, NonNullable<WorkCard["attention"]>>> {
  const open = cards.filter((c) => c.lane !== "done_today");
  const out = new Map<string, NonNullable<WorkCard["attention"]>>();
  if (!open.length) return out;
  const ids = open.map((c) => c.id);
  const put = (task: string, part: NonNullable<WorkCard["attention"]>) => out.set(task, { ...out.get(task), ...part });
  const approvals = await tx.query("select d.task_id, (array_agg(d.write_id::text order by d.expires_at))[1] as write from core.decisions d where d.workspace_id = $1 and d.state = 'pending' and d.expires_at > $3 and d.task_id = any($2::uuid[]) group by d.task_id", [ws, ids, now]);
  for (const r of approvals.rows) put(z.string().parse(r.task_id), { approval: z.string().parse(r.write) });
  const failed = open.filter((c) => c.failed).map((c) => c.id);
  if (failed.length) {
    const runs = await tx.query("select distinct on (a.task_id) a.task_id, a.id from core.attempts a where a.workspace_id = $1 and a.task_id = any($2::uuid[]) and a.state in ('failed', 'refused') order by a.task_id, a.started_at desc", [ws, failed]);
    for (const r of runs.rows) put(z.string().parse(r.task_id), { run: z.string().parse(r.id) });
  }
  const blocked = open.filter((c) => c.lane === "blocked").map((c) => c.id);
  if (blocked.length) {
    const by = await tx.query("select distinct on (b.task_id) b.task_id, t.id, t.number, t.title from core.task_blockers b join core.tasks t on t.workspace_id = b.workspace_id and t.id = b.blocker_id where b.workspace_id = $1 and b.task_id = any($2::uuid[]) order by b.task_id, b.since", [ws, blocked]);
    for (const r of by.rows) put(z.string().parse(r.task_id), { blocker: taskRefOf(r) });
  }
  return out;
}

/** The most tasks a board read lists for the owner and for the agents: a read that hits either says it is incomplete. */
const MINE_MAX = 1000;
const WORK_MAX = 500;

export async function boardRead(tx: Tx, i: BoardIn): Promise<Board> {
  const tz = zoneOr(i.tz);
  const today = dayIn(tz, i.now);
  const labels = await labelColors(tx, i.ws);
  const c: Ctx = { today, labels: new Map(labels.map((l) => [l.name, l.color])) };
  // Owner chats have their own lists (an agent's Chats, a task's side chat), never the Tasks boards.
  const base = `${CARD} where t.workspace_id = $1 and t.merged_into is null and t.chat_agent is null`;
  const rows = async (where: string, params: unknown[], tail: string) => (await tx.query(`${base} and ${where} ${tail}`, [i.ws, i.user, ...params])).rows.map((r) => Row.parse(r));
  const mine = await rows(`t.assignee_user_id = $2 and ${OPEN_TASK("t")}`, [], `order by t.bucket_rank nulls last, t.updated_at desc limit ${MINE_MAX}`);
  const done = await rows(`t.assignee_user_id = $2 and ${CLOSED_TASK("t")} and t.updated_at > $3`, [new Date(i.now.getTime() - 2 * 86_400_000)], "order by t.updated_at desc limit 100");
  // A closed agent task stays on the Delegated board for the rest of the owner's day.
  const work = await rows(
    // An internal identity's work (the kernel's release proofs) is nobody's delegated work.
    `t.assignee_agent_id is not null and not exists (select 1 from core.agents ia where ia.workspace_id = t.workspace_id and ia.id = t.assignee_agent_id and ia.internal)
     and (${OPEN_TASK("t")} or (t.updated_at at time zone $3)::date = ($4::timestamptz at time zone $3)::date)`,
    [tz, i.now],
    `order by t.updated_at desc limit ${WORK_MAX}`,
  );
  const buckets: Board["buckets"] = { triage: [], today: [], tomorrow: [], later: [], backlog: [] };
  for (const r of mine) buckets[taskBucket(r, today) ?? "triage"].push(cardOf(r, c));
  const people = await tx.query("select key, id, name, model, enabled, internal, description, module from core.agents where workspace_id = $1 order by name", [i.ws]);
  const owner = await tx.query("select name from core.users where workspace_id = $1 and id = $2", [i.ws, i.user]);
  const assignees: Assignee[] = [
    { key: "me", kind: "me", name: z.string().catch("You").parse(owner.rows[0]?.name) },
    // A module's own identity is enabled for its calls but is not a work target.
    ...people.rows
      .filter((a) => a.enabled === true && a.internal !== true)
      .map((a) => {
        const role = z.string().catch("").parse(a.description).trim();
        const job = jobOf(i.reg, z.string().nullable().catch(null).parse(a.module), z.string().parse(a.key));
        return { key: z.string().parse(a.id), kind: "agent" as const, name: z.string().parse(a.name), model: z.string().parse(a.model), ...(role ? { role } : {}), ...(job ? { job } : {}) };
      }),
  ];
  const projects = await tx.query("select id, name from core.projects where workspace_id = $1 order by name", [i.ws]);
  const sched = await tx.query(
    // One-off routines (trial, after_setup) have no cron: they are not recurring.
    `select s.id, s.module, s.key as routine, s.task_template->>'title' as title, s.cron, s.tz, s.next_at, s.last_slot, s.paused, s.model, g.key, g.name,
            (select r.seeded #>> '{}' from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = 'schedule:' || s.id || ':model') as model_default,
            (select t.id from core.tasks t where t.workspace_id = s.workspace_id and t.schedule_id = s.id order by ${DEFINES} desc, t.number limit 1) as task,
            (select to_jsonb(x) from (select a.id as run, a.state, a.why from core.attempts a join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
               where a.workspace_id = s.workspace_id and t.schedule_id = s.id and a.state <> 'running' and a.state <> 'superseded' order by a.started_at desc limit 1) x) as last,
            ${waitingSql("s")} as waiting,
            ${revsSql("s.workspace_id", "'schedule:' || s.id", SCHEDULE_FIELDS)} as revs
     from core.schedules s join core.agents g on g.workspace_id = s.workspace_id and g.id = s.agent_id
     where s.workspace_id = $1 and s.cron is not null order by s.next_at`,
    [i.ws],
  );
  const active = await tx.query("select count(*) as n from core.attempts where workspace_id = $1 and state = 'running'", [i.ws]);
  const hosts = await tx.query("select connection, link_hosts from core.connection_accounts where workspace_id = $1 and link_hosts is not null order by connected_at", [i.ws]);
  const appHosts: Record<string, Record<string, string>> = {};
  for (const r of hosts.rows) {
    const h = z.object({ connection: z.string(), link_hosts: z.record(z.string(), z.string()) }).parse(r);
    appHosts[h.connection] = { ...appHosts[h.connection], ...h.link_hosts };
  }
  const cards = work.map((r) => workCard(r, c));
  const attention = await attentionOf(tx, i.ws, cards, i.now);
  return {
    buckets,
    work: cards.map((c) => (attention.has(c.id) ? { ...c, attention: attention.get(c.id)! } : c)),
    done: done.map((r) => cardOf(r, c)),
    schedules: sched.rows.map((r) => {
      const s = z.object({ id: z.string(), module: z.string().nullable(), routine: z.string().nullable(), title: z.string().nullable(), cron: z.string(), tz: z.string(), next_at: z.date(), last_slot: z.date().nullable(), paused: z.boolean(), model: z.string().nullable(), model_default: z.string().nullable(), key: z.string(), name: z.string(), task: z.string().nullable(), last: z.object({ run: z.string(), state: z.string(), why: z.string().nullable() }).nullable(), waiting: z.array(z.string()), revs: ScheduleRevs }).parse(r);
      // A routine with several schedule lines is `<name>#<n>`, or `<module>.<name>#<n>`: the manifest is keyed by its name.
      const name = s.module && s.routine?.slice(s.module.length + 1).split("#")[0];
      const maintenance = !!(s.module && name && i.reg?.modules.get(s.module)?.manifest.routines?.[name]?.maintenance);
      return { maintenance, id: s.id, agent: agentRef(s), title: s.title ?? "", cron: s.cron, tz: s.tz, nextRunAt: s.paused ? null : iso(s.next_at), lastRunAt: isoOrNull(s.last_slot), last: s.last ? { run: s.last.run, state: s.last.state, why: s.last.why ? { text: s.last.why, untrusted: true } : null } : null, paused: s.paused, waiting: s.paused ? [] : s.waiting, task: s.task, model: s.model, modelDefault: s.model_default, revs: s.revs };
    }),
    assignees,
    labels,
    projects: projects.rows.map((p) => z.object({ id: z.string(), name: z.string() }).parse(p)),
    asOf: iso(i.now),
    timezone: tz,
    timeFormat: i.timeFormat,
    appHosts,
    ...(mine.length >= MINE_MAX || work.length >= WORK_MAX ? { incomplete: true } : {}),
    agentsActive: Num.parse(active.rows[0]?.n),
    spend: i.limits ? await spendNow(tx, i.ws, i.limits, i.now) : null,
  };
}

/** How far down and how many tasks a family read walks: past either, the totals say they are partial. The table lists the first FAMILY_ROWS. */
const FAMILY_DEPTH = 8;
const FAMILY_MAX = 500;
const FAMILY_ROWS = 60;

/**
 * The work a task started: each task under it with who held it, what it ran on, how it stands and what it cost (billed spend,
 * counted as the Costs page counts it), and the totals over the whole family. Null for a task that delegated nothing.
 */
export async function lineageOf(tx: Tx, i: BoardIn, root: string, c: Ctx): Promise<Lineage | undefined> {
  const fam = (
    await tx.query(
      `with recursive fam as (
         select id, 0 as depth from core.tasks where workspace_id = $1 and id = $2
         union all select k.id, f.depth + 1 from core.tasks k join fam f on k.workspace_id = $1 and k.parent_id = f.id where f.depth <= ${FAMILY_DEPTH}
       ) select id, depth from fam limit ${FAMILY_MAX + 1}`,
      [i.ws, root],
    )
  ).rows.map((r) => z.object({ id: z.string(), depth: Num }).parse(r));
  if (fam.length < 2) return undefined;
  // One level past the cap is read only to know whether the cap left tasks out.
  const partial = fam.length > FAMILY_MAX || fam.some((f) => f.depth > FAMILY_DEPTH);
  fam.splice(0, fam.length, ...fam.filter((f) => f.depth <= FAMILY_DEPTH).slice(0, FAMILY_MAX));
  const ids = fam.map((f) => f.id);
  const depth = new Map(fam.map((f) => [f.id, f.depth]));
  const tasks = (await tx.query(`${CARD} where t.workspace_id = $1 and t.id = any($3::uuid[]) order by t.number`, [i.ws, i.user, ids])).rows.map((r) => Row.parse(r));
  const agents = new Map((await tx.query("select id, model from core.agents where workspace_id = $1", [i.ws])).rows.map((r) => [z.string().parse(r.id), z.string().parse(r.model)]));
  const spend = new Map(
    (
      await tx.query(
        `select a.task_id, count(distinct a.id) as runs, coalesce(sum(case when s.status = 'estimated' then 0 else s.cost_usd end), 0) as usd,
           coalesce(sum(coalesce((s.tokens->>'input')::numeric, 0) + coalesce((s.tokens->>'cached')::numeric, 0) + coalesce((s.tokens->>'output')::numeric, 0)), 0) as tokens,
           min(a.started_at) as first_at, (array_agg(s.model order by s.at desc) filter (where s.model is not null))[1] as model, max(coalesce(a.ended_at, a.started_at)) as last_at
         from core.attempts a left join core.spend s on s.workspace_id = a.workspace_id and s.attempt_id = a.id and s.status <> 'reserved' and not ${isEnvelope("s")}
         where a.workspace_id = $1 and a.task_id = any($2::uuid[]) group by a.task_id`,
        [i.ws, ids],
      )
    ).rows.map((r) => [z.string().parse(r.task_id), z.object({ runs: Num, usd: Num, tokens: Num, first_at: z.date(), last_at: z.date(), model: z.string().nullable() }).parse(r)]),
  );
  const why = new Map(
    (
      await tx.query("select distinct on (a.task_id) a.task_id, a.why from core.attempts a where a.workspace_id = $1 and a.task_id = any($2::uuid[]) and a.state in ('failed', 'refused') and a.why is not null order by a.task_id, a.started_at desc", [i.ws, ids])
    ).rows.map((r) => [z.string().parse(r.task_id), z.string().parse(r.why)]),
  );
  const stateOf = (r: Row): LineageRow["state"] => {
    if (r.status === "done" || r.status === "cancelled") return r.status;
    const lane = laneOf({ status: r.status, needsOwner: r.needs_owner }, r.run_state ? { state: r.run_state } : null, r.open_children + r.blockers);
    return lane === "queued" && r.failed ? "failed" : lane === "done_today" ? "done" : lane;
  };
  const rows: LineageRow[] = tasks
    .filter((r) => r.id !== root)
    .map((r) => {
      const t = spend.get(r.id);
      return {
        task: taskRef(r),
        depth: depth.get(r.id) ?? 1,
        parent: r.parent_id,
        agent: r.agent_name,
        model: t?.model ?? r.executor?.model ?? (r.assignee_agent_id ? agents.get(r.assignee_agent_id) ?? null : null),
        state: stateOf(r),
        latest: why.has(r.id) && stateOf(r) === "failed" ? { text: why.get(r.id)!.slice(0, 300), untrusted: true } : null,
        tokens: t?.tokens ?? 0,
        usd: t?.usd ?? 0,
        startedAt: t ? iso(t.first_at) : null,
        endedAt: t && stateOf(r) !== "working" ? iso(t.last_at) : null,
      };
    });
  const all = [...spend.values()];
  return {
    rows: rows.sort((a, b) => a.depth - b.depth).slice(0, FAMILY_ROWS),
    total: {
      tasks: tasks.length,
      usd: all.reduce((n, t) => n + t.usd, 0),
      tokens: all.reduce((n, t) => n + t.tokens, 0),
      runs: all.reduce((n, t) => n + t.runs, 0),
      firstAt: all.length ? iso(new Date(Math.min(...all.map((t) => t.first_at.getTime())))) : null,
      lastAt: all.length ? iso(new Date(Math.max(...all.map((t) => t.last_at.getTime())))) : null,
      running: tasks.some((r) => stateOf(r) === "working"),
      ...(partial ? { partial: true } : {}),
    },
  };
}

const CommentRow = z.object({ id: z.string(), body: z.string(), kind: z.enum(["comment", "notice"]), authority: z.enum(["owner", "external"]), at: z.date(), author: z.object({ kind: z.string(), user: z.string().optional(), agent: z.string().optional(), connection: z.string().optional(), externalId: z.string().optional(), attempt: z.string().optional() }), user_name: z.string().nullable(), agent_name: z.string().nullable(), agent_key: z.string().nullable(), corrected: z.boolean() });

// The task as the drawer shows it. Everything not the owner's own words is marked untrusted.
export async function issueRead(tx: Tx, i: BoardIn, id: string): Promise<IssueView | undefined> {
  const tz = zoneOr(i.tz);
  const labels = await labelColors(tx, i.ws);
  const c: Ctx = { today: dayIn(tz, i.now), labels: new Map(labels.map((l) => [l.name, l.color])) };
  const got = await tx.query(`${cardSql(true)} where t.workspace_id = $1 and t.id = $3`, [i.ws, i.user, id]);
  if (!got.rows[0]) return undefined;
  const r = Row.parse(got.rows[0]);
  const waiting = await tx.query("select waiting_on from core.tasks where workspace_id = $1 and id = $2", [i.ws, id]);
  const w = z.object({ kind: z.enum(["reply", "decision", "delivery"]), wait: z.string(), requester: z.object({ kind: z.string() }).optional(), write: z.string().optional() }).nullable().parse(waiting.rows[0]?.waiting_on ?? null);
  const comments = await tx.query(
    `select c.id, c.body, c.kind, c.authority, c.at, c.author, u.name as user_name, g.name as agent_name, g.key as agent_key,
       exists (select 1 from core.corrections k where k.workspace_id = c.workspace_id and k.reply_id = c.id) as corrected from core.comments c
     left join core.users u on u.workspace_id = c.workspace_id and u.id::text = c.author->>'user'
     left join core.agents g on g.workspace_id = c.workspace_id and g.id::text = c.author->>'agent'
     where c.workspace_id = $1 and c.task_id = $2 order by c.at, c.id`,
    [i.ws, id],
  );
  const files = await tx.query("select id, name, mime, octet_length(bytes) as size, attempt_id from core.attachments where workspace_id = $1 and task_id = $2 order by name", [i.ws, id]);
  // A file a run attached belongs to that run's last reply.
  const replyOf = new Map(comments.rows.map((x) => CommentRow.parse(x)).filter((m) => m.kind === "comment" && m.author.kind === "agent" && m.author.attempt).map((m) => [m.author.attempt!, m.id]));
  const parent = r.parent_id ? await tx.query("select id, number, title from core.tasks where workspace_id = $1 and id = $2", [i.ws, r.parent_id]) : undefined;
  const kids = await tx.query("select id, number, title, status from core.tasks where workspace_id = $1 and parent_id = $2 order by number", [i.ws, id]);
  const merged = r.merged_into ? await tx.query("select id, number, title from core.tasks where workspace_id = $1 and id = $2", [i.ws, r.merged_into]) : undefined;
  const attempts = await tx.query("select a.id, g.name, a.state, a.started_at, a.ended_at, a.why, a.waiting from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where a.workspace_id = $1 and a.task_id = $2 order by a.started_at desc limit 20", [i.ws, id]);
  // A live run sleeping off a provider plan limit says so, from its own wait record (a chat shows it instead of "is working").
  const modelPaused = attempts.rows.map((a) => modelPauseOf(a.waiting)).find(Boolean);
  const modelPausedOut = modelPaused ? { state: modelPaused.state, message: modelPaused.message.slice(0, 300) } : null;
  const chat = await tx.query(
    `select g.key, g.name, t.settled_at is not null as settled, o.id as of_id, o.number as of_number, o.title as of_title from core.tasks t
     left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.chat_agent left join core.tasks o on o.workspace_id = t.workspace_id and o.id = t.aside_of
     where t.workspace_id = $1 and t.id = $2`,
    [i.ws, id],
  );
  const c0 = z.object({ key: z.string().nullable(), name: z.string().nullable(), settled: z.boolean(), of_id: z.string().nullable(), of_number: Num.nullable(), of_title: z.string().nullable() }).parse(chat.rows[0]);
  const side = await tx.query("select id, number, title from core.tasks where workspace_id = $1 and aside_of = $2", [i.ws, id]);
  // How long each run a reply names ran: read for those runs by id, so a reply older than the 20 newest attempts keeps its link.
  const ran = new Map<string, { id: string; seconds: number }>();
  const named = [...new Set(comments.rows.map((x) => CommentRow.parse(x).author.attempt).filter((a): a is string => !!a))];
  if (named.length) {
    const t = await tx.query("select id, started_at, ended_at from core.attempts where workspace_id = $1 and task_id = $2 and id = any($3::text[]) and ended_at is not null", [i.ws, id, named]);
    for (const a of t.rows) ran.set(String(a.id), { id: String(a.id), seconds: Math.max(0, Math.round((new Date(a.ended_at).getTime() - new Date(a.started_at).getTime()) / 1000)) });
  }
  const lane = r.assignee_agent_id ? laneOf({ status: r.status, needsOwner: r.needs_owner }, r.run_state ? { state: r.run_state } : null, r.open_children + r.blockers) : null;
  const lineage = await lineageOf(tx, i, id, c);
  return {
    ...cardOf(r, c),
    description: r.body ?? "",
    bucket: taskBucket(r, c.today),
    lane,
    failed: r.failed,
    failure: attempts.rows[0]?.state === "failed" ? await lastFailure(tx, i.ws, id) : null,
    comments: comments.rows.map((x) => {
      const m = CommentRow.parse(x);
      const k = m.author.kind;
      const me = k === "user" && m.author.user === i.user;
      const kind: CommentView["author"]["kind"] = me ? "me" : k === "user" || k === "agent" || k === "connector" || k === "schedule" ? k : "system";
      const name = me ? "You" : (m.user_name ?? m.agent_name ?? m.author.externalId ?? m.author.connection ?? kind);
      const author = { kind, name, ...(k === "agent" && m.agent_key ? { key: m.agent_key } : {}) };
      return { id: m.id, body: m.body, kind: m.kind, author, untrusted: !(k === "user" && m.authority === "owner") && k !== "system" && k !== "schedule", corrected: m.corrected, ...(k === "agent" && m.author.attempt && ran.get(m.author.attempt) ? { ran: ran.get(m.author.attempt)! } : {}), createdAt: iso(m.at) };
    }),
    files: files.rows.map((f) => z.object({ id: z.string(), name: z.string(), mime: z.string(), size: Num, attempt_id: z.string().nullable() }).transform((x) => {
      const reply = x.attempt_id ? replyOf.get(x.attempt_id) : undefined;
      return { id: x.id, name: x.name, type: x.mime, size: x.size, ...(reply ? { reply } : {}) };
    }).parse(f)),
    parentRef: parent?.rows[0] ? taskRefOf(parent.rows[0]) : null,
    children: kids.rows.map((k) => ({ ...taskRefOf(k), status: z.enum(["open", "waiting_owner", "done", "cancelled"]).parse(k.status) })),
    waiting: w ? { kind: w.kind, wait: w.wait, since: iso(r.updated_at), toOwner: w.kind !== "reply" || w.requester?.kind === "owner", ...(w.write ? { write: w.write } : {}), ...(w.kind === "reply" ? { questions: askForm(z.string().nullable().parse((await tx.query("select c.body from core.effects e join core.work_items wi on wi.workspace_id = e.workspace_id and wi.id = e.work_item join core.comments c on c.workspace_id = e.workspace_id and c.id::text = e.ref_id where e.workspace_id = $1 and e.kind = 'ask' and (wi.task_id = $2 or ($3::text like 'handoff:%' and e.effect_key = substr($3::text, 9) || ':question')) order by e.at desc limit 1", [i.ws, id, w.wait])).rows[0]?.body ?? null) ?? "").questions } : {}) } : null,
    decisions: await decisionRows(tx, i.ws, { task: id, pending: true, limit: 20 }),
    expired: await decisionRows(tx, i.ws, { task: id, expired: true, limit: 5 }),
    ...(c0.key === null ? {} : { questions: (await questionsOf(tx, i.ws, id)).map(questionView) }),
    attempts: attempts.rows.map((a) => z.object({ id: z.string(), name: z.string(), state: z.string(), started_at: z.date(), ended_at: z.date().nullable(), why: z.string().nullable() }).transform((x) => ({ id: x.id, agent: x.name, state: x.state, startedAt: iso(x.started_at), endedAt: isoOrNull(x.ended_at), why: x.why })).parse(a)),
    mergedInto: merged?.rows[0] ? taskRefOf(merged.rows[0]) : null,
    chat: c0.key !== null && c0.name !== null ? { agent: { key: c0.key, name: c0.name }, settled: c0.settled } : null,
    aside: side.rows[0] ? taskRefOf(side.rows[0]) : null,
    asideOf: c0.of_id !== null && c0.of_number !== null && c0.of_title !== null ? { id: c0.of_id, identifier: identifier(c0.of_number), title: c0.of_title } : null,
    modelPaused: modelPausedOut,
    lines: [],
    ...(lineage ? { lineage } : {}),
  };
}
