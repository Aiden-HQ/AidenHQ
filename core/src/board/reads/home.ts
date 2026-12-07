import { z } from "zod";
import type { UserId, WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { StatusFacts } from "../ports.ts";
import type { GetStarted, Home, NeedRow, Question, SinceItem, Today, Waiting } from "../contract.ts";
import { roster } from "./agents.ts";
import { decisionRows } from "./decisions.ts";
import { Day, identifier, iso, Num } from "./common.ts";

const PER_CARD = 10;
const NeedsRow = z.object({ kind: z.enum(["answer", "approval", "open", "failed", "delivery"]), id: z.string(), since: z.date(), task_id: z.string().nullable(), number: Num.nullable(), title: z.string().nullable(), agent_key: z.string().nullable(), agent_name: z.string().nullable(), extra: z.string().nullable(), total: Num });

// Not snoozed: a snooze names `task:<id>` or `decision:<id>` until a time.
const awake = (ref: string) => `not exists (select 1 from core.snoozes z where z.workspace_id = $1 and z.user_id = $2 and z.ref = ${ref} and z.until > $3)`;

// What waits on the owner: asks (a reply wait on the owner), cards (pending decisions), the owner's tasks labelled
// needs-response, failed work awaiting a retry on owner-created tasks, and handed-back deliveries. A task waiting on a
// decision shows as its card only, and a task waiting on another agent's reply is that agent's to answer.
const NEEDS = `with n as (
    select 'answer' as kind, t.id::text as id, t.updated_at as since, t.id as task_id, t.number, t.title, g.key as agent_key, g.name as agent_name,
      -- The question is the comment the open ask posted (its effect's ref), not whatever an agent said since.
      (select c.body from core.effects e join core.comments c on c.workspace_id = e.workspace_id and c.id::text = e.ref_id
        where e.workspace_id = t.workspace_id and e.kind = 'ask' and c.task_id = t.id order by e.at desc limit 1) as extra
    from core.tasks t left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
    where t.workspace_id = $1 and t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'owner' and t.merged_into is null and ${awake("'task:' || t.id")}
    union all
    select 'approval', d.id::text, w.created_at, t.id, t.number, t.title, g.key, g.name, w.id::text
    from core.decisions d join core.writes w on w.workspace_id = d.workspace_id and w.id = d.write_id
      left join core.tasks t on t.workspace_id = d.workspace_id and t.id = coalesce(d.task_id, w.task_id) left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
    where d.workspace_id = $1 and d.state = 'pending' and d.expires_at > $3 and ${awake("'decision:' || d.id")}
    union all
    select 'open', t.id::text, t.updated_at, t.id, t.number, t.title, null, null, null
    from core.tasks t where t.workspace_id = $1 and t.assignee_user_id = $2 and t.status = 'open' and 'needs-response' = any(t.labels) and t.merged_into is null and ${awake("'task:' || t.id")}
    union all
    select 'failed', t.id::text, coalesce(f.at, t.updated_at), t.id, t.number, t.title, g.key, g.name, f.why
    from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
      left join lateral (select coalesce(a.ended_at, a.started_at) as at, a.why from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.state = 'failed' order by a.started_at desc limit 1) f on true
    where p.workspace_id = $1 and p.failed_rev is not null and p.live_run is null and t.status = 'open' and t.created_by->>'kind' = 'user' and t.merged_into is null and ${awake("'task:' || t.id")}
    union all
    select 'delivery', t.id::text, t.updated_at, t.id, t.number, t.title, g.key, g.name, t.waiting_on->>'write'
    from core.tasks t left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
    where t.workspace_id = $1 and t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'delivery' and t.merged_into is null and ${awake("'task:' || t.id")}
  ) select *, count(*) over () as total from n order by since desc, id offset $4 limit $5`;

// The form an ask offers: `<!-- aidenhq-questions:[{"question","options","multi"?}] -->` in its question, at most four
// questions of five options. An option that reads like an approval is dropped (only a card or the owner's own words
// approve), and a question left without options goes with it.
const QUESTIONS = /<!-- aidenhq-questions:(\[[^\n]*?\]) -->/;
const RawQuestion = z.object({ question: z.string().min(1), options: z.array(z.unknown()), multi: z.boolean().optional() });
// `options` are the ask's first question's own, for one-tap answers; none when that question was dropped.
function askForm(body: string): { text: string; options: string[]; questions: Question[] } {
  const m = QUESTIONS.exec(body);
  const text = body.replace(QUESTIONS, "").trim();
  let raw: unknown;
  try {
    raw = m?.[1] ? JSON.parse(m[1]) : undefined;
  } catch {
    raw = undefined;
  }
  const kept = (Array.isArray(raw) ? raw : []).slice(0, 4).map((q): Question | undefined => {
    const r = RawQuestion.safeParse(q);
    if (!r.success) return undefined;
    const options = r.data.options.filter((o): o is string => typeof o === "string" && o.length > 0 && !/^\s*(apply|approve|reject)\b/i.test(o)).slice(0, 5);
    return options.length ? { question: r.data.question, options, ...(r.data.multi ? { multi: true } : {}) } : undefined;
  });
  const questions = kept.filter((q): q is Question => q !== undefined);
  return { text, options: kept[0]?.options ?? [], questions: questions.length ? questions : [{ question: text, options: [] }] };
}

export async function needs(tx: Tx, ws: WorkspaceId, user: UserId, now: Date, page: { offset: number; limit: number } = { offset: 0, limit: PER_CARD }): Promise<Home["needs"]> {
  const { rows } = await tx.query(NEEDS, [ws, user, now, page.offset, page.limit]);
  const list = rows.map((r) => NeedsRow.parse(r));
  const cards = new Map((await decisionRows(tx, ws, { ids: list.filter((r) => r.kind === "approval" && r.extra).map((r) => z.string().parse(r.extra)), limit: page.limit })).map((d) => [d.id, d]));
  // The wait each ask is on, so an answer to a replaced or answered one is refused as stale.
  const asks = list.filter((r) => r.kind === "answer").map((r) => r.id);
  const waits = new Map(
    (asks.length ? (await tx.query("select id::text as id, waiting_on->>'wait' as wait from core.tasks where workspace_id = $1 and id::text = any($2)", [ws, asks])).rows : []).map((r) => [String(r.id), String(r.wait)]),
  );
  const out: NeedRow[] = [];
  for (const r of list) {
    const task = r.task_id && r.number !== null && r.title !== null ? { id: r.task_id, identifier: identifier(r.number), title: r.title } : null;
    const agent = r.agent_key && r.agent_name ? { key: r.agent_key, name: r.agent_name } : null;
    const since = iso(r.since);
    if (r.kind === "approval") {
      const decision = r.extra ? cards.get(r.extra) : undefined;
      if (decision) out.push({ kind: "approval", id: r.id, since, task, agent, decision });
    } else if (task && r.kind === "answer") {
      const form = askForm(r.extra ?? "");
      out.push({ kind: "answer", id: r.id, wait: waits.get(r.id) ?? "", since, task, agent, question: { text: form.text, untrusted: true }, options: form.options, questions: form.questions });
    }
    else if (task && r.kind === "open") out.push({ kind: "open", id: r.id, since, task, agent });
    else if (task && agent && r.kind === "failed") out.push({ kind: "failed", id: r.id, since, task, agent, why: r.extra ? { text: r.extra, untrusted: true } : null });
    else if (task && r.kind === "delivery" && r.extra) out.push({ kind: "delivery", id: r.id, since, task, agent, write: r.extra });
  }
  // Past the last row the window count is gone with the rows: count again so a late page still says how many there are.
  const total = list[0]?.total ?? (page.offset ? Num.parse((await tx.query(`select count(*) from (${NEEDS.replace(/ offset \$4 limit \$5$/, "")}) c`, [ws, user, now])).rows[0]?.count) : 0);
  return { total, rows: out };
}

async function waiting(tx: Tx, ws: WorkspaceId, user: UserId, now: Date): Promise<Home["waiting"]> {
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.created_at, t.updated_at, count(*) over () as total from core.tasks t
     where t.workspace_id = $1 and t.assignee_user_id = $2 and t.status = 'open' and 'waiting-on' = any(t.labels) and t.merged_into is null and ${awake("'task:' || t.id")}
     order by t.updated_at asc limit ${PER_CARD}`,
    [ws, user, now],
  );
  const list: Waiting[] = [];
  let total = 0;
  for (const x of rows) {
    const r = z.object({ id: z.string(), number: Num, title: z.string(), created_at: z.date(), updated_at: z.date(), total: Num }).parse(x);
    total = r.total;
    list.push({ id: r.id, task: { id: r.id, identifier: identifier(r.number), title: r.title }, ageDays: Math.floor((now.getTime() - r.created_at.getTime()) / Day), quietDays: Math.floor((now.getTime() - r.updated_at.getTime()) / Day) });
  }
  return { total, rows: list };
}

const DIGEST = { "task.done": "done", "task.cancelled": "closed", "notice.owner": "fyi" } as const;

// "Since you last looked": the digest events after the user's seen position. A window that starts before what the log
// still holds is clamped to the retention watermark, and no count is claimed for it.
async function since(tx: Tx, ws: WorkspaceId, user: UserId): Promise<Home["since"]> {
  const kinds = Object.keys(DIGEST);
  const seen = await tx.query("select position from core.user_seen where workspace_id = $1 and user_id = $2", [ws, user]);
  const head = await tx.query("select position, pruned_through from events.heads where workspace_id = $1", [ws]);
  const after = z.coerce.bigint().catch(0n).parse(seen.rows[0]?.position ?? 0);
  const h = z.object({ position: z.coerce.string(), pruned_through: z.coerce.string() }).catch({ position: "0", pruned_through: "0" }).parse(head.rows[0]);
  const clamped = after < BigInt(h.pruned_through);
  const from = clamped ? h.pruned_through : after.toString();
  const { rows } = await tx.query(
    `select l.kind, l.at, l.actor, l.body->>'text' as note, t.id, t.number, t.title, g.key, g.name, count(*) over () as total,
       (l.actor->>'kind' = 'agent' and t.assignee_user_id is not null and t.status in ('done', 'cancelled')
         and not exists (select 1 from events.log n where n.workspace_id = l.workspace_id and n.task_id = l.task_id and n.position > l.position
           and n.kind in ('task.done', 'task.cancelled', 'task.reopened'))) as reopen
     from events.log l left join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
       left join core.agents g on g.workspace_id = l.workspace_id and g.id::text = l.actor->>'agent'
     where l.workspace_id = $1 and l.position > $2 and l.kind = any($3) order by l.position desc limit 30`,
    [ws, from, kinds],
  );
  let total = 0;
  const items: SinceItem[] = [];
  for (const x of rows) {
    const r = z.object({ kind: z.string(), at: z.date(), note: z.string().nullable(), id: z.string().nullable(), number: Num.nullable(), title: z.string().nullable(), key: z.string().nullable(), name: z.string().nullable(), total: Num, reopen: z.boolean().nullable() }).parse(x);
    total = r.total;
    const kind = r.kind === "task.done" || r.kind === "task.cancelled" || r.kind === "notice.owner" ? DIGEST[r.kind] : "fyi";
    // An FYI carries its notice's own text, which an agent or module wrote; otherwise the task's title says what happened.
    const text = kind === "fyi" && r.note ? { text: r.note, untrusted: true } : { text: r.title ?? "", untrusted: false };
    items.push({ text, at: iso(r.at), task: r.id && r.number !== null && r.title !== null ? { id: r.id, identifier: identifier(r.number), title: r.title } : null, agent: r.key && r.name ? { key: r.key, name: r.name } : null, kind, ...(kind !== "fyi" && r.reopen ? { reopen: true as const } : {}) });
  }
  return { position: h.position, from, clamped, total: clamped ? null : total, items };
}

const Look = z.enum(["none", "running", "done", "failed"]);
async function getStarted(tx: Tx, ws: WorkspaceId, user: UserId, f: StatusFacts): Promise<GetStarted> {
  // The recommended teammate is the first enabled agent that holds a tool on a source the owner has connected. Its step is
  // done once it has run; its first look is the latest run of the trial its setup filed (marker `run:trial:<routine>`).
  const { rows } = await tx.query(
    `select g.key, g.name, exists (select 1 from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id) as ran,
       coalesce((select case a.state when 'running' then 'running' when 'done' then 'done' else 'failed' end from core.attempts a
         join core.task_markers m on m.workspace_id = a.workspace_id and m.task_id = a.task_id and m.marker like 'run:trial:%'
         where a.workspace_id = g.workspace_id and a.agent_id = g.id order by a.started_at desc limit 1), 'none') as look from core.agents g
     where g.workspace_id = $1 and g.enabled and exists (select 1 from core.grants x where x.workspace_id = g.workspace_id and x.agent_id = g.id and x.connection = any($2)) order by g.key limit 1`,
    [ws, f.connected],
  );
  const t = z.object({ key: z.string(), name: z.string(), ran: z.boolean(), look: Look }).safeParse(rows[0]);
  const skipped = new Set(z.array(z.string()).catch([]).parse((await tx.query("select skipped from core.get_started where workspace_id = $1 and user_id = $2", [ws, user])).rows[0]?.skipped));
  const state = (done: boolean, id: string) => (done ? ("done" as const) : skipped.has(id) ? ("skipped" as const) : ("todo" as const));
  const steps = [
    { id: "model" as const, state: f.model.ready ? ("done" as const) : ("todo" as const) },
    { id: "teammate" as const, state: state(t.success && t.data.ran, "teammate") },
    { id: "reach" as const, state: state(f.reach.set, "reach") },
  ];
  const finished = (await tx.query("select onboarded_at is not null as done from core.workspaces where id = $1", [ws])).rows[0]?.done === true;
  return { phase: finished || steps.every((s) => s.state !== "todo") ? "done" : "open", steps, model: f.model, teammate: t.success ? { key: t.data.key, name: t.data.name, look: t.data.look } : null, reach: f.reach };
}

// Today's brief: the newest open task carrying the board's `daily-brief` label (marking it read closes it).
async function brief(tx: Tx, ws: WorkspaceId): Promise<Home["brief"]> {
  const { rows } = await tx.query("select id, number from core.tasks where workspace_id = $1 and 'daily-brief' = any(labels) and status not in ('done', 'cancelled') and merged_into is null order by created_at desc limit 1", [ws]);
  const r = z.object({ id: z.string(), number: Num }).safeParse(rows[0]);
  return r.success ? { task: r.data.id, identifier: identifier(r.data.number) } : undefined;
}

type HomeIn = { ws: WorkspaceId; user: UserId; now: Date; status?: StatusFacts | undefined; today?: Today | undefined };
export async function homeRead(tx: Tx, i: HomeIn): Promise<Home> {
  const n = await needs(tx, i.ws, i.user, i.now);
  const b = await brief(tx, i.ws);
  const team = (await roster(tx, i.ws)).filter((a) => a.state !== "paused").map((a) => ({ agent: { key: a.key, name: a.name }, state: a.state }));
  return {
    asOf: iso(i.now),
    greeting: { needs: n.total },
    needs: n,
    ...(b ? { brief: b } : {}),
    waiting: await waiting(tx, i.ws, i.user, i.now),
    since: await since(tx, i.ws, i.user),
    ...(i.today ? { today: i.today } : {}),
    ...(i.status ? { getStarted: await getStarted(tx, i.ws, i.user, i.status) } : {}),
    team,
  };
}
