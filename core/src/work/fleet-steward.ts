import { LINK_MAX, type LinkedFact, type LinkedTask } from "@aidenhq/core-sdk/official";
import { z } from "zod";
import type { Tx } from "../store/index.ts";
import { DAY, HOUR } from "./fleet-detector.ts";
import { ASKED_MS, fleetStatus, STEWARD_SKIPS } from "./fleet.ts";
import type { ModuleGate } from "./subscribe/deliver.ts";
import { errText, AGENT_ENDED, AGENT_FAILED, CLOSED_TASK, OPEN_TASK } from "../kinds/index.ts";
import { FAILURE_KEY } from "./failure-key.ts";

// The settler's own reads beyond `fleet_status`: the cards that reached the owner, the review due list and record, and the owner-task recheck.
// Code decides who is due and what to recheck; judging stays with the agent.


// ---- The cards that reached the owner.

const CARDS_PAGE_CHARS = 12_000;
const REASON_CHARS = 600;

const Card = z.object({
  id: z.string(),
  connection: z.string(),
  tool: z.string(),
  state: z.string(),
  stale: z.boolean(),
  task: z.coerce.number().nullable(),
  filer: z.string().nullable(),
  filer_name: z.string().nullable(),
  reason: z.string().nullable(),
  owner_reason: z.string().nullable(),
  decided_by: z.unknown(),
  via: z.string().nullable(),
  reached_owner_at: z.date(),
  created_at: z.date(),
  decided_at: z.date().nullable(),
});

/**
 * The decisions put to the owner (an agent's write the reviewer escalated, or one the install's autonomy has the owner decide),
 * newest first by when they reached the owner, `limit` a page from after decision `after`. The owner's own actions open no
 * decision, so none is here.
 */
export async function ownerCards(tx: Tx, ws: string, after: string | undefined, limit: number) {
  const { rows } = await tx.query(
    `with c as (
       select d.id::text as id, w.connection, w.tool, d.state, d.stale, t.number as task, g.key as filer, g.name as filer_name,
              -- The reviewer's reason is the opening's (the owner's decision overwrites the row's own); the owner's reason is theirs.
              coalesce(o.body->>'reason', case when d.state = 'pending' then d.reason end) as reason,
              case when d.state in ('approved', 'rejected') then d.reason end as owner_reason, d.decided_by, d.via,
              coalesce(o.at, w.created_at) as reached_owner_at, w.created_at, m.at as decided_at
       from core.decisions d join core.writes w on w.workspace_id = d.workspace_id and w.id = d.write_id
       left join core.tasks t on t.workspace_id = d.workspace_id and t.id = d.task_id
       left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
       left join events.log o on o.workspace_id = d.workspace_id and o.source = 'core' and o.source_id = 'decision.opened:' || d.id::text
       left join events.log m on m.workspace_id = d.workspace_id and m.source = 'core' and m.source_id = 'decision.made:' || d.id::text
       where d.workspace_id = $1 and (w.origin is null or w.origin->>'kind' <> 'owner'))
     select * from c where $2::text is null or (reached_owner_at, id) < (select reached_owner_at, id from c where id = $2)
     order by reached_owner_at desc, id desc limit $3`,
    [ws, after ?? null, limit + 1],
  );
  const cards = rows.slice(0, limit).map((r) => {
    const x = Card.parse(r);
    const decider = z.object({ user: z.string() }).or(z.object({ device: z.string() })).or(z.object({ channel: z.string() })).nullable().catch(null).parse(x.decided_by ?? null);
    return {
      id: x.id,
      tool: `${x.connection}.${x.tool}`,
      state: x.stale ? "cleared as stale" : x.state,
      task: x.task,
      filed_by: x.filer,
      sentence: `${x.filer_name ?? "An agent"} wants to ${x.tool} on ${x.connection}`,
      reason: x.reason?.slice(0, REASON_CHARS) ?? null,
      ...(x.owner_reason ? { owner_reason: x.owner_reason.slice(0, REASON_CHARS) } : {}),
      decided_by: decider ? (x.via ? `the owner (${x.via})` : "the owner") : null,
      reached_owner_at: x.reached_owner_at.toISOString(),
      created_at: x.created_at.toISOString(),
      decided_at: x.decided_at?.toISOString() ?? null,
    };
  });
  // Whole cards up to a reply that fits one tool result (each reason cut on its own first); the rest is the next page.
  const page: typeof cards = [];
  let size = 100;
  for (const c of cards) {
    size += JSON.stringify(c).length + 1;
    if (page.length && size > CARDS_PAGE_CHARS) break;
    page.push(c);
  }
  const more = page.length < cards.length || rows.length > limit;
  return { cards: page, next: more ? (page.at(-1)?.id ?? null) : null };
}

// ---- The review cadence.

const DUE_CAP = 3;
const NEW_EVERY_RUN = 2 * DAY; // a new agent: every run for its first 2 days
const NEW_DAILY = 9 * DAY; // then daily until day 9
const DAILY = 22 * HOUR; // "daily" on a 6-hour routine: a little slack, or it slips to 30 hours
const WEEKLY = 7 * DAY;
const COOLDOWN = 12 * HOUR; // an inconclusive review retries after this
const LOOKBACK = 14 * DAY; // triggers of a never-reviewed agent, and how far back the log is read

export interface Review { agentId: string; at: string; outcome: "reviewed" | "inconclusive" }
interface DueInput {
  agents: { id: string; key: string; name: string; createdAt?: string | null }[];
  reviews: Review[];
  corrections: { agentId: string; at: string }[];
  flags: { agentId: string; at: string; key: string }[];
  now: number;
  cap?: number;
}
export interface Due { agent_key: string; agent_id: string; name: string; reasons: string[]; last_reviewed: string | null }

/** Who is due, at most `cap`: the oldest weekly review first (a reserved slot), then new and triggered agents (a correction or health-flag change since the last review), then more weekly ones, the caller included. Agents with no first run are skipped; an inconclusive review starts a cooldown and is never the weekly one. */
function dueList(i: DueInput): { due: Due[]; waiting: number } {
  const t = i.now;
  const rows: (Due & { weekly: boolean; other: boolean; since: number; created: number })[] = [];
  for (const a of i.agents) {
    const created = a.createdAt ? Date.parse(a.createdAt) : NaN;
    if (!Number.isFinite(created)) continue;
    const mine = i.reviews.filter((r) => r.agentId === a.id).sort((x, y) => x.at.localeCompare(y.at));
    const latest = mine.at(-1);
    if (latest?.outcome === "inconclusive" && t - Date.parse(latest.at) < COOLDOWN) continue;
    const lastOk = mine.filter((r) => r.outcome === "reviewed").at(-1)?.at ?? null;
    const since = lastOk ? Date.parse(lastOk) : t - LOOKBACK;
    const age = t - created;
    const reasons: string[] = [];
    if (age < NEW_EVERY_RUN) reasons.push("new: every run for its first 2 days");
    else if (age < NEW_DAILY && (!lastOk || t - Date.parse(lastOk) > DAILY)) reasons.push("new: daily until day 9");
    // Weekly is for agents past their first 9 days (a new one has its own cadence and never takes the reserved slot).
    const weekly = age >= NEW_DAILY && (!lastOk || t - Date.parse(lastOk) > WEEKLY);
    if (weekly) reasons.push(lastOk ? "weekly: last review over 7 days ago" : "weekly: never reviewed");
    const corrections = i.corrections.filter((c) => c.agentId === a.id && Date.parse(c.at) > since);
    if (corrections.length) reasons.push(`owner correction since the last review (${corrections.length})`);
    const flags = [...new Set(i.flags.filter((f) => f.agentId === a.id && Date.parse(f.at) > since).map((f) => f.key))];
    if (flags.length) reasons.push(`health flag changed since the last review: ${flags.slice(0, 3).join(", ")}`);
    if (!reasons.length) continue;
    // Ordered by the last record of any outcome: an agent that keeps coming back inconclusive doesn't hog the reserved slot.
    rows.push({ agent_key: a.key, agent_id: a.id, name: a.name, reasons, last_reviewed: lastOk, weekly, other: reasons.length > (weekly ? 1 : 0), since: latest ? Date.parse(latest.at) : -Infinity, created });
  }
  const oldest = (x: (typeof rows)[number], y: (typeof rows)[number]) => x.since - y.since || x.created - y.created || x.agent_key.localeCompare(y.agent_key);
  const weekly = rows.filter((r) => r.weekly).sort(oldest);
  const order = [...weekly.slice(0, 1), ...rows.filter((r) => r.other).sort(oldest), ...weekly.slice(1)];
  const picked = [...new Map(order.map((r) => [r.agent_id, r])).values()].slice(0, i.cap ?? DUE_CAP);
  return { due: picked.map(({ agent_key, agent_id, name, reasons, last_reviewed }) => ({ agent_key, agent_id, name, reasons, last_reviewed })), waiting: rows.length - picked.length };
}

const Flag = z.object({ agent_id: z.string(), key: z.string(), at: z.date() });
const DueAgent = z.object({ id: z.string(), key: z.string(), name: z.string(), created: z.date().nullable() });
const ReviewRow = z.object({ agent_id: z.string(), at: z.date(), outcome: z.enum(["reviewed", "inconclusive"]) });
const AgentAt = z.object({ agent_id: z.string(), at: z.date() });
const Recent = z.object({ agent_key: z.string(), at: z.date(), outcome: z.string(), findings: z.coerce.number(), filed: z.array(z.string()), note: z.string().nullable() });
/** The health flags held per agent, read from the runs themselves: the agent's last 3 ended runs all failed
 * (`failing`), or one task's runs ended the same way 3 times within 30 minutes (`repeat`). Each at its newest run's end. */
async function healthFlags(tx: Tx, ws: string, since: Date): Promise<{ agentId: string; at: string; key: string }[]> {
  const { rows } = await tx.query(
    `select a.id as agent_id, 'failing' as key, max(x.ended_at) as at from core.agents a
       join lateral (select state, ended_at from core.attempts x where x.workspace_id = a.workspace_id and x.agent_id = a.id and ${AGENT_ENDED("x")} order by x.ended_at desc limit 3) x on true
       where a.workspace_id = $1 and a.enabled group by a.id having count(*) = 3 and bool_and(x.state = 'failed') and max(x.ended_at) > $2
     union all
     select x.agent_id, 'repeat:#' || t.number, max(x.ended_at) from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
       where x.workspace_id = $1 and ${AGENT_FAILED("x")} and x.ended_at > $2
         and exists (select 1 from core.attempts y where y.workspace_id = x.workspace_id and y.task_id = x.task_id and ${AGENT_FAILED("y")} and ${FAILURE_KEY("y")} is not distinct from ${FAILURE_KEY("x")}
                       and y.ended_at between x.ended_at - interval '30 minutes' and x.ended_at
                     having count(*) >= 3)
       group by x.agent_id, t.number`,
    [ws, since],
  );
  return rows.map((r) => Flag.parse(r)).map((r) => ({ agentId: r.agent_id, key: r.key, at: r.at.toISOString() }));
}

/** The agents to review this run: enabled, non-internal agents with a first run (the caller included), each one's age
 * from its first run, the caller's own review log, the owner's corrections on each agent's tasks and its health flags. */
export async function coachDue(tx: Tx, ws: string, caller: string, now: Date) {
  const t = now.getTime();
  // The durable first run survives attempt retention; retained attempts cover runs from before the marker.
  const agents = (
    await tx.query(
      `select a.id, a.key, a.name, least(a.first_run_at, (select min(x.started_at) from core.attempts x where x.workspace_id = a.workspace_id and x.agent_id = a.id)) as created
       from core.agents a where a.workspace_id = $1 and a.enabled and not a.internal order by a.key`,
      [ws],
    )
  ).rows.map((r) => DueAgent.parse(r)).map((r) => ({ id: r.id, key: r.key, name: r.name, createdAt: r.created?.toISOString() ?? null }));
  const reviews = (
    await tx.query("select agent_id, at, outcome from core.agent_reviews where workspace_id = $1 and by_agent = $2 and at > $3", [ws, caller, new Date(t - 2 * LOOKBACK)])
  ).rows.map((r) => ReviewRow.parse(r)).map((r) => ({ agentId: r.agent_id, at: r.at.toISOString(), outcome: r.outcome }));
  // A correction counts against the agent whose reply it corrects, else the task's agent when it was made.
  const corrections = (
    await tx.query(
      `select coalesce(r.author->>'agent', t.assignee_agent_id::text) as agent_id, c.at from core.corrections c
       join core.tasks t on t.workspace_id = c.workspace_id and t.id = c.task_id
       left join core.comments r on r.workspace_id = c.workspace_id and r.id = c.reply_id and r.author->>'kind' = 'agent'
       where c.workspace_id = $1 and c.at > $2 and coalesce(r.author->>'agent', t.assignee_agent_id::text) is not null`,
      [ws, new Date(t - LOOKBACK)],
    )
  ).rows.map((r) => AgentAt.parse(r)).map((r) => ({ agentId: r.agent_id, at: r.at.toISOString() }));
  const flags = await healthFlags(tx, ws, new Date(t - LOOKBACK));
  return dueList({ agents, reviews, corrections, flags, now: t });
}

const REVIEWS_PAGE = 30;
/** The caller's own review records of the last 7 days, newest first, a page of 30 before the record time `before`: what the weekly
 * digest reports. */
export async function reviewHistory(tx: Tx, ws: string, caller: string, now: Date, before?: Date) {
  const { rows } = await tx.query(
    `select a.key as agent_key, r.at, r.outcome, r.findings, r.filed, r.note from core.agent_reviews r join core.agents a on a.workspace_id = r.workspace_id and a.id = r.agent_id
     where r.workspace_id = $1 and r.by_agent = $2 and r.at > $3 and ($4::timestamptz is null or r.at < $4) order by r.at desc limit ${REVIEWS_PAGE + 1}`,
    [ws, caller, new Date(now.getTime() - 7 * DAY), before ?? null],
  );
  const reviews = rows.slice(0, REVIEWS_PAGE).map((r) => Recent.parse(r)).map((r) => ({ ...r, at: r.at.toISOString() }));
  return { reviews, ...(rows.length > REVIEWS_PAGE ? { more_before: reviews.at(-1)?.at } : {}) };
}

type ReviewRecord = { agent_key: string; outcome: "reviewed" | "inconclusive"; findings: number; filed: string[]; window_from?: string | undefined; window_to?: string | undefined; note?: string | undefined };

/** One finished review on the caller's log, once per agent per run: a second record of the same agent in the same run is refused. */
export async function recordReview(tx: Tx, ws: string, by: { agent: string; attempt: string }, r: ReviewRecord): Promise<{ recorded: true; agent_key: string; outcome: string } | { refused: string }> {
  const a = z.object({ id: z.string(), key: z.string() }).optional().parse((await tx.query("select id, key from core.agents where workspace_id = $1 and key = $2", [ws, r.agent_key.trim()])).rows[0]);
  if (!a) return { refused: `no agent with key "${r.agent_key.slice(0, 60)}"` };
  const iso = (v: string | undefined) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);
  const note = r.note ? r.note.replace(/\s+/g, " ").replace(/<!--|-->/g, "").slice(0, 300) : null;
  const ins = await tx.query(
    `insert into core.agent_reviews (workspace_id, agent_id, attempt_id, by_agent, outcome, findings, filed, window_from, window_to, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict do nothing`,
    [ws, a.id, by.attempt, by.agent, r.outcome, Math.max(0, Math.floor(r.findings)), r.filed, iso(r.window_from), iso(r.window_to), note],
  );
  if (!ins.rowCount) return { refused: `this run already recorded its review of ${a.key}: once per agent per run` };
  return { recorded: true, agent_key: a.key, outcome: r.outcome };
}

// ---- The owner-task recheck.

const RECHECK = { batch: 20, untouchedMs: 2 * DAY } as const;
/** How long the event log keeps a task's events (the scheduler's retention). */
const EVENTS_KEPT_MS = 14 * DAY;
/** Labels of owner tasks that are not asks (reports, briefs, chats, settings changes, recurring work): never rechecked. */
const NOT_ASKS = ["report", "daily-brief", "chat", "settings-change", "recurring"];
/** Every address in a task's words, as a module is asked to recognise them (a trailing full stop or bracket is not part of one). */
const LINK = /https?:\/\/[^\s<>"'`\])]+/g;
const trimLink = (u: string) => u.replace(/[.,;:!?]+$/, "");
/** The `PR:` line an agent files on a task whose ask is to review, approve or merge that one item: its outcome finishes the task. */
const PR_LINE = /^PR:\s*(https?:\/\/[^\s<>"'`\])]+)/m;
/** The addresses sent to the modules at most, per task: the `PR:` line's first. */
const LINKS_ASKED = 12;
/** The items shown per task at most. */
const LINKS_SHOWN = 3;
/** What finishes the task's ask, given its title: a merge ask only the merge, an approve ask an approval, a review ask any
 * owner review, `further` an ask that also names other work (a deployment, an announcement): neither the review nor the merge
 * settles it, and any other ask (`other`) only the item's merge or withdrawal. When the title names more than one of review,
 * approve and merge, the strictest wins ("Review and merge" closes only on the merge). */
const ACTION = /^(?:also |to )?(?:deploy|ship|release|announce|notify|tell|post|send|publish|roll|verify|test|update|close|file|open|fix|check|document|write|run|restart|rebase|backport|tag|comment|reply|email|ping|monitor|confirm|schedule|cut|bump|clean|delete|remove|enable|disable|migrate|build|create|add|follow|share)\b/;
const askOf = (title: string): "merge" | "approve" | "review" | "further" | "other" => {
  const t = title.toLowerCase();
  const compound = /\b(?:and|then|before|after|once)\b|[&,;]/;
  // A clause that starts another action (not a noun joined by "and", as in "the frontend and backend fix") is further work.
  if (t.split(compound).some((c) => ACTION.test(c.trim()) && !/\b(merge|review|approv)/.test(c))) return "further";
  if (/\bmerge\b/.test(t)) return "merge";
  // An ask that also says to do something after (a conjunction or a list) is not settled by the review or approval alone.
  if (compound.test(t)) return "other";
  if (/\bapprov/.test(t)) return "approve";
  return /\breviews?\b/.test(t) ? "review" : "other";
};

/** The ask's own line: the title, or the first line of the body when the title is a cut of it (a long first line leads the body whole, see `taskTitle`). */
const askLine = (title: string, body: string): string => {
  const first = body.split(/\r\n|[\n\r\u2028\u2029]/)[0] ?? "";
  return title.endsWith("...") && first.startsWith(title.slice(0, -3)) ? first : title;
};

const Recheck = z.object({ id: z.string(), number: z.coerce.number(), title: z.string(), body: z.string(), status: z.string(), updated_at: z.date(), created_at: z.date(), by_kind: z.string().nullable(), reopened_at: z.date().nullable() });
const ELIGIBLE = `t.workspace_id = $1 and u.role = 'owner' and ${OPEN_TASK("t")} and t.merged_into is null and t.schedule_id is null and t.chat_agent is null
  and t.updated_at < $2 and not (t.labels && $3::text[])
  and not exists (select 1 from core.snoozes z where z.workspace_id = t.workspace_id and z.user_id = u.id and z.ref = 'task:' || t.id::text and z.until > $4)`;

/** How many of the owner's tasks are eligible for `ownerRecheck` now (the routine's pre-check): a read that stamps nothing. */
async function ownerRecheckDue(tx: Tx, ws: string, now: Date): Promise<number> {
  const params = [ws, new Date(now.getTime() - RECHECK.untouchedMs), NOT_ASKS, now];
  const { rows } = await tx.query(`select count(*) as n from core.tasks t join core.users u on u.workspace_id = t.workspace_id and u.id = t.assignee_user_id where ${ELIGIBLE}`, params);
  return Number(rows[0]?.n ?? 0);
}

/**
 * The next slice of the owner's open tasks to recheck: at most 20, each untouched for 48 hours, least recently checked first
 * (never checked first of all), then oldest, stamped as checked now (off the task, so a check is never a touch). Each carries
 * the PRs it links (the `PR:` line an agent filed first, `asks: true`, then other links; three at most) and what finishes its ask.
 * `due` counts every task eligible now.
 */
export async function ownerRecheck(tx: Tx, ws: string, now: Date): Promise<RecheckSlice> {
  const params = [ws, new Date(now.getTime() - RECHECK.untouchedMs), NOT_ASKS, now];
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.body, t.status, t.updated_at, t.created_at, t.created_by->>'kind' as by_kind, count(*) over () as due,
            (select max(l.at) from events.log l where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'task.reopened') as reopened_at
     from core.tasks t join core.users u on u.workspace_id = t.workspace_id and u.id = t.assignee_user_id
     left join core.owner_rechecks c on c.workspace_id = t.workspace_id and c.task_id = t.id
     where ${ELIGIBLE}
     order by c.checked_at nulls first, t.updated_at limit ${RECHECK.batch}`,
    params,
  );
  const due = Number(rows[0]?.due ?? 0);
  const picked = rows.map((r) => Recheck.parse(r));
  // Closed tasks leave the record; the picked ones are stamped now, so the next run takes the next slice.
  await tx.query(`delete from core.owner_rechecks c using core.tasks t where c.workspace_id = $1 and t.workspace_id = c.workspace_id and t.id = c.task_id and ${CLOSED_TASK("t")}`, [ws]);
  if (picked.length)
    await tx.query(
      "insert into core.owner_rechecks (workspace_id, task_id, checked_at) select $1, unnest($2::uuid[]), $3 on conflict (workspace_id, task_id) do update set checked_at = excluded.checked_at",
      [ws, picked.map((p) => p.id), now],
    );
  const tasks = picked.map((i) => {
    const agentFiled = i.by_kind === "agent";
    const line = agentFiled ? PR_LINE.exec(i.body)?.[1] : undefined;
    const asks = line ? trimLink(line) : undefined;
    const found = `${i.title}\n${i.body}`.matchAll(LINK);
    const links = [...new Set([...(asks ? [asks] : []), ...[...found].map((m) => trimLink(m[0]))])].filter((u) => u.length <= LINK_MAX).slice(0, LINKS_ASKED);
    return {
      task: i.number,
      title: i.title.slice(0, 120),
      status: i.status,
      idle_days: Math.floor((now.getTime() - i.updated_at.getTime()) / DAY),
      filed_by: agentFiled ? "agent" : i.by_kind === "user" ? "user" : (i.by_kind ?? "unknown"),
      ...(i.reopened_at ? { reopened_at: i.reopened_at.toISOString() } : {}),
      // The event history is kept 14 days: an older task with no reopen in it may have been reopened before that, so its ask time is unknown.
      asked_at: i.reopened_at ? i.reopened_at.toISOString() : now.getTime() - i.created_at.getTime() <= EVENTS_KEPT_MS ? i.created_at.toISOString() : null,
      finishes: askOf(askLine(i.title, i.body)),
      ...(asks ? { asks } : {}),
      links,
    };
  });
  // The owner's accounts as the connections' modules reported them (the vendor's own name for each), so a skill can tell which
  // review, comment or author on a linked item is the owner's.
  const accounts = (await tx.query("select connection, account, identity, is_default from core.connection_accounts where workspace_id = $1 and identity is not null order by connection, is_default desc, account", [ws])).rows.map((r) => z.object({ connection: z.string(), account: z.string(), identity: z.string(), is_default: z.boolean() }).parse(r));
  return { tasks, due, stamped_at: now.toISOString(), owner_accounts: accounts.map(({ connection, account, identity, is_default }) => ({ connection, account, identity, ...(is_default ? { default: true } : {}) })) };
}

/** The slice as the step journal gives it back. */
export const RecheckSlice = z.object({
  tasks: z.array(z.object({ task: z.number(), title: z.string(), status: z.string(), idle_days: z.number(), filed_by: z.string(), reopened_at: z.string().optional(), asked_at: z.string().nullable(), finishes: z.enum(["merge", "approve", "review", "further", "other"]).catch("other"), asks: z.string().optional(), links: z.array(z.string()).catch([]) })),
  due: z.number(),
  stamped_at: z.string().catch(""),
  owner_accounts: z.array(z.object({ connection: z.string(), account: z.string(), identity: z.string(), default: z.boolean().optional() })).catch([]),
});
export type RecheckSlice = z.infer<typeof RecheckSlice>;
const ts = (v: string | undefined) => (v ? Date.parse(v) : NaN);

/** What the modules said of the items a slice's tasks link to, and the task's own `close` and `cancel` it gives. */
export function recheckRows(slice: RecheckSlice, said: { items: Map<number, LinkedFact[]>; unread?: Map<number, string[]>; unavailable?: string | undefined }) {
  const rows = slice.tasks.map((t) => {
    const facts = (said.items.get(t.task) ?? []).slice(0, LINKS_SHOWN);
    // The `PR:` line's item first (the one that asks), then the others.
    const ordered = [...facts.filter((f) => f.url === t.asks), ...facts.filter((f) => f.url !== t.asks)];
    const own = ordered.find((f) => f.url === t.asks);
    // A merge or close the owner reopened the task before is stale evidence: only one after the ask counts, and with the ask time unknown none does.
    const asked = ts(t.asked_at ?? undefined);
    const reopened = ts(t.reopened_at);
    // The latest review the ask accepts: an approve ask takes the owner's latest approval even when a comment came after it, a review ask the owner's latest of any kind, a merge ask none.
    const reviewed = own && !Number.isNaN(asked) && (t.finishes === "approve" || t.finishes === "review") ? own.reviews?.find((r) => (t.finishes === "approve" ? r.state === "approved" : true) && ts(r.at) >= asked) : undefined;
    const merged = t.finishes !== "further" && own?.state === "merged" && own.merged_at && !Number.isNaN(asked) && ts(own.merged_at) >= asked && (Number.isNaN(reopened) || ts(own.merged_at) > reopened) ? own : undefined;
    const withdrawn = t.finishes !== "further" && own?.state === "closed" && own.closed_at && !merged && !reviewed && !Number.isNaN(asked) && ts(own.closed_at) >= asked ? own : undefined;
    const { links: _links, asks: _asks, finishes, ...row } = t;
    return {
      ...row,
      ...(ordered.length ? { links: ordered.map((f) => ({ ...f, ...(f.url === t.asks ? { asks: true } : {}) })), finishes } : {}),
      ...(reviewed && own ? { close: `${own.url} reviewed by the owner at ${reviewed.at} (${reviewed.state})` } : merged && own ? { close: `${own.url} merged ${merged.merged_at}` } : {}),
      ...(withdrawn && own ? { cancel: `${own.url} was closed without merging at ${withdrawn.closed_at}` } : {}),
      ...(said.unread?.get(t.task)?.length ? { links_unread: said.unread.get(t.task) } : {}),
    };
  });
  return fitReply({ tasks: rows, due: slice.due, owner_accounts: slice.owner_accounts, ...(said.unavailable ? { linked_unavailable: said.unavailable } : {}) });
}

/** One tool reply holds this many characters; the evidence around a decisive hint gives way first, newest task first, and no task or hint is dropped. */
const REPLY_MAX = 14_000;
function fitReply<T extends { tasks: { links?: { asks?: boolean; reviews?: unknown }[] }[] }>(out: T): T {
  const over = () => JSON.stringify(out).length > REPLY_MAX;
  for (const step of ["others", "reviews"] as const) {
    for (const t of [...out.tasks].reverse()) {
      if (!over()) return out;
      if (!t.links) continue;
      if (step === "others") t.links = t.links.filter((l) => l.asks);
      else for (const l of t.links) delete l.reviews;
    }
  }
  return out;
}

/** The links of a slice as the modules are asked: tasks with none are left out. */
export const linkedAsks = (slice: RecheckSlice): LinkedTask[] => slice.tasks.filter((t) => t.links.length).map((t) => ({ task: t.task, links: t.links }));

/** What the source said, as the journal keeps it (plain arrays: a step's answer is JSON). */
const SaidJson = z.object({ items: z.array(z.tuple([z.number(), z.array(z.custom<LinkedFact>())])), unread: z.array(z.tuple([z.number(), z.array(z.string())])), skipped: z.array(z.tuple([z.number(), z.array(z.string())])), unavailable: z.string().optional() });
type SaidJson = z.infer<typeof SaidJson>;
/** The linked read as a journaled step's answer: a source that throws is "unavailable", never a thrown step. */
export async function readLinked(ask: (tasks: LinkedTask[]) => Promise<{ items: Map<number, LinkedFact[]>; unread: Map<number, string[]>; skipped: Map<number, string[]>; unavailable?: string | undefined }>, tasks: LinkedTask[]): Promise<SaidJson> {
  try {
    const s = await ask(tasks);
    return { items: [...s.items], unread: [...s.unread], skipped: [...s.skipped], ...(s.unavailable ? { unavailable: s.unavailable } : {}) };
  } catch (err) {
    return { items: [], unread: [], skipped: [], unavailable: errText(err).slice(0, 200) };
  }
}
export function linkedSaid(read: unknown) {
  const j = SaidJson.safeParse(read);
  const s = j.success ? j.data : { items: [], unread: [], skipped: [] };
  return { items: new Map(s.items), unread: new Map(s.unread), skipped: new Map(s.skipped), unavailable: "unavailable" in s ? s.unavailable : undefined };
}

/** Undoes this slice's own check stamp on tasks the source did not reach; a task checked again since keeps its newer stamp. */
export async function unstampRecheck(tx: Tx, ws: string, numbers: number[], stamped: string) {
  await tx.query(
    "delete from core.owner_rechecks c using core.tasks t where c.workspace_id = $1 and t.workspace_id = c.workspace_id and t.id = c.task_id and t.number = any($2) and c.checked_at = $3",
    [ws, numbers, new Date(stamped)],
  );
}

/**
 * What the Steward's routines ask before they file a run (`only_if: { tool: core.fleet_due, nonempty: [...] }`): `lists` names each
 * `fleet_status` list that holds rows the Steward settles, `owner_due` how many of the owner's tasks are eligible for the recheck. Both empty:
 * no model run. The unarmed list is told to whoever asked already, so it never starts one. `dead_events` and `asked` hold rows that can stay
 * for days: they count only when one is newer than the last finished check, or when no check finished in a day, so what is left gets a daily look.
 */
export async function fleetDue(tx: Tx, ws: string, now: Date, o: { gate?: ModuleGate } = {}): Promise<{ lists: string[]; owner_due: number }> {
  const status = await fleetStatus(tx, ws, now, 0, o);
  const checked = z.date().nullable().parse(
    (
      await tx.query(
        `select max(x.started_at) as at from core.schedules s join core.tasks t on t.workspace_id = s.workspace_id and t.schedule_id = s.id
         join core.attempts x on x.workspace_id = t.workspace_id and x.task_id = t.id and x.state = 'done' and x.started_at > $2
         where s.workspace_id = $1 and s.task_template->'only_if' @> '{"tool": "core.fleet_due", "nonempty": ["lists"]}'`,
        [ws, new Date(now.getTime() - DAILY)],
      )
    ).rows[0]?.at,
  );
  const seen = new Set<string>();
  if (checked) {
    if (!status.dead_events.items.some((r) => r.newest > checked)) seen.add("dead_events");
    if (!status.asked.items.some((r) => r.since.getTime() + ASKED_MS >= checked.getTime())) seen.add("asked");
  }
  const lists = Object.entries(status).flatMap(([name, v]) => (!STEWARD_SKIPS.has(name) && !seen.has(name) && typeof v === "object" && v !== null && "items" in v && Array.isArray(v.items) && v.items.length ? [name] : []));
  // A tracked incident still open is looked at too: the run that sees it recovered is what clears it.
  const open = await tx.query(`select 1 from core.effects fx join core.tasks t on t.workspace_id = fx.workspace_id and t.id::text = substr(fx.effect_key, 15) where fx.workspace_id = $1 and fx.effect_key like 'incident-task:%' and ${OPEN_TASK("t")} limit 1`, [ws]);
  if (open.rowCount) lists.push("incidents");
  return { lists, owner_due: await ownerRecheckDue(tx, ws, now) };
}
