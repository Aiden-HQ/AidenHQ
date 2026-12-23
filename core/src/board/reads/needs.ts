import { z } from "zod";
import { askForm, type UserId, type WorkspaceId, FAILED, OPEN_TASK } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { NeedRow, Needs } from "../contract.ts";
import { decisionRows, reviewNotes, writeCards } from "./decisions.ts";
import { loadQuestion } from "../../notify/index.ts";
import { dayIn, zoneOr } from "../../schedule/index.ts";
import { questionView } from "./questions.ts";
import { failureFacts, failureOf } from "./failure.ts";
import { identifier, iso, Num, PER_CARD, workdaysBetween } from "./common.ts";
import { blocksAgentWork, taskBucket, taskBucketSql, unarmedSql, BUCKETS } from "../../work/index.ts";

const NeedsRow = z.object({ kind: z.enum(["answer", "approval", "open", "failed", "delivery", "question"]), id: z.string(), since: z.date(), task_id: z.string().nullable(), number: Num.nullable(), title: z.string().nullable(), agent_key: z.string().nullable(), agent_name: z.string().nullable(), extra: z.string().nullable(), wait: z.string().nullable(), fact: z.unknown(), rank: Num, total: Num, asks: Num });
// A delivery row's `wait` holds its write's connection and tool, joined by a dot.

// Not snoozed: a snooze names `task:<id>`, `decision:<id>` or `write:<id>` until a time.
export const awake = (ref: string) => `not exists (select 1 from core.snoozes z where z.workspace_id = $1 and z.user_id = $2 and z.ref = ${ref} and z.until > $3)`;

const firstLine = (t: string) => t.split("\n").map((l) => l.replace(/^[#>*\s-]+|[*_`]+/g, "").trim()).find(Boolean)?.slice(0, 160) ?? "asked you a question";

// Home's one list, in two groups. Ranks 0-2 are what the agents ask of the owner, and only these are counted (the badge, the
// greeting, a teammate's "Needs you"): 0 a module's live question, 1 asks (a reply wait on the owner) and cards (pending
// decisions), 2 failed work awaiting a retry on owner-created tasks, stopped agent work, unknown writes no agent can settle, and
// the owner's own tasks that block agent work, are a raised incident or say no agent can run. Rank 3 is the owner's to-dos: every
// other needs-response task, and after setup the tasks of Today. A task waiting on a decision shows as its card only, and a task
// waiting on another agent's reply is that agent's to answer.
const incident = `exists (select 1 from core.effects x where x.workspace_id = t.workspace_id and x.effect_key = 'incident-task:' || t.id::text)`;
const noComputers = `exists (select 1 from core.task_markers k where k.workspace_id = t.workspace_id and k.task_id = t.id and k.marker = 'core:no-computers')`;
const needsBody = (agent: string, today: string) => `with n as (
    select 'answer' as kind, t.id::text as id, t.updated_at as since, t.id as task_id, t.number, t.title, g.key as agent_key, g.name as agent_name, q.body as extra,
      t.waiting_on->>'wait' as wait, null::jsonb as fact, 1 as rank, null::double precision as ord
    from core.tasks t left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
      -- The question is the comment the open ask posted (its effect's ref, by the task the ask's own work item ran on, or the handoff the wait names: a merge moves
      -- comments, not asks), not whatever an agent said since; an imported wait has no ask,
      -- so its question is the last outside comment. A live ask's effect is pruned with its run after 62 days, but the comment stays, so
      -- fall back to the assignee's own last comment. A wait with no question at all is not an ask.
      join lateral (select body from (
          (select c.body, 0 as rank, e.at from core.effects e join core.work_items wi on wi.workspace_id = e.workspace_id and wi.id = e.work_item
            join core.comments c on c.workspace_id = e.workspace_id and c.id::text = e.ref_id
            where e.workspace_id = t.workspace_id and e.kind = 'ask' and (wi.task_id = t.id or (t.waiting_on->>'wait' like 'handoff:%' and e.effect_key = substr(t.waiting_on->>'wait', 9) || ':question')) order by e.at desc limit 1)
          union all
          (select c.body, 1, c.at from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.authority = 'external' and t.waiting_on->>'wait' like 'import:reply:%' order by c.at desc limit 1)
          union all
          (select c.body, 2, c.at from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.kind = 'comment' and c.authority = 'external'
            and t.assignee_agent_id is not null and c.author->>'agent' = t.assignee_agent_id::text order by c.at desc limit 1)
        ) c order by rank, at desc limit 1) q on btrim(q.body) <> ''
    where t.workspace_id = $1 and t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'owner' and t.merged_into is null and ${awake("'task:' || t.id")}
    union all
    select 'approval', d.id::text, w.created_at, t.id, t.number, t.title, g.key, g.name, w.id::text, null, null, 1, null
    from core.decisions d join core.writes w on w.workspace_id = d.workspace_id and w.id = d.write_id
      left join core.tasks t on t.workspace_id = d.workspace_id and t.id = coalesce(d.task_id, w.task_id) left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
    where d.workspace_id = $1 and d.state = 'pending' and d.expires_at > $3 and ${awake("'decision:' || d.id")}
    union all
    select 'question', q.id::text, q.created_at, t.id, t.number, t.title, g.key, g.name, null, null, null, 0, null
    from core.owner_questions q join core.tasks t on t.workspace_id = q.workspace_id and t.id = q.task_id left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.chat_agent
    where q.workspace_id = $1 and q.state = 'open' and q.expires_at > clock_timestamp() and ${awake("'question:' || q.id")}
    union all
    select 'open', t.id::text, t.updated_at, t.id, t.number, t.title, null, null, o.why, null, null,
      case when o.why is null then 3 else 2 end, case when o.why is null then t.bucket_rank end
    from core.tasks t cross join lateral (select case when ${incident} then 'incident' when ${blocksAgentWork("t")} or ${noComputers} then 'blocker' end as why) o
    where t.workspace_id = $1 and t.assignee_user_id = $2 and t.status = 'open' and t.merged_into is null and ${awake("'task:' || t.id")}
      and (o.why is not null or (not ('waiting-on' = any(t.labels)) and ('needs-response' = any(t.labels)
        or (${taskBucketSql("t", today)} = 'today' and exists (select 1 from core.workspaces w where w.id = $1 and w.onboarded_at is not null)))))
    union all
    -- An agent's task of the owner's own that stopped with nothing armed: told here once, with no page (work/unarmed.ts).
    select 'open', t.id::text, e.at, t.id, t.number, t.title, g.key, g.name, null, null, f.fact, 2, null
    from (${unarmedSql("$1", null, true)}) u join core.tasks t on t.workspace_id = $1 and t.id = u.task
      join core.agents g on g.workspace_id = t.workspace_id and g.id = u.agent
      join core.effects e on e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || u.item and e.result->>'to' = 'owner'
      left join lateral (select ${failureFacts("a")} as fact from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id order by a.started_at desc limit 1) f on true
    where ${awake("'task:' || t.id")}
    union all
    -- One row per task however many runs of it wait for a retry.
    (select distinct on (t.id) 'failed', t.id::text, coalesce(f.at, t.updated_at), t.id, t.number, t.title, g.key, g.name, f.why, null, f.fact, 2, null
    from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
      left join lateral (select coalesce(a.ended_at, a.started_at) as at, a.why, ${failureFacts("a")} as fact from core.attempts a
        where a.workspace_id = t.workspace_id and a.task_id = t.id and a.state = 'failed' order by a.started_at desc limit 1) f on true
    where p.workspace_id = $1 and ${FAILED("p")} and t.status = 'open' and t.created_by->>'kind' = 'user' and t.merged_into is null and ${awake("'task:' || t.id")}
      and (${agent}::text is null or g.key = ${agent})
    order by t.id)
    union all
    -- An unknown write the owner was asked about, or one whose checks ended with no open task an agent holds. A system receipt
    -- is never the owner's, nor a write closed unverified.
    select 'delivery', x.id::text, coalesce(x.owner_needed_at, x.proof_ended_at), t.id, t.number, t.title, g.key, g.name, x.id::text, x.connection || '.' || x.tool, null, 2, null
    from core.writes x left join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
      left join core.agents g on g.workspace_id = x.workspace_id and g.id = x.agent_id
    where x.workspace_id = $1 and x.state = 'unknown' and x.origin->>'kind' is distinct from 'system' and x.closed_at is null
      and (x.owner_needed_at is not null or (x.proof_ended_at is not null and not (t.assignee_agent_id is not null and ${OPEN_TASK("t")})))
      and ${awake("'write:' || x.id")}
  )`;
// `$8` widens the page by the number of asks: the first read holds every ask, then `limit` to-dos.
const NEEDS = `${needsBody("$6", "$7")} select *, count(*) over () as total, count(*) filter (where rank < 3) over () as asks from n where ($6::text is null or agent_key = $6)
  order by rank, ord nulls last, since desc, id offset $4 limit $5 + case when $8 then (select count(*) from n where rank < 3 and ($6::text is null or agent_key = $6)) else 0 end`;
const NEEDS_COUNT = `${needsBody("$4", "$5")} select count(*) as total, count(*) filter (where rank < 3) as asks from n where ($4::text is null or agent_key = $4)`;

const TASK_FACTS = `select t.id, t.labels, t.bucket, t.bucket_since::text as bucket_since, t.plan_on::text as plan_on, p.name as project,
    coalesce(m.url, t.conversation_url) as url, coalesce(m.connection, nullif(split_part(t.conversation, '|', 1), '')) as connection
  from core.tasks t left join core.projects p on p.workspace_id = t.workspace_id and p.id = t.project_id
    left join lateral (select evidence->'origin'->>'url' as url, evidence->'origin'->>'connection' as connection from core.task_markers
      where workspace_id = t.workspace_id and task_id = t.id and evidence->'origin'->>'url' is not null order by (role = 'owner') desc, marker limit 1) m on true
  where t.workspace_id = $1 and t.id = any($2::uuid[])`;
const TaskFacts = z.object({ id: z.string(), labels: z.array(z.string()), bucket: z.enum(BUCKETS).nullable(), bucket_since: z.string().nullable(), plan_on: z.string().nullable(), project: z.string().nullable(), url: z.string().nullable(), connection: z.string().nullable() });
type Facts = z.infer<typeof TaskFacts>;

const WANTED = { retry: "Try again, or comment with what to change", connection: "Reconnect it, then try again", signin: "Sign in again, then try again", credit: "Add credit, then try again", limit: "Raise the limit, then try again" } as const;
const sentence = (says: string, wanted: string) => `${says}. ${wanted}`;
const timesWords = (n: number) => (n < 2 ? "failed" : n === 2 ? "failed twice" : `failed ${n} times`);

/** A to-do's chip and how long it has been carried in Today. */
function todoFacts(f: Facts | undefined, today: string) {
  if (!f) return {};
  const chip = f.project ?? f.labels.find((l) => l !== "daily-brief" && l !== "needs-response");
  const carried = taskBucket({ assignee_user_id: "me", plan_on: f.plan_on, bucket: f.bucket }, today) === "today" && f.bucket_since ? workdaysBetween(f.bucket_since, today) : 0;
  return { ...(chip ? { chip } : {}), ...(carried > 0 ? { carried } : {}) };
}

/** What waits on the owner. `agentKey` narrows it to the needs the board attributes to one agent, with `total` over all of them. `everyAsk`: the page is every ask and then `limit` to-dos. */
export async function needs(tx: Tx, ws: WorkspaceId, user: UserId, now: Date, page: { offset: number; limit: number; everyAsk?: boolean } = { offset: 0, limit: PER_CARD }, agentKey: string | null = null): Promise<Needs> {
  const zone = (await tx.query("select value from core.settings where workspace_id = $1 and key = 'timezone'", [ws])).rows[0]?.value;
  const today = dayIn(zoneOr(zone), now);
  const { rows } = await tx.query(NEEDS, [ws, user, now, page.offset, page.limit, agentKey, today, page.everyAsk ?? false]);
  const list = rows.map((r) => NeedsRow.parse(r));
  const writes = list.filter((r) => (r.kind === "approval" || r.kind === "delivery") && r.extra).map((r) => z.string().parse(r.extra));
  const decisions = new Map((await decisionRows(tx, ws, { ids: list.filter((r) => r.kind === "approval" && r.extra).map((r) => z.string().parse(r.extra)), limit: Math.max(1, list.length) })).map((d) => [d.id, d]));
  const cards = await writeCards(tx, ws, writes);
  const notes = await reviewNotes(tx, ws, writes);
  const facts = new Map((await tx.query(TASK_FACTS, [ws, list.flatMap((r) => r.task_id ?? [])])).rows.map((r) => TaskFacts.parse(r)).map((f) => [f.id, f]));
  const out: NeedRow[] = [];
  for (const r of list) {
    const task = r.task_id && r.number !== null && r.title !== null ? { id: r.task_id, identifier: identifier(r.number), title: r.title } : null;
    const agent = r.agent_key && r.agent_name ? { key: r.agent_key, name: r.agent_name } : null;
    const since = iso(r.since);
    const card = r.extra ? cards.get(r.extra) : undefined;
    const f = r.task_id ? facts.get(r.task_id) : undefined;
    // A module's question is answered here and in its chat: it names no source.
    const link = f?.url && r.kind !== "question" ? { url: f.url, connection: f.connection } : null;
    const base = { group: r.rank < 3 ? ("ask" as const) : ("todo" as const), link, since, agent };
    if (r.kind === "approval") {
      const decision = r.extra ? decisions.get(r.extra) : undefined;
      if (decision && card) out.push({ ...base, kind: "approval", id: r.id, task, decision, card, note: (r.extra && notes.get(r.extra)) || null, title: card.title, why: card.waits });
    } else if (task && r.kind === "answer") {
      const form = askForm(r.extra ?? "");
      const asked = form.questions[0]?.question ?? form.text;
      out.push({ ...base, kind: "answer", id: r.id, wait: r.wait ?? "", task, question: { text: form.text, untrusted: true }, options: form.options, questions: form.questions, title: asked, why: asked === form.text ? "asked you a question" : firstLine(form.text) });
    }
    else if (task && r.kind === "open" && agent) {
      const failed = failureOf(r.fact);
      out.push({ ...base, kind: "open", id: r.id, task, title: `${task.title}: stopped before finishing`, why: sentence(failed?.says ?? "nothing will restart it", "Tell it to carry on, or close it") });
    } else if (task && r.kind === "open") {
      const why = r.extra === "incident" ? "raised to you: the agents could not settle it" : r.extra === "blocker" ? "agent work is waiting on this" : "yours to do";
      out.push({ ...base, kind: "open", id: r.id, task, title: task.title, why, ...(r.rank === 3 ? todoFacts(f, today) : {}) });
    } else if (task && agent && r.kind === "failed") {
      const failed = failureOf(r.fact);
      out.push({ ...base, agent, kind: "failed", id: r.id, task, why: sentence(failed?.says ?? "the run did not finish", WANTED[failed?.fix ?? "retry"]), title: `${task.title} ${timesWords(failed?.times ?? 1)}`, detail: r.extra ? { text: r.extra, untrusted: true } : null });
    } else if (task && r.kind === "question") {
      const q = await loadQuestion(tx, ws, r.id);
      if (q) out.push({ ...base, kind: "question", id: r.id, task, question: questionView(q), title: q.text, why: "needs your answer" });
    } else if (r.kind === "delivery" && r.extra && r.wait && card) {
      const dot = r.wait.indexOf(".");
      out.push({ ...base, kind: "delivery", id: r.id, task, write: r.extra, connection: r.wait.slice(0, dot), tool: r.wait.slice(dot + 1), title: card.check, why: "the send was not confirmed" });
    }
  }
  // Past the last row the window counts are gone with the rows: count again so a late page still says how many there are.
  const counted = list[0] ?? (page.offset ? z.object({ total: Num, asks: Num }).parse((await tx.query(NEEDS_COUNT, [ws, user, now, agentKey, today])).rows[0]) : { total: 0, asks: 0 });
  return { total: counted.total, asks: counted.asks, rows: out };
}
