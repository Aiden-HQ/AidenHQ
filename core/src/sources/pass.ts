import { randomUUID } from "node:crypto";
import { FetchResult, HISTORY_ALL_DAYS, ScopesResult, StartResult, type AuthNeed, type Cursor, type Envelope, type FetchFrom, type Manifest, type ParsedSourceDecl, type PreservedScope, type ScopeDecl } from "@aidenhq/core-sdk";
import { z } from "zod";
import { handler, type Engine } from "../engine/index.ts";
import { append, lockHead } from "../events/index.ts";
import { AgentId, AttemptId, errText, type Refusal, refuse, type SourceKey, WorkspaceId, log } from "../kinds/index.ts";
import { dueRows, keyedSerial, within, type DueRows, type DueStep } from "../proc/index.ts";
import { scopesEmpty, sourceEmpty, type RowsQuery, type Store, type Tx } from "../store/index.ts";
import { applyEffects, CHUNK, commitPage, disposition, loadScope, serialPage, STATE_MAX, subjectOf, transition } from "./commit.ts";
import { accountLimit, emitsEvents, fedOf, fetchFrom, gapFrom, hasHistory, historyStart, PAGE_RESTARTS, RELIVED, OPEN_PASSES, RATE_LIMIT_MIN_MS, required, walkOf, type ScopeEvent, type ScopeState, type Walk } from "./decide.ts";

type SourceEntry = NonNullable<Manifest["sources"]>[string];
export type SourceWebhook = NonNullable<SourceEntry["webhook"]>;

// A source's summon declaration, as its manifest has it.
export type Summon = NonNullable<SourceEntry["summon"]>;
// The module settings that say what bulk warehouse coverage a source copies, with the labels its settings page shows.
export type SourceCoverage = { settings: { key: string; title: string }[] };
// A source as the kernel holds it after load: its module, the one connection it reads with, its declaration, whether
// the module holds a vendor connection (`listen`), its manifest's webhook, the connection's read tools that let an agent
// see its events (`reads`), and its summon reaction.
export type LoadedSource = { module: string; connection: string; decl: ParsedSourceDecl; listen: boolean; webhook?: SourceWebhook; reads: string[]; summon?: Summon;
  // A conversation in this source is one chat with the agent: each thread opens its own chat and its answer goes back there.
  chats?: boolean; coverage?: SourceCoverage };

// The port runtime implements with module workers: every call is bounded by its deadline, except `listen`, which runs
// while `holds()` says the lease holds and ends when `signal` aborts.
export type SourceCalls = {
  scopes(src: LoadedSource, account: string, deadlineMs: number): Promise<unknown>;
  // `now` is the instant the kernel took as "now" (a new scope's `live_since`): a module times a cursor from now by it.
  start(src: LoadedSource, account: string, scope: string, since: Date | "now", deadlineMs: number, now: Date): Promise<unknown>;
  // `now` is the instant the kernel took the read at: a module times what it reads by it (an event's time, its own ids).
  fetch(src: LoadedSource, account: string, scope: string, from: FetchFrom, mode: Walk, state: Record<string, unknown>, deadlineMs: number, now: Date): Promise<unknown>;
  // Routing's settle run: whether the source excludes the summoned conversation (`ok` or `excluded`).
  summonCheck(src: LoadedSource, account: string, input: { conversation: string; message: string }, deadlineMs: number): Promise<unknown>;
  webhook(src: LoadedSource, envelope: Envelope, deadlineMs: number): Promise<unknown>;
  listen(src: LoadedSource, account: string, o: { holds(): boolean; signal: AbortSignal; position: string | null }): Promise<unknown>;
};

// What decides which streams bulk-off keeps: the connection's `bulk_ingest` setting (phase 5 binds it), the enabled
// feature modules, and the sources enabled apps declare (3b binds them).
export type SourceNeeds = {
  bulkIngest(tx: Tx, ws: WorkspaceId, connection: string): Promise<boolean>;
  // `fed`: the `<connection>.<stream>` entries loaded, enabled modules declare in `feeds` and can read (absent: none).
  enabled(tx: Tx, ws: WorkspaceId): Promise<{ features: string[]; appSources: string[]; fed?: string[] }>;
};

export type SourcesDeps = {
  store: Store;
  calls: SourceCalls;
  needs: SourceNeeds;
  now(): Date;
  attests(connection: string): boolean;
  source(name: string): LoadedSource | undefined;
  loaded(): LoadedSource[];
  // The board's page where the owner connects a connection (its Connect dialog); undefined when the kernel has no board origin.
  connectLink?(connection: string): string | undefined;
};

const PASS_MS = 10 * 60_000;
const CALL_MS = 5 * 60_000;
const START_ROW_MS = 10_000;
const DAY = 86_400_000;
const RETAIN_DISPOSITIONS_HOURS = 62 * 24;
const RETAIN_INGEST_MS = 14 * DAY;
const RETAIN_BATCH = 5_000;
type PassInput = { ws: WorkspaceId; source: string; account: string; scope: string };
type StepOut = {
  walk?: Walk;
  done: boolean;
  stop: boolean;
  rows: number;
  delayMs?: number;
  // A recovery walk's own yield deadline: the scope can poll live at its cadence before the walk tries again.
  walkYieldMs?: number;
  // The wait is the account's (a pause every pass of it honours): the pass ends, so it resumes only through the scheduler's
  // admission, within the account's bound.
  account?: boolean;
  measured?: { total?: number; fetched?: number };
  // A non-error note for the pass's ingest row (a vendor refusal the scope backed off from).
  detail?: string;
  // The step replaced a dead live cursor: a second refusal in the same pass is the vendor refusing a fresh one.
  relived?: Walk;
  // The step committed a page for the walk, proving the cursor it last read.
  committed?: true;
};

const keyOf = (src: LoadedSource, account: string, scope: string): SourceKey => ({ source: src.decl.name, connection: src.connection, account, scope });
const listingOf = (listed: ScopesResult): { declared: ScopeDecl[]; preserve: PreservedScope[] } =>
  Array.isArray(listed) ? { declared: listed, preserve: [] } : { declared: listed.scopes, preserve: listed.preserve ?? [] };
const preservedEntries = (scope: string, preserve: readonly PreservedScope[]): PreservedScope[] =>
  preserve.filter((entry) => (/[/:@]$/.test(entry.scope) ? scope.startsWith(entry.scope) : scope === entry.scope));
// Where the owner clears an authorization refusal: the provider's own page when it names one, else the board's Connect dialog
// for the connection. The link is what the `needs_authorization` state carries.
const authorizeUrl = (deps: SourcesDeps, src: LoadedSource, need: AuthNeed): string | undefined =>
  need.url ?? (deps.connectLink ? deps.connectLink(src.connection) : undefined);
const HEARTBEAT_MS = 20_000;
class Deadline extends Error {}
class PassDeadline extends Deadline {}

// `work`, or a rejection naming `what` once `ms` passes. The losing promise keeps its own rejection handled so work that
// fails after the deadline cannot crash the process.
function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return within(work, Math.max(1, ms), () => {
    throw new Deadline(`${what} had no answer within ${Math.max(1, Math.round(ms / 1000))} s`);
  });
}

// Database work in a pass is bounded on the server, so a transaction queued behind a stalled lock aborts rather than holding a
// shared connection and the watchdog's release and the sweep can still get a client. A step may wait longer than a release: an
// overrun's finish row (or a lease renewal) must not wait forever on a row lock the pass it ends may still hold, so a bounded wait
// lets the pass return; the sweep releases the scope once that writer ends and the pass's claim has expired.
type Bound = { lockMs?: number; statementMs?: number };
const STEP: Bound = { lockMs: 30_000, statementMs: 2 * 60_000 };
const RELEASE: Bound = { lockMs: 5_000 };
async function boundedTx<T>(store: Pick<Store, "tx">, bound: Bound, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return store.tx(async (tx) => {
    if (bound.statementMs) await tx.query(`set local statement_timeout = '${bound.statementMs} ms'`);
    if (bound.lockMs) await tx.query(`set local lock_timeout = '${bound.lockMs} ms'`);
    return fn(tx);
  });
}
const passTx = <T>(deps: Pick<SourcesDeps, "store">, fn: (tx: Tx) => Promise<T>): Promise<T> => boundedTx(deps.store, STEP, fn);
// A source page transaction serializes with the workspace's other page commits before it opens a pooled connection; a page
// waits no longer for the lane than it could wait for a lock inside the transaction.
const pageTx = <T>(deps: Pick<SourcesDeps, "store">, ws: WorkspaceId, fn: (tx: Tx) => Promise<T>): Promise<T> => serialPage(deps.store, ws, () => passTx(deps, fn), STEP.lockMs);
// Postgres raises 55P03 when a bounded lock wait runs out: the row is busy, not the write broken.
const lockContended = (err: unknown): boolean => {
  const e = z.object({ code: z.string() }).safeParse(err);
  return e.success && e.data.code === "55P03";
};

const span = (n: number): string => (n < 60_000 ? `${Math.max(0, Math.round(n / 1000))} s` : `${Math.max(1, Math.round(n / 60_000))} min`);
const overrunError = (label: string, began: Date, now: Date): string =>
  `ingest pass ${label} ran past its ${span(PASS_MS)} deadline (${span(now.getTime() - began.getTime())} elapsed); ended as failed`;

// A pass with a step that never settles still ends at its own deadline: the abandoned work is fenced by the scope's
// `live_run`, so it cannot write over the pass that replaces it.
function withPassDeadline<T>(work: Promise<T>, began: Date, label: string, now: () => Date): Promise<T> {
  return within(work, Math.max(1, began.getTime() + PASS_MS - now().getTime()), () => {
    throw new PassDeadline(overrunError(label, began, now()));
  });
}

// The start row is a diagnostic, never a reason to hold a shared connection: its own transaction bounds the insert on
// the server, so a lock wait aborts and the client returns to the pool instead of parking the pass's heartbeats.
async function writeStartRow(store: Pick<Store, "tx">, row: { ws: WorkspaceId; source: string; scope: string; at: Date; run: string }): Promise<void> {
  await boundedTx(store, { statementMs: START_ROW_MS }, async (tx) => {
    await tx.query("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, finished_at, error, status, live_run) values ($1, $2, $3, $4, null, null, 'running', $5)", [row.ws, row.source, row.scope, row.at, row.run]);
  });
}

// One transition under the scope's row lock. An event that can append to the log takes the event head first, the order every
// page takes the two in.
async function transitionLocked(tx: Tx, ws: WorkspaceId, key: SourceKey, e: ScopeEvent, ctx: Omit<Parameters<typeof transition>[5], "head">) {
  const head = emitsEvents(e) ? await lockHead(tx, ws) : undefined;
  return transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), e, { ...ctx, ...(head ? { head } : {}) });
}

// The vendor's rate limit belongs to the account (its credential), not to the scope that met it. It is one write to the account
// row, in a transaction holding nothing else, never a write to the account's scopes: the scheduler starts none of them before
// the pause ends, and at most the account's bound at once after it. Returns when the account may be called again.
async function paceAccount(tx: Tx, ws: WorkspaceId, key: SourceKey, o: { now: Date; retryAfterMs: number | undefined; slow: boolean }): Promise<Date> {
  const { rows } = await tx.query(
    `select a.paused_until, a.limited_until, a.limits, a.max_passes,
       (select count(*)::int from core.source_scopes s where s.workspace_id = a.workspace_id and s.source = a.source and s.account = a.account and s.live_run is not null) as running
     from core.source_accounts a where a.workspace_id = $1 and a.source = $2 and a.account = $3 for no key update`,
    [ws, key.source, key.account],
  );
  const r = z.object({ paused_until: z.date().nullable(), limited_until: z.date().nullable(), limits: z.number(), max_passes: z.number().nullable(), running: z.number() }).safeParse(rows[0]);
  if (!r.success) return new Date(o.now.getTime() + Math.max(o.retryAfterMs ?? 0, RATE_LIMIT_MIN_MS));
  const next = accountLimit({ pausedUntil: r.data.paused_until, limitedUntil: r.data.limited_until, limits: r.data.limits, maxPasses: r.data.max_passes }, { now: o.now, retryAfterMs: o.retryAfterMs, slow: o.slow, running: Math.max(1, r.data.running) });
  await tx.query("update core.source_accounts set paused_until = $4, limited_until = $5, limits = $6, max_passes = $7 where workspace_id = $1 and source = $2 and account = $3", [ws, key.source, key.account, next.pausedUntil, next.limitedUntil, next.limits, next.maxPasses]);
  return next.pausedUntil ?? o.now;
}

async function limitAccount(deps: Pick<SourcesDeps, "store" | "now">, ws: WorkspaceId, key: SourceKey, o: { retryAfterMs: number | undefined; slow: boolean }): Promise<Date> {
  return passTx(deps, (tx) => paceAccount(tx, ws, key, { retryAfterMs: o.retryAfterMs, slow: o.slow, now: deps.now() }));
}

// A refused read: the account's pause and this scope's failed transition commit together, so the scope's retry is the pause
// the account takes and a limit answer that arrived after the pass was abandoned neither pauses the account nor records the
// old run's failure. The scope's row is locked after the account's, the order every holder of both takes.
async function limitFailed(deps: Pick<SourcesDeps, "store" | "now">, ws: WorkspaceId, key: SourceKey, o: { run: string; error: string; retryAfterMs: number | undefined; decl: ParsedSourceDecl; began: Date }): Promise<boolean> {
  return passTx(deps, async (tx) => {
    const now = deps.now();
    const account = await tx.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 for no key update", [ws, key.source, key.account]);
    if (!account.rowCount) return false;
    const s = await loadScope(tx, ws, key, { lock: true });
    const running = s?.state === "starting" || s?.state === "history" || s?.state === "live" || s?.state === "needs_authorization";
    if (!s || s.liveRun !== o.run || !running) return false;
    const until = await paceAccount(tx, ws, key, { now, retryAfterMs: o.retryAfterMs, slow: true });
    const r = await transition(tx, ws, key, s, { kind: "failed", run: o.run, error: o.error, rateLimited: true, retryAfterMs: until.getTime() - now.getTime() }, { decl: o.decl, now, startedAt: o.began });
    return !("kind" in r);
  });
}

// A page the vendor answered: the run of limits is over, and an account paced after one may run one more pass at once (the bound
// is lifted once it is wide). Only a read sent after the last limit's pause ended counts: an answer to one already in flight when
// the limit came says nothing about the vendor since. A healthy account's row is not written.
const paceUp = (deps: Pick<SourcesDeps, "store">, ws: WorkspaceId, key: SourceKey, sentAt: Date) =>
  passTx(deps, (tx) =>
    tx.query(
      `update core.source_accounts set limits = 0, max_passes = case when max_passes is null or max_passes >= $4 then null else max_passes + 1 end
       where workspace_id = $1 and source = $2 and account = $3 and (limits > 0 or max_passes is not null) and (limited_until is null or limited_until <= $5)`,
      [ws, key.source, key.account, OPEN_PASSES, sentAt],
    ),
  );

// Whether this scope's pass is past the account's bound: as many of the account's passes in flight sort before it as it allows.
async function overBound(deps: Pick<SourcesDeps, "store">, ws: WorkspaceId, key: SourceKey): Promise<boolean> {
  const { rows } = await deps.store.pool.query(
    `select 1 from core.source_accounts a where a.workspace_id = $1 and a.source = $2 and a.account = $3 and a.max_passes is not null
       and a.max_passes <= (select count(*) from core.source_scopes s where s.workspace_id = $1 and s.source = $2 and s.account = $3 and s.live_run is not null and s.scope < $4)`,
    [ws, key.source, key.account, key.scope],
  );
  return rows.length > 0;
}

// When the account's pause ends, if it is paused now.
async function pausedUntil(deps: Pick<SourcesDeps, "store" | "now">, ws: WorkspaceId, key: SourceKey): Promise<Date | undefined> {
  const { rows } = await deps.store.pool.query("select paused_until from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 and paused_until > $4", [ws, key.source, key.account, deps.now()]);
  const r = z.object({ paused_until: z.date() }).safeParse(rows[0]);
  return r.success ? r.data.paused_until : undefined;
}

// A vendor call may outlast the pass's claim; its heartbeat renews the claim before the call.
async function leased<T>(ctx: PassCtx, call: () => Promise<T>, deadlineMs: number): Promise<T> {
  await ctx.heartbeat();
  return bounded(call(), deadlineMs, "the vendor call");
}

// Passes run only while the account is live and not disconnected and its connection is connected, or retried through a
// vendor outage (its next pass is what shows the vendor answering again).
async function eligible(tx: Tx, ws: WorkspaceId, src: LoadedSource, account: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 from core.source_accounts a join core.connections c on c.workspace_id = a.workspace_id and c.name = $4 and (c.status = 'connected' or c.outage_since is not null)
     where a.workspace_id = $1 and a.source = $2 and a.account = $3 and a.live and a.disconnected_at is null`,
    [ws, src.decl.name, account, src.connection],
  );
  return rowCount === 1;
}

// Which tables this page may write: everything with bulk ingest on; otherwise the tables an enabled feature requires,
// or every table of a source an enabled app declares.
// Whether a page writes a table's rows, or an item with its own `requiredBy` (which replaces the table's: `[]` is bulk ingest
// only, and an app reading the source does not widen an item's own rule).
export async function writesOf(deps: Pick<SourcesDeps, "needs">, tx: Tx, ws: WorkspaceId, src: LoadedSource): Promise<(table: string, requiredBy?: readonly string[]) => boolean> {
  const bulk = await deps.needs.bulkIngest(tx, ws, src.connection);
  const { features, appSources, fed } = await deps.needs.enabled(tx, ws);
  const o = { bulk, features: new Set(features), appSource: appSources.includes(src.decl.name), fed: fedOf(fed, src.connection) };
  const byName = new Map(src.decl.tables.map((t) => [t.name, required(t.requiredBy, o, t.name)]));
  return (t, requiredBy) => (requiredBy === undefined ? byName.get(t) === true : required(requiredBy, { ...o, appSource: false }, t));
}

// A pass's claim on its scope: `live_run` names it and `heartbeat` renews its `live_until`.
type PassCtx = { runId: string; heartbeat(): Promise<void> };

// One polling pass under the scope's claim: pages, each reading the committed cursor, fetching outside any transaction and
// committing the page. Live news first, then history (a first sync, a baseline or a recovery walk) with the rest of the
// 10-minute budget. A wait ends the pass with the scope due when it ends; a crash leaves the claim to expire, and the next
// pass resumes from the committed cursor and state.
async function runPass(deps: SourcesDeps, input: PassInput, ctx: PassCtx): Promise<void> {
  const src = deps.source(input.source);
  if (!src) return;
  const key = keyOf(src, input.account, input.scope);
  const label = `${input.source}/${input.account}/${input.scope}`;
  const began = deps.now();
  try {
    await bounded(writeStartRow(deps.store, { ws: input.ws, source: input.source, scope: `${input.account}/${input.scope}`, at: began, run: ctx.runId }), START_ROW_MS, `the ingest start row for ${label}`);
  } catch (err) {
    log("warn", "sources", `ingest start row not written for ${label}: ${errText(err).slice(0, 300)}`);
  }
  let rows = 0;
  const overrun = () => deps.now().getTime() - began.getTime() >= PASS_MS;
  // A history walk resumes from its committed cursor, so the budget ending it leaves the walk unfinished rather than
  // failed; every other scope reports the overrun as the failure it is.
  const overrunEvent = (s: ScopeState | undefined, error: string): ScopeEvent =>
    s?.state === "history" ? { kind: "ended", run: ctx.runId, unfinished: true } : { kind: "failed", run: ctx.runId, error, overran: true };
  // The finish row and the release are one conditional transition: whichever terminal path gets the scope first wins.
  const recordOverrun = async (): Promise<boolean> => {
    const error = overrunError(label, began, deps.now());
    try {
      const r = await boundedTx(deps.store, RELEASE, async (tx) => {
        const s = await loadScope(tx, input.ws, key, { lock: true });
        return transition(tx, input.ws, key, s, overrunEvent(s, error), { decl: src.decl, now: deps.now(), startedAt: began, rows });
      });
      return !("kind" in r);
    } catch (err) {
      // The abandoned pass holds the scope row: it may still finish it, and once the run has an outcome the sweep
      // releases the scope. The next pass records its own finish row, so the overrun is never silently retried as live.
      if (!lockContended(err)) throw err;
      log("warn", "sources", `could not record the overrun of ${label} (its scope row is locked); the sweep will release it`);
      return false;
    }
  };
  const pass = async (): Promise<void> => {
    let liveDone = false;
    let last: Walk | undefined;
    const relived = new Set<Walk>();
    let delayMs: number | undefined;
    let walkYieldMs: number | undefined;
    let detail: string | undefined;
    let measured: StepOut["measured"];
    let wakeNow = false;
    // A walk that yielded waits on its own clock (a rate floor, a module holding it back): the other walk reads on meanwhile.
    const holds: Partial<Record<Walk, number>> = {};
    const heldWalks = (): Walk[] => (["live", "history"] as const).filter((w) => (holds[w] ?? 0) > deps.now().getTime());
    for (let k = 0; ; k++) {
      if (overrun()) return void (await recordOverrun());
      const out = await pageStep(deps, ctx, input.ws, src, key, { liveDone, last, relived, held: heldWalks() }, began, k === 0);
      rows += out.rows;
      last = out.walk;
      if (out.relived) relived.add(out.relived);
      if (out.committed && out.walk) relived.delete(out.walk);
      if (out.stop) return;
      if (out.walk === "live" && out.done) liveDone = true;
      if (out.measured) measured = out.measured;
      if (out.walkYieldMs !== undefined) walkYieldMs = out.walkYieldMs;
      if (out.detail !== undefined) detail = out.detail;
      if (out.delayMs !== undefined) {
        // The wait belongs to the walk that asked for it; the account's ends the pass.
        if (out.walk && !out.account) holds[out.walk] = deps.now().getTime() + out.delayMs;
        else {
          delayMs = out.delayMs;
          break;
        }
      }
      const s = await deps.store.tx((tx) => loadScope(tx, input.ws, key, { lock: false }));
      // The doorbell rang since the last live read: live takes its turn again, between a walk's pages too.
      if (liveDone && (s?.wakes ?? 0) > (s?.liveWakes ?? 0)) liveDone = false;
      if (!s || s.liveRun !== ctx.runId) break;
      // Nothing left to read: the pass ends, and a walk still holding keeps its wait.
      if (walkOf(s, { liveDone, last, now: deps.now() }) === undefined && !claimable(s)) {
        const left = Math.max(0, ...heldWalks().map((w) => (holds[w] ?? 0) - deps.now().getTime()));
        if (left > 0) delayMs = left;
        break;
      }
      // Every walk left is holding: the pass ends, and each held walk's remaining wait is its own next turn.
      if (walkOf(s, { liveDone, last, now: deps.now(), held: heldWalks() }) === undefined && !claimable(s)) break;
    }
    if (overrun()) return void (await recordOverrun());
    await passTx(deps, async (tx) => {
      const s = await loadScope(tx, input.ws, key, { lock: true });
      // The lock may have been held past the deadline by a reconcile or a writer: recheck under it, so a pass
      // that overran ends unfinished on a history walk and failed otherwise, never as a success that clears live_run.
      if (deps.now().getTime() - began.getTime() >= PASS_MS) {
        await transition(tx, input.ws, key, s, overrunEvent(s, overrunError(label, began, deps.now())), { decl: src.decl, now: deps.now(), startedAt: began, rows });
        return;
      }
      // A walk waiting out its own retry is not unfinished work: the scope is due at the earlier of that retry and its cadence.
      const retryAt = s?.resync?.retryAt ?? s?.historyRetryAt?.toISOString();
      const walkWaits = retryAt !== undefined && Date.parse(retryAt) > deps.now().getTime();
      const unfinished = !liveDone || (s?.state === "history" && !walkWaits);
      const m = measured ? { ...(measured.total === undefined ? {} : { total: measured.total }), ...(measured.fetched === undefined ? {} : { fetched: measured.fetched }) } : undefined;
      const nowMs = deps.now().getTime();
      const waitOf = (w: Walk): number | undefined => ((holds[w] ?? 0) > nowMs ? (holds[w] ?? 0) - nowMs : undefined);
      const liveWaitMs = waitOf("live");
      const historyWaitMs = waitOf("history");
      const step = await transition(tx, input.ws, key, s, { kind: "ended", run: ctx.runId, unfinished, ...(delayMs === undefined ? {} : { delayMs }), ...(walkYieldMs === undefined ? {} : { walkYieldMs }), ...(liveWaitMs === undefined ? {} : { liveWaitMs }), ...(historyWaitMs === undefined ? {} : { historyWaitMs }), ...(detail === undefined ? {} : { detail }) }, { decl: src.decl, now: deps.now(), startedAt: began, rows, ...(m ? { measured: m } : {}) });
      // A doorbell still unconsumed that ended due now starts its pass at once, not at the scheduler's next tick.
      wakeNow = (s?.wakes ?? 0) > (s?.liveWakes ?? 0) && !("kind" in step) && step.nextAt !== null && step.nextAt.getTime() <= deps.now().getTime();
    });
    if (wakeNow) void dueNow(deps).catch((err: unknown) => log("error", "sources", `the due pass after ${label} failed`, err));
  };
  // The claim (120 s) must outlive every wait a pass makes, a database lock included.
  const beat = setInterval(() => void ctx.heartbeat().catch(() => undefined), HEARTBEAT_MS);
  try {
    await withPassDeadline(pass(), began, label, () => deps.now());
  } catch (err) {
    if (err instanceof PassDeadline) return void (await recordOverrun());
    // A pass that failed releases its scope (S10), so a dead pass never parks it.
    await passTx(deps, async (tx) => transition(tx, input.ws, key, await loadScope(tx, input.ws, key, { lock: true }), { kind: "lost", run: ctx.runId }, { decl: src.decl, now: deps.now(), startedAt: began }));
    throw err;
  } finally {
    clearInterval(beat);
  }
}

// A live scope that owes and walks nothing: its next step claims the debt into a recovery walk.
const claimable = (s: Pick<ScopeState, "state" | "owedFrom" | "resync">) => s.state === "live" && s.owedFrom !== null && s.resync === null;
// Whether a page stays on the cursor it was read from (a module yielding before it sent a vendor call).
const sameCursor = (a: Cursor | null, b: Cursor | undefined): boolean => {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "token" && b.kind === "token" && a.token !== b.token) return false;
  return (a.page ?? "") === (b.page ?? "");
};

async function pageStep(deps: SourcesDeps, ctx: PassCtx, ws: WorkspaceId, src: LoadedSource, key: SourceKey, turn: { liveDone: boolean; last: Walk | undefined; relived: ReadonlySet<Walk>; held: readonly Walk[] }, began: Date, first: boolean): Promise<StepOut> {
  const stop = { done: false, stop: true, rows: 0 };
  const s = await deps.store.tx((tx) => loadScope(tx, ws, key, { lock: false, state: true }));
  if (!s || s.liveRun !== ctx.runId) return stop;
  if (!(await deps.store.tx((tx) => eligible(tx, ws, src, key.account)))) {
    await passTx(deps, async (tx) => transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), { kind: "ended", run: ctx.runId, unfinished: true }, { decl: src.decl, now: deps.now(), startedAt: began }));
    return stop;
  }
  const deadline = () => Math.max(1000, Math.min(CALL_MS, PASS_MS - (deps.now().getTime() - began.getTime())));
  const apply = (e: ScopeEvent) => passTx(deps, (tx) => transitionLocked(tx, ws, key, e, { decl: src.decl, now: deps.now(), startedAt: began }));
  const fail = async (error: string, retryAfterMs?: number) => {
    await apply({ kind: "failed", run: ctx.runId, error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
    return stop;
  };
  const limited = async (retryAfterMs: number | undefined, why?: string) => {
    // A limit answer that arrived after this pass was abandoned owns nothing: only a pass that still holds the scope may
    // pause the account under the retry, and the pause and the failed transition commit together.
    await limitFailed(deps, ws, key, { run: ctx.runId, error: why ? `rate limited: ${why}` : "rate limited", retryAfterMs, decl: src.decl, began });
    return stop;
  };
  // The vendor refused for authorization only: recorded as its own state (the provider's words and the page that fixes it), so
  // the scope backs off instead of retrying every pass. A need with no page anywhere keeps the old failed-pass behaviour.
  const needsAuth = async (need: AuthNeed, walk: Walk) => {
    const url = authorizeUrl(deps, src, need);
    if (!url) return fail(need.message);
    // A refusal partway through a history walk leaves it pending: the next good page resumes the walk (the state machine keeps
    // `history` set), and a refused live cursor is left where it was, so the next pass reads it again. `walk` is which read
    // was refused: only a page of that walk proves authorization works again.
    await apply({ kind: "auth", run: ctx.runId, need: { ...need, url }, walk });
    return stop;
  };
  try {
    // The account is paused (a sibling met the vendor's limit after this run was queued, or while it ran): no vendor call before
    // the pause ends. A run that has read nothing yet gives its scope back unrecorded, so the scheduler starts it after the
    // pause; one partway through waits it out like any pause the vendor asked for.
    const paused = await pausedUntil(deps, ws, key);
    // A run queued before a limit narrowed the account starts only inside the bound: the account's passes in flight take its
    // slots in scope order, and one past them gives its scope back for the scheduler to admit later.
    if (!paused && first && (await overBound(deps, ws, key))) {
      await apply({ kind: "released", run: ctx.runId });
      return stop;
    }
    if (paused) {
      if (first) {
        await apply({ kind: "released", run: ctx.runId });
        return stop;
      }
      return { done: false, stop: false, rows: 0, delayMs: paused.getTime() - deps.now().getTime(), account: true };
    }
    if (s.state === "starting") {
      // S2: the live cursor is taken before any history page is read, so nothing between the two is missed.
      const liveSince = deps.now();
      const liveMs = deadline();
      const live = await leased(ctx, () => startCursor(deps, src, key, "now", liveMs, liveSince), liveMs);
      if ("windowExpired" in live) return fail("the vendor refused a cursor from now");
      const historyMs = deadline();
      const history = hasHistory(s.historyDays) && s.liveSince === null && s.owedFrom === null ? await leased(ctx, () => startCursor(deps, src, key, historyStart(s.historyDays, liveSince), historyMs, liveSince), historyMs) : null;
      // The live cursor and, when the vendor lists only from `earliest`, the uncovered range commit together.
      const expired = history && "windowExpired" in history ? history.windowExpired.earliest : undefined;
      const startTx = async (tx: Tx) => {
        const head = expired === undefined ? undefined : await lockHead(tx, ws);
        const started = await transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), { kind: "started", run: ctx.runId, live, history: history && !("windowExpired" in history) ? history : null, liveSince }, { decl: src.decl, now: deps.now() });
        if ("kind" in started || expired === undefined) return started;
        return transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), { kind: "expired", run: ctx.runId, from: expired, to: liveSince.toISOString(), why: "the vendor can no longer list the history window" }, { decl: src.decl, now: deps.now(), ...(head ? { head } : {}) });
      };
      const r = await (expired === undefined ? passTx(deps, startTx) : serialPage(deps.store, ws, () => passTx(deps, startTx), STEP.lockMs));
      if ("kind" in r || expired !== undefined) return stop;
      return { done: false, stop: false, rows: 0 };
    }
    // The fetch decision (C1): owed debt is claimed into a recovery walk, with its frozen end, before any vendor call.
    if (claimable(s)) {
      const r = await apply({ kind: "claim", run: ctx.runId, id: randomUUID(), to: deps.now() });
      return "kind" in r ? stop : { walk: "history", done: false, stop: false, rows: 0 };
    }
    const walk = walkOf(s, { liveDone: turn.liveDone, last: turn.last, now: deps.now(), held: turn.held });
    if (!walk) return stop;
    const readCursor = walk === "live" ? s.live : s.history;
    const fetchedAt = deps.now();
    // A live sequence begins at a cursor with no page: coverage, once it is done, moves to when its first fetch began.
    // A page of one already under way continues it from the start the scope committed with its cursor, so a pass that resumes
    // the sequence after a crash still moves coverage when it finishes.
    const seqFrom = walk === "live" ? (s.seqFrom ?? (readCursor?.page === undefined ? fetchedAt : undefined)) : undefined;
    // A recovery walk's failure backs off only the walk; live intake goes on in this pass.
    const walkFail = async (error: string, retryAfterMs?: number): Promise<StepOut> => {
      await apply({ kind: "walkFailed", run: ctx.runId, error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
      return { walk: "history", done: false, stop: false, rows: 0 };
    };
    const owedWalk = walk === "history" && s.resync?.owed === true;
    const fetchMs = deadline();
    let raw: unknown;
    try {
      raw = await leased(ctx, () => deps.calls.fetch(src, key.account, key.scope, fetchFrom(s, src.decl, walk), walk, s.moduleState, fetchMs, fetchedAt), fetchMs);
    } catch (err) {
      if (!owedWalk) throw err;
      return walkFail(errText(err).slice(0, 500));
    }
    const res = FetchResult.safeParse(raw);
    if (!res.success) return (owedWalk ? walkFail : fail)(`fetch answered something that is not a page: ${res.error.issues[0]?.message ?? "invalid"}`);
    const r = res.data;
    if ("rateLimited" in r) return limited(r.rateLimited.retryAfterMs, r.rateLimited.why);
    if ("needsAuthorization" in r) return needsAuth(r.needsAuthorization, walk);
    if ("cursorInvalid" in r) {
      // A refused pagination cursor restarts this walk's listing from page 1 with the same head; only a refused head relives
      // or repairs as before. The restart is bounded per refused page token, so a fresh page 1's cursor gets its own single
      // restart; a second refusal of the same token backs off without failing the scope.
      if (readCursor?.page !== undefined) {
        const page = readCursor.page;
        const error = `the vendor refused the page cursor ${page}`;
        const prior = s.pageRefusals.some((r) => r.walk === walk && r.page === page);
        const restarts = s.pageRefusals.filter((r) => r.walk === walk).length;
        if (prior || restarts >= PAGE_RESTARTS) {
          if (walk === "history" && s.resync?.owed) return walkFail(error);
          const refused = await apply({ kind: "pageRefused", run: ctx.runId, walk, page });
          if ("kind" in refused) return stop;
          const waitMs = walk === "live" && refused.nextAt ? Math.max(1, refused.nextAt.getTime() - deps.now().getTime()) : undefined;
          return { walk, done: false, stop: false, rows: 0, detail: `${error}; its listing backs off`, ...(waitMs === undefined ? {} : { delayMs: waitMs }) };
        }
        const restarted = await apply({ kind: "restarted", run: ctx.runId, walk, page });
        return "kind" in restarted ? stop : { walk, done: false, stop: false, rows: 0 };
      }
      return await repair(deps, ctx, ws, src, key, s, walk, deadline(), turn.relived.has(walk) || (walk === "live" && s.lastError === RELIVED));
    }
    const page = r.page;
    // A page that is not done must say where the walk goes next, or the same read would repeat for the whole pass.
    if (!page.done && !page.next) return (owedWalk ? walkFail : fail)("fetch answered an unfinished page with no next cursor");
    // A yielded read that sent nothing proves nothing and has nothing to commit: hold the walk for the slot it was told to wait.
    if (page.unread === true && !page.done && page.items.length === 0 && page.yieldMs !== undefined && page.yieldMs > 0 && page.retryAfterMs === undefined
      && page.state === undefined && page.lost === undefined && page.measured === undefined && sameCursor(readCursor, page.next)) {
      return { walk, done: false, stop: false, rows: 0, delayMs: page.yieldMs, ...(walk === "history" ? { walkYieldMs: page.yieldMs } : {}) };
    }
    // Checked before the first chunk commits, so a refused page lands nothing.
    if (page.state) {
      const merged: Record<string, unknown> = { ...s.moduleState, ...page.state.set };
      for (const k of page.state.del ?? []) delete merged[k];
      if (Buffer.byteLength(JSON.stringify(merged)) > STATE_MAX) {
        // Recorded only while this pass still owns the scope.
        await passTx(deps, async (tx) => {
          const cur = await loadScope(tx, ws, key, { lock: true });
          if (cur?.liveRun === ctx.runId) await disposition(tx, ws, subjectOf(key), { outcome: "too_large", why: "the scope's module state would exceed 8 MiB", detail: {} }, { key });
        });
        return fail("the scope's module state would exceed 8 MiB");
      }
    }
    const items = page.items;
    let rows = 0;
    for (let i = 0; i === 0 || i < items.length; i += CHUNK) {
      const last = i + CHUNK >= items.length;
      const chunk = items.slice(i, i + CHUNK);
      const out = await pageTx(deps, ws, async (tx) => {
        const writes = await writesOf(deps, tx, ws, src);
        const cur = await loadScope(tx, ws, key, { lock: false });
        const guardCursor = walk === "live" ? (cur?.live ?? null) : (cur?.history ?? null);
        // Only the first chunk is bound to the cursor this step read; later chunks follow the ones just committed.
        const c: Cursor | null = i === 0 ? readCursor : guardCursor;
        return commitPage(tx, ws, key, last ? { ...page, items: chunk } : { items: chunk, done: false }, { kind: "pass", run: ctx.runId, walk, readCursor: c }, { decl: src.decl, attests: deps.attests(src.connection), writes, now: deps.now(), startedAt: began, fetchedAt, ...(last && seqFrom ? { seqFrom } : {}), ...(walk === "live" ? { wakes: s.wakes ?? 0 } : {}) });
      });
      if ("kind" in out) {
        if (out.code === "too_large") {
          await passTx(deps, (tx) => disposition(tx, ws, subjectOf(key), { outcome: "too_large", why: out.why, detail: {} }, { key }));
          return fail(out.why);
        }
        return stop;
      }
      rows += out.rows;
      if (last) break;
    }
    // A vendor that asks for a pause on a good page pauses the whole account; a module that only holds its own scope back
    // (`yieldMs`) leaves the account's other scopes to read. A page the vendor answered widens an account paced after a limit.
    if (page.retryAfterMs) await limitAccount(deps, ws, key, { retryAfterMs: page.retryAfterMs, slow: false });
    else if (!page.unread) await paceUp(deps, ws, key, fetchedAt);
    const delay = page.retryAfterMs ?? page.yieldMs;
    const walkYieldMs = walk === "history" && page.yieldMs !== undefined && page.yieldMs > 0 && page.retryAfterMs === undefined ? page.yieldMs : undefined;
    const measured = page.measured ? { ...(page.measured.total === undefined ? {} : { total: page.measured.total }), ...(page.measured.fetched === undefined ? {} : { fetched: page.measured.fetched }) } : undefined;
    return { walk, committed: true, done: page.done, stop: false, rows, ...(delay === undefined ? {} : { delayMs: delay }), ...(walkYieldMs === undefined ? {} : { walkYieldMs }), ...(page.retryAfterMs ? { account: true } : {}), ...(measured ? { measured } : {}) };
  } catch (err) {
    if (err instanceof StartNeedsAuthorization) return needsAuth(err.need, "live");
    return fail(errText(err).slice(0, 500));
  }
}

// S4: a dead live cursor is replaced by a fresh one from now, and everything since the last proven boundary becomes owed (a
// recovery walk reads it back); a dead history listing restarts its page inside the walk's frozen range.
async function repair(deps: SourcesDeps, ctx: PassCtx, ws: WorkspaceId, src: LoadedSource, key: SourceKey, s: ScopeState, walk: Walk, deadlineMs: number, again: boolean): Promise<StepOut> {
  const stop = { done: false, stop: true, rows: 0 };
  const apply = (e: ScopeEvent) => passTx(deps, (tx) => transitionLocked(tx, ws, key, e, { decl: src.decl, now: deps.now() }));
  // A cursor refused again in the same pass, after it was just replaced: the vendor refuses even a fresh one, so the pass backs
  // off (a recovery walk on its own clock) instead of replacing it again and again.
  if (again) {
    const error = `the vendor refused a fresh ${walk} cursor too`;
    if (walk === "history" && s.resync?.owed) {
      await apply({ kind: "walkFailed", run: ctx.runId, error });
      return { walk: "history", done: false, stop: false, rows: 0 };
    }
    await apply({ kind: "failed", run: ctx.runId, error });
    return stop;
  }
  if (walk === "history") {
    const { page: _page, ...fresh } = s.history ?? { kind: "time" as const, high: s.resync?.from ?? deps.now().toISOString() };
    await apply({ kind: "repaired", run: ctx.runId, cursor: fresh });
    return { walk: "history", done: false, stop: false, rows: 0, relived: "history" };
  }
  const c = await leased(ctx, () => startCursor(deps, src, key, "now", deadlineMs), deadlineMs);
  if ("windowExpired" in c) {
    await apply({ kind: "failed", run: ctx.runId, error: "the vendor refused a cursor from now" });
    return stop;
  }
  const r = await apply({ kind: "relived", run: ctx.runId, live: c, gap: gapFrom(s, src.decl.overlapMs) });
  return "kind" in r ? stop : { done: false, stop: false, rows: 0, relived: "live" };
}

// A `start` the vendor refused for authorization only throws this, so every caller's own failure path sees it and a first
// pass records the same authorization state a refused fetch does.
class StartNeedsAuthorization extends Error {
  readonly need: AuthNeed;
  constructor(need: AuthNeed) {
    super(need.message);
    this.need = need;
  }
}

async function startCursor(deps: SourcesDeps, src: LoadedSource, key: SourceKey, since: Date | "now", deadlineMs: number, now = deps.now()): Promise<Cursor | { windowExpired: { earliest: string } }> {
  const r = StartResult.parse(await deps.calls.start(src, key.account, key.scope, since, deadlineMs, now));
  if ("needsAuthorization" in r) throw new StartNeedsAuthorization(r.needsAuthorization);
  return r;
}

// A pass's claim on its scope: `live_run` names it and `live_until` (database time) expires it unless its heartbeat renews
// it, so a kernel that dies mid-pass leaves the scope to the sweep within the claim.
const CLAIM_SECONDS = 120;
const passes = new WeakMap<SourcesDeps, Set<Promise<void>>>();

// A renewal waits only a release's bound on the scope row (the pass itself may hold it), and one at a time, so renewals never
// pile up on the shared pool; a missed one is retried by the next beat, well inside the claim.
function claimCtx(deps: SourcesDeps, input: PassInput, id: string): PassCtx {
  let renewing: Promise<void> | undefined;
  const renew = () =>
    boundedTx(deps.store, RELEASE, async (tx) => {
      await tx.query(
        "update core.source_scopes set live_until = now() + make_interval(secs => $6) where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and live_run = $5",
        [input.ws, input.source, input.account, input.scope, id, CLAIM_SECONDS],
      );
    }).catch((err: unknown) => {
      if (!lockContended(err)) throw err;
    });
  return {
    runId: id,
    heartbeat() {
      renewing ??= renew().finally(() => {
        renewing = undefined;
      });
      return renewing;
    },
  };
}

// Runs a claimed pass outside the scheduler's tick; a failure is logged, and the pass has already released its scope.
function launch(deps: SourcesDeps, input: PassInput, id: string) {
  const running = passes.get(deps) ?? new Set<Promise<void>>();
  passes.set(deps, running);
  const p: Promise<void> = runPass(deps, input, claimCtx(deps, input, id))
    .then(
      () => undefined,
      (err: unknown) => log("error", "sources", `pass ${input.source}/${input.account}/${input.scope} failed`, err),
    )
    .finally(() => running.delete(p));
  running.add(p);
}

const paused = new WeakSet<SourcesDeps>();
/** Stops starting passes (a drain); `drainPasses` waits for those in flight. */
export function pausePasses(deps: SourcesDeps): void {
  paused.add(deps);
}
/** Waits for the passes in flight, for a kernel that is closing. */
export async function drainPasses(deps: SourcesDeps): Promise<void> {
  pausePasses(deps);
  await Promise.all([...(passes.get(deps) ?? [])]);
}

// One due pass at a time per kernel, whoever asks (the scheduler's tick, a doorbell, a pass that ended due): a call while one
// runs is answered by one more pass after it, so a burst of rings costs at most two.
const lanes = new WeakMap<SourcesDeps, { running?: Promise<void> | undefined; next?: Promise<void> | undefined }>();
export function dueNow(deps: SourcesDeps): Promise<void> {
  const lane = lanes.get(deps) ?? {};
  lanes.set(deps, lane);
  if (!lane.running) {
    lane.running = dueSources(deps).finally(() => {
      lane.running = undefined;
    });
    return lane.running;
  }
  lane.next ??= lane.running
    .catch(() => undefined)
    .then(() => {
      lane.next = undefined;
      return dueNow(deps);
    });
  return lane.next;
}

// The doorbell (`sources.wake`): the source's listen saw its feed take a new update. Every scope of the account counts the ring,
// so a pass that read the feed before it reads again; an idle healthy scope is due now, and the due pass runs at once. A scope
// backed off by a failure, a repeated live page-cursor refusal or waiting on authorization keeps its wait. Only the listen
// holding the account's lease may ring.
export async function wake(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string, holder: string): Promise<boolean> {
  const r = await deps.store.pool.query(
    `update core.source_scopes s set wakes = s.wakes + 1,
       next_at = case when s.live_run is null and s.state in ('live', 'history') and s.fails = 0 and s.auth is null
           and not exists (select 1 from jsonb_array_elements(s.page_refusals) r where r->>'walk' = 'live' and (r->>'refusals')::int >= 2)
         then least(coalesce(s.next_at, $4), $4) else s.next_at end
     where s.workspace_id = $1 and s.source = $2 and s.account = $3 and s.state <> 'retired'
       and exists (select 1 from core.source_accounts a where a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account and a.lease_holder = $5 and a.live and a.disconnected_at is null)`,
    [ws, source, account, deps.now(), holder],
  );
  if (!r.rowCount) return false;
  await dueNow(deps);
  return true;
}

// Only loaded sources on connected connections are candidates, so ineligible rows never crowd the batch. A paused account's
// scopes wait for the pause, and an account's start only up to its room (its bound less its passes in flight), oldest due first.
const scopesDue = (deps: SourcesDeps): DueRows => (bind) => {
  const loaded = deps.loaded();
  if (paused.has(deps) || !loaded.length) return undefined;
  const now = deps.now();
  return `with running as (
       select workspace_id, source, account, count(*) as n from core.source_scopes where live_run is not null group by 1, 2, 3),
     due as (
       select s.workspace_id, s.source, s.account, s.scope, s.next_at, least(a.max_passes, ${bind(OPEN_PASSES)}::int) - coalesce(f.n, 0) as room,
         row_number() over (partition by s.workspace_id, s.source, s.account order by s.next_at, s.scope) as n
       from core.source_scopes s
       join core.source_accounts a using (workspace_id, source, account)
       left join running f using (workspace_id, source, account)
       join unnest(${bind(loaded.map((l) => l.decl.name))}::text[], ${bind(loaded.map((l) => l.connection))}::text[]) as l(source, connection) on l.source = s.source
       join core.connections c on c.workspace_id = s.workspace_id and c.name = l.connection and (c.status = 'connected' or c.outage_since is not null)
       where s.state in ('starting', 'history', 'live', 'needs_authorization') and s.live_run is null and s.next_at <= ${bind(now)} and a.live and a.disconnected_at is null
         and (a.paused_until is null or a.paused_until <= ${bind(now)}))
     select workspace_id, source, account, scope from due where n <= room order by next_at, scope`;
};
// S10: a pass killed without ending (its kernel died) stops renewing its claim; once the claim expires the scope is released.
const claimsExpired = (deps: SourcesDeps): DueRows => (bind) => {
  const loaded = deps.loaded();
  return loaded.length
    ? `select s.workspace_id, s.source, s.account, s.scope, s.live_run from core.source_scopes s where s.live_run is not null and s.live_until < now() and s.source = any(${bind(loaded.map((l) => l.decl.name))}::text[]) limit 500`
    : undefined;
};
/** The scheduler's step for the sources: due while `dueNow` has either to work on. */
export const sourceStep = (deps: SourcesDeps): DueStep => ({
  name: "sources",
  due: (bind) => [scopesDue(deps), claimsExpired(deps)].flatMap((due) => ((q) => (q ? [`(select 1 from (${q}) q limit 1)`] : []))(due(bind))).join(" union all ") || undefined,
  run: () => dueNow(deps),
});

// The due pass: one pass per due scope, claimed in the transaction that sets `live_run`, so a scope never has
// two passes and there is no second poller loop. Passes that died without ending release their scope once their claim expires.
async function dueSources(deps: SourcesDeps): Promise<void> {
  const now = deps.now();
  const rows = await dueRows(deps.store.pool, scopesDue(deps));
  const Due = z.object({ workspace_id: WorkspaceId, source: z.string(), account: z.string(), scope: z.string() });
  for (const r of rows.map((x) => Due.parse(x))) {
    const src = deps.source(r.source);
    if (!src) continue;
    if (paused.has(deps)) break;
    const claimed = await deps.store.tx(async (tx) => {
      const locked = await tx.query(
        `select runs from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4
           and state in ('starting', 'history', 'live', 'needs_authorization') and live_run is null and next_at <= $5
           -- The account as it is now, not as the batch read it: a pause or a narrower bound set since stops the claim.
           and exists (select 1 from core.source_accounts a where a.workspace_id = $1 and a.source = $2 and a.account = $3 and (a.paused_until is null or a.paused_until <= $5)
             and (a.max_passes is null or a.max_passes > (select count(*) from core.source_scopes r where r.workspace_id = $1 and r.source = $2 and r.account = $3 and r.live_run is not null)))
           for update skip locked`,
        [r.workspace_id, r.source, r.account, r.scope, now],
      );
      const row = z.object({ runs: z.coerce.number() }).safeParse(locked.rows[0]);
      if (!row.success) return undefined;
      const id = randomUUID();
      await tx.query(
        "update core.source_scopes set live_run = $5, runs = $6, live_until = now() + make_interval(secs => $7) where workspace_id = $1 and source = $2 and account = $3 and scope = $4",
        [r.workspace_id, r.source, r.account, r.scope, id, row.data.runs + 1, CLAIM_SECONDS],
      );
      return { input: { ws: r.workspace_id, source: r.source, account: r.account, scope: r.scope }, id };
    });
    // Launched once the claim has committed, so the pass reads a scope that is its own; a drain begun meanwhile gives it back.
    if (claimed && paused.has(deps)) await passTx(deps, (tx) => transitionLocked(tx, r.workspace_id, keyOf(src, r.account, r.scope), { kind: "released", run: claimed.id }, { decl: src.decl, now: deps.now() }));
    else if (claimed) launch(deps, claimed.input, claimed.id);
  }
  for (const o of (await dueRows(deps.store.pool, claimsExpired(deps))).map((x) => Due.extend({ live_run: z.string() }).parse(x))) {
    const src = deps.source(o.source);
    if (!src) continue;
    const key = keyOf(src, o.account, o.scope);
    try {
      // Never wait on a scope a pass is still writing: skip it and let the next pass release it, so one busy row cannot
      // hold up the scheduler's claims.
      const free = await deps.store.tx(async (tx) => {
        const locked = await tx.query(
          `select 1 from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and live_run = $5 and live_until < now()
            for update skip locked`,
          [o.workspace_id, o.source, o.account, o.scope, o.live_run],
        );
        if (!locked.rowCount) return false;
        await transition(tx, o.workspace_id, key, await loadScope(tx, o.workspace_id, key, { lock: true }), { kind: "lost", run: o.live_run }, { decl: src.decl, now });
        return true;
      });
      if (!free) log("warn", "sources", `${o.source}/${o.account}/${o.scope} is busy; releasing it next pass`);
    } catch (err) {
      log("warn", "sources", `could not release ${o.source}/${o.account}/${o.scope}: ${errText(err).slice(0, 300)}`);
    }
  }
}

// Hourly upkeep beside the due pass. Dispositions keep 62 days, except an unresolved uncovered range (the owner's resync
// still needs it), an event the router withheld (its replay copies from it), a subscriber's open refusal of a connection it was never granted (one per pair), and a scope's retirement (its reason and whether bulk ingest dropped it stay readable until it is declared
// again, which is what the board and the owner's resync read).
// The ingest log keeps 14 days, bar each scope's newest row, newest pass and newest retirement; a start marker whose pass never ended ages from
// its start and goes once any later row of its scope exists. Deleted in batches, so one hour's backlog never holds a long transaction.
export async function sourcesRetention(deps: Pick<SourcesDeps, "store" | "now">, batch = RETAIN_BATCH): Promise<void> {
  // By the database's clock, which stamps `at`.
  await deps.store.pool.query("delete from core.dispositions where at < now() - make_interval(hours => $1) and outcome <> 'retired' and not (outcome = 'window_expired' and resolved_at is null) and not (outcome = 'withheld' and resolved_at is null) and not (outcome = 'refused' and resolved_at is null and subject_kind = 'subscription' and detail ? 'connection')", [RETAIN_DISPOSITIONS_HOURS]);
  const cutoff = new Date(deps.now().getTime() - RETAIN_INGEST_MS);
  for (;;) {
    const { rowCount } = await deps.store.pool.query(
      `delete from src_meta.ingest_run where id = any(array(
         select i.id from src_meta.ingest_run i where (i.finished_at < $1 or (i.finished_at is null and i.started_at < $1))
           and (exists (select 1 from src_meta.ingest_run n where n.workspace_id = i.workspace_id and n.source = i.source and n.scope = i.scope and n.finished_at > coalesce(i.finished_at, i.started_at))
                or (i.finished_at is null and exists (select 1 from src_meta.ingest_run n where n.workspace_id = i.workspace_id and n.source = i.source and n.scope = i.scope and n.started_at > i.started_at)))
           -- The scope's newest pass stays too: the fleet's stall check pairs it with the next one after an outage.
           and not (i.status is null and i.error is null and i.finished is true
                    and not exists (select 1 from src_meta.ingest_run p where p.workspace_id = i.workspace_id and p.source = i.source and p.scope = i.scope
                                      and p.status is null and p.error is null and p.finished is true and p.finished_at > i.finished_at))
           -- So does its newest retirement, the cutoff that keeps a pass from before it out of the incomplete check.
           and not (i.status is not distinct from 'retired'
                    and not exists (select 1 from src_meta.ingest_run r where r.workspace_id = i.workspace_id and r.source = i.source and r.scope = i.scope
                                      and r.status = 'retired' and r.finished_at > i.finished_at))
         limit $2))`,
      [cutoff, batch],
    );
    if ((rowCount ?? 0) < batch) return;
  }
}

// Applies the scopes the source declares now (hourly, on connect and on reconnect): S1 for a new one, S11 for a retired
// one declared again, S8 for one no longer declared. With bulk ingest off only scopes an enabled feature requires are
// kept; a scope dropped by that rule stops with its rows kept. A disconnect reconciles with no scopes. Reconcile never
// spawns runs (the scheduler does) and never writes the account's `live` flag (the cutover's alone).
// Reconciling listings of one account run one at a time: an older listing committing while a newer one is reading moves the
// epoch under it and leaves the newer listing stale, so the policy it carried (a bulk toggle, a declaration) waits a whole
// cycle. A connect, reconnect or disconnect is never queued behind a listing: it must take effect at once, and a listing
// taken before it sees the moved epoch and leaves its declarations alone. Requests already waiting share one follow-up, so
// a burst of deferred pushes costs one listing rather than one each.
const reconciling = keyedSerial<string>();
const queuedReconciles = new Map<string, Promise<void | Refusal>>();
export function reconcileScopes(
  deps: Pick<SourcesDeps, "store" | "calls" | "needs" | "now" | "source">,
  ws: WorkspaceId,
  source: string,
  account: string,
  o: { disconnect?: boolean; connect?: boolean; first?: boolean; claim?: Claim; scope?: string } = {},
): Promise<void | Refusal> {
  if (o.disconnect || o.connect) return reconcileScopesNow(deps, ws, source, account, o);
  const key = `${ws}:${source}:${account}`;
  // A scoped resync declares one scope: it must not coalesce with an account-wide or other-scope listing.
  const entry = `${key}:${o.first === true ? "first" : ""}:${o.scope === undefined ? "" : `scope=${o.scope}`}`;
  // A claimed reconcile never joins an unclaimed one in flight: its own claim must be checked in the transaction that acts.
  const pending = o.claim ? undefined : queuedReconciles.get(entry);
  if (pending) return pending;
  const p = reconciling(key, () => {
    queuedReconciles.delete(entry);
    return reconcileScopesNow(deps, ws, source, account, o);
  });
  if (!o.claim) queuedReconciles.set(entry, p);
  return p;
}
async function reconcileScopesNow(deps: Pick<SourcesDeps, "store" | "calls" | "needs" | "now" | "source">, ws: WorkspaceId, source: string, account: string, o: { disconnect?: boolean; connect?: boolean; first?: boolean; claim?: Claim; scope?: string }): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) {
    // A source that isn't loaded has no scopes to retire here: its account is still marked disconnected.
    if (o.disconnect) await deps.store.pool.query("update core.source_accounts set disconnected_at = $4 where workspace_id = $1 and source = $2 and account = $3", [ws, source, account, deps.now()]);
    return refuse("unknown_source", `source ${source} is not loaded`);
  }
  if (!o.disconnect) {
    const ok = await deps.store.pool.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 and live and disconnected_at is null", [ws, source, account]);
    if (!ok.rowCount) return refuse("not_live", "the account is not live or was disconnected");
  }
  // The epoch the listing is taken under: a connect or another listing that commits first moves it, and this listing's
  // omissions are then stale (a scope it does not name may be one the newer listing declared).
  const epoch0 = Number((await deps.store.pool.query("select epoch from core.source_accounts where workspace_id = $1 and source = $2 and account = $3", [ws, source, account])).rows[0]?.epoch ?? 0);
  const { declared, preserve } = listingOf(o.disconnect ? [] : ScopesResult.parse(await deps.calls.scopes(src, account, CALL_MS)));
  if (preserve.length) log("warn", "sources", `${source}/${account}: the listing was incomplete for ${preserve.map((p) => p.scope).join(", ")}; existing scopes stay until it succeeds`);
  return deps.store.tx(async (tx) => {
    // Rechecked under the account lock, so a listing that was in flight never undoes a disconnect. `no key update`, since a
    // pass's scope write key-share locks the account (foreign key) while it holds the scope: `for update` deadlocked with it.
    const acct = await tx.query("select disconnected_at, live_since, epoch, day0_pending from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 for no key update", [ws, source, account]);
    if (!acct.rowCount) return refuse("unknown_account", `no account ${account} for source ${source}`);
    if (!o.disconnect && acct.rows[0]?.disconnected_at != null) return refuse("disconnected", "the account was disconnected");
    const fresh = o.disconnect || Number(acct.rows[0]?.epoch ?? 0) === epoch0;
    const activation = acct.rows[0]?.live_since instanceof Date ? acct.rows[0].live_since : null;
    const day0 = o.first === true || acct.rows[0]?.day0_pending === true;
    const refused = o.claim ? await o.claim(tx) : undefined;
    if (refused) return refused;
    await tx.query("update core.source_accounts set epoch = epoch + 1 where workspace_id = $1 and source = $2 and account = $3", [ws, source, account]);
    // A disconnect commits with its scopes' retirement: one that fails leaves the account connected, so the sync's retry finds it again.
    if (o.disconnect) await tx.query("update core.source_accounts set disconnected_at = $4 where workspace_id = $1 and source = $2 and account = $3", [ws, source, account, deps.now()]);
    const bulk = await deps.needs.bulkIngest(tx, ws, src.connection);
    const { features, appSources, fed } = await deps.needs.enabled(tx, ws);
    const rule = { bulk, features: new Set(features), appSource: appSources.includes(source), fed: fedOf(fed, src.connection) };
    // A resync of one absent scope declares that scope alone: reconciling the whole account could retire and purge
    // other scopes the owner did not ask to touch.
    const wanted = o.disconnect ? undefined : o.scope;
    const scoped = wanted !== undefined;
    const only = wanted === undefined ? declared : declared.filter((d) => d.scope === wanted);
    if (wanted !== undefined && !declared.some((d) => d.scope === wanted) && preservedEntries(wanted, preserve).length > 0) return refuse("failed", `could not list ${source}'s scopes for ${wanted}: the listing was incomplete; try again`);
    const kept = only.filter((d) => required(d.requiredBy, rule, d.scope.split(":")[0]));
    const keptNames = new Set(kept.map((d) => d.scope));
    const declaredNames = new Set(only.map((d) => d.scope));
    const now = deps.now();
    // The account's scope rows are locked up front in scope order, the one order every holder of several takes.
    const { rows } = scoped
      ? await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and state <> 'retired' order by scope for update", [ws, source, account, o.scope])
      : await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and state <> 'retired' order by scope for update", [ws, source, account]);
    for (const d of kept.toSorted((x, y) => (x.scope < y.scope ? -1 : x.scope > y.scope ? 1 : 0))) {
      const key = keyOf(src, account, d.scope);
      const s = await loadScope(tx, ws, key, { lock: true });
      const historyDays = d.historyDays ?? src.decl.historyDays;
      // Day 0: a first connect owes its history window, read back announcing. A scope new on a live account owes from when the
      // vendor created it, if that was after activation (a DM opened during a gap); one merely kept starts at now.
      const created = d.created ? new Date(d.created) : null;
      // An all-history scope skips the Day-0 owed walk, but a scope the vendor created after activation still owes from
      // its creation: those rows are news, not the silent baseline before activation.
      const day0Floor = day0 && historyDays !== HISTORY_ALL_DAYS && activation && historyDays > 0 ? new Date(activation.getTime() - historyDays * DAY) : undefined;
      // A scope the vendor created after activation owes from its creation. Otherwise a scope first declared while Day 0 is
      // open — including one an incomplete first listing missed — owes the account's history window; one already declared
      // keeps its baseline.
      const owed = !s && created && activation && created > activation ? created : day0Floor && (!s || s.baselineFrom === null) ? day0Floor : undefined;
      await transition(tx, ws, key, s, { kind: "declared", retire: d.retire, historyDays, everyMs: d.everyMs ?? src.decl.everyMs, ...(owed ? { owe: owed } : {}) }, { decl: src.decl, now });
    }
    if (scoped) return undefined;
    // A full, complete listing settles Day 0. An incomplete one leaves it open so a scope it missed still gets the account's
    // history debt when a later listing declares it.
    if (!o.disconnect && fresh) {
      const pending = preserve.length > 0 && day0;
      if (pending !== (acct.rows[0]?.day0_pending === true)) {
        await tx.query("update core.source_accounts set day0_pending = $4 where workspace_id = $1 and source = $2 and account = $3", [ws, source, account, pending]);
      }
    }
    // A stale listing applies what it declares and retires nothing.
    for (const scope of rows.map((r) => String(r.scope)).filter((sc) => fresh && !keptNames.has(sc))) {
      const declared = declaredNames.has(scope);
      const matches = preservedEntries(scope, preserve);
      // A preserved scope whose policy is unknown, or still needs it, keeps its state. One the owner's policy no longer needs
      // retires as bulk-dropped, keeping its rows. A declaration filtered out by the owner's policy does not override a
      // preserved policy that still needs the scope.
      if (matches.some((entry) => entry.requiredBy === undefined || required(entry.requiredBy, rule, scope.split(":")[0]))) continue;
      const key = keyOf(src, account, scope);
      const s = await loadScope(tx, ws, key, { lock: true });
      // Dropped by the bulk rule: stop and keep the rows. No longer declared at all: retire as the source asked.
      const bulk = declared || matches.length > 0;
      const purge = !declared && !bulk && s?.retire === "purge";
      // A disconnect owes what the account had not proven, read back when it reconnects.
      const gap = o.disconnect && s ? { gap: gapFrom(s, src.decl.overlapMs) } : {};
      await transition(tx, ws, key, s, { kind: "retired", purge, bulk, ...gap, ...(bulk ? { why: "bulk ingest is off: the connection keeps only what its features need" } : {}) }, { decl: src.decl, now });
    }
    // A retirement recorded before it carried the bulk marker: a scope the source still declares and bulk-off leaves out
    // is bulk-retired, so the Board must list it and Resync must find it. Its reason comes from the declaration and the
    // policy now, not from a marker only a new retirement has.
    if (!bulk) {
      const retired = await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and state = 'retired' order by scope", [ws, source, account]);
      for (const scope of retired.rows.map((r) => String(r.scope)).filter((sc) => declaredNames.has(sc))) {
        await tx.query(
          `update core.dispositions set detail = detail || '{"bulk": true}'::jsonb
           where id = (select id from core.dispositions where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and outcome = 'retired' order by at desc limit 1)
             and not (detail ? 'bulk')`,
          [ws, source, account, scope],
        );
      }
    }
    // A scope the bulk rule retired with its rows kept still owes its purge once it is no longer declared at all.
    const owed = await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and state = 'retired' and retire = 'purge'", [ws, source, account]);
    for (const scope of owed.rows.map((r) => String(r.scope)).filter((sc) => fresh && !declaredNames.has(sc) && preservedEntries(sc, preserve).length === 0)) {
      await applyEffects(tx, ws, keyOf(src, account, scope), [{ kind: "purge" }], { decl: src.decl, now });
    }
    return undefined;
  });
}

// The hourly reconcile of every live account, beside the due pass (it waits on vendors). One account's failure is
// logged and the rest go on.
export async function reconcileAll(deps: SourcesDeps): Promise<void> {
  const { rows } = await deps.store.pool.query("select workspace_id, source, account from core.source_accounts where live and disconnected_at is null");
  for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId, source: z.string(), account: z.string() }).parse(x))) {
    if (!deps.source(r.source)) continue;
    await reconcileScopes(deps, r.workspace_id, r.source, r.account).catch((err: unknown) => log("error", "sources", `reconcile of ${r.source}/${r.account} failed`, err));
  }
}

// The accounts a source reads follow its connection's sign-ins: a signed-in account the source has not connected is
// connected (its live cursor starts from now), a connected one whose sign-in was removed is disconnected. Run for one
// connection on its `connection.account` event (`accountsHandler`) and for every source once at kernel start.
// `signedIn` is undefined for a connection that signs nobody in (no credentials), whose accounts come from `connect`.
// A connect that fails is undone and the sync throws, so the run that asked for it is retried.
export type SignedIn = (connection: string) => Promise<string[] | undefined>;
const syncing = keyedSerial<string>();
// `reconnected` names the accounts a `connection.account` event reported signed in: only those clear an authorization
// backoff (a fresh credential is the owner's own fix). A start-up sync, or another account's sign-in, is not one.
async function connectAccountScopes(deps: SourcesDeps, ws: WorkspaceId, signedIn: SignedIn, only?: string, reconnected: readonly string[] = []): Promise<void> {
  const failed: string[] = [];
  for (const src of deps.loaded().filter((l) => only === undefined || l.connection === only)) {
    // One sync per source at a time, so an older one never disconnects an account a newer sign-in brought back. Queued in
    // process (the kernel holding the lease runs them all), never by holding a pooled connection across the sync's own
    // queries and vendor calls.
    failed.push(...(await syncing(`${ws}:${src.decl.name}`, () => syncSource(deps, ws, src, signedIn, reconnected))));
  }
  if (failed.length) throw new Error(`sources: account sync failed for ${failed.join("; ")}`);
}

async function syncSource(deps: SourcesDeps, ws: WorkspaceId, src: LoadedSource, signedIn: SignedIn, reconnected: readonly string[]): Promise<string[]> {
  const failed: string[] = [];
  {
    const source = src.decl.name;
    const want = await signedIn(src.connection);
    if (!want) return failed;
    const { rows } = await deps.store.pool.query("select account from core.source_accounts where workspace_id = $1 and source = $2 and disconnected_at is null", [ws, source]);
    const have = new Set(rows.map((r) => String(r.account)));
    for (const account of want) {
      // A sign-in saved for an account already connected is a reconnect: it clears an authorization backoff (a fresh
      // credential is the owner's own fix) without restarting its `live_since` or its cursors. Only the account the event
      // named counts: the start-up sync of every account, or another account's sign-in, is not proof its credential changed.
      if (have.has(account)) {
        if (reconnected.includes(account)) await clearAuthWait(deps, ws, source, account);
        continue;
      }
      const r = await connectAccount(deps, ws, source, account).catch((err: unknown) => refuse("failed", errText(err).slice(0, 500)));
      if (!r) continue;
      failed.push(`${source}/${account}: ${r.why}`);
      await deps.store.pool.query("update core.source_accounts set disconnected_at = $4 where workspace_id = $1 and source = $2 and account = $3", [ws, source, account, deps.now()]);
    }
    // A replacement that failed to connect holds the disconnects back: a scope both accounts read is never purged while
    // the account that keeps it is not live yet. The run is retried.
    if (failed.length) return failed;
    const gone = [...have].filter((a) => !want.includes(a));
    // Read again just before: an account signed back in while the connects above ran keeps its scopes.
    const current = gone.length ? await signedIn(src.connection) : undefined;
    for (const account of gone.filter((a) => !current?.includes(a))) {
      const r = await disconnectAccount(deps, ws, source, account).catch((err: unknown) => refuse("failed", errText(err).slice(0, 500)));
      if (r) failed.push(`${source}/${account}: ${r.why}`);
    }
  }
  return failed;
}

const AccountsInput = z.object({ ws: WorkspaceId, connection: z.string(), account: z.string().optional() });
// `key` names what asked: a `connection.account` event's position, or a kernel start. `account` is the one a saved sign-in
// named, so its scopes' authorization backoff clears; a kernel start names none.
export const spawnAccountsSync = (engine: Engine, tx: Tx, ws: WorkspaceId, connection: string, key: string, account?: string) =>
  engine.spawn(tx, { kind: "accounts", key: `accounts:${ws}:${key}`, input: { ws, connection, ...(account === undefined ? {} : { account }) }, contract: 1 });

// One connection's account sync, retried by the engine when a connect fails.
export function accountsHandler(deps: SourcesDeps, signedIn: SignedIn) {
  return handler({
    contract: 1,
    input: AccountsInput,
    async run(input, ctx) {
      await ctx.step("sync", async () => {
        await connectAccountScopes(deps, input.ws, signedIn, input.connection, input.account === undefined ? [] : [input.account]);
        return true;
      });
      return { synced: input.connection };
    },
  });
}

// Connecting an account turns it live (fresh installs work at once); a reconnect restarts its `live_since`, so the
// disconnected stretch is history. Either way the scopes are reconciled.
export async function connectAccount(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string): Promise<void | Refusal> {
  // Only the workspace that holds the source's schema may connect its accounts.
  const held = await deps.store.pool.query("select 1 from core.source_schemas where workspace_id = $1 and source = $2 and applied_at is not null", [ws, source]);
  if (!held.rowCount) return refuse("unknown_source", `source ${source} has no schema in this workspace`);
  // Activation is the first connect's: a reconnect keeps it (its gap is owed, not forgotten) and moves the listing epoch, so a
  // listing taken before it never retires what the reconnect declares.
  // Day 0 belongs to the account until a full listing completes: an incomplete first listing leaves the account's Day 0 open,
  // so scopes a later reconcile discovers still owe the initial history window.
  const { rows } = await deps.store.pool.query(
    `insert into core.source_accounts (workspace_id, source, account, live_since, day0_pending) values ($1, $2, $3, $4, true)
     on conflict (workspace_id, source, account) do update set disconnected_at = null, epoch = core.source_accounts.epoch + 1
     returning not exists (select 1 from core.source_scopes s where s.workspace_id = $1 and s.source = $2 and s.account = $3) as first`,
    [ws, source, account, deps.now()],
  );
  // A reconnect is the owner clearing an authorization refusal: the account's scopes stop waiting and poll again now.
  await clearAuthWait(deps, ws, source, account);
  return reconcileScopes(deps, ws, source, account, { connect: true, first: rows[0]?.first === true });
}

// An owner action's transaction (the settler's resync rechecks its authority): the claim first, so a refused one leaves
// nothing of the action behind.
type Claim = (tx: Tx) => Promise<void | Refusal>;
const claimedTx = <T>(deps: Pick<SourcesDeps, "store">, claim: Claim | undefined, fn: (tx: Tx) => Promise<T>): Promise<T | Refusal> =>
  deps.store.tx(async (tx) => (claim ? await claim(tx) : undefined) ?? fn(tx));

// An owner's connect, reconnect or explicit reset clears a scope's authorization and failure backoff: it runs at its normal cadence
// again at once (its cursors and rows are untouched; an account pause is separate and stays). One account's scopes, or the one scope a resync names. Through the state machine, so a
// scope partway through a history walk stays constraint-valid.
async function clearAuthWait(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string, scope?: string, claim?: Claim): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) return;
  const { rows } = await deps.store.pool.query(
    `select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and ($4::text is null or scope = $4)
       and (state = 'needs_authorization' or auth is not null or fails > 0)`,
    [ws, source, account, scope ?? null],
  );
  for (const r of rows) {
    const key = keyOf(src, account, String(r.scope));
    const done = await claimedTx(deps, claim, async (tx) => transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), { kind: "resume" }, { decl: src.decl, now: deps.now() }));
    if ("kind" in done) return done;
  }
}

// A gap (C1): each named scope (every scope of the account when none is named) owes from `at` when given (an explicit
// replay, which may reach before activation), else from its last proven boundary, lowered by a connector's own `from`. The
// event head is taken before the scope row, the order a page takes them in, so a receipt prune never reads a floor this
// lowers behind it. A pass in flight ends into the debt; a retired scope keeps it for its return.
export async function owe(deps: Pick<SourcesDeps, "store" | "now" | "source">, ws: WorkspaceId, source: string, account: string, scopes: readonly string[] | undefined, o: { at?: Date; from?: Date; claim?: Claim; restore?: (tx: Tx) => Promise<void> } = {}): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) return refuse("unknown_source", `source ${source} is not loaded`);
  const names = scopes ?? (await deps.store.pool.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 order by scope", [ws, source, account])).rows.map((r) => String(r.scope));
  for (const scope of [...names].sort()) {
    const key = keyOf(src, account, scope);
    const refused = await claimedTx(deps, o.claim, async (tx) => {
      // A resync's bulk restore commits with the debt it belongs to: it takes the connection row first, as the toggle and
      // reportStatus do, and a claim that failed leaves neither the restore nor the debt behind.
      if (o.restore) await o.restore(tx);
      await lockHead(tx, ws);
      const s = await loadScope(tx, ws, key, { lock: true });
      if (!s) return;
      const gap = gapFrom(s, src.decl.overlapMs);
      const point = o.at ?? (gap && o.from ? (o.from < gap ? o.from : gap) : (gap ?? o.from));
      if (!point) return;
      await transition(tx, ws, key, s, { kind: "owe", from: point }, { decl: src.decl, now: deps.now() });
    });
    if (refused) return refused;
  }
  return undefined;
}

// An account's pause owes each of its scopes from its coverage, in the caller's transaction (which may hold the account row):
// the cursors the pause leaves idle may not reach back over it when it ends.
export async function oweAccountTx(deps: Pick<SourcesDeps, "now" | "source">, tx: Tx, ws: WorkspaceId, source: string, account: string): Promise<void> {
  const src = deps.source(source);
  if (!src) return;
  await lockHead(tx, ws);
  const { rows } = await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and state <> 'retired' order by scope", [ws, source, account]);
  for (const scope of rows.map((r) => String(r.scope))) {
    const key = keyOf(src, account, scope);
    const s = await loadScope(tx, ws, key, { lock: true });
    const point = s ? gapFrom(s, src.decl.overlapMs) : null;
    if (s && point) await transition(tx, ws, key, s, { kind: "owe", from: point }, { decl: src.decl, now: deps.now() });
  }
}

export async function disconnectAccount(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string): Promise<void | Refusal> {
  return reconcileScopes(deps, ws, source, account, { disconnect: true });
}

/** Which of a source's scopes have lost their own rows: what Resync and the Board's offer of it both ask (a source with no loaded declaration answers for the whole source). */
export async function scopesRowsGone(deps: SourcesDeps, q: RowsQuery, ws: WorkspaceId, source: string, scopes: readonly string[]): Promise<Map<string, boolean>> {
  const src = deps.source(source);
  if (src) return (await scopesEmpty(q, ws, source, scopes, src.decl.tables)).empty;
  const whole = (await sourceEmpty(q, ws, source)).empty;
  return new Map(scopes.map((s) => [s, whole]));
}

/** whether the connection's "Keep a saved copy" switch is on, from its stored row. */
export async function bulkIngestOn(deps: Pick<SourcesDeps, "store">, ws: WorkspaceId, connection: string): Promise<boolean> {
  const { rows } = await deps.store.pool.query("select bulk_ingest from core.connections where workspace_id = $1 and name = $2", [ws, connection]);
  return rows[0]?.bulk_ingest === true;
}

const NOT_KEPT = "That is the owner's choice, not a fault: empty tables are expected here and need no repair or settings change.";

/**
 * The source schemas among `named` that hold nothing because nothing here writes them: no saved copy, and no feature or app that
 * needs one of their tables (`writesOf`). A source something does write and that is empty is a gap or a fault, never named here.
 */
export async function notKept(deps: Pick<SourcesDeps, "needs" | "source">, tx: Tx, ws: WorkspaceId, named: readonly string[]): Promise<string[]> {
  const { rows } = await tx.query("select source, schema from core.source_schemas where workspace_id = $1 and schema = any($2::text[]) order by schema", [ws, named]);
  const out: string[] = [];
  for (const r of rows) {
    const src = deps.source(String(r.source));
    if (!src) continue;
    const writes = await writesOf(deps, tx, ws, src);
    if (!src.decl.tables.some((t) => writes(t.name)) && (await sourceEmpty(tx, ws, src.decl.name)).empty) out.push(String(r.schema));
  }
  return out;
}

/**
 * Why a scope asked to resync is still absent: the connection's bulk switch, else the source's current settings. An agent reads
 * it too, so it says first that nothing is broken: a copy nobody set up is the owner's choice, never a repair to propose.
 */
export function scopeAbsentRefusal(src: LoadedSource, account: string, scope: string, bulk: boolean): Refusal {
  const settings = src.coverage?.settings ?? [];
  const where = settings.length ? `${settings.map((x) => `"${x.title}"`).join(" and ")} in ${src.module}'s settings (#/agents/modules/${src.module}/settings)` : "";
  const why = bulk ? `the source declares no such scope under its current settings${where ? `: ${where} say what is copied` : ""}` : `"Keep a saved copy" is off for the ${src.connection} connection${where ? `, and ${where} say what is copied` : ""}`;
  return refuse("unknown_scope", `no scope ${scope} for ${src.decl.name}/${account}: ${why}.${bulk ? "" : ` ${NOT_KEPT}`}`);
}

// S7: an owner's resync, in one of three arms: a scope waiting on authorization clears the wait (`clearAuthWait`); one with an
// uncovered range (an explicit `at`, else an unresolved `window_expired`) owes it, and a recovery walk reads it back
// announcing it (`oweGap`); a retired scope (the bulk rule left it out), a new one still `starting` or one whose source
// tables hold no rows re-baselines (`rebaseline`). An absent scope is reconciled first, so settings saved since the hourly
// listing declare it and resync it at once.
export async function resync(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string, scope: string, at?: string, o: { claim?: Claim } = {}): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) return refuse("unknown_source", `source ${source} is not loaded`);
  const key = keyOf(src, account, scope);
  let s = await deps.store.tx((tx) => loadScope(tx, ws, key, { lock: false }));
  if (!s) {
    const listed = await reconcileScopes(deps, ws, source, account, { ...(o.claim ? { claim: o.claim } : {}), scope }).catch((err: unknown) => refuse("failed", `could not list ${source}'s scopes: ${errText(err).slice(0, 300)}`));
    if (listed) return listed;
    s = await deps.store.tx((tx) => loadScope(tx, ws, key, { lock: false }));
    if (!s) return scopeAbsentRefusal(src, account, scope, await bulkIngestOn(deps, ws, src.connection));
  }
  // An explicit reset of a scope with a stored run of refusals: it polls again at its normal cadence, nothing else. The run
  // may be under the bound (state still `live`) or backed off, so the wait, not the state, decides; leaving a short run behind
  // would count the next refusal after the owner's fix as the bound.
  if (at === undefined && s.auth !== null) return clearAuthWait(deps, ws, source, account, scope, o.claim);
  const open = await deps.store.pool.query(
    "select detail from core.dispositions where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and outcome = 'window_expired' and resolved_at is null order by at desc limit 1",
    [ws, key.source, key.account, key.scope],
  );
  const range = z.object({ from: z.string(), to: z.string() }).safeParse(open.rows[0]?.detail);
  // A retired scope cannot take the gap transition; an empty one still walks an unresolved gap first, because the range is
  // the one thing the vendor already said it can no longer list.
  const retired = s.state === "retired";
  // A starting scope has no rows yet; an emptied one is authorized by its own rows, since another scope's rows in the same
  // source (or its shared tables) must not make a scope that lost its history look caught up.
  const empty = !retired && (s.state === "starting" || ((s.state === "live" || s.state === "history") && (await scopesRowsGone(deps, deps.store.pool, ws, source, [scope])).get(scope) === true));
  // An empty scope that walks history needs bulk writes whether it re-baselines or walks a gap first: its tables declared
  // none of the enabled features, so the walk would read rows `writesOf` discards.
  const restoreBulk = empty && hasHistory(s.historyDays);
  const owedAt = at ?? (range.success ? range.data.from : undefined);
  if (!retired && owedAt !== undefined) return oweGap(deps, ws, src, key, owedAt, { restoreBulk, ...(o.claim ? { claim: o.claim } : {}) });
  if (!retired && !empty) return refuse("nothing_to_resync", "the scope has no uncovered range and its tables hold rows");
  return rebaseline(deps, ws, src, key, s, { retired, restoreBulk, ...(o.claim ? { claim: o.claim } : {}) });
}

// The bulk intent a resync restores, in its own transaction: the connection row is taken before the event head, the order
// reportStatus and the ingest toggle take them, so a status write cannot deadlock it. `restore` runs once the resync's own
// write is in, and tells the Connections page as the toggle does, so the "Keep a saved copy" switch does not stay off.
function bulkIntent(ws: WorkspaceId, connection: string) {
  const Connection = z.object({ module: z.string(), bulk_ingest: z.boolean() });
  return {
    async lock(tx: Tx) {
      const { rows } = await tx.query("select module, bulk_ingest from core.connections where workspace_id = $1 and name = $2 for update", [ws, connection]);
      return rows[0] ? Connection.parse(rows[0]) : undefined;
    },
    async restore(tx: Tx, conn: z.infer<typeof Connection> | undefined) {
      if (!conn || conn.bulk_ingest === true) return;
      await tx.query("update core.connections set bulk_ingest = true where workspace_id = $1 and name = $2", [ws, connection]);
      await append(tx, ws, { source: "connections", sourceId: `${connection}:ingest:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: conn.module, bulkIngest: true } });
    },
  };
}

// The gap arm: the range from `owedAt` is owed, with the bulk intent it needs restored under the same claim.
async function oweGap(deps: SourcesDeps, ws: WorkspaceId, src: LoadedSource, key: SourceKey, owedAt: string, o: { restoreBulk: boolean; claim?: Claim }): Promise<void | Refusal> {
  const t = new Date(owedAt);
  if (Number.isNaN(t.getTime()) || t >= deps.now()) return refuse("bad_args", "from is an ISO 8601 instant before now");
  const bulk = bulkIntent(ws, src.connection);
  return owe(deps, ws, key.source, key.account, [key.scope], {
    at: t,
    ...(o.claim ? { claim: o.claim } : {}),
    ...(o.restoreBulk ? { restore: async (tx: Tx) => bulk.restore(tx, await bulk.lock(tx)) } : {}),
  });
}

// The rebuild arm: a fresh history walk over the scope's window, keeping its live position when it has one. Pressing Resync
// on a retired scope is the owner asking to read it again, so the ingestion intent the bulk rule dropped is restored with it;
// otherwise the next reconcile would retire it at once.
async function rebaseline(deps: SourcesDeps, ws: WorkspaceId, src: LoadedSource, key: SourceKey, s: ScopeState, o: { retired: boolean; restoreBulk: boolean; claim?: Claim }): Promise<void | Refusal> {
  let restoreBulk = o.restoreBulk;
  if (o.retired) {
    // A scope the source no longer declares has nothing to rebuild: the Board still lists it from its old retirement record,
    // and reviving it would let the scheduler read a repository the owner removed from coverage.
    const { declared, preserve } = listingOf(ScopesResult.parse(await deps.calls.scopes(src, key.account, CALL_MS)));
    if (!declared.some((d) => d.scope === key.scope)) {
      if (preservedEntries(key.scope, preserve).length > 0) return refuse("failed", `could not confirm ${key.scope}: the listing was incomplete; try again`);
      return refuse("not_declared", `the source no longer declares ${key.scope}: it stays retired`);
    }
    const why = await deps.store.pool.query(
      "select detail->>'bulk' as bulk from core.dispositions where workspace_id = $1 and source = $2 and account = $3 and scope = $4 and outcome = 'retired' order by at desc limit 1",
      [ws, key.source, key.account, key.scope],
    );
    restoreBulk = why.rows[0]?.bulk === "true";
  }
  const now = deps.now();
  // A scope with no live cursor starts one from now; one that has a cursor keeps it under the row lock below. Reading the
  // kept cursor there, not here, means a pass that commits a page during the vendor calls is not overwritten by a stale one.
  const fresh = s.live === null ? await startCursor(deps, src, key, "now", CALL_MS, now) : null;
  if (fresh && "windowExpired" in fresh) return refuse("vendor_refused", "the vendor refused a cursor from now");
  let from = historyStart(s.historyDays, now).toISOString();
  let history: Cursor | null = null;
  if (hasHistory(s.historyDays)) {
    let started = await startCursor(deps, src, key, new Date(from), CALL_MS, now);
    if ("windowExpired" in started) {
      from = started.windowExpired.earliest;
      started = await startCursor(deps, src, key, new Date(from), CALL_MS, now);
      if ("windowExpired" in started) return refuse("window_expired", `the vendor can list only from ${started.windowExpired.earliest}`);
    }
    if (Date.parse(from) >= now.getTime()) return refuse("window_expired", `the vendor can list only from ${from}, after now`);
    history = started;
  }
  const bulk = bulkIntent(ws, src.connection);
  const r = await claimedTx(deps, o.claim, async (tx) => {
    const conn = restoreBulk ? await bulk.lock(tx) : undefined;
    if (restoreBulk) await lockHead(tx, ws);
    // Keep the scope's own live position when it has one: the history walk fills the window, and a fresh cursor from now
    // would silently skip anything that arrived since the last poll. Its `liveSince` and module state go with it, or that
    // item is stored as baseline and never reaches its subscribers (or, for a branch tip the module tracked, read as a first sight).
    const locked = await loadScope(tx, ws, key, { lock: true });
    // A reconcile may have retired the scope while the vendor calls ran: only a resync that began on a retired scope revives it.
    if (!locked) return refuse("superseded", "the scope was removed while the resync ran");
    if (!o.retired && locked.state === "retired") return refuse("superseded", "the scope was retired while the resync ran");
    if (locked.liveRun !== null) return refuse("superseded", "a pass is running on the scope: resync after it ends");
    const kept = locked.live !== null;
    const live = locked.live ?? s.live ?? fresh;
    if (!live) throw new Error(`resync ${key.source}/${key.account}/${key.scope}: no live cursor to rebuild from`);
    const liveSince = kept ? (locked.liveSince ?? now) : now;
    const step = await transition(tx, ws, key, locked, { kind: "rebuild", live, history, liveSince, from, to: now.toISOString(), kept }, { decl: src.decl, now, ...(kept ? {} : { moduleState: {} }) });
    if ("kind" in step || !restoreBulk) return step;
    // The rebuild committed in this transaction: only now restore the bulk intent.
    await bulk.restore(tx, conn);
    return step;
  });
  if ("kind" in r) return r;
}

// An agent's backfill: S7 moves the re-read cursor to `from` (or the scope's retained start) and leaves the live position,
// its start and the module state as they are. The normal pass walks the range silently and idempotently, under the account's
// own pacing; a pass holding the scope refuses `superseded`.
type ReplayClaim = { agent: AgentId; attempt: AttemptId } | { failed: string };
const claimRefusal = (failed: string): Refusal => {
  const i = failed.indexOf(":");
  return i < 0 ? refuse(failed, failed) : refuse(failed.slice(0, i), failed.slice(i + 1).trim() || failed);
};

// An agent's or the owner's replay "from T": the range from T to now is owed, and the scope's recovery walk reads it
// back under the account's own pacing, announcing whatever in it was never announced (receipts dedupe the rest). T may lie
// before activation: an explicit ask reaches history first-connect left silent. What the vendor no longer serves is recorded
// by the walk as `window_expired` with its bounds.
export async function replay(
  deps: SourcesDeps,
  ws: WorkspaceId,
  source: string,
  account: string,
  scope: string,
  from: string,
  o: { reason?: string; effectKey?: string; claim?: (tx: Tx) => Promise<ReplayClaim> } = {},
): Promise<{ from: string } | Refusal> {
  const src = deps.source(source);
  if (!src) return refuse("unknown_source", `source ${source} is not loaded`);
  const key = keyOf(src, account, scope);
  const at = new Date(Date.parse(from));
  if (Number.isNaN(at.getTime()) || at >= deps.now()) return refuse("bad_args", "from is an ISO 8601 instant before now");
  return deps.store.tx(async (tx) => {
    // Authority first, then the event head, then the scope: an attempt's end holds the task lock before the head.
    const by = o.claim ? await o.claim(tx) : undefined;
    if (by && "failed" in by) return claimRefusal(by.failed);
    await lockHead(tx, ws);
    const locked = await loadScope(tx, ws, key, { lock: true });
    if (!locked) return refuse("unknown_scope", "no such scope");
    if (locked.state === "retired") return refuse("not_replayable", "a retired scope reads nothing: resync it to read it again");
    const step = await transition(tx, ws, key, locked, { kind: "owe", from: at }, { decl: src.decl, now: deps.now() });
    if ("kind" in step) return step;
    if (by && o.effectKey !== undefined) {
      await append(tx, ws, {
        source: "core",
        sourceId: `source_replay:${o.effectKey}`,
        kind: "source.replayed",
        actor: { kind: "agent", agent: by.agent, attempt: by.attempt },
        body: { source: key.source, account: key.account, scope: key.scope, from: at.toISOString(), reason: o.reason ?? "" },
      });
    }
    return { from: at.toISOString() };
  });
}
