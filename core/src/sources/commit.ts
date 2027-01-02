import { capText as sdkCapText, Cursor, Item, SourceEvent, type Json, type Page, type ParsedSourceDecl, type Row, type Table } from "@aidenhq/core-sdk";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { z } from "zod";
import { append, type HeldHead, lockHead, NOTICE_EVENT } from "../events/index.ts";
import { isMap, type Refusal, refuse, type SourceKey, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { classify, deriveEvent, emitsEvents, owedOf, scopeStep, type Disposition, type ScopeEffect, type ScopeEvent, type ScopeState, type Up, type Walk } from "./decide.ts";
import { schemaOf } from "./schema.ts";

const ident = pg.escapeIdentifier;
// One page transaction holds at most this many items; a larger page commits in chunks, and only its last chunk saves
// the cursor. A page writes under the workspace's event head, so a small chunk bounds how long every other source (and
// the kernel's own appends) wait for it.
export const CHUNK = 50;
export const STATE_MAX = 8 * 1024 * 1024;
// Change-log values are cut to about 4 KB.
export type Guard =
  | { kind: "pass"; run: string; walk: Walk; readCursor: Cursor | null }
  // `alive`: the listen call that pushed is still live, checked under the account lock (a cancelled call commits nothing).
  | { kind: "push"; holder: string; alive?: () => boolean }
  | { kind: "replay" }
  | { kind: "webhook" };

export type CommitInput = Pick<Page, "next" | "done" | "state" | "lost" | "measured" | "unread" | "invalid"> & { items: unknown[]; silent?: boolean; position?: string };

// Source pages commit through one lane per workspace: a page transaction waits for the workspace's event head before it
// writes rows or events, and a transaction parked on that lock holds a pooled client. Serializing before the transaction
// opens keeps the waiting pages off the pool, so a full sweep cannot starve the scheduler's claims or the kernel's reads.
// Waiting for the lane is itself bounded (`waitMs`): a caller that gives up leaves the queue, and its page never runs later.
type LaneSlot = { start: () => void; started: boolean };
type Lane = { running: boolean; queue: LaneSlot[] };
const pageLanes = new WeakMap<Store, Map<WorkspaceId, Lane>>();
export function serialPage<T>(store: Store, ws: WorkspaceId, fn: () => Promise<T>, waitMs?: number): Promise<T> {
  let byWs = pageLanes.get(store);
  if (!byWs) {
    byWs = new Map();
    pageLanes.set(store, byWs);
  }
  let lane = byWs.get(ws);
  if (!lane) {
    lane = { running: false, queue: [] };
    byWs.set(ws, lane);
  }
  const run = async (): Promise<T> => {
    try {
      return await fn();
    } finally {
      const next = lane!.queue.shift();
      if (next) next.start();
      else {
        lane!.running = false;
        if (byWs!.get(ws) === lane) byWs!.delete(ws);
      }
    }
  };
  if (!lane.running) {
    lane.running = true;
    return run();
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slot: LaneSlot = {
      started: false,
      start: () => {
        slot.started = true;
        if (timer) clearTimeout(timer);
        void run().then(resolve, reject);
      },
    };
    lane!.queue.push(slot);
    if (waitMs !== undefined) {
      timer = setTimeout(() => {
        if (slot.started) return;
        const i = lane!.queue.indexOf(slot);
        if (i >= 0) lane!.queue.splice(i, 1);
        reject(new Error(`the source page lane was busy for ${Math.round(waitMs / 1000)} s`));
      }, Math.max(0, waitMs));
      timer.unref?.();
    }
  });
}

// Parsing and diffing a page's items is synchronous work on the kernel's event loop; yielding between items and events
// keeps pings, heartbeats and HTTP answering while a page commits.
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const YIELD_ITEMS = 8;
const YIELD_EVENTS = 32;

// What the page transaction needs beyond the rows: the source's declaration (from its load), whether its connection
// attests, which tables bulk-off keeps writing, and the injected clock.
// `writes(table, requiredBy)`: an item's own `requiredBy` replaces its table's. `seqFrom`: when the live page sequence this page
// ends began (coverage moves to it once the sequence is done); `wakes`: the doorbell count the live read began at.
type CommitCtx = { decl: ParsedSourceDecl; attests: boolean; writes(table: string, requiredBy?: readonly string[]): boolean; now: Date; startedAt?: Date; fetchedAt?: Date; seqFrom?: Date; wakes?: number };

// `%` and `/` escaped, so the three parts of a key never run into each other.
const esc = (s: string) => s.replace(/%/g, "%25").replace(/\//g, "%2F");
/**
 * A source event's identity (C2): the vendor namespace it is unique in, the object and its transition. The same item from
 * push, poll, a recovery walk or another account of the namespace has one key, so `events.keys` announces it once.
 */
export const canonicalKey = (ns: string, e: { id: string; revision?: string | undefined }) => `${esc(ns)}/${esc(e.id)}/${esc(e.revision ?? "")}`;

export const subjectOf = (k: Pick<SourceKey, "source" | "account" | "scope">) => `${k.source}/${k.account}/${k.scope}`;

const capText = (s: string | null): string | null => sdkCapText(s).text;

const WalkRow = z.enum(["live", "history"]);
const PageRefusalRow = z.object({ walk: WalkRow, page: z.string(), refusals: z.number().int().min(1) });
const ScopeRow = z.object({
  state: z.enum(["starting", "history", "live", "needs_authorization", "retired"]),
  retire: z.enum(["keep", "purge"]),
  live_since: z.date().nullable(),
  live: Cursor.nullable(),
  history: Cursor.nullable(),
  high_committed: z.date().nullable(),
  covered_to: z.date().nullable(),
  live_seq_from: z.date().nullable(),
  live_at: z.date().nullable(),
  live_wakes: z.coerce.number(),
  history_retry_at: z.date().nullable(),
  owed_from: z.date().nullable(),
  history_days: z.number(),
  page_refusals: z.array(PageRefusalRow).default([]),
  baseline_from: z.date().nullable(),
  baseline_cursor: Cursor.nullable(),
  every_ms: z.coerce.number(),
  resync: z
    .object({ from: z.string(), to: z.string(), id: z.string().optional(), owed: z.literal(true).optional(), lost: z.array(z.object({ from: z.string(), to: z.string() })).optional(), startedAt: z.string().optional(), retryAt: z.string().optional(), fails: z.number().optional() })
    .nullable(),
  next_at: z.date().nullable(),
  live_run: z.string().nullable(),
  fails: z.number(),
  last_error: z.string().nullable(),
  auth: z.object({ cause: z.enum(["expired", "forbidden", "sso", "restricted", "app_not_installed"]), message: z.string(), url: z.string().optional(), fails: z.number(), walk: WalkRow }).nullable().default(null),
  retired_at: z.date().nullable(),
  wakes: z.coerce.number(),
});
const SCOPE_COLS = Object.keys(ScopeRow.shape).join(", ");
const ModuleState = z.object({ module_state: z.record(z.string(), z.unknown()) });
type Scoped = Pick<SourceKey, "source" | "account" | "scope">;

// The scope row without its module state, which can be large: only a fetch and a page that changes it read that.
export async function loadScope(tx: Tx, ws: WorkspaceId, k: Scoped, o: { lock: boolean; state: true }): Promise<(ScopeState & { moduleState: Record<string, unknown> }) | undefined>;
export async function loadScope(tx: Tx, ws: WorkspaceId, k: Scoped, o: { lock: boolean; state?: false }): Promise<ScopeState | undefined>;
export async function loadScope(tx: Tx, ws: WorkspaceId, k: Scoped, o: { lock: boolean; state?: boolean }): Promise<(ScopeState & { moduleState?: Record<string, unknown> }) | undefined> {
  const { rows } = await tx.query(
    `select ${SCOPE_COLS}${o.state ? ", module_state" : ""} from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4${o.lock ? " for update" : ""}`,
    [ws, k.source, k.account, k.scope],
  );
  if (!rows[0]) return undefined;
  const r = ScopeRow.parse(rows[0]);
  const s: ScopeState = {
    state: r.state, retire: r.retire, liveSince: r.live_since, live: r.live, history: r.history, highCommitted: r.high_committed, coveredTo: r.covered_to, seqFrom: r.live_seq_from, liveAt: r.live_at, liveWakes: r.live_wakes, historyRetryAt: r.history_retry_at,
    owedFrom: r.owed_from, historyDays: r.history_days, pageRefusals: r.page_refusals, baselineFrom: r.baseline_from, baselineCursor: r.baseline_cursor, everyMs: r.every_ms, resync: r.resync, nextAt: r.next_at, liveRun: r.live_run,
    fails: r.fails, lastError: r.last_error, auth: r.auth, retiredAt: r.retired_at, wakes: r.wakes,
  };
  return o.state ? { ...s, moduleState: ModuleState.parse(rows[0]).module_state } : s;
}

const j = (v: unknown) => (v == null ? null : JSON.stringify(v));

async function saveScope(tx: Tx, ws: WorkspaceId, k: Pick<SourceKey, "source" | "account" | "scope">, s: ScopeState, o: { insert?: boolean; moduleState?: Record<string, unknown> } = {}) {
  const vals = [ws, k.source, k.account, k.scope, s.state, s.retire, s.liveSince, j(s.live), j(s.history), s.highCommitted, s.coveredTo, s.seqFrom, s.owedFrom, s.historyDays, s.baselineFrom, j(s.baselineCursor), s.everyMs, j(s.resync), s.nextAt, s.liveRun, s.fails, s.lastError, j(s.auth), s.retiredAt, j(s.pageRefusals), j(s.liveAt), s.liveWakes, j(s.historyRetryAt)];
  const cols = "state, retire, live_since, live, history, high_committed, covered_to, live_seq_from, owed_from, history_days, baseline_from, baseline_cursor, every_ms, resync, next_at, live_run, fails, last_error, auth, retired_at, page_refusals, live_at, live_wakes, history_retry_at";
  // A released claim (no `live_run`) takes its expiry with it, in the same statement.
  const names = cols.split(", ");
  const sets = [...names.map((c, i) => `${c} = $${i + 5}`), `live_until = case when $${names.indexOf("live_run") + 5}::text is null then null else core.source_scopes.live_until end`].join(", ");
  if (o.insert) {
    // S11 restarts a retired scope fresh: no cursor, no module state.
    await tx.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, ${cols}) values ($1, $2, $3, $4, ${vals.slice(4).map((_, i) => `$${i + 5}`).join(", ")})
       on conflict (workspace_id, source, account, scope) do update set ${sets}, module_state = '{}'`,
      vals,
    );
    return;
  }
  const state = o.moduleState === undefined ? [] : [JSON.stringify(o.moduleState)];
  await tx.query(
    `update core.source_scopes set ${sets}${state.length ? `, module_state = $${vals.length + 1}` : ""} where workspace_id = $1 and source = $2 and account = $3 and scope = $4`,
    [...vals, ...state],
  );
}

// Effects of a scope transition, in the transaction that made it. The page transaction calls nothing in `work`, so the
// resync events are appended directly.
// `nextAt`: the poll the transition scheduled after the pass (its cadence, or a vendor's retry deadline), written on the row
// so a fleet read tells a source the poller was told to wait on from one that stopped being polled.
// `head`: the workspace's event head, locked before the scope row; an effect that appends an event needs it, since taking it
// after the scope would invert the order every page takes them in.
export async function applyEffects(tx: Tx, ws: WorkspaceId, k: SourceKey, effects: ScopeEffect[], ctx: Pick<CommitCtx, "decl" | "now" | "startedAt"> & { rows?: number; measured?: Page["measured"]; nextAt?: Date | null; head?: HeldHead }) {
  const subject = subjectOf(k);
  for (const e of effects) {
    if (e.kind === "disposition") await disposition(tx, ws, subject, e.d, { key: k });
    else if (e.kind === "event") {
      if (!ctx.head) throw new Error(`${e.event} for ${subject}: the event head must be locked before the scope`);
      const id = `${e.event}:${subject}:${String(e.body.from ?? "")}:${String(e.body.to ?? "")}`;
      await append(tx, ws, { source: "core", sourceId: id, kind: e.event, actor: { kind: "system" }, body: { source: k.source, account: k.account, scope: k.scope, ...e.body }, at: ctx.now }, { head: ctx.head });
    } else if (e.kind === "ingest_run") {
      const startedAt = ctx.startedAt ?? ctx.now;
      const values = [ws, k.source, `${k.account}/${k.scope}`, startedAt, ctx.now, ctx.rows ?? 0, e.error ?? null, e.status, e.error ? null : (ctx.measured?.total ?? null), e.error ? null : (ctx.measured?.fetched ?? null), e.finished ?? null, e.detail ?? null, ctx.nextAt ?? null, e.failure ?? null, e.run ?? null];
      // $4 is the pass's start instant and $15 its run. Its run matches the marker a pass wrote, and a legacy marker (no
      // run) matches by its start instant, or by the scope when a known run has no start instant. With neither identity,
      // only a legacy marker in the scope matches: a marker carrying a run is never retired without naming that run.
      const ownsRunning = (run: string, started: string) =>
        `status = 'running' and ((${run}::text is not null and (live_run = ${run}::text or (live_run is null and (${started}::timestamptz is null or started_at = ${started}::timestamptz)))) or (${run}::text is null and ((${started}::timestamptz is not null and started_at = ${started}::timestamptz) or (${started}::timestamptz is null and live_run is null))))`;
      const mine = ownsRunning("$15", "$4");
      const running = [ws, k.source, `${k.account}/${k.scope}`, ctx.startedAt ?? null, ...values.slice(4)];
      // A pass released before it read anything took no part in the scope's work: its start marker is removed rather than
      // left running.
      if (e.status === null && e.drop) {
        await tx.query(
          `delete from src_meta.ingest_run where workspace_id = $1 and source = $2 and scope = $3 and status = 'running'
             and ${ownsRunning("$5", "$4")}`,
          [ws, k.source, `${k.account}/${k.scope}`, ctx.startedAt ?? null, e.run ?? null],
        );
        continue;
      }
      // A pass's finish retires its own start marker instead of leaving it behind as a running row.
      if (e.status === null && !e.keepRunning) {
        const retired = await tx.query(
          `update src_meta.ingest_run set finished_at = $5, rows = $6, error = $7, status = $8, total = $9, fetched = $10, finished = $11, detail = $12, next_at = $13, failure = $14
           where workspace_id = $1 and source = $2 and scope = $3 and ${mine}`,
          running,
        );
        if (retired.rowCount) continue;
      }
      // A nonterminal failure, or a finish whose start marker was missing, is its own row with its error and failure.
      await tx.query(
        `insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, rows, error, status, total, fetched, finished, detail, next_at, failure, live_run)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        values,
      );
    } else if (e.kind === "purge") {
      // Warehouse rows carry the scope, not the account: another account still reading the same scope keeps them.
      const shared = await tx.query("select 1 from core.source_scopes where workspace_id = $1 and source = $2 and scope = $3 and account <> $4 and state <> 'retired'", [ws, k.source, k.scope, k.account]);
      if (shared.rowCount) continue;
      const schema = schemaOf(k.source);
      for (const t of ctx.decl.tables) if (t.scope) await tx.query(`delete from ${ident(schema)}.${ident(t.name)} where workspace_id = $1 and ${ident(t.scope)} = $2`, [ws, k.scope]);
      await tx.query(`delete from ${ident(schema)}.change where workspace_id = $1 and scope = $2`, [ws, k.scope]);
      // Done once: a purged scope owes nothing more (a later declaration sets its retire rule again).
      await tx.query("update core.source_scopes set retire = 'keep' where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [ws, k.source, k.account, k.scope]);
    } else if (e.kind === "resynced") {
      // Only what the walk served: a range it could not read stays open.
      const closed = await tx.query(
        `update core.dispositions d set resolved_at = $7 where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and outcome = 'window_expired' and resolved_at is null
           and (detail->>'from')::timestamptz >= $5::timestamptz and (detail->>'to')::timestamptz <= $6::timestamptz
           and not exists (select 1 from jsonb_to_recordset($8::jsonb) as x("from" timestamptz, "to" timestamptz)
             where x."from" < (d.detail->>'to')::timestamptz and x."to" > (d.detail->>'from')::timestamptz)`,
        [ws, k.source, k.account, k.scope, e.from, e.to, ctx.now, JSON.stringify(e.except)],
      );
      if (e.owed && !closed.rowCount) continue;
      const range = { from: e.from, to: e.to };
      await applyEffects(tx, ws, k, [{ kind: "event", event: "source.resynced", body: range }, { kind: "disposition", d: { outcome: "resynced", why: `resynced ${e.from} to ${e.to}`, detail: range } }], ctx);
    }
  }
}

// `key`, when the disposition is about one scope: recovery and Board find it by that key, never by its subject text.
export async function disposition(tx: Tx, ws: WorkspaceId, subject: string, d: Disposition | { outcome: "too_large" | "invalid_item" | "refused"; why: string; detail: Record<string, Json> }, o: { sourceId?: string; kind?: "source" | "event"; key?: Pick<SourceKey, "source" | "account" | "scope"> } = {}) {
  // A scope's retirement record is the latest one: an older one answers no board or resync read, and keeping each cycle
  // would accumulate them forever (retention keeps every `retired` row).
  if (d.outcome === "retired" && o.key) {
    await tx.query("delete from core.dispositions where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and outcome = 'retired'", [ws, o.key.source, o.key.account, o.key.scope]);
  }
  await tx.query("insert into core.dispositions (workspace_id, subject_kind, subject, source_id, outcome, why, detail, source, account, scope) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
    ws, o.kind ?? "source", subject, o.sourceId ?? null, d.outcome, d.why, JSON.stringify(d.detail), o.key?.source ?? null, o.key?.account ?? null, o.key?.scope ?? null,
  ]);
}

// Applies one scope transition under the row lock already held; a refused transition changes nothing.
export async function transition(tx: Tx, ws: WorkspaceId, k: SourceKey, s: ScopeState | undefined, e: ScopeEvent, ctx: Pick<CommitCtx, "decl" | "now" | "startedAt"> & { rows?: number; measured?: Page["measured"]; moduleState?: Record<string, unknown>; head?: HeldHead }): Promise<ScopeState | Refusal> {
  const r = scopeStep(s, e, ctx.now);
  if ("refused" in r) return refuse("superseded", r.refused);
  await saveScope(tx, ws, k, r.state, { insert: !s || (e.kind === "declared" && s.state === "retired"), ...(ctx.moduleState ? { moduleState: ctx.moduleState } : {}) });
  await applyEffects(tx, ws, k, r.effects, { ...ctx, nextAt: r.state.nextAt });
  return r.state;
}

type Upserted = Exclude<Up, "none">;

// The page transaction: the head lock first when the page can write (so `seq` and event positions follow commit order), then the scope or
// account row and its guard, then every row, change, event, the module state and the cursor, or none of them.
export async function commitPage(tx: Tx, ws: WorkspaceId, key: SourceKey, page: CommitInput, guard: Guard, ctx: CommitCtx): Promise<{ rows: number; events: number } | Refusal> {
  if (page.items.length > CHUNK) throw new Error(`a page transaction holds at most ${CHUNK} items; chunk the page`);
  // A page that can write no row and no event (an empty live poll, the usual one) leaves the head alone, so it never queues
  // behind the workspace's appends.
  const head = page.items.length > 0 || (guard.kind === "pass" && emitsEvents({ kind: "committed", walk: guard.walk, done: page.done, lost: page.lost })) ? await lockHead(tx, ws) : undefined;
  let owed: ReturnType<typeof owedOf>;
  let liveSince: Date;
  // The account's activation: what lies before it is Day 0 (a scope that started later still dates Day 0 from its account).
  let activation: Date;
  let scope: ScopeState | undefined;
  if (guard.kind === "pass") {
    scope = await loadScope(tx, ws, key, { lock: true });
    const cursor = guard.walk === "live" ? scope?.live : scope?.history;
    if (!scope || scope.liveRun !== guard.run || JSON.stringify(cursor ?? null) !== JSON.stringify(guard.readCursor)) return refuse("superseded", "another pass owns this scope, or its cursor moved");
    if (!scope.liveSince) return refuse("superseded", "the scope has not started");
    liveSince = scope.liveSince;
    // Read without a lock (reconcile locks the account before its scopes): a page fetched before a disconnect or a
    // switch-off lands nothing.
    const acct = await tx.query("select live_since from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 and live and disconnected_at is null", [ws, key.source, key.account]);
    if (!acct.rowCount) return refuse("not_live", "the account is not live or was disconnected");
    activation = z.date().parse(acct.rows[0]?.live_since);
  } else {
    const { rows } = await tx.query("select live, disconnected_at, live_since, lease_holder from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 for no key update", [ws, key.source, key.account]);
    const acct = z.object({ live: z.boolean(), disconnected_at: z.date().nullable(), live_since: z.date(), lease_holder: z.string().nullable() }).safeParse(rows[0]);
    if (!acct.success) return refuse("unknown_account", `no account ${key.account} for source ${key.source}`);
    // Live input is taken only while the account is live and connected; a replay (the shadow week) runs while it is not.
    if (guard.kind !== "replay" && (!acct.data.live || acct.data.disconnected_at)) return refuse("not_live", "the account is not live or was disconnected");
    if (guard.kind === "push" && (acct.data.lease_holder !== guard.holder || guard.alive?.() === false)) return refuse("superseded", "the lease is held elsewhere");
    // A push that keeps the scope's module state current (a pin the live feed saw) reads the scope under its lock, so the state moves with its events.
    if (page.state) scope = await loadScope(tx, ws, key, { lock: true });
    liveSince = acct.data.live_since;
    activation = acct.data.live_since;
  }
  // A recovery walk announces what it owes (C1); a silent re-baseline is silent only up to its own end: a vendor that lists
  // past the window still yields news.
  if (guard.kind === "pass" && guard.walk === "history" && scope) owed = owedOf(scope);
  const replayTo = guard.kind === "pass" && guard.walk === "history" && scope?.resync != null && !owed ? Date.parse(scope.resync.to) : undefined;
  const silentAt = (at: Date) => page.silent === true || (replayTo !== undefined && at.getTime() < replayTo);
  const history = guard.kind === "pass" && guard.walk === "history";
  // A new scope's first live read (its overlap before `liveSince`), its history backfill and a replay stay silent for rows older than
  // `liveSince`: once the scope has read a complete live sequence, a feature-required row first seen on a live read is news,
  // however old its vendor time (a late thread reply).
  const liveRead = guard.kind === "pass" && guard.walk === "live" && scope?.coveredTo != null;

  let moduleState: Record<string, unknown> | undefined;
  if (page.state && scope) {
    const stored = ModuleState.parse((await tx.query("select module_state from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [ws, key.source, key.account, key.scope])).rows[0]).module_state;
    const merged: Record<string, unknown> = { ...stored, ...page.state.set };
    for (const k of page.state.del ?? []) delete merged[k];
    if (Buffer.byteLength(JSON.stringify(merged)) > STATE_MAX) return refuse("too_large", "the scope's module state would exceed 8 MiB");
    // An unchanged state is not rewritten: the row's large value is left as it is.
    if (!isDeepStrictEqual(merged, stored)) moduleState = merged;
  }

  const tables = new Map(ctx.decl.tables.map((t) => [t.name, t]));
  const subject = subjectOf(key);
  let rows = 0;
  let events = 0;
  let high: Date | null = null;
  const bad = (why: string, detail: Record<string, Json>) => disposition(tx, ws, subject, { outcome: "invalid_item", why, detail }, { kind: "source", key });
  // Records the module could not read as items: a payload-free record of each, in this page's transaction, so the cursor never moves past one unseen.
  for (const x of page.invalid ?? []) await bad(x.why.replace(/\u0000/g, ""), { ref: x.ref.replace(/\u0000/g, "") });
  for (const [index, raw] of page.items.entries()) {
    if (index > 0 && index % YIELD_ITEMS === 0) await yieldLoop();
    const parsed = Item.safeParse(raw);
    if (!parsed.success) {
      await bad("the item did not parse", { issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`) });
      continue;
    }
    const item = parsed.data;
    const at = new Date(item.at);
    const silent = silentAt(at);
    if (!high || at > high) high = at;
    const table = item.table === undefined ? undefined : tables.get(item.table);
    if (item.table !== undefined && !table) {
      await bad(`unknown table ${item.table}`, { table: item.table });
      continue;
    }
    if (item.replace && !validReplace(tables, item.replace)) {
      await bad("a replace may name only a declared table, its declared columns in `where` and its key columns in `keys`", { table: item.replace.table });
      continue;
    }
    const problem = table && item.row ? rowProblem(table, item.row) : undefined;
    if (problem) {
      await bad(problem, { table: item.table ?? "" });
      continue;
    }
    const late = liveRead && (item.requiredBy?.length ?? 0) > 0;
    // The item's row, its replace and its events are written together behind one savepoint.
    const written = await isolated(tx, async () => {
      let up: Up = "none";
      let stored: Row | undefined;
      let appended = 0;
      // An item's own `requiredBy` decides its row and its events alike (bulk ingest off keeps only what features need).
      if (item.requiredBy !== undefined && !ctx.writes(item.table ?? "", item.requiredBy)) return { up, appended };
      if (table && item.row && ctx.writes(table.name, item.requiredBy)) {
        const { baseline, recovered: isRecovered } = classify(item, "new", liveSince, { silent, owed, activation });
        const born = classify(item, "new", liveSince, { silent, owed, late, activation }).baseline;
        ({ up, row: stored } = await upsertIn(tx, ws, schemaOf(key.source), table, item.row, { baseline, born, history, tombstone: item.tombstone === true, present: item.present === true, recovered: isRecovered }));
      }
      // A history walk reads an older snapshot: it never removes rows the live feed may have added since.
      const r = item.replace;
      const t = r ? tables.get(r.table) : undefined;
      if (r && t && !history && ctx.writes(t.name)) await replaceIn(tx, ws, schemaOf(key.source), t, r);
      const { announce, recovered } = classify(item, up, liveSince, { silent, owed, late, activation });
      if (!announce) return { up, appended };
      // Derived from the row as stored, when it moved or is owed; a tombstone's explicit events lose their text too.
      // A recovery re-read of an unchanged row keys as a new row: its first announcement, or the one a silent read never made.
      const derived = table && stored && (up === "new" || up === "changed" || recovered) ? deriveEvent(table, stored, item.at, up) : undefined;
      for (const [eventIndex, ev] of (item.events ?? (derived ? [derived] : [])).entries()) {
        if (eventIndex > 0 && eventIndex % YIELD_EVENTS === 0) await yieldLoop();
        const parsed = SourceEvent.parse(ev);
        const { text: _text, data: _data, ...scrubbed } = parsed;
        const e = item.tombstone && item.events ? scrubbed : parsed;
        // Only the kernel's notice recorder tells the owner something.
        if (e.kind === NOTICE_EVENT) {
          await disposition(tx, ws, subject, { outcome: "invalid_item", why: "reserved event kind", detail: { kind: e.kind } }, { sourceId: e.id, kind: "event" });
          continue;
        }
        if (e.connection !== undefined && e.connection !== key.connection) {
          await disposition(tx, ws, subject, { outcome: "invalid_item", why: "connection mismatch", detail: { claimed: e.connection, connection: key.connection } }, { sourceId: e.id, kind: "event", key });
          continue;
        }
        const ns = ctx.decl.namespace === "event" ? e.ns : key.account;
        if (!ns) {
          await disposition(tx, ws, subject, { outcome: "invalid_item", why: "the source keys events by their own namespace, and this one names none", detail: {} }, { sourceId: e.id, kind: "event", key });
          continue;
        }
        const res = await append(tx, ws, {
          source: key.connection,
          sourceId: canonicalKey(ns, e),
          kind: e.kind,
          actor: { kind: "connector", connection: key.connection, externalId: e.author ?? "", attestedOwner: e.from_owner === true && ctx.attests },
          // The account is host-bound like the connection: the summons it opens is settled as that account.
          // `occurred_at` and `recovered` are the kernel's: when it happened at the vendor, and whether an owed range brought it.
          body: { ...e, ns, connection: key.connection, account: key.account, occurred_at: item.at, ...(recovered ? { recovered: true, ...(Date.parse(item.at) < activation.getTime() ? { day0: true } : {}) } : {}) },
          // The log's time is the kernel's clock, the one retention prunes by: the database's own would age a source's events
          // out from under a clock that was moved (a test's frozen year), the moment retention next ran.
          at: ctx.now,
        }, head ? { head } : {});
        if ("position" in res) appended++;
      }
      return { up, appended };
    });
    if ("invalid" in written) {
      await bad(`a value does not fit its column: ${written.invalid}`, { table: item.table ?? item.replace?.table ?? "" });
      continue;
    }
    if (written.out.up === "new" || written.out.up === "changed") rows++;
    events += written.out.appended;
  }

  if (guard.kind === "pass" && scope) {
    const r = await transition(tx, ws, key, scope, { kind: "committed", run: guard.run, walk: guard.walk, next: page.next, done: page.done, high: guard.walk === "live" ? high : null, fetchedAt: ctx.fetchedAt ?? ctx.now, ...(ctx.seqFrom ? { seqFrom: ctx.seqFrom } : {}), ...(ctx.wakes === undefined ? {} : { wakes: ctx.wakes }), ...(page.lost?.length ? { lost: page.lost } : {}), ...(page.unread ? { unread: true as const } : {}) }, { ...ctx, ...(moduleState ? { moduleState } : {}), ...(head ? { head } : {}) });
    // The guard held under the row lock, so a refusal here is a bug: throw, so the rows roll back with it.
    if ("kind" in r) throw new Error(`the page committed but its scope refused the move: ${r.why}`);
  } else {
    if (moduleState && scope) await tx.query("update core.source_scopes set module_state = $5::jsonb where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [ws, key.source, key.account, key.scope, JSON.stringify(moduleState)]);
    if (page.position !== undefined) await tx.query("update core.source_accounts set position = $4 where workspace_id = $1 and source = $2 and account = $3", [ws, key.source, key.account, page.position]);
  }
  // A listen call cancelled while its page was written commits nothing (the vendor, never acked, delivers it again).
  if (guard.kind === "push" && guard.alive?.() === false) throw new Error("the listen call ended before its page committed");
  return { rows, events };
}

// One item's write behind a savepoint: a value Postgres rejects as data (SQLSTATE class 22, such as a malformed time or
// an out-of-range number) becomes that item's `invalid_item`, so one bad row never stalls its scope; any other error
// still fails the page.
async function isolated<T>(tx: Tx, fn: () => Promise<T>): Promise<{ out: T } | { invalid: string }> {
  await tx.query("savepoint item");
  try {
    const out = await fn();
    await tx.query("release savepoint item");
    return { out };
  } catch (err) {
    const code = z.object({ code: z.string() }).safeParse(err);
    if (!code.success || !code.data.code.startsWith("22")) throw err;
    await tx.query("rollback to savepoint item");
    return { invalid: err instanceof Error ? err.message.slice(0, 200) : code.data.code };
  }
}

function rowProblem(t: Table, row: Row): string | undefined {
  for (const c of Object.keys(row)) if (!Object.hasOwn(t.cols, c)) return `table ${t.name} has no column ${c}`;
  for (const k of t.key) if (row[k] == null) return `table ${t.name} row lacks key column ${k}`;
  return undefined;
}

// `where` scopes the replace by equality on declared columns (a table keyed by its own id, like a comment, is scoped by the
// pull request it belongs to); `keys` are the full keys just read.
function validReplace(tables: Map<string, Table>, r: NonNullable<Item["replace"]>): boolean {
  const t = tables.get(r.table);
  if (!t) return false;
  const keyed = (o: Row) => Object.keys(o).every((c) => t.key.includes(c));
  return Object.keys(r.where).every((c) => Object.hasOwn(t.cols, c)) && r.keys.every((k) => keyed(k) && t.key.every((c) => k[c] != null));
}

const toParam = (t: Table, c: string, v: Json | undefined) => (t.cols[c] === "jsonb" && v != null ? JSON.stringify(v) : (v ?? null));
const asText = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v : v instanceof Date ? v.toISOString() : JSON.stringify(v));

// Insert or update one row by key: a new row carries `baseline`; an existing row is rewritten
// only when a written column differs, a live write bumping `seq` while a baseline (history) write leaves it. Tracked
// differences are logged unless the write is a baseline. A deleted row comes back only with a newer edit, and a polled
// write never overwrites a newer edit. A tombstone logs no text and blanks the row's earlier text revisions, so deleted
// text stays readable nowhere.
async function upsertIn(tx: Tx, ws: WorkspaceId, schema: string, t: Table, given: Row, o: { baseline: boolean; born: boolean; history: boolean; tombstone: boolean; present: boolean; recovered: boolean }): Promise<{ up: Upserted; row: Row }> {
  const s = ident(schema);
  const textual = (k: string) => t.cols[k] === "text";
  // A tombstone blanks every tracked or searched text column, whether or not the module sent it.
  const blanked = o.tombstone ? [...new Set([...t.tracked, ...(t.search ?? [])])].filter((c) => textual(c) && !t.key.includes(c)) : [];
  const row: Row = { ...given, ...Object.fromEntries(blanked.map((c) => [c, ""])) };
  const scrub = async () => {
    const fields = t.tracked.filter(textual);
    if (!o.tombstone || !fields.length) return;
    const entity = t.key.map((k) => String(row[k])).join("/");
    await tx.query(`UPDATE ${s}.change SET old_value = NULL, new_value = NULL WHERE workspace_id = $1 AND entity = $2 AND entity_id = $3 AND field = ANY($4) AND (old_value IS NOT NULL OR new_value IS NOT NULL)`, [ws, t.name, entity, fields]);
  };
  const name = ident(t.name);
  const cols = Object.keys(t.cols).filter((k) => k in row);
  const vals = cols.map((k) => toParam(t, k, row[k]));
  const typed = cols.map((k, i) => `$${i + 2}::${t.cols[k]} AS ${ident(k)}`).join(", ");
  const on = ["workspace_id", ...t.key].map((k) => `o.${ident(k)} = n.${ident(k)}`).join(" AND ");
  // The sight stamp is no change: it moves on its own (below), never the row's `seq`.
  const nonKey = cols.filter((k) => !t.key.includes(k) && k !== t.seen);
  const extra = [t.deleted, t.edited, "baseline"].filter((c): c is string => c !== undefined).map((c) => `o.${ident(c)} AS ${ident(`x_${c}`)}`);
  const diff = nonKey.map((k) => `(o.${ident(k)} IS DISTINCT FROM n.${ident(k)}) AS ${ident(`d_${k}`)}, o.${ident(k)} AS ${ident(`o_${k}`)}`);
  const cur = (await tx.query(`WITH n AS (SELECT $1::uuid AS workspace_id, ${typed}) SELECT true AS found${[...diff, ...extra].map((d) => `, ${d}`).join("")} FROM n JOIN ${s}.${name} o ON ${on} FOR UPDATE OF o`, [ws, ...vals])).rows[0];
  if (!cur) {
    const names = ["workspace_id", ...cols, "baseline"].map(ident).join(", ");
    await tx.query(`INSERT INTO ${s}.${name} (${names}) VALUES ($1, ${cols.map((k, i) => `$${i + 2}::${t.cols[k]}`).join(", ")}, $${cols.length + 2})`, [ws, ...vals, o.born]);
    return { up: "new", row };
  }
  const deleting = o.tombstone || (t.deleted !== undefined && row[t.deleted] === true);
  const [had, got] = t.edited ? [cur[`x_${t.edited}`], row[t.edited]] : [undefined, undefined];
  if (t.seen && !o.tombstone && row[t.seen] != null) {
    const where = t.key.map((k, i) => `${ident(k)} = $${i + 3}::${t.cols[k]}`).join(" AND ");
    await tx.query(`UPDATE ${s}.${name} SET ${ident(t.seen)} = $2::timestamptz WHERE workspace_id = $1 AND ${where}`, [ws, row[t.seen], ...t.key.map((k) => toParam(t, k, row[k]))]);
  }
  const newer = had instanceof Date && typeof got === "string" && new Date(got) >= had;
  // A deleted row comes back only with an edit at least as new as the one it was deleted at (a restored file), or when the
  // module has just read the object available (`present`) and holds no newer edit than the row's. A message tombstone has no
  // such edit or reading, so a late delivery or an older read never revives deleted text, from any path.
  const older = had instanceof Date && typeof got === "string" && new Date(got) < had;
  if (t.deleted && cur[`x_${t.deleted}`] === true && !deleting && !(newer || (o.present && !older))) return { up: "same", row };
  // A copy older than the row's edit never overwrites it, whether a poll read it before it committed or a push redelivered it (an
  // original with no edit stamp after an edit): the tombstone and the later edit are the only things that change a held edit.
  if (!deleting && had instanceof Date && (typeof got !== "string" || had > new Date(got))) return { up: "same", row };
  // A history walk's snapshot replaces a row the live feed wrote only when its own edit is at least as new (a replay
  // repairing an update the live feed missed); otherwise it is older and never replaces it. A delete still lands.
  if (o.history && o.baseline && !deleting && cur.x_baseline === false && !newer) return { up: "same", row };
  const changed = nonKey.filter((k) => cur[`d_${k}`]);
  if (!changed.length) {
    // Only an owed recovery promotes an unchanged baseline row: a live re-read of a silent rebuild must stay silent.
    if (o.recovered && !o.baseline && cur.x_baseline === true) {
      const where = t.key.map((k, i) => `${ident(k)} = $${i + 2}::${t.cols[k]}`).join(" AND ");
      await tx.query(`UPDATE ${s}.${name} SET baseline = false, ingested_at = now(), seq = nextval('src_meta.seq') WHERE workspace_id = $1 AND ${where}`, [ws, ...t.key.map((k) => toParam(t, k, row[k]))]);
    }
    await scrub();
    return { up: "same", row };
  }
  const used = [...changed, ...t.key];
  const sets = changed.map((k, i) => `${ident(k)} = $${i + 2}::${t.cols[k]}`).join(", ");
  const where = t.key.map((k, i) => `${ident(k)} = $${changed.length + i + 2}::${t.cols[k]}`).join(" AND ");
  // A live row that changes after first sight is a recent change: it leaves baseline and moves its news watermark
  // (`seq`, `ingested_at`). A baseline write is history: it rewrites the row in place, so warehouse queries see it
  // without `source_new` handing an already-read row back as new.
  const recent = o.baseline ? "" : ", baseline = false, ingested_at = now(), seq = nextval('src_meta.seq')";
  await tx.query(`UPDATE ${s}.${name} SET ${sets}${recent} WHERE workspace_id = $1 AND ${where}`, [ws, ...used.map((k) => vals[cols.indexOf(k)])]);
  // The change-log id (`<key>/<key>`), which the views expose as is.
  const entityId = t.key.map((k) => String(row[k])).join("/");
  if (!o.baseline) {
    const scope = t.scope ? asText(row[t.scope]) : null;
    const url = t.url ? asText(row[t.url]) : null;
    for (const k of changed.filter((f) => t.tracked.includes(f) && !(o.tombstone && textual(f)))) {
      const pairs: [string, unknown, unknown][] = t.cols[k] === "jsonb" ? jsonDiff(cur[`o_${k}`], row[k]).map(([sub, a, b]) => [`${k}.${sub}`, a, b]) : [[k, cur[`o_${k}`], row[k]]];
      for (const [field, a, b] of pairs) {
        await tx.query(`INSERT INTO ${s}.change (workspace_id, entity, entity_id, scope, field, old_value, new_value, url) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [ws, t.name, entityId, scope, field, capText(asText(a)), capText(asText(b)), url]);
      }
    }
  }
  await scrub();
  return { up: "changed", row };
}

async function replaceIn(tx: Tx, ws: WorkspaceId, schema: string, t: Table, r: NonNullable<Item["replace"]>) {
  const where = Object.keys(r.where);
  const vals = where.map((c) => toParam(t, c, r.where[c]));
  // Null-safe: a `where` of null scopes to the rows whose column is null.
  const eq = where.map((c, i) => `${ident(c)} IS NOT DISTINCT FROM $${i + 2}::${t.cols[c]}`);
  const rec = t.key.map((c) => `${ident(c)} ${t.cols[c]}`).join(", ");
  const match = t.key.map((c) => `x.${ident(c)} = d.${ident(c)}`).join(" AND ");
  await tx.query(
    `DELETE FROM ${ident(schema)}.${ident(t.name)} d WHERE d.workspace_id = $1${eq.map((e) => ` AND d.${e}`).join("")}
       AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($${vals.length + 2}::jsonb) AS x(${rec}) WHERE ${match})`,
    [ws, ...vals, JSON.stringify(r.keys)],
  );
}

function jsonDiff(a: unknown, b: unknown): [string, unknown, unknown][] {
  const o = isMap(a) ? a : {};
  const n = isMap(b) ? b : {};
  const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])].sort();
  // Deep equality ignores object key order, which jsonb does not keep.
  return keys.filter((k) => !isDeepStrictEqual(o[k] ?? null, n[k] ?? null)).map((k) => [k, o[k] ?? null, n[k] ?? null]);
}
