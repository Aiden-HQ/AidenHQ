// Product telemetry's phase-2 kernel families (docs/operations/telemetry.md): error fingerprints and the kernel's liveness over one
// UTC hour. Errors are counted from `log("error", …)` and the Board's browser (kinds/log.ts `onErrorReport`) as a known class name,
// a code from fixed lists and frames of shipped code (a Board frame only when its file is in this release's built web); never a
// message. Liveness counts the scheduler's steps (proc `observeSteps`) and the event loop's lag in fixed latency buckets, and reads
// the database once at the hour's end: the longest due wake, dead events, feeds and the largest tables.
//
// Each hour ends as one immutable `telemetry.hour` row in the event log (and a partial one when the kernel stops), so the exporter
// (telemetry.ts) sends it with the same acknowledged cursor, consent boundary and gap accounting as every other kind
// (`hourEvents`). Counts stay in memory until that row commits; a row that can't be written is retried, and past a day of
// retries its hours are reported as lost.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { append } from "../events/index.ts";
import { log, onErrorReport, onRefresh, type ErrorReport, type RefreshResult, type WorkspaceId } from "../kinds/index.ts";
import { Component, Errno, ErrorName, Frame, Hour, IngestFailure, LATENCY_BUCKETS_MS, type ListenEnd, type RefreshRefusal, type ReviewRefusal, SqlState, TableName, type UpdateBlock } from "../kinds/telemetry.ts";
import { observeSteps } from "../proc/index.ts";
import type { SettingsView } from "../settings/index.ts";
import { observeListenEnds } from "../sources/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { type Gap, kernelHeartbeat } from "../work/index.ts";
import { observeUpdateBlocks } from "./updater-client.ts";

/** The event-log kind each hour is written as (source `core`). */
export const HOUR_KIND = "telemetry.hour";
const HOUR_MS = 3_600_000;
const TICK_MS = 60_000;
const LAG_MS = 500;
/** Distinct fingerprints in one hour; past it a new one counts as `other`. */
const MAX_FINGERPRINTS = 200;
const MAX_FRAMES = 5;
/** Hours whose row could not be written, kept for retry; older ones are counted lost. */
const MAX_UNWRITTEN = 24;
const MAX_SECONDS = 86_400 * 366;
const MAX_MS = 86_400_000;
/** Every query of the hour's database read has this long. */
const STATEMENT_MS = 10_000;

/** The release's `core/` folder: only frames under it, in these folders and outside node_modules, are shipped code. */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SHIPPED = /^(src|bin|modules|launcher|sdk)\//;

type ErrorRow = { origin: "server" | "board"; component: z.infer<typeof Component>; name: z.infer<typeof ErrorName>; code: string | null; status: number | null; source?: string; frames: string[]; fingerprint: string; count: number };
type Db = Pick<Tx, "query">;
type Counted = { hour: number; errors: Map<string, ErrorRow>; steps: { count: number; overran: number; max: number; buckets: number[] }; lag: { max: number; buckets: number[] }; wake: number | null; listens: Map<string, { source: string; reason: ListenEnd; n: number }>; refreshes: Map<string, { connection: string; ok: number; no_answer: number; refused: Partial<Record<RefreshRefusal, number>> }>; blocked: { to: string; reason: UpdateBlock; refused_as?: ReviewRefusal } | null };

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
const clamp = (n: number, hi: number) => Math.min(hi, Math.max(0, Math.round(n)));
const bucketOf = (ms: number) => {
  const i = LATENCY_BUCKETS_MS.findIndex((b) => ms <= b);
  return i < 0 ? LATENCY_BUCKETS_MS.length : i;
};
const emptyBuckets = () => Array.from({ length: LATENCY_BUCKETS_MS.length + 1 }, () => 0);

/** One stack line's `file:line` relative to `core/`, when the file is shipped kernel code; else null. */
function shippedFrame(line: string, root = ROOT): string | null {
  const m = /\(?((?:file:\/\/)?\/[^\s()]+?):(\d+)(?::\d+)?\)?\s*$/.exec(line.trim());
  if (!m?.[1] || !m[2]) return null;
  const path = m[1].replace(/^file:\/\//, "");
  if (!path.startsWith(root)) return null;
  const rel = path.slice(root.length);
  if (!SHIPPED.test(rel) || rel.includes("node_modules/")) return null;
  const frame = `core/${rel}:${m[2]}`;
  return Frame.safeParse(frame).success ? frame : null;
}

/** The stack's frame lines (`at …`; never the message's own lines) whose file this release shipped (`files`, relative to `core/`). */
const framesOf = (stack: string | undefined, root: string, files: Set<string>) =>
  (stack ?? "")
    .split("\n")
    .filter((l) => /^\s*at /.test(l))
    .map((l) => shippedFrame(l, root))
    .filter((f): f is string => f !== null && files.has(f.slice(0, f.lastIndexOf(":"))));

/** Every file this release shipped under `core/`'s code folders, as `core/<path>`: read once, at start. */
function shippedFiles(root: string): Set<string> {
  const out = new Set<string>();
  const walk = (rel: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(`${root}${rel}`, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.add(`core/${p}`);
    }
  };
  for (const dir of ["src", "bin", "modules", "launcher", "sdk"]) walk(dir);
  return out;
}

/** The first Error a log line carries: its fields, or one of them (a field's value, or an item of a list). */
function errorIn(fields: unknown): Error | undefined {
  if (fields instanceof Error) return fields;
  if (typeof fields === "object" && fields !== null) return Object.values(fields).find((v): v is Error => v instanceof Error);
  return undefined;
}

function nameOf(e: Error | undefined): z.infer<typeof ErrorName> {
  if (!e) return "none";
  const n = ErrorName.safeParse(e.name === "error" && "severity" in e ? "DatabaseError" : e.name);
  return n.success && n.data !== "none" ? n.data : "other";
}

/** The runtime's errno (or one on the error's cause), or a Postgres error's SQLSTATE; any other code is none. */
function codeOf(e: unknown, depth = 2): string | null {
  if (!(e instanceof Error) || depth < 0) return null;
  const code = "code" in e ? e.code : undefined;
  const errno = Errno.safeParse(code);
  if (errno.success) return errno.data;
  const sql = SqlState.safeParse(code);
  if ("severity" in e && sql.success) return sql.data;
  return codeOf(e.cause, depth - 1);
}

/** The HTTP status the error (or a cause under it) carries as a number in the valid range; never any text from it. */
function statusOf(e: unknown, depth = 2): number | null {
  if (!(e instanceof Error) || depth < 0) return null;
  const own = ["status" in e ? e.status : undefined, "statusCode" in e ? e.statusCode : undefined].find((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599);
  if (own !== undefined) return own;
  return statusOf(e.cause, depth - 1);
}

/** The source an error (or a cause under it) was thrown for (runtime/sources.ts puts it on the error). */
function sourceOf(e: unknown, depth = 2): string | null {
  if (!(e instanceof Error) || depth < 0) return null;
  return "source" in e && typeof e.source === "string" ? e.source : sourceOf(e.cause, depth - 1);
}

// A status or a source joins the hash only when there is one, so every fingerprint an install already sent stays the same.
const fingerprintOf = (b: Omit<ErrorRow, "fingerprint" | "count">) => createHash("sha256").update([b.origin, b.component, b.name, b.code ?? "", ...(b.status === null ? [] : [`http ${b.status}`]), ...(b.source ? [`source ${b.source}`] : []), ...b.frames].join("\n")).digest("hex").slice(0, 16);

/** The built web's script files (`assets/<file>.js`), read once: a Board frame naming any other file is not this release's. */
function builtAssets(webDir: string): Set<string> {
  try {
    return new Set(readdirSync(`${webDir}/assets`).filter((f) => f.endsWith(".js")).map((f) => `assets/${f}`));
  } catch {
    return new Set();
  }
}

/** A report as the contract carries it: the thrown value's top shipped frames, then the log call's own. */
export function errorRow(r: ErrorReport, o: { root?: string; files: Set<string>; assets: Set<string>; officialSource?(source: string): string | null }): Omit<ErrorRow, "count"> {
  if (r.origin === "board") {
    const name = ErrorName.safeParse(r.name);
    // Each frame's file must be one this release built; its line and column are only numbers.
    const frames = r.frames.filter((f) => Frame.safeParse(f).success && o.assets.has(f.slice(0, f.indexOf(":")))).slice(0, MAX_FRAMES);
    const b = { origin: "board" as const, component: "board" as const, name: name.success && name.data !== "none" ? name.data : ("other" as const), code: null, status: null, frames };
    return { ...b, fingerprint: fingerprintOf(b) };
  }
  const root = o.root ?? ROOT;
  const e = errorIn(r.fields);
  // The log site: the first shipped frame outside log.ts itself.
  const site = framesOf(r.site.stack, root, o.files).find((f) => !f.startsWith("core/src/kinds/log.ts:"));
  const frames = [...new Set([...framesOf(e?.stack, root, o.files).slice(0, MAX_FRAMES - 1), ...(site ? [site] : [])])].slice(0, MAX_FRAMES);
  const c = Component.safeParse(r.component);
  const source = sourceOf(e);
  const b = { origin: "server" as const, component: c.success ? c.data : ("other" as const), name: nameOf(e), code: codeOf(e), status: statusOf(e), ...(source === null ? {} : { source: o.officialSource?.(source) ?? "custom" }), frames };
  return { ...b, fingerprint: fingerprintOf(b) };
}

/** A largest table as the contract names it: a listed kernel table, a source's, or `other`. */
export const tableName = (schema: string, name: string): z.infer<typeof TableName> => {
  const t = TableName.safeParse(`${schema}.${name}`);
  return t.success ? t.data : schema.startsWith("src_") ? "src" : "other";
};

const HourBody = z.object({ hour: Hour, errors: z.array(z.record(z.string(), z.unknown())), liveness: z.record(z.string(), z.unknown()).nullable(), lost: z.number().int().min(0) });

/**
 * One `telemetry.hour` log row as contract events, for the exporter: each with `id` from `idOf` (the row's own source id plus the
 * part), and `lost`, the hours that never got a row. The exporter validates each one and counts a bad one as lost.
 */
export function hourEvents(row: { sourceId: string; body: unknown }, idOf: (parts: string[]) => string, cut: Date | null = null): { events: Record<string, unknown>[]; lost: number } {
  const b = HourBody.safeParse(row.body);
  if (!b.success) return { events: [], lost: 1 };
  // An hour that began before the last consent boundary may hold counts from before it: none of it is sent (and it is no loss).
  if (cut && Date.parse(b.data.hour) < cut.getTime()) return { events: [], lost: 0 };
  const at = new Date(Date.parse(b.data.hour) + HOUR_MS).toISOString();
  const events: Record<string, unknown>[] = b.data.errors.map((e) => ({ id: idOf(["log", "core", row.sourceId, String(e.fingerprint)]), at, kind: "error.fingerprint", hour: b.data.hour, ...e }));
  if (b.data.liveness) events.push({ id: idOf(["log", "core", row.sourceId, "liveness"]), at, kind: "kernel.liveness", hour: b.data.hour, ...b.data.liveness });
  return { events, lost: b.data.lost };
}

type Deps = {
  store: Store;
  ws: WorkspaceId;
  view: Pick<SettingsView, "get">;
  /** Whether telemetry is on as the exporter judges it (the updater's opt-out and the owner's latest word); asked every 10 minutes. */
  consent(): Promise<boolean>;
  /** The official module's shipped name for a source it declares; null for a local or third-party module's (sent as `custom`). */
  officialSource(source: string): string | null;
  /** A connection's wire name when an official module ships it, else null. */
  officialConnection(connection: string): string | null;
  /** The built web's folder (the Board's frames are checked against its files). */
  webDir: string;
  now?(): number;
  /** Where shipped frames are read from (tests pass their own). */
  root?: string;
};

export function startHealthTelemetry(d: Deps) {
  const now = d.now ?? Date.now;
  const assets = builtAssets(d.webDir);
  const files = shippedFiles(d.root ?? ROOT);
  // Nothing is counted until consent was confirmed; the owner's switch in the view takes effect at the next sample.
  let allowed = false;
  const off = () => !allowed || d.view.get(d.ws, "telemetry") === "off";
  let ticks = 0;
  const refreshConsent = async () => {
    allowed = await d.consent().catch((err: unknown) => {
      log("warn", "telemetry", "reading telemetry consent failed", err);
      return false;
    });
  };
  const boot = now();
  const fresh = (at: number): Counted => ({ hour: hourOf(at), errors: new Map(), steps: { count: 0, overran: 0, max: 0, buckets: emptyBuckets() }, lag: { max: 0, buckets: emptyBuckets() }, wake: null, listens: new Map(), refreshes: new Map(), blocked: null });
  let cur = fresh(now());
  /** Hours that ended since the last tick, waiting to be closed into rows. */
  let ended: Counted[] = [];
  /** Telemetry is off: everything counted and waiting goes (checked at every sample, twice a second at least). */
  const drop = () => {
    cur = fresh(now());
    ended = [];
    unwritten = [];
    lost = 0;
  };
  /** The hour a sample belongs to, by when it was taken: an hour that ended moves to `ended`; nothing while telemetry is off. */
  const hourNow = (): Counted | null => {
    if (off()) {
      drop();
      return null;
    }
    const at = now();
    if (hourOf(at) !== cur.hour) {
      ended.push(cur);
      cur = fresh(at);
    }
    return cur;
  };
  /** Rows not yet written (a failed append), oldest first; `lost` hours dropped past the bound. */
  let unwritten: { sourceId: string; body: z.infer<typeof HourBody> }[] = [];
  let lost = 0;
  let seq = 0;

  function count(r: ErrorReport) {
    const c0 = hourNow();
    if (!c0) return;
    let b = errorRow(r, { ...(d.root ? { root: d.root } : {}), files, assets, officialSource: d.officialSource });
    if (r.origin === "board" && !b.frames.length) return;
    if (!c0.errors.has(b.fingerprint) && c0.errors.size >= MAX_FINGERPRINTS) {
      const o = { origin: b.origin, component: "other" as const, name: "other" as const, code: null, status: null, frames: [] };
      b = { ...o, fingerprint: fingerprintOf(o) };
    }
    const c = c0.errors.get(b.fingerprint);
    if (c) c.count += 1;
    else c0.errors.set(b.fingerprint, { ...b, count: 1 });
  }

  function step(loop: string, ms: number, outcome: "ok" | "overran" | "failed") {
    if (loop !== "scheduler" && !loop.startsWith("scheduler.")) return;
    const s = hourNow()?.steps;
    if (!s) return;
    s.count += 1;
    if (outcome === "overran") s.overran += 1;
    s.max = Math.max(s.max, ms);
    s.buckets[bucketOf(ms)]! += 1;
  }

  function listenEnd(source: string, reason: ListenEnd) {
    const c = hourNow();
    if (!c) return;
    const name = d.officialSource(source) ?? "custom";
    const row = c.listens.get(`${name}|${reason}`);
    if (row) row.n += 1;
    else c.listens.set(`${name}|${reason}`, { source: name, reason, n: 1 });
  }

  function refreshed(connection: string, r: RefreshResult) {
    const c = hourNow();
    if (!c) return;
    const name = d.officialConnection(connection) ?? "custom";
    let row = c.refreshes.get(name);
    if (!row) c.refreshes.set(name, (row = { connection: name, ok: 0, no_answer: 0, refused: {} }));
    if (r === "no_answer") row.no_answer += 1;
    else if ("ok" in r) row.ok += 1;
    else row.refused[r.refused] = (row.refused[r.refused] ?? 0) + 1;
  }

  function updateBlock(to: string, reason: UpdateBlock, refusedAs?: ReviewRefusal) {
    const c = hourNow();
    if (c) c.blocked = { to, reason, ...(refusedAs ? { refused_as: refusedAs } : {}) };
  }

  // The event loop's lag: how late a 500 ms timer fires.
  let lagAt = performance.now();
  const sampleLag = () => {
    const t = performance.now();
    const late = Math.max(0, t - lagAt - LAG_MS);
    lagAt = t;
    const c = hourNow();
    if (!c) return;
    c.lag.max = Math.max(c.lag.max, late);
    c.lag.buckets[bucketOf(late)]! += 1;
  };

  /** Each query of the hour's read under one statement deadline, in one read-only transaction. */
  const read = <T>(fn: (db: Db) => Promise<T>) =>
    d.store.tx(async (tx) => {
      await tx.query(`set local statement_timeout = '${STATEMENT_MS} ms'`);
      return fn(tx);
    });

  /** The longest a due timed wake has been waiting now (null: none due). */
  async function sampleWakes(at: number) {
    const r = (await read((db) => db.query("select extract(epoch from ($2::timestamptz - min(due_at)))::float8 as s from core.wakes where workspace_id = $1 and due_at <= $2", [d.ws, new Date(at)]))).rows[0];
    const c = hourNow();
    if (c && r?.s !== null && r?.s !== undefined) c.wake = Math.max(c.wake ?? 0, clamp(Number(r.s), MAX_SECONDS));
  }

  async function feeds(db: Db, from: number, to: number) {
    const scopes = (await db.query(
      // Due at the scheduler's own deadline: a paused or disconnected account owes no poll, nor does a source whose connection is down.
      `select s.source, count(*) filter (where s.state <> 'retired')::int as scopes,
              extract(epoch from ($2::timestamptz - min(greatest(s.next_at, a.paused_until)) filter (where s.state <> 'retired' and s.auth is null and s.next_at is not null and a.live and a.disconnected_at is null and greatest(s.next_at, a.paused_until) <= $2
                and not exists (select 1 from core.source_schemas x join core.connections c on c.workspace_id = x.workspace_id and c.name = x.connection where x.workspace_id = s.workspace_id and x.source = s.source and c.status <> 'connected' and c.outage_since is null))))::float8 as late
       from core.source_scopes s left join core.source_accounts a on a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account where s.workspace_id = $1 group by s.source`,
      [d.ws, new Date(to)],
    )).rows;
    const runs = (await db.query(
      `select source, failure, count(*) filter (where error is null and status is null)::int as finished, count(*) filter (where error is not null)::int as failed,
              count(*) filter (where status = 'gap')::int as gaps
       from src_meta.ingest_run where workspace_id = $1 and finished_at >= $2 and finished_at < $3 group by source, failure`,
      [d.ws, new Date(from), new Date(to)],
    )).rows;
    type F = { source: string; scopes: number; poll_age_s: null; poll_late_s: number | null; finished: number; failed: Partial<Record<z.infer<typeof IngestFailure>, number>>; gaps: number };
    const out = new Map<string, F>();
    const feed = (source: string): F => {
      const name = d.officialSource(source) ?? "custom";
      let f = out.get(name);
      if (!f) out.set(name, (f = { source: name, scopes: 0, poll_age_s: null, poll_late_s: null, finished: 0, failed: {}, gaps: 0 }));
      return f;
    };
    for (const r of scopes) {
      const f = feed(String(r.source));
      f.scopes += Number(r.scopes);
      if (r.late !== null && r.late !== undefined) f.poll_late_s = Math.max(f.poll_late_s ?? 0, clamp(Number(r.late), MAX_SECONDS));
    }
    for (const r of runs) {
      const f = feed(String(r.source));
      f.finished += Number(r.finished);
      f.gaps += Number(r.gaps);
      const failed = Number(r.failed);
      // A pass recorded before failures had a class is an `error`.
      const k = IngestFailure.safeParse(r.failure);
      if (failed) f.failed[k.success ? k.data : "error"] = (f.failed[k.success ? k.data : "error"] ?? 0) + failed;
    }
    return [...out.values()].sort((a, b) => a.source.localeCompare(b.source)).slice(0, 100);
  }

  async function sizes(db: Db) {
    // The kernel's role may not call pg_database_size itself (no CONNECT); core.database_bytes() does, for it.
    const size = (await db.query("select core.database_bytes()::float8 as b")).rows[0]?.b;
    const top = (await db.query(
      `select n.nspname as schema, c.relname as name, pg_total_relation_size(c.oid)::float8 as b from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p', 'm') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' order by 3 desc limit 3`,
    )).rows;
    return { db_bytes: size === null || size === undefined ? null : clamp(Number(size), 1e15), largest_tables: top.map((r) => ({ table: tableName(String(r.schema), String(r.name)), bytes: clamp(Number(r.b), 1e15) })) };
  }

  async function dead(db: Db, from: number) {
    const rows = (await db.query(
      `select outcome, count(*)::int as n from core.dispositions where workspace_id = $1 and resolved_at is null
         and (outcome in ('poison', 'window_expired') or (outcome in ('refused', 'invalid_item', 'too_large') and at >= $2)) group by outcome`,
      [d.ws, new Date(from)],
    )).rows;
    return Object.fromEntries(rows.map((r) => [String(r.outcome), Number(r.n)]));
  }

  /** The host sleeps and the kernel's own gaps whose end the heartbeat recorded in the hour, each whole (`slept_s`, `down_s`). */
  async function gaps(db: Db, from: number, to: number) {
    const hb = await kernelHeartbeat(db, d.ws, new Date(to));
    if (!hb) return {};
    // Nothing from before the last consent boundary: a gap that began before it counts from there.
    const cut = z.date().nullable().catch(null).parse((await db.query("select cut_at from core.telemetry where workspace_id = $1", [d.ws])).rows[0]?.cut_at);
    const own = (g: Gap) => Math.max(0, Math.min(g.ms, cut ? g.at.getTime() - cut.getTime() : g.ms));
    const sum = (gs: Gap[]) => clamp(gs.filter((g) => g.at.getTime() >= from && g.at.getTime() < to).reduce((ms, g) => ms + own(g), 0) / 1000, MAX_SECONDS);
    return { slept_s: sum(hb.suspends), down_s: sum(hb.bootGaps) };
  }

  /** The hour's liveness, as the contract's fields; the database part is left out when its read fails. */
  async function liveness(c: Counted, to: number) {
    const db = await read(async (tx) => ({ ...(await gaps(tx, c.hour, to)), dead_events: await dead(tx, c.hour), feeds: await feeds(tx, c.hour, to), ...(await sizes(tx)) })).catch((err: unknown) => {
      log("warn", "telemetry", "reading the hour's database health failed", err);
      return { dead_events: {}, feeds: [], db_bytes: null, largest_tables: [] };
    });
    return {
      uptime_s: clamp(process.uptime(), MAX_SECONDS),
      wake_wait_s: c.wake,
      steps: { count: c.steps.count, overran: c.steps.overran, max_ms: clamp(c.steps.max, MAX_MS), buckets: c.steps.buckets },
      loop_lag: { max_ms: clamp(c.lag.max, MAX_MS), buckets: c.lag.buckets },
      ...db,
      listen_ends: [...c.listens.values()].slice(0, 100),
      refreshes: [...c.refreshes.values()].slice(0, 100),
      ...(c.blocked ? { update_blocked: c.blocked } : {}),
    };
  }

  /** The hours not yet in the log, written; one that fails stays for the next tick (past `MAX_UNWRITTEN` the oldest is lost). */
  async function writeOut(): Promise<void> {
    while (unwritten.length) {
      const r = unwritten[0]!;
      // A duplicate answer means an earlier try committed and its answer was lost: the row is in the log either way.
      await d.store.tx((tx) => append(tx, d.ws, { source: "core", sourceId: r.sourceId, kind: HOUR_KIND, actor: { kind: "system" }, body: r.body }));
      unwritten.shift();
    }
  }

  /** Closes `c` into a row: `full` at the hour's end (with liveness), partial when the kernel stops. */
  async function close(c: Counted, full: boolean, to: number) {
    const body = { hour: new Date(c.hour).toISOString(), errors: [...c.errors.values()], liveness: full ? await liveness(c, to) : null, lost };
    lost = 0;
    if (!body.errors.length && !body.liveness && !body.lost) return;
    unwritten.push({ sourceId: `${HOUR_KIND}:${body.hour}:${boot}:${seq++}`, body: HourBody.parse(body) });
    while (unwritten.length > MAX_UNWRITTEN) {
      // The hour itself, and any hours its row was already carrying as lost.
      lost += 1 + (unwritten.shift()?.body.lost ?? 0);
    }
  }

  /** The minute's work: the hours that ended closed, the due wake sampled, and the rows written (consent re-checked before). */
  async function tick(): Promise<void> {
    if (ticks++ % 10 === 0 || ended.length || hourOf(now()) !== cur.hour) await refreshConsent();
    if (!hourNow()) return;
    for (const c of ended.splice(0)) await close(c, true, c.hour + HOUR_MS);
    await sampleWakes(now()).catch((err: unknown) => log("warn", "telemetry", "sampling the due wakes failed", err));
    if (!hourNow()) return;
    await writeOut();
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let lagTimer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> | undefined;
  const run = () => {
    ticking ??= tick()
      .catch((err: unknown) => log("warn", "telemetry", "recording the hour's health failed", err))
      .finally(() => {
        ticking = undefined;
      });
    return ticking;
  };

  return {
    start() {
      onErrorReport(count);
      observeSteps(step);
      observeListenEnds(listenEnd);
      onRefresh(refreshed);
      observeUpdateBlocks(updateBlock);
      lagAt = performance.now();
      lagTimer = setInterval(sampleLag, LAG_MS);
      lagTimer.unref?.();
      timer = setInterval(() => void run(), TICK_MS);
      timer.unref?.();
      // Consent is read at once, so counting starts now rather than at the first minute.
      void run();
    },
    /** Stops counting; the hour so far is written as a partial row (its errors), so a restart loses none of them. */
    async stop(): Promise<void> {
      clearInterval(timer);
      clearInterval(lagTimer);
      onErrorReport(undefined);
      observeSteps(undefined);
      observeListenEnds(undefined);
      onRefresh(undefined);
      observeUpdateBlocks(undefined);
      await ticking;
      if (!hourNow()) return;
      for (const c of ended.splice(0)) await close(c, true, c.hour + HOUR_MS);
      await close(cur, false, now());
      cur = fresh(now());
      await writeOut().catch((err: unknown) => log("warn", "telemetry", "writing the last hour's health failed", err));
    },
    /** One minute's work now (tests; the timer's entry). */
    tick: run,
    /** For tests: one report counted as the log call would. */
    count,
  };
}
