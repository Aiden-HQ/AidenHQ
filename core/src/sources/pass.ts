import { FetchResult, ScopeDecl, StartResult, type Cursor, type FetchFrom, type ParsedSourceDecl } from "@aidenhq/core-sdk";
import { z } from "zod";
import { handler, isEngineControl, type Engine, type StepCtx } from "../engine/index.ts";
import { refuse, WorkspaceId, type Refusal, type SourceKey } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { CHUNK, commitPage, disposition, loadScope, subjectOf, transition, type LoadedScope } from "./commit.ts";
import { fetchFrom, repairSince, required, walkOf, type ScopeEvent, type Walk } from "./decide.ts";

// A source as the kernel holds it after load: its module, the one connection it reads with, and its declaration.
export type LoadedSource = { module: string; connection: string; decl: ParsedSourceDecl };

// The port runtime implements with module workers: every call is bounded by its deadline.
export type SourceCalls = {
  scopes(src: LoadedSource, account: string, deadlineMs: number): Promise<unknown>;
  start(src: LoadedSource, account: string, scope: string, since: Date | "now", deadlineMs: number): Promise<unknown>;
  fetch(src: LoadedSource, account: string, scope: string, from: FetchFrom, mode: Walk, state: Record<string, unknown>, deadlineMs: number): Promise<unknown>;
};

// What decides which streams bulk-off keeps: the connection's `bulk_ingest` setting (phase 5 binds it), the enabled
// feature modules, and the sources enabled apps declare (3b binds them).
export type SourceNeeds = {
  bulkIngest(tx: Tx, ws: WorkspaceId, connection: string): Promise<boolean>;
  enabled(tx: Tx, ws: WorkspaceId): Promise<{ features: string[]; appSources: string[] }>;
};

export type SourcesDeps = {
  store: Store;
  engine: Engine;
  calls: SourceCalls;
  needs: SourceNeeds;
  now(): Date;
  attests(connection: string): boolean;
  source(name: string): LoadedSource | undefined;
};

const PASS_MS = 10 * 60_000;
const CALL_MS = 5 * 60_000;
const DAY = 86_400_000;
const RETAIN_DISPOSITIONS_MS = 62 * DAY;
const PassInput = z.object({ ws: WorkspaceId, source: z.string(), account: z.string(), scope: z.string() });
const StepOut = z.object({ walk: z.enum(["live", "history"]).optional(), done: z.boolean(), stop: z.boolean(), rows: z.number() });
type StepOut = z.infer<typeof StepOut>;

const keyOf = (src: LoadedSource, account: string, scope: string): SourceKey => ({ source: src.decl.name, connection: src.connection, account, scope });
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

// Which tables this page may write: everything with bulk ingest on; otherwise the tables an enabled feature requires,
// or every table of a source an enabled app declares.
async function writesOf(deps: SourcesDeps, tx: Tx, ws: WorkspaceId, src: LoadedSource): Promise<(table: string) => boolean> {
  const bulk = await deps.needs.bulkIngest(tx, ws, src.connection);
  const { features, appSources } = await deps.needs.enabled(tx, ws);
  const o = { bulk, features: new Set(features), appSource: appSources.includes(src.decl.name) };
  const byName = new Map(src.decl.tables.map((t) => [t.name, required(t.requiredBy, o)]));
  return (t) => byName.get(t) === true;
}

// One polling pass as an engine run: steps `page:<k>`, each reading the committed cursor, fetching outside any
// transaction and committing the page. Live news first, then history with the rest of the 10-minute budget.
export function sourceHandler(deps: SourcesDeps) {
  return handler({
    contract: 1,
    input: PassInput,
    async run(input, ctx) {
      const src = deps.source(input.source);
      if (!src) return { stopped: "source not loaded" };
      const key = keyOf(src, input.account, input.scope);
      const began = new Date(await ctx.step("begin", async () => deps.now().toISOString()));
      try {
        let liveDone = false;
        let finished = false;
        let rows = 0;
        let stopped = false;
        for (let k = 0; ; k++) {
          const out = StepOut.parse(await ctx.step(`page:${k}`, () => pageStep(deps, ctx, input.ws, src, key, liveDone, began)));
          rows += out.rows;
          if (out.stop) {
            stopped = true;
            break;
          }
          if (out.walk === "live" && out.done) liveDone = true;
          if (out.done) finished = true;
          const s = await deps.store.tx((tx) => loadScope(tx, input.ws, key, { lock: false }));
          if (!s || s.liveRun !== ctx.runId || walkOf(s, liveDone) === undefined) break;
          if (deps.now().getTime() - began.getTime() >= PASS_MS) break;
        }
        if (!stopped) {
          await ctx.step("end", () =>
            deps.store.tx(async (tx) => {
              const s = await loadScope(tx, input.ws, key, { lock: true });
              const unfinished = !liveDone || s?.state === "history";
              await transition(tx, input.ws, key, s, { kind: "ended", run: ctx.runId, unfinished, finished }, { decl: src.decl, now: deps.now(), startedAt: began, rows });
              return true;
            }),
          );
        }
        return { rows };
      } catch (err) {
        if (isEngineControl(err)) throw err;
        // A run that will not be retried releases its scope (S10), so a dead run never parks it.
        if (ctx.final) await deps.store.tx(async (tx) => transition(tx, input.ws, key, await loadScope(tx, input.ws, key, { lock: true }), { kind: "lost", run: ctx.runId }, { decl: src.decl, now: deps.now() }));
        throw err;
      }
    },
  });
}

async function pageStep(deps: SourcesDeps, ctx: StepCtx, ws: WorkspaceId, src: LoadedSource, key: SourceKey, liveDone: boolean, began: Date): Promise<StepOut> {
  const stop = { done: false, stop: true, rows: 0 };
  const s = await deps.store.tx((tx) => loadScope(tx, ws, key, { lock: false }));
  if (!s || s.liveRun !== ctx.runId) return stop;
  const deadline = () => Math.max(1000, Math.min(CALL_MS, PASS_MS - (deps.now().getTime() - began.getTime())));
  const apply = (e: ScopeEvent, extra: { moduleState?: Record<string, unknown> } = {}) =>
    deps.store.tx(async (tx) => transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), e, { decl: src.decl, now: deps.now(), ...extra }));
  const fail = async (error: string, retryAfterMs?: number) => {
    await apply({ kind: "failed", run: ctx.runId, error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
    return stop;
  };
  try {
    if (s.state === "starting") {
      // S2: the live cursor is taken before any history page is read, so nothing between the two is missed.
      const now = deps.now();
      await ctx.heartbeat();
      const live = await startCursor(deps, src, key, "now", deadline());
      if ("windowExpired" in live) return fail("the vendor refused a cursor from now");
      const history = s.historyDays > 0 ? await startCursor(deps, src, key, new Date(now.getTime() - s.historyDays * DAY), deadline()) : null;
      await ctx.heartbeat();
      const r = await apply({ kind: "started", run: ctx.runId, live, history: history && !("windowExpired" in history) ? history : null });
      if ("kind" in r) return stop;
      if (history && "windowExpired" in history) {
        await apply({ kind: "expired", earliest: history.windowExpired.earliest, why: "the vendor can no longer list the history window" });
        return stop;
      }
      return { done: false, stop: false, rows: 0 };
    }
    const walk = walkOf(s, liveDone);
    if (!walk) return stop;
    const readCursor = walk === "live" ? s.live : s.history;
    await ctx.heartbeat();
    const raw = await deps.calls.fetch(src, key.account, key.scope, fetchFrom(s, src.decl, walk), walk, s.moduleState, deadline());
    await ctx.heartbeat();
    const res = FetchResult.safeParse(raw);
    if (!res.success) return fail(`fetch answered something that is not a page: ${res.error.issues[0]?.message ?? "invalid"}`);
    const r = res.data;
    if ("rateLimited" in r) return fail("rate limited", r.rateLimited.retryAfterMs);
    if ("cursorInvalid" in r) return repair(deps, ctx, ws, src, key, s, walk, deadline());
    const page = r.page;
    const items = page.items;
    let rows = 0;
    for (let i = 0; i === 0 || i < items.length; i += CHUNK) {
      const last = i + CHUNK >= items.length;
      const chunk = items.slice(i, i + CHUNK);
      const out = await deps.store.tx(async (tx) => {
        const writes = await writesOf(deps, tx, ws, src);
        const cur = await loadScope(tx, ws, key, { lock: false });
        const guardCursor = walk === "live" ? (cur?.live ?? null) : (cur?.history ?? null);
        // Only the first chunk is bound to the cursor this step read; later chunks follow the ones just committed.
        const c: Cursor | null = i === 0 ? readCursor : guardCursor;
        return commitPage(tx, ws, key, last ? { ...page, items: chunk } : { items: chunk, done: false }, { kind: "pass", run: ctx.runId, walk, readCursor: c }, { decl: src.decl, attests: deps.attests(src.connection), writes, now: deps.now(), startedAt: began });
      });
      if ("kind" in out) {
        if (out.code === "too_large") {
          await deps.store.tx((tx) => disposition(tx, ws, subjectOf(key), { outcome: "too_large", why: out.why, detail: {} }));
          return fail(out.why);
        }
        return stop;
      }
      rows += out.rows;
      if (last) break;
    }
    return { walk, done: page.done, stop: false, rows };
  } catch (err) {
    if (isEngineControl(err)) throw err;
    return fail(errText(err));
  }
}

// S4: a dead live cursor is replaced from `start` (a token source lists everything since the last good poll before
// adopting the new token); a dead history listing restarts its page. A second refusal before any page commits, or a
// vendor that can no longer list that far back, shows the resync action instead (S6).
async function repair(deps: SourcesDeps, ctx: StepCtx, ws: WorkspaceId, src: LoadedSource, key: SourceKey, s: LoadedScope, walk: Walk, deadlineMs: number): Promise<StepOut> {
  const stop = { done: false, stop: true, rows: 0 };
  const apply = (e: ScopeEvent) => deps.store.tx(async (tx) => transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), e, { decl: src.decl, now: deps.now() }));
  const since = repairSince(s, src.decl);
  if (s.repairedFrom) {
    await apply({ kind: "expired", earliest: since.toISOString(), why: "the cursor was refused again before its repair committed a page" });
    return stop;
  }
  if (walk === "history") {
    const { page: _page, ...fresh } = s.history ?? { kind: "time" as const, high: since.toISOString() };
    await apply({ kind: "repaired", run: ctx.runId, walk, cursor: fresh });
    return { done: false, stop: false, rows: 0 };
  }
  const c = await startCursor(deps, src, key, since, deadlineMs);
  if ("windowExpired" in c) {
    await apply({ kind: "expired", earliest: c.windowExpired.earliest, why: "the cursor died after the vendor's replay window passed" });
    return stop;
  }
  const r = await apply({ kind: "repaired", run: ctx.runId, walk, cursor: c });
  return "kind" in r ? stop : { done: false, stop: false, rows: 0 };
}

async function startCursor(deps: SourcesDeps, src: LoadedSource, key: SourceKey, since: Date | "now", deadlineMs: number) {
  return StartResult.parse(await deps.calls.start(src, key.account, key.scope, since, deadlineMs));
}

// The scheduler's due pass: one run per due scope, spawned in the transaction that sets `live_run`, so a scope never
// has two passes and there is no second poller loop. Runs that died without ending their pass release their scope.
export async function dueSources(deps: SourcesDeps): Promise<void> {
  const now = deps.now();
  const { rows } = await deps.store.pool.query(
    `select s.workspace_id, s.source, s.account, s.scope from core.source_scopes s
     join core.source_accounts a using (workspace_id, source, account)
     where s.state in ('starting', 'history', 'live') and s.live_run is null and s.next_at <= $1 and a.live
     order by s.next_at limit 500`,
    [now],
  );
  const Due = z.object({ workspace_id: WorkspaceId, source: z.string(), account: z.string(), scope: z.string() });
  for (const r of rows.map((x) => Due.parse(x))) {
    const src = deps.source(r.source);
    if (!src) continue;
    await deps.store.tx(async (tx) => {
      const conn = await tx.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'connected'", [r.workspace_id, src.connection]);
      if (!conn.rowCount) return;
      const locked = await tx.query(
        `select runs from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4
           and state in ('starting', 'history', 'live') and live_run is null and next_at <= $5 for update skip locked`,
        [r.workspace_id, r.source, r.account, r.scope, now],
      );
      if (!locked.rowCount) return;
      const n = Number(locked.rows[0]?.runs) + 1;
      const id = await deps.engine.spawn(tx, { kind: "source", key: `source:${r.source}:${r.account}:${r.scope}:${n}`, input: { ws: r.workspace_id, source: r.source, account: r.account, scope: r.scope }, contract: 1 });
      await tx.query("update core.source_scopes set live_run = $5, runs = $6 where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [r.workspace_id, r.source, r.account, r.scope, id, n]);
    });
  }
  // S10: a run killed on its last try never reaches its handler's catch.
  const orphans = await deps.store.pool.query(
    `select s.workspace_id, s.source, s.account, s.scope, s.live_run from core.source_scopes s
     join absurd.t_runs t on t.task_id::text = s.live_run where t.state in ('failed', 'cancelled', 'completed') limit 500`,
  );
  for (const o of orphans.rows.map((x) => Due.extend({ live_run: z.string() }).parse(x))) {
    const src = deps.source(o.source);
    if (!src) continue;
    const key = keyOf(src, o.account, o.scope);
    await deps.store.tx(async (tx) => transition(tx, o.workspace_id, key, await loadScope(tx, o.workspace_id, key, { lock: true }), { kind: "lost", run: o.live_run }, { decl: src.decl, now }));
  }
}

// Hourly upkeep beside the due pass: dispositions keep 62 days.
export async function sourcesRetention(deps: Pick<SourcesDeps, "store" | "now">): Promise<void> {
  await deps.store.pool.query("delete from core.dispositions where at < $1", [new Date(deps.now().getTime() - RETAIN_DISPOSITIONS_MS)]);
}

// Applies the scopes the source declares now (hourly, on connect and on reconnect): S1 for a new one, S11 for a retired
// one declared again, S8 for one no longer declared. With bulk ingest off only scopes an enabled feature requires are
// kept; a scope dropped by that rule stops with its rows kept. A disconnect reconciles with no scopes. Reconcile never
// spawns runs (the scheduler does) and never writes the account's `live` flag (the cutover's alone).
export async function reconcileScopes(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string, o: { disconnect?: boolean } = {}): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) return refuse("unknown_source", `source ${source} is not loaded`);
  const declared = o.disconnect ? [] : z.array(ScopeDecl).parse(await deps.calls.scopes(src, account, CALL_MS));
  await deps.store.tx(async (tx) => {
    const bulk = await deps.needs.bulkIngest(tx, ws, src.connection);
    const { features, appSources } = await deps.needs.enabled(tx, ws);
    const rule = { bulk, features: new Set(features), appSource: appSources.includes(source) };
    const kept = declared.filter((d) => required(d.requiredBy, rule));
    const keptNames = new Set(kept.map((d) => d.scope));
    const declaredNames = new Set(declared.map((d) => d.scope));
    const now = deps.now();
    for (const d of kept) {
      const key = keyOf(src, account, d.scope);
      const s = await loadScope(tx, ws, key, { lock: true });
      await transition(tx, ws, key, s, { kind: "declared", retire: d.retire, historyDays: d.historyDays ?? src.decl.historyDays, everyMs: d.everyMs ?? src.decl.everyMs }, { decl: src.decl, now });
    }
    const { rows } = await tx.query("select scope from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and state <> 'retired' for update", [ws, source, account]);
    for (const scope of rows.map((r) => String(r.scope)).filter((sc) => !keptNames.has(sc))) {
      const key = keyOf(src, account, scope);
      const s = await loadScope(tx, ws, key, { lock: true });
      // Dropped by the bulk rule: stop and keep the rows. No longer declared at all: retire as the source asked.
      const purge = !declaredNames.has(scope) && s?.retire === "purge";
      await transition(tx, ws, key, s, { kind: "retired", purge }, { decl: src.decl, now });
    }
  });
}

// The hourly reconcile of every live account, beside the due pass (it waits on vendors). One account's failure is
// logged and the rest go on.
export async function reconcileAll(deps: SourcesDeps): Promise<void> {
  const { rows } = await deps.store.pool.query("select workspace_id, source, account from core.source_accounts where live");
  for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId, source: z.string(), account: z.string() }).parse(x))) {
    if (!deps.source(r.source)) continue;
    await reconcileScopes(deps, r.workspace_id, r.source, r.account).catch((err: unknown) => console.error(`sources: reconcile of ${r.source}/${r.account} failed`, errText(err)));
  }
}

// Connecting an account turns it live (fresh installs work at once); a reconnect restarts its `live_since`, so the
// disconnected stretch is history. Either way the scopes are reconciled.
export async function connectAccount(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string): Promise<void | Refusal> {
  await deps.store.pool.query(
    `insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, $2, $3, $4)
     on conflict (workspace_id, source, account) do update set live_since = excluded.live_since`,
    [ws, source, account, deps.now()],
  );
  return reconcileScopes(deps, ws, source, account);
}

export async function disconnectAccount(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string): Promise<void | Refusal> {
  return reconcileScopes(deps, ws, source, account, { disconnect: true });
}

// S7: an owner's resync. From `needs_resync` the live feed restarts from now and the uncovered range is walked silently;
// from a running scope with an unresolved `window_expired`, only that range is walked.
export async function resync(deps: SourcesDeps, ws: WorkspaceId, source: string, account: string, scope: string): Promise<void | Refusal> {
  const src = deps.source(source);
  if (!src) return refuse("unknown_source", `source ${source} is not loaded`);
  const key = keyOf(src, account, scope);
  const s = await deps.store.tx((tx) => loadScope(tx, ws, key, { lock: false }));
  if (!s) return refuse("unknown_scope", "no such scope");
  const open = await deps.store.pool.query(
    "select detail from core.dispositions where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null order by at desc limit 1",
    [ws, subjectOf(key)],
  );
  const range = z.object({ from: z.string(), to: z.string() }).safeParse(open.rows[0]?.detail);
  if (!range.success) return refuse("nothing_to_resync", "the scope has no uncovered range");
  const live = s.state === "needs_resync" ? await startCursor(deps, src, key, "now", CALL_MS) : null;
  if (live && "windowExpired" in live) return refuse("vendor_refused", "the vendor refused a cursor from now");
  const history = await startCursor(deps, src, key, new Date(range.data.from), CALL_MS);
  if ("windowExpired" in history) return refuse("window_expired", `the vendor can list only from ${history.windowExpired.earliest}`);
  const r = await deps.store.tx(async (tx) =>
    transition(tx, ws, key, await loadScope(tx, ws, key, { lock: true }), { kind: "resync", live, history, from: range.data.from, to: range.data.to }, { decl: src.decl, now: deps.now() }),
  );
  if ("kind" in r) return r;
}

