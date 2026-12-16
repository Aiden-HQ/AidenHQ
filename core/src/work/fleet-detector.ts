import { z } from "zod";
import { LoggedRow, type Logged } from "../events/index.ts";
import { WorkspaceId, OWNER_AUTHOR_SQL, OPEN_TASK } from "../kinds/index.ts";
import { cut, LIMIT, type List, type Tx } from "../store/index.ts";
import { Selector } from "@aidenhq/core-sdk";
import { moduleOwnsEvent, moduleReadable, moduleSelects, routesOf, RELEASE, type ModuleGate } from "./subscribe/deliver.ts";

// The Fleet Steward detector's rules that no core mechanism owns, read from
// the core's own rows at each `fleet_status`. Each list holds at most LIMIT rows (`more` when cut)
// and each row its `since`, the time its condition began. The rest are lists in
// fleet.ts or other parts of the core own them (the tool audit records which).

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** The most characters of a task title a fleet list shows. */
export const TITLE = 120;
/** The same failure on n distinct tasks within windowMs is one component's outage; at most `lookups` recent failures are read. */
const SHARED_FAIL = { n: 3, windowMs: 30 * MIN, lookups: 30 };
/** The same ending on one task, n times within spanMs, the newest within freshMs (a loop still going). */
const REPEAT_FAILS = { n: 3, spanMs: 30 * MIN, freshMs: HOUR };
/** Runs of one task that alternate between two agents, all started within spanMs. */
const PING_PONG = { n: 5, spanMs: 12 * HOUR };
/** A run with no known timeout, running this long (a run parked on an answer or an approval waits by design: not one). */
const STUCK_RUN_MS = 180 * MIN;
/** n refusals on one task and tool within windowMs, with nothing let through since, quiet for quietMs. */
const REJECT_LOOP = { n: 5, windowMs: 7 * DAY, quietMs: HOUR };
/** A write with the AI reviewer, undecided this long (a review normally takes seconds to a few minutes). */
const REVIEW_STALL_MS = 15 * MIN;
/** An owner message on a chat with no reply this long, and no older than the lookback (the owner has long since seen it). */
const SILENT_MS = 15 * MIN;
const SILENT_LOOKBACK_MS = 6 * HOUR;
/** A day's billed spend over SPEND_FACTOR times the average of the 7 days before it, once SPEND_BASELINE_DAYS priced days exist, and over the floor. */
const SPEND_FACTOR = 2;
const SPEND_BASELINE_DAYS = 3;
const SPEND_FLOOR_USD = 10;
/** Ended outcomes (a refused effect or source item) are listed this long; open ones (poison, a gap) until resolved. */
const DROPPED_MS = 7 * DAY;

/** A module subscription with events waiting this long of delivery uptime is behind. */
const LAG_MS = 10 * MIN;
/** The most log events one waiting count reads, so a stale cursor cannot walk the whole log on every poll. */
const WAITING_SCAN = 50_000;
/** Queued owner notices still retrying after this long are a delivery backlog. */
const NOTICE_BACKLOG_MS = 15 * MIN;

const age = (t: Date, now: Date) => now.getTime() - t.getTime();

/** An error's text with its ids, hashes, task names and numbers folded (an HTTP status kept), so the same failure groups. */
const normalizeError = (e: string): string =>
  e.toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{7,}\b|[a-z]{2,5}-\d+|\d+/g, (m) => (/^[1-5]\d\d$/.test(m) ? m : "#")).replace(/\s+/g, " ").trim().slice(0, 160);

const Ended = z.object({ number: z.coerce.number(), agent: z.string(), why: z.string().nullable(), ended_at: z.date() });
const Started = z.object({ number: z.coerce.number(), agent: z.string(), started_at: z.date() });

type FeedLag = { subscription: string; reader: string; connection: string; position: string; waiting: number; state: "active" | "behind"; scan?: "cut"; since: Date };
type RouterLag = { position: string; ahead: number; oldest: Date; age_ms: number };

export type DetectorLists = {
  shared_failures: List<{ why: string; tasks: number[]; count: number; since: Date }>;
  repeat_failures: List<{ task: number; agent: string; ending: string; runs: number; since: Date }>;
  ping_pong: List<{ task: number; agents: string[]; runs: number; since: Date }>;
  long_runs: List<{ task: number; agent: string; since: Date }>;
  reject_loops: List<{ task: number; tool: string; rejections: number; last_reason: string | null; since: Date }>;
  review_stalls: List<{ task: number | null; tool: string; agent: string | null; since: Date }>;
  duplicate_tasks: List<{ agent: string; title: string; tasks: number[] }>;
  blocked_cycles: List<{ tasks: number[] }>;
  unanswered_chats: List<{ task: number; agent: string; since: Date }>;
  feed_lag: List<FeedLag>;
  router_lag: List<RouterLag>;
  stale_worklist: List<{ module: string; table: string; oldest: Date; owed: number; failing: number }>;
  spend_spike: List<{ day: string; usd: number; average_usd: number; days: number; top_agents: { agent: string; usd: number }[] }>;
  dead_events: List<{ subject: string; reader: string | null; outcome: string; count: number; why: string; since: Date }>;
  routine_lag: List<{ routine: string; subscription: string; state: string; since: Date }>;
  queued_notices: List<{ count: number; since: Date }>;
};

/** A module's declared worklists and a read in its own schema: the module host's, through the read gate. */
export type WorklistPorts = {
  worklists?: () => { module: string; table: string; due: string; fails?: string | undefined; grace_min: number }[];
  readOwn?: (module: string, sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
};

const Sub = z.object({ id: z.string(), module: z.string(), handler: z.string(), position: z.coerce.bigint(), filter: Selector, state: z.enum(["active", "behind"]), behind_since: z.date().nullable() });
type ModuleReader = { subscription: string; reader: string; connection: string; position: string; waiting: number; state: "active" | "behind"; oldest: Date | null; oldestAppended: Date | null; behindSince: Date | null; scan: "complete" | "cut"; cutSince: Date | null };

/** A body `selected()` reads as empty unless every field it knows has the type `Body` declares. */
const bodyOk = (a: string): string => `(jsonb_typeof(${a}.body) = 'object'
  and (not (${a}.body ? 'resource') or jsonb_typeof(${a}.body->'resource') = 'string')
  and (not (${a}.body ? 'kind') or jsonb_typeof(${a}.body->'kind') = 'string')
  and (not (${a}.body ? 'author') or jsonb_typeof(${a}.body->'author') = 'string')
  and (not (${a}.body ? 'labels') or (jsonb_typeof(${a}.body->'labels') = 'array' and not exists (select 1 from jsonb_array_elements(case when jsonb_typeof(${a}.body->'labels') = 'array' then ${a}.body->'labels' else '[]'::jsonb end) el where jsonb_typeof(el) <> 'string')))
  and (not (${a}.body ? 'text') or jsonb_typeof(${a}.body->'text') = 'string')
  and (not (${a}.body ? 'bot') or jsonb_typeof(${a}.body->'bot') = 'boolean')
  and (not (${a}.body ? 'data') or jsonb_typeof(${a}.body->'data') = 'object'))`;

/** The connection `connectionOf()`/`moduleSelects()` read an event on, as SQL. */
const CONNECTION = `(case when e.source = 'core' then 'core' when e.source like 'release:%' then substr(e.source, 9) when e.actor->>'kind' = 'connector' then e.actor->>'connection' else e.source end)`;

/**
 * SQL conditions every event `moduleSelects()` takes must satisfy, as parameters for `candidates()`. A field condition is
 * skipped where `Body` would read an out-of-shape body as empty, so the prefilter can over-include but never drop a match:
 * the exact check is still `moduleSelects()` on the page.
 */
function candidateWhere(filter: Selector): { sql: string; params: unknown[]; body: boolean } {
  const terms: string[] = [];
  const params: unknown[] = [];
  const add = (v: unknown): string => `$${4 + params.push(v)}`;
  const withBody = (expr: string): string => `((e.body_ok and ${expr}) or not e.body_ok)`;
  let body = false;
  if (filter.connection !== "*") terms.push(`(${CONNECTION}) = ${add(filter.connection)}`);
  if (filter.kind?.length) terms.push(`e.kind = any(${add(filter.kind)}::text[])`);
  if (filter.resource !== "*") {
    body = true;
    terms.push(withBody(`lower(case when jsonb_typeof(e.body->'resource') = 'string' then e.body->>'resource' else '' end) = any(${add(filter.resource.map((r) => r.toLowerCase()))}::text[])`));
  }
  if (filter.author?.length) {
    body = true;
    terms.push(withBody(`case when jsonb_typeof(e.body->'author') = 'string' then e.body->>'author' else '' end = any(${add(filter.author)}::text[])`));
  }
  if (filter.label?.length) {
    body = true;
    terms.push(withBody(`e.body->'labels' ?| ${add(filter.label)}::text[]`));
  }
  if (filter.contains?.length) {
    body = true;
    terms.push(withBody(`exists (select 1 from unnest(${add(filter.contains)}::text[]) c where position(lower(c) in lower(case when jsonb_typeof(e.body->'text') = 'string' then e.body->>'text' else '' end)) > 0)`));
  }
  if (filter.bot !== undefined) {
    body = true;
    terms.push(withBody(`coalesce(case when jsonb_typeof(e.body->'bot') = 'boolean' then (e.body->>'bot')::boolean else false end, false) = ${add(filter.bot)}`));
  }
  if (filter.data && Object.keys(filter.data).length) {
    body = true;
    terms.push(withBody(`(case when jsonb_typeof(e.body->'data') = 'object' then e.body->'data' else '{}'::jsonb end) @> ${add(JSON.stringify(filter.data))}::jsonb`));
  }
  return { sql: terms.join(" and "), params, body };
}

const CandidateRow = LoggedRow.extend({ reachAt: z.date().nullable(), reachAfter: z.coerce.bigint().nullable() });

/** Events after `after` and up to `head` that the selector's necessary conditions admit, oldest first, with the time the router made each readable. */
async function candidates(tx: Tx, ws: string, after: bigint, head: bigint, filter: Selector, limit: number): Promise<{ event: Logged; available: Date }[]> {
  const where = candidateWhere(filter);
  const table = where.body
    ? `(select l.*, ${bodyOk("l")} as body_ok from events.log l where l.workspace_id = $1 and l.position > $2 and l.position <= $3) e`
    : "events.log e";
  const inRange = "e.workspace_id = $1 and e.position > $2 and e.position <= $3";
  const { rows } = await tx.query(
    `select e.position, e.source, e.source_id as "sourceId", e.kind, e.actor, e.task_id as "taskId", e.body, e.at,
       r.reached_at as "reachAt", r.after_position as "reachAfter"
     from ${table}
     left join lateral (
       select x.reached_at, x.after_position from core.event_reach x
       where x.workspace_id = e.workspace_id and x.through_position >= e.position
       order by x.through_position limit 1
     ) r on true
     where ${inRange}${where.sql ? ` and ${where.sql}` : ""} order by e.position limit $4`,
    [ws, after.toString(), head.toString(), limit, ...where.params],
  );
  return rows.map((r) => {
    const x = CandidateRow.parse(r);
    const { reachAt, reachAfter, ...event } = x;
    // The after bound is checked here: in SQL it would walk later ranges whenever an early position has no reach row.
    const reached = reachAfter !== null && reachAfter < event.position ? reachAt : null;
    return { event, available: reached && reached.getTime() > event.at.getTime() ? reached : event.at };
  });
}

/**
 * The core's module subscriptions as the readers view `feedLag` reads them: each is `module:<module>:<handler>`, its
 * connection from the selector, its checkpoint, and the events after it the selector takes (`waiting`), oldest first.
 * A subscription retention overtook has stopped (`behind`) and keeps its row until it is resynced.
 */
async function moduleReaders(tx: Tx, ws: string, gate: ModuleGate = {}, only?: string[]): Promise<ModuleReader[]> {
  const { rows } = await tx.query(
    `select s.id, s.module, s.handler, s.position, s.filter, s.state,
       (select max(d.at) from core.dispositions d where d.workspace_id = s.workspace_id and d.subject = 'subscription:' || s.id::text and d.outcome = 'window_expired') as behind_since
     from core.subscriptions s where s.workspace_id = $1 and s.owner_kind = 'module' and ($2::uuid[] is null or s.id = any($2::uuid[])) order by s.module, s.handler`,
    [ws, only ?? null],
  );
  const wsId = WorkspaceId.parse(ws);
  const head = await routed(tx, ws);
  const out: ModuleReader[] = [];
  for (const row of rows) {
    const s = Sub.parse(row);
    const reader = `module:${s.module}:${s.handler}`;
    let waiting = 0;
    let oldest: Date | null = null;
    let oldestAppended: Date | null = null;
    let cutSince: Date | null = null;
    let scanState: "complete" | "cut" = "complete";
    const canRead = new Map<string, boolean>();
    // A subscription retention overtook already stopped on the gap: its row is the incident, and the events that survive
    // after its position are not what it missed, so it is listed without a scan.
    if (s.state === "active" && s.position < head) {
      // One bounded read of the selector's possible events: the SQL conditions skip the events it cannot take (50,000
      // same-kind events with another resource do not fill the budget), and each read row still passes the same selector
      // and read gate delivery uses. One more candidate than the budget means the scan stopped short: the count is a lower bound.
      const page = await candidates(tx, ws, s.position, head, s.filter, WAITING_SCAN + 1);
      scanState = page.length > WAITING_SCAN ? "cut" : "complete";
      const read = page.length > WAITING_SCAN ? page.slice(0, WAITING_SCAN) : page;
      for (const c of read) if (cutSince === null || c.available < cutSince) cutSince = c.available;
      // Delivery's released-copy gate: only a hand-back the router marked `released` reaches module code.
      const routes = await routesOf(tx, wsId, read.filter((c) => c.event.source.startsWith(RELEASE)).map((c) => c.event));
      for (const c of read) {
        const e = c.event;
        if (e.source.startsWith(RELEASE) && routes.get(e.position) !== "released") continue;
        const picked = moduleSelects(e, s.filter, s.module);
        if (picked === undefined) continue;
        if (!(await moduleOwnsEvent(tx, wsId, s.module, e))) continue;
        if (picked.source !== undefined) {
          if (!canRead.has(picked.source)) canRead.set(picked.source, await moduleReadable(tx, wsId, s.module, picked.source, gate));
          if (!canRead.get(picked.source)) continue;
        }
        waiting += 1;
        if (oldest === null || c.available < oldest) {
          oldest = c.available;
          oldestAppended = e.at;
        }
      }
    }
    out.push({ subscription: s.id, reader, connection: s.filter.connection, position: s.position.toString(), waiting, state: s.state, oldest, oldestAppended, behindSince: s.behind_since, scan: scanState, cutSince });
  }
  return out;
}

/** The delivery uptime clock: it starts when the kernel's writers opened, less the host sleeps the heartbeat recorded. */
type KernelClock = {
  /** When the delivery clock started: the writers' opening time, else the boot an older kernel recorded. */
  start: Date;
  /** Host sleeps detected by the heartbeat, each ending at the beat that saw it. */
  suspends: { at: Date; ms: number }[];
};

/** The kernel's delivery clock from its heartbeat, or null when there is none or it starts after `now` (no time to measure). */
async function deliveryClock(tx: Tx, ws: string, now: Date): Promise<KernelClock | null> {
  const row = z
    .object({ boot: z.coerce.date(), writers_at: z.coerce.date().nullable(), suspends: z.array(z.object({ at: z.coerce.date(), ms: z.coerce.number() })) })
    .safeParse(
      (
        await tx.query(
          `select boot, writers_at,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', coalesce((e->>'ms')::bigint, 0)) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(events) e
                       where e->>'kind' = 'suspend' and (e->>'at')::timestamptz <= $2), '[]'::jsonb) as suspends
           from core.kernel_heartbeat where workspace_id = $1`,
          [ws, now],
        )
      ).rows[0],
    );
  if (!row.success) return null;
  const start = row.data.writers_at ?? row.data.boot;
  if (start > now) return null;
  return { start, suspends: row.data.suspends };
}

/** Host sleep time inside [from, to] from the heartbeat's suspend marks (`[at - ms, at]` is the sleep each beat saw). */
function suspendedMs(suspends: KernelClock["suspends"], from: number, to: number): number {
  let ms = 0;
  for (const s of suspends) {
    const end = Math.min(s.at.getTime(), to);
    const start = Math.max(s.at.getTime() - s.ms, from);
    if (end > start) ms += end - start;
  }
  return ms;
}

/**
 * Wall time `since` has waited on the delivery clock: waiting before the clock started (a downtime backlog or a held
 * kernel) and host sleeps since do not count. `since` is the matching effective start (`now - elapsed`), not arrival.
 */
function deliveryWait(clock: KernelClock, since: Date, now: Date): { elapsed: number; since: Date } {
  const from = Math.max(since.getTime(), clock.start.getTime());
  const elapsed = Math.max(0, now.getTime() - from - suspendedMs(clock.suspends, from, now.getTime()));
  return { elapsed, since: new Date(now.getTime() - elapsed) };
}

/**
 * The `feedLag` rule: an active subscription with events waiting over ten minutes of delivery uptime, and a subscription
 * retention overtook (it stopped until resynced), oldest first; `since` is the oldest waiting event clamped to the
 * clock's start and shifted past host sleeps, or when the gap was filed.
 */
function feedLag(readers: ModuleReader[], t: number, clock: KernelClock | null): FeedLag[] {
  const now = new Date(t);
  const out: FeedLag[] = [];
  for (const r of readers) {
    if (r.state === "behind") out.push({ subscription: r.subscription, reader: r.reader, connection: r.connection, position: r.position, waiting: r.waiting, state: r.state, since: r.behindSince ?? r.oldest ?? new Date(t) });
    else {
      // A cut scan is not an empty queue: its `waiting` is a lower bound, and the oldest candidate says how long the
      // subscription has left events unread even when none of the checked ones matched yet.
      const since = r.oldest ?? (r.scan === "cut" ? r.cutSince : null);
      if (!since || (r.waiting === 0 && r.scan !== "cut")) continue;
      const wait = clock ? deliveryWait(clock, since, now) : { elapsed: t - since.getTime(), since };
      if (wait.elapsed <= LAG_MS) continue;
      out.push({ subscription: r.subscription, reader: r.reader, connection: r.connection, position: r.position, waiting: r.waiting, state: r.state, ...(r.scan === "cut" ? { scan: r.scan } : {}), since: wait.since });
    }
  }
  return out.sort((a, b) => a.since.getTime() - b.since.getTime());
}

/**
 * The router's own backlog: its checkpoint behind the log's head with an unrouted event waiting over LAG_MS of delivery
 * uptime. Unrouted events are not readable by any module subscription, so this is a separate cause from `feed_lag`.
 */
async function routerLag(tx: Tx, ws: string, now: Date, clock: KernelClock | null): Promise<RouterLag[]> {
  const { rows } = await tx.query(
    `select s.position as router, h.position as head, b.ahead, b.oldest
     from core.subscriptions s join events.heads h on h.workspace_id = s.workspace_id
     cross join lateral (
       select count(*)::int as ahead, min(l.at) as oldest from events.log l
       where l.workspace_id = $1 and l.position > s.position and l.position <= h.position
     ) b
     where s.workspace_id = $1 and s.owner_kind = 'router' and s.position < h.position`,
    [ws],
  );
  const row = z.object({ router: z.coerce.bigint(), head: z.coerce.bigint(), ahead: z.number().int().nonnegative(), oldest: z.date().nullable() }).safeParse(rows[0]);
  if (!row.success || !row.data.oldest) return [];
  const wait = clock ? deliveryWait(clock, row.data.oldest, now) : { elapsed: now.getTime() - row.data.oldest.getTime(), since: row.data.oldest };
  if (wait.elapsed <= LAG_MS) return [];
  return [{ position: row.data.router.toString(), ahead: row.data.ahead, oldest: row.data.oldest, age_ms: wait.elapsed }];
}

/** How far delivery reads: the router's checkpoint (the log's head when no router runs). */
async function routed(tx: Tx, ws: string): Promise<bigint> {
  const { rows } = await tx.query(
    "select coalesce((select position from core.subscriptions where workspace_id = $1 and owner_kind = 'router'), (select position from events.heads where workspace_id = $1), 0) as position",
    [ws],
  );
  return z.coerce.bigint().parse(rows[0]?.position ?? 0);
}

/**
 * What is wrong with each module's delivery now, for the consumer's incident: a subscription stopped behind a retention gap,
 * one holding events it set aside (unresolved poison), and one with an event it takes waiting over ten minutes (the
 * `feed_lag` rule). Only subscriptions with an event older than that below the router's checkpoint are scanned. `unknown`: a
 * scan stopped short, or events still waiting inside the lag bound, so recovery cannot be told.
 */
export async function deliveryTrouble(tx: Tx, ws: string, now: Date, gate: ModuleGate = {}): Promise<Map<string, { why: string[]; unknown: boolean }>> {
  const out = new Map<string, { why: string[]; unknown: boolean }>();
  const of = (module: string) => {
    const known = out.get(module);
    if (known) return known;
    const fresh = { why: [], unknown: false };
    out.set(module, fresh);
    return fresh;
  };
  const poison = await tx.query(
    `select s.module, s.handler, count(*)::int as count, left((array_agg(d.why order by d.at desc))[1], 300) as why
     from core.dispositions d join core.subscriptions s on s.workspace_id = d.workspace_id and d.subject = 'subscription:' || s.id::text
     where d.workspace_id = $1 and s.owner_kind = 'module' and d.outcome = 'poison' and d.resolved_at is null
       -- Only what can still be replayed: a set-aside event retention has since removed is listed in dead_events, not here.
       and (d.position is null or d.position > coalesce((select h.pruned_through from events.heads h where h.workspace_id = d.workspace_id), 0))
     group by 1, 2`,
    [ws],
  );
  for (const r of poison.rows.map((x) => z.object({ module: z.string(), handler: z.string(), count: z.number(), why: z.string() }).parse(x))) {
    of(r.module).why.push(`${r.handler} set aside ${r.count} event(s) it failed three times (replay them once fixed: the Board's Replay, or the settler's fleet_operate replay_events); the newest: ${r.why}`);
  }
  const head = await routed(tx, ws);
  const clock = await deliveryClock(tx, ws, now);
  const cutoff = new Date(now.getTime() - LAG_MS);
  // While the delivery clock is younger than the lag bound no active subscription can lag yet, but one with an event older
  // than the bound is still unread: recovery cannot be told, so mark its module unknown without scanning its backlog.
  const scanActive = clock === null || deliveryWait(clock, clock.start, now).elapsed > LAG_MS;
  if (!scanActive) {
    const waiting = await tx.query(
      `select distinct s.module from core.subscriptions s
       where s.workspace_id = $1 and s.owner_kind = 'module' and s.state = 'active' and s.position < $2
         and exists (select 1 from events.log e where e.workspace_id = s.workspace_id and e.position > s.position and e.position <= $2 and e.at < $3)`,
      [ws, head.toString(), cutoff],
    );
    for (const r of waiting.rows) of(z.string().parse(r.module)).unknown = true;
  }
  const old = await tx.query(
    `select s.id from core.subscriptions s where s.workspace_id = $1 and s.owner_kind = 'module' and (s.state = 'behind' or (s.state = 'active' and s.position < $2
       and $4
       and exists (select 1 from events.log e where e.workspace_id = s.workspace_id and e.position > s.position and e.position <= $2 and e.at < $3)))`,
    [ws, head.toString(), cutoff, scanActive],
  );
  const ids = old.rows.map((r) => z.string().parse(r.id));
  if (!ids.length) return out;
  const readers = await moduleReaders(tx, ws, gate, ids);
  const lagging = new Map(feedLag(readers, now.getTime(), clock).map((r) => [r.subscription, r]));
  for (const r of readers) {
    const [, module = "", handler = ""] = r.reader.split(":");
    if (r.state === "behind") of(module).why.push(`${handler} stopped behind a retention gap (since ${(r.behindSince ?? now).toISOString()}): resync it on the Board`);
    else {
      const lag = lagging.get(r.subscription);
      if (lag && r.waiting > 0) {
        const appended = r.oldestAppended && r.oldest && r.oldestAppended.getTime() < r.oldest.getTime() ? ` (appended ${r.oldestAppended.toISOString()})` : "";
        of(module).why.push(`${handler} has ${r.waiting}${r.scan === "cut" ? "+" : ""} event(s) waiting since ${lag.since.toISOString()}${appended}`);
      } else if (r.scan === "cut" || r.waiting > 0) of(module).unknown = true;
    }
  }
  return out;
}

// A row asked for this many times and still owed keeps failing, however short its current wait.
const WORKLIST_FAILING = 5;

/**
 * A module's declared worklist rows due longer than their grace ago (its own dispatcher owes them), or still owed after
 * `fails` asks (its work keeps being refused). Names are validated by the manifest.
 */
async function staleWorklist(gate: WorklistPorts, now: Date): Promise<DetectorLists["stale_worklist"]["items"]> {
  const out: DetectorLists["stale_worklist"]["items"] = [];
  for (const w of gate.worklists?.() ?? []) {
    const failing = w.fails ? `"${w.fails}" >= ${WORKLIST_FAILING}` : "false";
    const rows = await gate
      .readOwn?.(w.module, `select min("${w.due}") filter (where "${w.due}" <= $1 or ${failing}) as oldest, count(*) filter (where "${w.due}" <= $1)::int as owed, count(*) filter (where ${failing})::int as failing from "${w.table}" where "${w.due}" is not null`, [new Date(now.getTime() - w.grace_min * 60_000)])
      .catch(() => []);
    const r = z.object({ oldest: z.date(), owed: z.number().int().nonnegative(), failing: z.number().int().nonnegative() }).safeParse(rows?.[0]);
    if (r.success && (r.data.owed > 0 || r.data.failing > 0)) out.push({ module: w.module, table: w.table, ...r.data });
  }
  return out.sort((a, b) => a.oldest.getTime() - b.oldest.getTime());
}

/** The same failure on several tasks is one component down: failed runs of the last 30 minutes (the newest 30), grouped by their
 * normalized error, listed when 3 or more distinct tasks share one. The error is the run's own words: the tool fences it. */
function sharedFailures(rows: z.infer<typeof Ended>[]) {
  const by = new Map<string, { why: string; tasks: Set<number>; since: Date }>();
  for (const r of rows) {
    if (!r.why) continue;
    const why = normalizeError(r.why);
    const g = by.get(why) ?? { why, tasks: new Set<number>(), since: r.ended_at };
    g.tasks.add(r.number);
    if (r.ended_at < g.since) g.since = r.ended_at;
    by.set(why, g);
  }
  return [...by.values()].filter((g) => g.tasks.size >= SHARED_FAIL.n).map((g) => ({ why: g.why, tasks: [...g.tasks].slice(0, 10), count: g.tasks.size, since: g.since }));
}

/** The newest run of three or more failed runs of one task that ended the same way within 30 minutes of each other, the newest within the last hour. */
function repeatedFailures(rows: z.infer<typeof Ended>[], now: Date) {
  const by = new Map<string, z.infer<typeof Ended>[]>();
  for (const r of rows) by.set(`${r.number}\u0000${r.why ?? ""}`, [...(by.get(`${r.number}\u0000${r.why ?? ""}`) ?? []), r]);
  const out: { task: number; agent: string; ending: string; runs: number; since: Date }[] = [];
  for (const list of by.values()) {
    const e = list.sort((a, b) => b.ended_at.getTime() - a.ended_at.getTime());
    const newest = e[0];
    if (!newest || age(newest.ended_at, now) > REPEAT_FAILS.freshMs) continue;
    const run = e.filter((x) => newest.ended_at.getTime() - x.ended_at.getTime() <= REPEAT_FAILS.spanMs);
    if (run.length >= REPEAT_FAILS.n) out.push({ task: newest.number, agent: newest.agent, ending: (newest.why ?? "failed").slice(0, 300), runs: run.length, since: run.at(-1)?.ended_at ?? newest.ended_at });
  }
  return out;
}

/** A task whose latest runs alternate between exactly two agents, 5 or more of them in 12 hours. */
function pingPong(rows: z.infer<typeof Started>[]) {
  const by = new Map<number, z.infer<typeof Started>[]>();
  for (const r of rows) by.set(r.number, [...(by.get(r.number) ?? []), r]);
  const out: { task: number; agents: string[]; runs: number; since: Date }[] = [];
  for (const [task, list] of by) {
    const runs = list.sort((a, b) => a.started_at.getTime() - b.started_at.getTime());
    let from = runs.length - 1;
    if (from > 0 && runs[from - 1]?.agent !== runs[from]?.agent) from--;
    while (from > 0 && runs[from - 1]?.agent !== runs[from]?.agent && runs[from - 1]?.agent === runs[from + 1]?.agent) from--;
    const latest = runs.slice(from);
    const agents = [...new Set(latest.map((j) => j.agent))];
    if (agents.length === 2 && latest.length >= PING_PONG.n) out.push({ task, agents, runs: latest.length, since: latest[0]?.started_at ?? new Date(0) });
  }
  return out;
}

/** Tasks blocked on each other in a ring: each strongly connected group of 2 or more (Tarjan's algorithm, linear in the edges),
 * its tasks in order. */
export function blockedCycles(edges: { task: number; blocker: number }[]) {
  const on = new Map<number, number[]>();
  for (const e of edges) on.set(e.task, [...(on.get(e.task) ?? []), e.blocker]);
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const out: { tasks: number[] }[] = [];
  let next = 0;
  // Iterative, so a long chain never deepens the call stack.
  for (const root of on.keys()) {
    if (index.has(root)) continue;
    const work: { v: number; i: number }[] = [{ v: root, i: 0 }];
    index.set(root, next);
    low.set(root, next++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1];
      if (!top) break;
      const ws = on.get(top.v) ?? [];
      if (top.i < ws.length) {
        const w = ws[top.i++] ?? top.v;
        if (!index.has(w)) {
          index.set(w, next);
          low.set(w, next++);
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v) ?? 0, index.get(w) ?? 0));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v) ?? 0, low.get(top.v) ?? 0));
      if (low.get(top.v) === index.get(top.v)) {
        const group: number[] = [];
        for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
          onStack.delete(x);
          group.push(x);
          if (x === top.v) break;
        }
        if (group.length > 1) out.push({ tasks: group.sort((p, q) => p - q) });
      }
    }
  }
  return out.sort((p, q) => (p.tasks[0] ?? 0) - (q.tasks[0] ?? 0));
}

/** A day's billed spend above 2x the average of the 7 priced days before it, once at least 3 exist; yesterday and today (UTC) are both checked, and the worst day is the one listed. */
function spendSpike(byDay: Map<string, number>, now: Date) {
  const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const addDays = (day: string, n: number) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * DAY);
  const today = dayOf(now.getTime());
  let worst: { day: string; spent: number; avg: number; n: number } | undefined;
  for (const day of [addDays(today, -1), today]) {
    const from = addDays(day, -7);
    const prior = [...byDay].filter(([d, usd]) => d >= from && d < day && usd > 0).map(([, usd]) => usd);
    const spent = byDay.get(day) ?? 0;
    if (prior.length < SPEND_BASELINE_DAYS) continue;
    const avg = prior.reduce((a, b) => a + b, 0) / prior.length;
    if (spent < SPEND_FLOOR_USD || spent <= SPEND_FACTOR * avg) continue;
    if (!worst || spent / avg > worst.spent / worst.avg) worst = { day, spent, avg, n: prior.length };
  }
  return worst;
}

export async function detectorLists(tx: Tx, ws: string, now: Date, o: { gate?: ModuleGate & WorklistPorts } = {}): Promise<DetectorLists> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const clock = await deliveryClock(tx, ws, now);
  const ended = async (sinceMs: number, limit: number) =>
    (
      await tx.query(
        `select t.number, a.key as agent, left(x.why, 300) as why, x.ended_at from core.attempts x
         join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
         where x.workspace_id = $1 and x.state = 'failed' and x.ended_at > $2 order by x.ended_at desc limit ${limit}`,
        [ws, before(sinceMs)],
      )
    ).rows.map((r) => Ended.parse(r));
  const started = (
    await tx.query(
      `select t.number, a.key as agent, x.started_at from core.attempts x
       join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
       where x.workspace_id = $1 and x.started_at > $2 and x.state <> 'superseded' order by x.started_at limit 5000`,
      [ws, before(PING_PONG.spanMs)],
    )
  ).rows.map((r) => Started.parse(r));

  const longRuns = (
    await tx.query(
      `select t.number as task, a.key as agent, x.started_at as since from core.attempts x
       join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
       where x.workspace_id = $1 and x.state = 'running' and x.waiting is null and x.started_at < $2 order by x.started_at limit ${LIMIT + 1}`,
      [ws, before(STUCK_RUN_MS)],
    )
  ).rows.map((r) => z.object({ task: z.coerce.number(), agent: z.string(), since: z.date() }).parse(r));

  // A write refused with no owner decision (by the AI reviewer, or a send-time check: the row alone can't tell them apart, so
  // `last_reason` carries the newest refusal's words), on an open task, by tool: 5 in 7 days, the last over an hour ago, with no write of that tool on
  // the task since that got past review, and no word on the task since from the owner or another agent (a re-brief).
  const rejectLoops = (
    await tx.query(
      `select t.number as task, r.connection || '.' || r.tool as tool, r.n as rejections, r.last as since,
         (select left(z.outcome #>> '{}', 300) from core.writes z where z.workspace_id = $1 and z.task_id = r.task_id and z.connection = r.connection and z.tool = r.tool and z.state = 'refused'
           and not exists (select 1 from core.decisions d where d.workspace_id = z.workspace_id and d.write_id = z.id) order by z.updated_at desc limit 1) as last_reason
       from (
         select w.task_id, w.connection, w.tool, count(*) as n, max(w.updated_at) as last from core.writes w
         where w.workspace_id = $1 and w.state = 'refused' and w.task_id is not null and w.updated_at > $2
           and not exists (select 1 from core.decisions d where d.workspace_id = w.workspace_id and d.write_id = w.id)
         group by w.task_id, w.connection, w.tool having count(*) >= ${REJECT_LOOP.n}) r
       join core.tasks t on t.workspace_id = $1 and t.id = r.task_id
       where ${OPEN_TASK("t")} and r.last < $3
         and not exists (select 1 from core.writes p where p.workspace_id = $1 and p.task_id = r.task_id and p.connection = r.connection and p.tool = r.tool
                         and p.created_at > r.last and p.state in ('sending', 'delivered', 'failed', 'unknown'))
         and not exists (select 1 from core.comments c where c.workspace_id = $1 and c.task_id = r.task_id and c.at > r.last
                         and (c.author->>'kind' = 'user' or (c.author->>'kind' = 'agent' and c.author->>'agent' is distinct from t.assignee_agent_id::text)))
       order by r.last limit ${LIMIT + 1}`,
      [ws, before(REJECT_LOOP.windowMs), before(REJECT_LOOP.quietMs)],
    )
  ).rows.map((r) => z.object({ task: z.coerce.number(), tool: z.string(), rejections: z.coerce.number(), last_reason: z.string().nullable(), since: z.date() }).parse(r));

  const reviewStalls = (
    await tx.query(
      `select t.number as task, w.connection || '.' || w.tool as tool, a.key as agent, w.created_at as since from core.writes w
       left join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id left join core.agents a on a.workspace_id = w.workspace_id and a.id = w.agent_id
       where w.workspace_id = $1 and w.state = 'intent' and w.created_at < $2 and coalesce(w.rules->>'review', '') <> 'none'
         and not exists (select 1 from core.decisions d where d.workspace_id = w.workspace_id and d.write_id = w.id)
       order by w.created_at limit ${LIMIT + 1}`,
      [ws, before(REVIEW_STALL_MS)],
    )
  ).rows.map((r) => z.object({ task: z.coerce.number().nullable(), tool: z.string(), agent: z.string().nullable(), since: z.date() }).parse(r));

  // Open tasks for one agent under one parent with the same title (12+ letters and digits once folded); a routine's own run is never one.
  const duplicates = (
    await tx.query(
      `select a.key as agent, min(left(t.title, ${TITLE})) as title, array_agg(t.number order by t.number) as tasks from core.tasks t
       join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id
       where t.workspace_id = $1 and ${OPEN_TASK("t")} and t.schedule_id is null and t.chat_agent is null and t.merged_into is null
         and length(trim(regexp_replace(lower(t.title), '[^a-z0-9]+', ' ', 'g'))) >= 12
       group by a.key, t.parent_id, trim(regexp_replace(lower(t.title), '[^a-z0-9]+', ' ', 'g')) having count(*) > 1
       order by min(t.number) limit ${LIMIT + 1}`,
      [ws],
    )
  ).rows.map((r) => z.object({ agent: z.string(), title: z.string(), tasks: z.array(z.coerce.number()) }).parse(r));

  const edges = (
    await tx.query(
      `select t.number as task, b.number as blocker from core.task_blockers k
       join core.tasks t on t.workspace_id = k.workspace_id and t.id = k.task_id join core.tasks b on b.workspace_id = k.workspace_id and b.id = k.blocker_id
       where k.workspace_id = $1 and ${OPEN_TASK("t")} and ${OPEN_TASK("b")}`,
      [ws],
    )
  ).rows.map((r) => z.object({ task: z.coerce.number(), blocker: z.coerce.number() }).parse(r));

  // A chat whose newest owner message is 15 minutes to 6 hours old with nothing after it from an agent (a reply or a notice); a note
  // the core wrote to move the task is no answer.
  const unanswered = (
    await tx.query(
      `select t.number as task, a.key as agent, o.at as since from core.tasks t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.chat_agent
       join lateral (select c.at from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id
                       and ${OWNER_AUTHOR_SQL("c.author")} order by c.at desc limit 1) o on true
       where t.workspace_id = $1 and t.chat_agent is not null and o.at < $2 and o.at > $3
         and not exists (select 1 from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.at > o.at and c.author->>'kind' = 'agent')
       order by o.at limit ${LIMIT + 1}`,
      [ws, before(SILENT_MS), before(SILENT_LOOKBACK_MS)],
    )
  ).rows.map((r) => z.object({ task: z.coerce.number(), agent: z.string(), since: z.date() }).parse(r));

  const days = (
    // Days in UTC from each call's own time: the ledger's `day` column is the inserting session's date.
    await tx.query(
      "select ((at at time zone 'UTC')::date)::text as day, sum(cost_usd) as usd from core.spend where workspace_id = $1 and status = 'settled' and at >= $2 and cost_usd > 0 group by 1",
      [ws, new Date(Date.parse(`${new Date(now.getTime() - 9 * DAY).toISOString().slice(0, 10)}T00:00:00Z`))],
    )
  ).rows.map((r) => z.object({ day: z.string(), usd: z.coerce.number() }).parse(r)).map((r) => [r.day, r.usd] as const);
  const worst = spendSpike(new Map(days), now);
  const top = worst
    ? (
        await tx.query(
          `select coalesce(a.key, 'kernel') as agent, sum(s.cost_usd) as usd from core.spend s left join core.attempts x on x.workspace_id = s.workspace_id and x.id = s.attempt_id
           left join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
           where s.workspace_id = $1 and s.status = 'settled' and (s.at at time zone 'UTC')::date = $2::date group by 1 order by 2 desc limit 3`,
          [ws, worst.day],
        )
      ).rows.map((r) => z.object({ agent: z.string(), usd: z.coerce.number() }).parse(r)).map((r) => ({ agent: r.agent, usd: Math.round(r.usd * 100) / 100 }))
    : [];

  // Events no reader acts on, one row per subject and outcome (count, the oldest, the newest words; newest occurrence first): a
  // poisoned event (three failures, the subscription moved past it, until Replay delivers it), a retention gap not resynced, a
  // refused effect, and a source item the kernel refused (its events never reached the log). Failed work is never dropped: it parks
  // and is reported once.
  const dead = (
    await tx.query(
      `select subject, reader, outcome, count, since, why from (
         select d.subject, coalesce(s.module || '.' || s.handler, s.routine) as reader, d.outcome, count(*)::int as count, min(d.at) as since,
                max(d.at) as newest, left((array_agg(d.why order by d.at desc))[1], 300) as why
         from core.dispositions d left join core.subscriptions s on s.workspace_id = d.workspace_id and d.subject = 'subscription:' || s.id::text
         where d.workspace_id = $1 and d.resolved_at is null
           and (d.outcome in ('poison', 'window_expired') or (d.outcome in ('refused', 'invalid_item', 'too_large') and d.at > $2))
         group by 1, 2, 3
       ) x order by newest desc, since desc, subject, outcome, reader limit ${LIMIT + 1}`,
      [ws, before(DROPPED_MS)],
    )
  ).rows.map((r) => z.object({ subject: z.string(), reader: z.string().nullable(), outcome: z.string(), count: z.number(), why: z.string(), since: z.date() }).parse(r));
  // Routine subscriptions stopped behind a retention gap, since the gap (module subscriptions are listed with their lag). A
  // live routine's lag is not read here: a held one keeps its place by design, so its age alone would be a false alarm.
  const routineLag = (
    await tx.query(
      `select s.routine, s.id::text as subscription, s.state,
              coalesce((select max(d.at) from core.dispositions d where d.workspace_id = s.workspace_id and d.subject = 'subscription:' || s.id::text and d.outcome = 'window_expired'), now()) as since
       from core.subscriptions s where s.workspace_id = $1 and s.owner_kind = 'agent' and s.routine is not null and s.state = 'behind' order by 4 limit ${LIMIT + 1}`,
      [ws],
    )
  ).rows.map((r) => z.object({ routine: z.string(), subscription: z.string(), state: z.string(), since: z.date() }).parse(r));
  // Retrying owner notices past the oldest age: the count includes every retrying queued notice, so the singleton
  // reports a backlog even when the oldest is the only one that crossed the threshold.
  const queuedNotices = (
    await tx.query(
      `select count(*)::int as count, min(created_at) as since from core.notices
       where workspace_id = $1 and state = 'queued' and attempts > 0
       having min(created_at) < $2`,
      [ws, before(NOTICE_BACKLOG_MS)],
    )
  ).rows.map((r) => z.object({ count: z.number(), since: z.date() }).parse(r));

  return {
    shared_failures: cut(sharedFailures(await ended(SHARED_FAIL.windowMs, SHARED_FAIL.lookups))),
    repeat_failures: cut(repeatedFailures(await ended(REPEAT_FAILS.freshMs + REPEAT_FAILS.spanMs, 2000), now)),
    ping_pong: cut(pingPong(started)),
    long_runs: cut(longRuns),
    reject_loops: cut(rejectLoops),
    review_stalls: cut(reviewStalls),
    duplicate_tasks: cut(duplicates),
    blocked_cycles: cut(blockedCycles(edges)),
    unanswered_chats: cut(unanswered),
    dead_events: cut(dead),
    routine_lag: cut(routineLag),
    queued_notices: cut(queuedNotices),
    feed_lag: cut(feedLag(await moduleReaders(tx, ws, o.gate), now.getTime(), clock)),
    router_lag: cut(await routerLag(tx, ws, now, clock)),
    stale_worklist: cut(await staleWorklist(o.gate ?? {}, now)),
    spend_spike: { items: worst ? [{ day: worst.day, usd: Math.round(worst.spent * 100) / 100, average_usd: Math.round(worst.avg * 100) / 100, days: worst.n, top_agents: top }] : [], more: false },
  };
}
