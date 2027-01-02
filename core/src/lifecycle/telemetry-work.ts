// Product telemetry's daily rollups of owner interactions, work quality and apps (docs/operations/telemetry.md), computed on the
// install for each closed UTC day the kernel's exporter sends (lifecycle/telemetry.ts `usage`). Every join is made here; what
// leaves is fixed codes, counts and bucketed times. Sources are the event log (typed kinds and literal body fields its writers
// record), the decision, notice, comment and task rows, and the spend ledger: never text, names or ids.
// An episode counts in the day it settled, so a closed day reads the same on a resend; `stranded` and `estimates` are a snapshot
// taken when the newest day is sent. Nothing before the consent boundary (`cut`) is counted or measured.
import { z } from "zod";
import { NOT_A_DEFECT, OPEN_TASK, OWNER_AUTHOR_SQL, PARKED } from "../kinds/index.ts";
import { AGE_BUCKETS, NoticeCause, NoticeKind, NoticeState, OwnerChannel, RoutineSkip, SILENT_TRIES, WAIT_BUCKETS } from "../kinds/telemetry.ts";
import type { Tx } from "../store/index.ts";
import { blockedCycles, episodeKey, FAULTS, UNARMED_EVENT, unarmedSql } from "../work/index.ts";

type Db = Pick<Tx, "query">;
type Channel = z.infer<typeof OwnerChannel>;

const DAY_MS = 86_400_000;
const MIN15_MS = 15 * 60_000;
/** How far back an episode settled in a day may have opened (the event log keeps 14 days). */
const LOOKBACK_MS = 14 * DAY_MS;
/** A chat turn is matched to replies within a day. */
const TURN_MS = DAY_MS;

/** Counts per bucket: index i holds values <= bounds[i] (above the previous bound); the last holds everything above. */
export function buckets(bounds: readonly number[], values: number[]): number[] {
  const out: number[] = Array.from({ length: bounds.length + 1 }, () => 0);
  for (const v of values) {
    const i = bounds.findIndex((b) => v <= b);
    out[i === -1 ? bounds.length : i]! += 1;
  }
  return out;
}

const rows = async (db: Db, sql: string, params: unknown[]) => (await db.query(sql, params)).rows;
const inc = <K extends string>(r: Partial<Record<K, number>>, k: K, n = 1) => void (r[k] = (r[k] ?? 0) + n);
const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));
const Time = z.date();
const N = z.coerce.number();

type Ctx = { ws: string; now: number; cut: Date | null; recipe(module: string): boolean };
type Window = { from: Date; to: Date; since: Date };

/** The earliest instant an episode may have started and still count: the consent boundary, or `back` before the day. */
const since = (c: Ctx, from: Date, back: number) => new Date(Math.max(from.getTime() - back, c.cut?.getTime() ?? 0));
const within = (t: Date | null | undefined, w: { from: Date; to: Date }) => !!t && t >= w.from && t < w.to;

/** Which owner channel a log actor or comment author spoke on: the Board (a user), or the official module of the attested connector. */
async function channels(db: Db, ws: string): Promise<(author: unknown) => Channel> {
  const mods = new Map((await rows(db, "select c.name, c.module, m.tier from core.connections c left join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module where c.workspace_id = $1", [ws])).map((r) => [String(r.name), r.tier === "official" ? String(r.module) : null]));
  const Author = z.object({ kind: z.string(), connection: z.string().optional() }).catch({ kind: "other" });
  return (raw) => {
    const a = Author.parse(raw);
    if (a.kind === "user") return "board";
    if (a.kind !== "connector" || !a.connection) return "other";
    const m = mods.get(a.connection);
    return m === "slack" ? "slack" : m === "telegram" || m === "channel-telegram" ? "telegram" : "other";
  };
}

async function asks(db: Db, c: Ctx, w: Window, channelOf: (a: unknown) => Channel) {
  // Each wait on the owner's reply, and what came next on its task: the reply that ended it, or another wait, a reassignment or a
  // close (it ended unanswered: an expired wait logs nothing of its own, so what follows it ends it).
  const found = await rows(
    db,
    `select l.at, n.kind as next, n.at as next_at, n.actor as next_by from events.log l
     left join lateral (select r.kind, r.at, r.actor from events.log r where r.workspace_id = l.workspace_id and r.task_id = l.task_id and r.position > l.position
                          and r.source = 'core' and r.kind in ('task.replied', 'task.waiting_owner', 'task.waiting', 'task.assigned', 'task.done', 'task.cancelled')
                        order by r.position limit 1) n on true
     where l.workspace_id = $1 and l.source = 'core' and l.kind = 'task.waiting_owner' and l.body->>'on' = 'reply' and l.at >= $2 and l.at < $3`,
    [c.ws, w.since, w.to],
  );
  const waits: number[] = [];
  const via: Partial<Record<Channel, number>> = {};
  const out = { opened: 0, unanswered_15m: 0, answered: 0 };
  for (const r of found) {
    const at = Time.parse(r.at);
    const ended = r.next_at ? Time.parse(r.next_at) : null;
    const replied = r.next === "task.replied" ? ended : null;
    if (within(at, w)) out.opened++;
    // Unanswered 15 minutes in: still waiting then (a wait withdrawn before that is no miss).
    const due = new Date(at.getTime() + MIN15_MS);
    if (within(due, w) && due.getTime() <= c.now && (!ended || ended > due)) out.unanswered_15m++;
    if (replied && within(replied, w)) {
      out.answered++;
      waits.push(secs(replied.getTime() - at.getTime()));
      inc(via, channelOf(r.next_by));
    }
  }
  return { ...out, wait_s: buckets(WAIT_BUCKETS, waits), via };
}

const Via = z.enum(["board", "mcp", "device", "channel"]).catch("board");

async function approvals(db: Db, c: Ctx, w: Window) {
  const found = await rows(
    db,
    `select o.at as opened, o.body->>'by' as by, d.state, d.stale, e.at as expired, m.at as made, m.body->>'decision' as decision, m.body->>'via' as via, x.at as cancelled
     from events.log o join core.decisions d on d.workspace_id = o.workspace_id and d.id = split_part(o.source_id, ':', 2)::uuid
     left join events.log m on m.workspace_id = o.workspace_id and m.source = 'core' and m.source_id = 'decision.made:' || d.id::text
     left join events.log x on x.workspace_id = o.workspace_id and x.source = 'core' and x.source_id = 'decision.cancelled:' || d.id::text
     -- An expiry when it was processed: the notice the owner gets of it (writes/record.ts, expire).
     left join events.log e on e.workspace_id = o.workspace_id and e.source = 'core' and e.source_id = 'decision.expired:' || d.id::text
     where o.workspace_id = $1 and o.source = 'core' and o.kind = 'decision.opened' and o.at >= $2 and o.at < $3`,
    [c.ws, w.since, w.to],
  );
  const waits: number[] = [];
  const via: Partial<Record<z.infer<typeof Via>, number>> = {};
  const out = { opened: 0, unanswered_15m: 0, approved: 0, rejected: 0, stale: 0, expired: 0, cancelled: 0 };
  const review = { escalated: 0, overridden: 0, upheld: 0 };
  for (const r of found) {
    const at = Time.parse(r.opened);
    const made = r.made ? Time.parse(r.made) : null;
    const cancelled = r.cancelled ? Time.parse(r.cancelled) : null;
    const expired = r.state === "expired" && r.expired ? Time.parse(r.expired) : null;
    const settled = made ?? cancelled ?? expired;
    const byReviewer = r.by === "reviewer";
    if (within(at, w)) {
      out.opened++;
      if (byReviewer) review.escalated++;
    }
    const due = new Date(at.getTime() + MIN15_MS);
    if (within(due, w) && due.getTime() <= c.now && (!settled || settled > due)) out.unanswered_15m++;
    if (made && within(made, w)) {
      if (r.stale === true) out.stale++;
      else {
        const approve = r.decision === "approve";
        if (approve) out.approved++;
        else out.rejected++;
        if (byReviewer) review[approve ? "overridden" : "upheld"]++;
        waits.push(secs(made.getTime() - at.getTime()));
        inc(via, Via.parse(r.via));
      }
    }
    if (cancelled && !made && within(cancelled, w)) out.cancelled++;
    if (expired && within(expired, w)) out.expired++;
  }
  return { approvals: { ...out, wait_s: buckets(WAIT_BUCKETS, waits), via }, review };
}

/** The owner's chat turns (the first owner message since the agent last spoke) and the first agent reply after each. */
async function replies(db: Db, c: Ctx, w: Window, channelOf: (a: unknown) => Channel) {
  const start = since(c, w.from, TURN_MS);
  const said = await rows(
    db,
    `select c.task_id, c.at, c.author, ${OWNER_AUTHOR_SQL("c.author")} as owner, c.author->>'kind' = 'agent' and c.kind = 'comment' as agent, c.author->>'attempt' as attempt
     from core.tasks t join core.comments c on c.workspace_id = t.workspace_id and c.task_id = t.id
     where t.workspace_id = $1 and t.chat_agent is not null and c.at >= $2 and c.at < $3 order by c.task_id, c.at`,
    [c.ws, start, w.to],
  );
  // A chat reply's notice is recorded once per run that wrote it (work/attempt.ts `chat.reply:<attempt>`, source `core`).
  const keys = [...new Set(said.flatMap((x) => (x.agent === true && typeof x.attempt === "string" ? [`core:chat.reply:${x.attempt}`] : [])))];
  const delivery = new Map((keys.length ? await rows(db, "select source, state from core.notices where workspace_id = $1 and source = any($2)", [c.ws, keys]) : []).map((n) => [String(n.source), String(n.state)]));
  type R = { messages: number; replied: number; unanswered_15m: number; reply_s: number[]; delivered: number; delivery_unknown: number };
  const out: Partial<Record<Channel, R>> = {};
  const of = (ch: Channel) => (out[ch] ??= { messages: 0, replied: 0, unanswered_15m: 0, reply_s: [], delivered: 0, delivery_unknown: 0 });
  let turn: { at: Date; ch: Channel } | null = null;
  let task = "";
  const settle = (reply: Date | null, attempt: unknown = null) => {
    if (!turn) return;
    const r = of(turn.ch);
    const due = new Date(turn.at.getTime() + MIN15_MS);
    if (within(turn.at, w)) r.messages++;
    if (within(due, w) && due.getTime() <= c.now && (!reply || reply > due)) r.unanswered_15m++;
    if (reply && within(reply, w)) {
      r.replied++;
      r.reply_s.push(secs(reply.getTime() - turn.at.getTime()));
      if (turn.ch === "slack" || turn.ch === "telegram") {
        // The reply's delivery, from its own notice (a board reply has none to confirm).
        const state = typeof attempt === "string" ? delivery.get(`core:chat.reply:${attempt}`) : undefined;
        if (state === "delivered") r.delivered++;
        else if (state === "unknown") r.delivery_unknown++;
      }
    }
    turn = null;
  };
  for (const x of said) {
    const t = String(x.task_id);
    if (t !== task) {
      settle(null);
      task = t;
    }
    const at = Time.parse(x.at);
    if (x.owner === true) {
      if (!turn && at >= (c.cut ?? new Date(0))) turn = { at, ch: channelOf(x.author) };
    } else if (x.agent === true) settle(at, x.attempt);
  }
  settle(null);
  return Object.fromEntries(Object.entries(out).map(([k, r]) => [k, { ...r, reply_s: buckets(WAIT_BUCKETS, r.reply_s) }]));
}

/** The notices made the day before `w`'s day, by kind and delivery: a day later each has settled (retries end within the hour). */
async function notices(db: Db, c: Ctx, w: Window) {
  const out: Record<string, Record<string, number>> = {};
  const before = new Date(w.from.getTime() - DAY_MS);
  const from = c.cut && c.cut > before ? c.cut : before;
  // Kinds and states the contract lists only: one added later is left out rather than lose the day's event.
  for (const r of await rows(db, "select kind, state, count(*) as n from core.notices where workspace_id = $1 and created_at >= $2 and created_at < $3 group by 1, 2", [c.ws, from, w.from])) {
    const k = NoticeKind.safeParse(r.kind);
    const st = NoticeState.safeParse(r.state);
    if (k.success && st.success) (out[k.data] ??= {})[st.data] = N.parse(r.n);
  }
  return out;
}

/**
 * The summons whose 24 hours ran out this day: acknowledged ones (the kernel's 👀 was delivered, whatever the source), and those with
 * no answer seen in that time: no delivered write of the agent into the conversation and no delivered reply notice on the task. An
 * agent whose last run in that time ended done and said nothing on the task chose silence (NO_REPLY), so that one is not missing.
 */
async function summons(db: Db, c: Ctx, w: Window) {
  const inTime = (at: string) => `${at} >= s.opened_at and ${at} < s.opened_at + interval '24 hours'`;
  // The messages (signed: a reaction is not one) the agent's runs sent the conversation, and the task's reply notices: tried (any state), and seen delivered in time.
  const sent = `select 1 from core.writes x where x.workspace_id = s.workspace_id and x.agent_id = s.agent_id and x.attempt_id is not null and x.signed is not null and x.args->>'conversation' = s.conversation and ${inTime("x.created_at")}`;
  const noticed = `select 1 from core.notices n left join core.writes x on x.workspace_id = n.workspace_id and x.id = n.write_id where n.workspace_id = s.workspace_id and n.task_id = s.task_id and n.kind = 'reply' and ${inTime("n.created_at")}`;
  const [r] = await rows(
    db,
    `select count(*) as acknowledged, count(*) filter (where
       not exists (${sent} and x.state = 'delivered' and ${inTime("x.updated_at")})
       and not exists (${noticed} and n.state = 'delivered' and ${inTime("x.updated_at")})
       and not (coalesce((select a.state = 'done' from core.attempts a where a.workspace_id = s.workspace_id and a.task_id = s.task_id and a.agent_id = s.agent_id and a.started_at >= s.opened_at and ${inTime("a.ended_at")} order by a.ended_at desc limit 1), false)
         and not exists (${sent} and x.attempt_id in (select a.id from core.attempts a where a.workspace_id = s.workspace_id and a.task_id = s.task_id)) and not exists (${noticed})
         and not exists (select 1 from core.comments m where m.workspace_id = s.workspace_id and m.task_id = s.task_id and m.kind = 'comment' and m.author->>'agent' = s.agent_id::text and ${inTime("m.at")}))
     ) as unconfirmed
     from core.summon_claims s where s.workspace_id = $1 and s.kind = 'summon' and s.reacted_at is not null and s.opened_at >= $2 and s.opened_at < $3`,
    [c.ws, since(c, new Date(w.from.getTime() - DAY_MS), 0), new Date(w.to.getTime() - DAY_MS)],
  );
  return { acknowledged: N.parse(r?.acknowledged ?? 0), unconfirmed_24h: N.parse(r?.unconfirmed ?? 0) };
}

/** A notice's cause, by its producer's key (`core.notices.source`); the first that matches. */
const CAUSES: [RegExp, NoticeCause][] = [
  [/^core:spend-limit:/, "spend_limit"],
  [/^core:quota:/, "provider"],
  [/^core:requester:/, "task_failed"],
  [/^core:incident:/, "incident"],
  [/^(connections:|core:notice:connection-lost:)/, "connection"],
  [/^core:notice:(updater|update-review|upgrade-problems):/, "update"],
  [/^core:(decision|decision\.expired|summon-reply):/, "write"],
  // An agent's own `notify`: its key is the step's effect key.
  [/^core:[0-9a-f]{64}$/, "agent"],
];

/** Alerts and decisions whose delivery landed this day (the write that delivered them), by cause. */
async function pages(db: Db, c: Ctx, w: Window) {
  const out: Partial<Record<NoticeCause, number>> = {};
  const from = c.cut && c.cut > w.from ? c.cut : w.from;
  for (const r of await rows(
    db,
    `select n.source, n.kind from core.notices n join core.writes x on x.workspace_id = n.workspace_id and x.id = n.write_id
      where n.workspace_id = $1 and n.kind in ('alert', 'decision') and n.state = 'delivered' and x.updated_at >= $2 and x.updated_at < $3 and n.created_at >= $4`,
    [c.ws, from, w.to, c.cut ?? new Date(0)],
  )) {
    const cause = CAUSES.find(([re]) => re.test(String(r.source)))?.[1] ?? "other";
    // A requester is told of a failure as an alert; as a decision it is a question, not a failure.
    inc(out, cause === "task_failed" && r.kind === "decision" ? "other" : cause);
  }
  return out;
}

/** Alerts, decisions and reports the delivery ledger has held queued for over a day. */
async function queuedOverDay(db: Db, c: Ctx) {
  const [r] = await rows(db, "select count(*) as n from core.notices where workspace_id = $1 and state = 'queued' and kind in ('alert', 'decision', 'report') and created_at >= $2 and created_at < $3", [c.ws, c.cut ?? new Date(0), new Date(c.now - DAY_MS)]);
  return N.parse(r?.n ?? 0);
}

async function work(db: Db, c: Ctx, w: Window) {
  const from = c.cut && c.cut > w.from ? c.cut : w.from;
  const logged = await rows(
    db,
    `select kind, case when kind = 'task.reopened' then (case when ${OWNER_AUTHOR_SQL("actor")} then 'owner' when actor->>'kind' = 'agent' then 'agent' else 'system' end)
                       when kind = 'schedule.skipped' then coalesce(body->>'code', 'other') when kind = 'write.refused' then coalesce(body->>'by', '') else '' end as k,
       count(*) as n, sum(coalesce((body->>'slots')::int, 1)) as slots, array_agg((body->>'late_s')::int) filter (where kind = 'schedule.late') as late
     from events.log where workspace_id = $1 and source = 'core' and at >= $2 and at < $3
       and kind in ('task.reopened', 'write.delivered', 'write.failed', 'write.unknown', 'write.refused', 'write.cancelled', 'schedule.skipped', 'schedule.late', 'decision.opened')
     group by 1, 2`,
    [c.ws, from, w.to],
  );
  const reopened: Record<string, number> = {};
  const writes: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const lateS: number[] = [];
  const out = { held: 0, blocked: 0, late: 0 };
  const skips = new Set<string>(RoutineSkip.options);
  for (const r of logged) {
    const kind = String(r.kind);
    const n = N.parse(r.n);
    if (kind === "task.reopened") inc(reopened, String(r.k), n);
    else if (kind.startsWith("write.")) {
      inc(writes, kind.slice("write.".length), n);
      if (kind === "write.refused" && r.k === "reviewer") out.blocked += n;
    } else if (kind === "decision.opened") out.held += n;
    else if (kind === "schedule.skipped") inc(skipped, skips.has(String(r.k)) ? String(r.k) : "other", N.parse(r.slots));
    else if (kind === "schedule.late") {
      out.late += n;
      lateS.push(...z.array(z.number().nullable()).parse(r.late ?? []).filter((x): x is number => x !== null));
    }
  }
  const filed = N.parse((await rows(db, "select count(*) as n from core.tasks where workspace_id = $1 and schedule_id is not null and created_at >= $2 and created_at < $3", [c.ws, from, w.to]))[0]?.n ?? 0);
  // A routed send's first leg the vendor proved could not reach: the route went on to its next leg.
  const routed = N.parse(
    (await rows(
      db,
      `select count(*) as n from events.log l join core.writes x on x.workspace_id = l.workspace_id and x.id = split_part(l.source_id, ':', 2)::uuid
       where l.workspace_id = $1 and l.source = 'core' and l.kind = 'write.failed' and l.at >= $2 and l.at < $3 and x.unreached and x.rules ? 'pin'`,
      [c.ws, from, w.to],
    ))[0]?.n ?? 0,
  );
  return { reopened, writes, held: out.held, blocked: out.blocked, routed, routines: { filed, late: out.late, late_s: buckets(WAIT_BUCKETS, lateS), skipped } };
}

/** Failed ends that are no stop to recover from: the owner's own settings, a stop someone meant, a run that asked to come back later. */
const NO_STOP = [...NOT_A_DEFECT, "stopped", "retry_later"];

/**
 * The work whose run failed and that ended this day, by who got it going again. One work item is one piece of work however often it
 * runs, so its first failure to its end is one stop. A person's: the owner pressed Retry, wrote on it once it had stopped for good
 * (an `episode` claim, or the filing module told: work that resumes by itself never waited for the words), or closed or stopped it.
 * Anything else ended by itself: a resume, an automatic retry, an agent's retry or close.
 */
async function stops(db: Db, c: Ctx, w: Window) {
  const found = await rows(
    db,
    `select extract(epoch from wi.ended_at - f.since)::float8 as s,
       exists (select 1 from events.log l where l.workspace_id = $1 and l.task_id = f.task_id and l.source = 'core' and l.kind = 'attempt.retry' and l.at >= f.since and l.at <= wi.ended_at and ${OWNER_AUTHOR_SQL("l.actor")}) as retried,
       f.faults, wi.state = 'done' as done, t.told, coalesce(t.owner, false) as owner,
       t.told and exists (select 1 from core.inputs n where n.workspace_id = $1 and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev and n.at >= f.since and ${OWNER_AUTHOR_SQL("n.sender")}) as continued,
       wi.state = 'abandoned' and coalesce((select ${OWNER_AUTHOR_SQL("l.actor")} from events.log l where l.workspace_id = $1 and l.task_id = f.task_id and l.source = 'core'
         and l.kind in ('task.done', 'task.cancelled', 'task.assigned', 'attempt.stopped') and l.at >= f.since and l.at <= wi.ended_at + interval '1 second' order by l.position desc limit 1), false) as closed
     from core.work_items wi cross join lateral (select wi.task_id, min(a.ended_at) as since, count(*) filter (where a.outcome->>'code' = any($6::text[])) as faults from core.attempts a
       where a.workspace_id = $1 and a.task_id = wi.task_id and a.work_item = wi.id and a.ended_at >= $2 and a.state = 'failed' and coalesce(a.outcome->>'code', 'failed') <> all($5::text[])) f
     cross join lateral (select e.effect_key is not null
         or exists (select 1 from events.log l where l.workspace_id = $1 and l.task_id = f.task_id and l.source = 'core' and l.kind = '${UNARMED_EVENT}' and l.body->>'item' = wi.id and l.body->>'why' = 'parked') as told, e.result->>'to' = 'owner' as owner
       from (select 1) one left join core.effects e on e.workspace_id = $1 and e.effect_key = '${episodeKey("")}' || wi.id) t
     where wi.workspace_id = $1 and wi.ended_at >= $3 and wi.ended_at < $4 and wi.state in ('done', 'abandoned') and f.since is not null`,
    // However long ago it stopped: attempts outlive the event log's look-back.
    [c.ws, c.cut ?? new Date(0), w.from, w.to, NO_STOP, [...FAULTS]],
  );
  const ends: Record<"itself" | "person", number[]> = { itself: [], person: [] };
  const out = { retried: 0, continued: 0, told: 0, silent: Array<number>(SILENT_TRIES).fill(0) };
  for (const r of found) {
    if (r.retried === true) out.retried++;
    if (r.continued === true) out.continued++;
    if (r.owner === true) out.told++;
    const person = r.retried === true || r.continued === true || r.closed === true;
    // A fault nobody was told of was retried by itself (`claimFaultRetry`), so the faults before the good run are the tries it took.
    const tries = N.parse(r.faults);
    if (!person && r.done === true && r.told !== true && tries) out.silent[Math.min(tries, SILENT_TRIES) - 1]! += 1;
    ends[person ? "person" : "itself"].push(Math.max(0, Math.round(N.parse(r.s))));
  }
  const ended = (s: number[]) => ({ n: s.length, s: buckets(WAIT_BUCKETS, s) });
  return { itself: ended(ends.itself), person: ended(ends.person), ...out };
}

/** The snapshot sent with the newest day: work left with nothing armed and blocker rings, and the calls the ledger hasn't priced. */
async function snapshot(db: Db, c: Ctx) {
  const ages = (xs: { at: unknown }[]) => buckets(AGE_BUCKETS, xs.map((x) => secs(c.now - Time.parse(x.at).getTime())));
  // Since the consent boundary only: work and calls from before it are not this install's to count.
  const cut = c.cut ?? new Date(0);
  const unarmed = [true, false].flatMap((claimed) => [false, true].map((parked) => unarmedSql("$1", null, claimed, parked))).join(" union all ");
  const stranded = await rows(db, `select t.updated_at as at from (${unarmed}) u join core.tasks t on t.workspace_id = $1 and t.id = u.task where t.updated_at >= $2`, [c.ws, cut]);
  const edges = (
    await rows(
      db,
      `select t.number as task, b.number as blocker from core.task_blockers k join core.tasks t on t.workspace_id = k.workspace_id and t.id = k.task_id
       join core.tasks b on b.workspace_id = k.workspace_id and b.id = k.blocker_id where k.workspace_id = $1 and ${OPEN_TASK("t")} and ${OPEN_TASK("b")} and k.since >= $2`,
      [c.ws, cut],
    )
  ).map((r) => ({ task: N.parse(r.task), blocker: N.parse(r.blocker) }));
  const open = await rows(db, "select at from core.spend where workspace_id = $1 and status = 'estimated' and at > $2", [c.ws, new Date(Math.max(c.now - 60 * DAY_MS, cut.getTime()))]);
  // Zeroed in the last 7 days, by when the reconciler zeroed it, of calls made since the consent boundary (60 days back at most).
  const zeroed = N.parse(
    (await rows(db, "select count(*) as n from core.spend where workspace_id = $1 and status = 'settled' and at > $2 and (tokens->>'reconciled_at')::timestamptz > $3", [c.ws, new Date(Math.max(c.now - 60 * DAY_MS, cut.getTime())), new Date(c.now - 7 * DAY_MS)]))[0]?.n ?? 0,
  );
  const stopped = N.parse((await rows(db, `select count(distinct p.task_id) as n from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
     where p.workspace_id = $1 and ${PARKED("p")} and ${OPEN_TASK("t")}
       and exists (select 1 from core.attempts a where a.workspace_id = p.workspace_id and a.task_id = p.task_id and a.work_item = p.item and a.state = 'failed' and a.ended_at >= $2 and coalesce(a.outcome->>'code', 'failed') <> all($3::text[]))`, [c.ws, cut, NO_STOP]))[0]?.n ?? 0);
  return {
    stopped,
    stranded: { open: stranded.length, age: ages(stranded), cycles: blockedCycles(edges).length },
    estimates: { open: open.length, age: ages(open), zeroed_7d: zeroed },
  };
}

const APP_FAILURES = new Set(["deploy_failed", "rollback_failed", "build_failed", "unhealthy", "exited"]);

/** The apps platform's own events (official module only): operations, healthy serves, failures, outages and recoveries. */
async function apps(db: Db, c: Ctx, w: Window) {
  const from = c.cut && c.cut > w.from ? c.cut : w.from;
  const official = (await rows(db, "select 1 from core.modules where workspace_id = $1 and name = 'apps-platform' and tier = 'official'", [c.ws])).length > 0;
  if (!official) return null;
  const found = await rows(
    db,
    `select kind, body->>'kind' as what, (body->>'first')::boolean as first, (body->>'down_s')::numeric as down, (body->>'opened_at')::timestamptz as opened from events.log
     where workspace_id = $1 and source = 'apps-platform' and at >= $2 and at < $3 and kind in ('app.deploying', 'app.deployed', 'app.incident', 'app.recovered')`,
    [c.ws, from, w.to],
  );
  const failures: Record<string, number> = {};
  const downs: number[] = [];
  const out = { deploys: 0, healthy: 0, first_serves: 0, outages: 0, recoveries: 0 };
  for (const r of found) {
    if (r.kind === "app.deploying") out.deploys++;
    else if (r.kind === "app.deployed") {
      out.healthy++;
      if (r.first === true) out.first_serves++;
    } else if (r.kind === "app.incident") {
      const what = String(r.what);
      inc(failures, APP_FAILURES.has(what) ? what : "other");
      if (what === "unhealthy" || what === "exited") out.outages++;
    } else if (r.down !== null && r.opened !== null && Time.parse(r.opened) >= (c.cut ?? new Date(0))) {
      // A serving outage that ended (one that began before the consent boundary is not measured).
      out.recoveries++;
      downs.push(N.parse(r.down));
    }
  }
  const empty = !found.length;
  return empty ? null : { ...out, failures, recovery_s: buckets(WAIT_BUCKETS, downs) };
}

/** Modules the owner turned on this day, by tier, and the recipes among them (activation). */
async function modulesOn(db: Db, c: Ctx, w: Window) {
  const from = c.cut && c.cut > w.from ? c.cut : w.from;
  const found = await rows(
    db,
    `select x.subject->>'module' as module, m.tier from core.revisions r join core.revision_changes x on x.workspace_id = r.workspace_id and x.revision_id = r.id
     left join core.modules m on m.workspace_id = r.workspace_id and m.name = x.subject->>'module'
     where r.workspace_id = $1 and r.at >= $2 and r.at < $3 and x.subject->>'kind' = 'module'
       and coalesce((x.after->>'on')::boolean, false) and not coalesce((x.before->>'on')::boolean, false)`,
    [c.ws, from, w.to],
  );
  const out = { official: 0, local: 0, third_party: 0, recipes: 0 };
  for (const r of found) {
    if (r.tier === "official") out.official++;
    else if (r.tier === "local") out.local++;
    else if (r.tier === "third-party") out.third_party++;
    if (c.recipe(String(r.module))) out.recipes++;
  }
  return out;
}

/**
 * The rollups for one closed UTC day: `owner.daily`, `work.daily` and (with the apps platform) `apps.daily` bodies, and the
 * day's activation counts for `usage.daily`. `snap`: this is the newest day sent, so it carries the snapshot.
 */
export async function dayRollups(db: Db, c: Ctx, day: string, snap: boolean) {
  const from = new Date(`${day}T00:00:00Z`);
  const w: Window = { from, to: new Date(from.getTime() + DAY_MS), since: since(c, from, LOOKBACK_MS) };
  const channelOf = await channels(db, c.ws);
  const a = await approvals(db, c, w);
  const wk = await work(db, c, w);
  const { stopped, ...s } = snap ? await snapshot(db, c) : { stopped: null, stranded: null, estimates: null };
  const owner = { asks: await asks(db, c, w, channelOf), approvals: a.approvals, notices: await notices(db, c, w), replies: await replies(db, c, w, channelOf), summons: await summons(db, c, w), pages: await pages(db, c, w), ...(snap ? { queued_over_24h: await queuedOverDay(db, c) } : {}) };
  const quality = {
    reopened: wk.reopened,
    writes: wk.writes,
    held: wk.held,
    routed_unreached: wk.routed,
    review: { blocked: wk.blocked, ...a.review },
    routines: wk.routines,
    stops: { ...(await stops(db, c, w)), open: stopped },
    ...s,
  };
  return { owner, work: quality, apps: await apps(db, c, w), modulesOn: await modulesOn(db, c, w) };
}
