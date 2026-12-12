// Product telemetry, the kernel's half (docs/operations/telemetry.md): connection transitions and upgrade problems paged from the
// event log with one acknowledged cursor (`core.telemetry`), plus a daily usage count, sent to the team's receiver. What may be
// sent is the contract in kinds/telemetry.ts; everything here is projected from typed fields and official names, never from
// text. The updater sends its own update outcomes and owns the install id and the server's opt-out (GET /status `telemetry`);
// the kernel sends only while that says on and the owner's `telemetry` setting is not off.
import { z } from "zod";
import { read, type Logged } from "../events/index.ts";
import { type WorkspaceId, log as kernelLog } from "../kinds/index.ts";
import { type Batch, type Reason, type TelemetryEvent, type TelemetryHost, Status, backoffMs, chunk, contactEmail, eventId, send, validEvents, wireName, wireRelease } from "../kinds/telemetry.ts";
import { singleFlight } from "../proc/index.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { dayRollups } from "./telemetry-work.ts";

/** How many log rows one page reads, and how many pages one pass sends at most. */
const PAGE = 500;
const PAGES = 10;
const TICK_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** At most this many past days of usage are sent at once (an install that was off or down longer sends the last week). */
const USAGE_DAYS = 7;
const MAX_SECONDS = 86_400 * 366;

type Off = "env" | "setting" | "no_updater";
export type PrivacyState = { on: boolean; off_reason: Off | null; last: { at: string; ok: boolean } | null; preview: Batch | null };
type Host = z.infer<typeof TelemetryHost>;
type Db = Pick<Tx, "query">;
type Deps = {
  store: Store;
  ws: WorkspaceId;
  view: Pick<SettingsView, "get" | "onChange">;
  /** The updater's status: its `telemetry` (null from an updater without it, or none at all). */
  host(): Promise<Host | null>;
  /** This kernel's release. */
  release: string;
  fetch: typeof fetch;
  url?: string;
  now?(): number;
  /** Where the first pass and the jitter fall (tests pass 0). */
  random?(): number;
  /** Whether a loaded module is a recipe (its manifest declares `recipe:`), for activation counts. */
  recipe?(module: string): boolean;
};

// `usage_through` is read as its calendar text: a SQL date decoded into a JS Date lands at local midnight and moves the day.
const COLS = "install_id, position, usage_through::text as usage_through, lost, failures, gen, next_at, last_at, last_ok, host_since, cut_at";
const Row = z.object({
  install_id: z.string().nullable(),
  position: z.coerce.bigint(),
  usage_through: z.iso.date(),
  lost: z.number(),
  failures: z.number(),
  gen: z.number(),
  next_at: z.date().nullable(),
  last_at: z.date().nullable(),
  last_ok: z.boolean().nullable(),
  host_since: z.date().nullable(),
  cut_at: z.date().nullable(),
});
type Row = z.infer<typeof Row>;

const ConnBody = z.object({ connection: z.string(), module: z.string(), status: Status, from: Status.optional(), reason: z.string().nullable().optional(), scope: z.enum(["connection", "account"]).optional(), expired: z.boolean().optional() });
const ProblemBody = z.object({
  release: z.string(),
  tel: z.object({ check: z.enum(["module", "settings", "connection", "schedule", "runs"]), module: z.string(), subject: z.string().nullable(), run_end: z.enum(["failed", "harness_failed", "refused"]).nullable() }),
});
const REASONS = new Set<string>(["unauthorized", "unavailable", "timeout", "http_5xx", "http_429", "refresh_refused", "no_refresh_token", "parse_error", "owner", "app_changed", "module_refused", "unknown"]);
const isReason = (r: unknown): r is Reason => typeof r === "string" && REASONS.has(r);
/** The writer each projected kind must come from: a module may append a declared kind of its own, never as these. */
const WRITERS: Record<string, string> = { "connection.status": "connections", "upgrade.problem": "core" };
const fromWriter = (e: Logged) => WRITERS[e.kind] === e.source && e.actor.kind === "system";

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => utcDay(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);
const laterDay = (a: string, b: string) => (a > b ? a : b);
const seconds = (ms: number) => Math.min(MAX_SECONDS, Math.max(0, Math.round(ms / 1000)));
const spendBand = (usd: number) => (usd <= 0 ? "0" : usd < 1 ? "lt1" : usd < 10 ? "1-10" : usd < 50 ? "10-50" : usd < 200 ? "50-200" : "gt200");
const Exposure = z.enum(["public", "tailscale", "local", "gateway"]);
const rowsOf = async (db: Db, sql: string, params: unknown[]) => (await db.query(sql, params)).rows;

/** What a pass projects: the events, where the cursor goes once they are acknowledged, and what the pending gap reported. */
type Next = { events: TelemetryEvent[]; through: bigint; usageThrough: string; gapLost: number; invalid: number; more: boolean };

export function startTelemetry(d: Deps) {
  const now = d.now ?? Date.now;
  const random = d.random ?? Math.random;
  const load = async (db: Db = d.store.pool): Promise<Row | undefined> => {
    const r = (await rowsOf(db, `select ${COLS} from core.telemetry where workspace_id = $1`, [d.ws]))[0];
    return r ? Row.parse(r) : undefined;
  };
  const head = async (db: Db) => z.coerce.bigint().parse((await db.query("select position from events.heads where workspace_id = $1", [d.ws])).rows[0]?.position ?? 0);

  /** On, with the updater's host; or why not. An unreachable updater is no answer, never an opt-out. */
  async function gate(): Promise<{ host: Host } | { off: Off }> {
    const host = await d.host().catch(() => null);
    if (!host) return { off: "no_updater" };
    if (host.off) return { off: host.off_reason ?? "env" };
    if (d.view.get(d.ws, "telemetry") === "off") return { off: "setting" };
    return { host };
  }

  /**
   * Consent changed, or it is off: nothing logged so far is ever sent, nor today's usage (the day overlaps the off period), and
   * a send in flight never commits (`gen`). A row is made if none exists, so turning on later starts from here too.
   */
  async function boundary(installId: string | null): Promise<void> {
    await d.store.tx(async (tx) => {
      const at = await head(tx);
      await tx.query(
        `insert into core.telemetry (workspace_id, install_id, position, usage_through) values ($1, $2, $3, $4)
         on conflict (workspace_id) do update set position = excluded.position, usage_through = excluded.usage_through, install_id = coalesce(excluded.install_id, core.telemetry.install_id),
           lost = 0, failures = 0, next_at = null, gen = core.telemetry.gen + 1, cut_at = $5`,
        [d.ws, installId, at.toString(), utcDay(now()), new Date(now())],
      );
    });
  }

  /**
   * The cursor the next send reads from, computed without writing (the sender writes it; the Privacy preview only reads it):
   * - none yet: at the first log row of the last day (an existing install sends the current release's day, never the 14 days the
   *   log keeps), with yesterday's usage next;
   * - the updater's id changed (a cloned host re-rolled it): at the head, today skipped: nothing the original logged is this install's;
   * - the updater's consent boundary moved (an opt-out on the server that came and went between two passes): past what was logged
   *   before it, and its day.
   */
  async function plan(db: Db, host: Host, row: Row | undefined): Promise<{ row: Row; changed: boolean }> {
    const at = new Date(now());
    let r: Row;
    let changed = !row || row.install_id !== host.install_id;
    if (!row) {
      const first = (await rowsOf(db, "select min(position) - 1 as p from events.log where workspace_id = $1 and at >= $2", [d.ws, new Date(now() - DAY_MS)]))[0]?.p;
      const position = first === null || first === undefined ? await head(db) : z.coerce.bigint().parse(first);
      r = { install_id: host.install_id, position, usage_through: addDays(utcDay(now()), -2), lost: 0, failures: 0, gen: 0, next_at: null, last_at: null, last_ok: null, host_since: null, cut_at: null };
    } else if (row.install_id !== null && row.install_id !== host.install_id) {
      r = { ...row, install_id: host.install_id, position: await head(db), usage_through: utcDay(now()), lost: 0, failures: 0, next_at: null, cut_at: at };
    } else r = { ...row, install_id: host.install_id };
    const since = host.since ? new Date(host.since) : null;
    if (since && r.host_since?.getTime() !== since.getTime()) {
      changed = true;
      // Never backwards: only what was logged before the boundary is skipped, with the day it fell in.
      const before = (await rowsOf(db, "select max(position) as p from events.log where workspace_id = $1 and at < $2", [d.ws, since]))[0]?.p;
      const skip = before === null || before === undefined ? r.position : z.coerce.bigint().parse(before);
      r = { ...r, host_since: since, position: skip > r.position ? skip : r.position, usage_through: laterDay(r.usage_through, utcDay(since.getTime())), cut_at: r.cut_at && r.cut_at > since ? r.cut_at : since };
    }
    return { row: r, changed };
  }

  /** The cursor for this install, as `plan` says, written (a clone or a moved boundary voids a send in flight). */
  async function cursor(host: Host): Promise<Row> {
    // Planned and written under the row's lock, the lock a consent boundary takes too: a boundary is never overwritten by a plan
    // read before it.
    return d.store.tx(async (tx) => {
      const found = (await tx.query(`select ${COLS} from core.telemetry where workspace_id = $1 for update`, [d.ws])).rows[0];
      const p = await plan(tx, host, found ? Row.parse(found) : undefined);
      if (!p.changed) return p.row;
      const r = p.row;
      // A first cursor loses to a boundary written meanwhile (`do nothing` on a row that is not ours): that one is newer.
      await tx.query(
      `insert into core.telemetry (workspace_id, install_id, position, usage_through, lost, failures, next_at, host_since, cut_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (workspace_id) do update set install_id = excluded.install_id, position = excluded.position, usage_through = excluded.usage_through, lost = excluded.lost,
         failures = excluded.failures, next_at = excluded.next_at, host_since = excluded.host_since, cut_at = excluded.cut_at, gen = core.telemetry.gen + 1
       where $10::boolean`,
      [d.ws, r.install_id, r.position.toString(), r.usage_through, r.lost, r.failures, r.next_at, r.host_since, r.cut_at, found !== undefined],
      );
      const fresh = await load(tx);
      if (!fresh) throw new Error("the telemetry cursor was not written");
      return fresh;
    });
  }

  /** The release running at each instant, from the reopen record (a backlog sent after an update keeps its own). */
  async function releases(db: Db): Promise<(at: Date) => string | null> {
    const rows = (await rowsOf(db, "select release, at from core_meta.reopened order by at", [])).map((r) => ({ release: String(r.release), at: z.date().parse(r.at) }));
    return (at) => {
      let r: string | null = null;
      for (const x of rows) if (x.at <= at) r = x.release;
      return wireRelease(r);
    };
  }

  /** Module tiers and the connections the owner added (their names are the owner's words, never sent). */
  async function names(db: Db) {
    const tiers = new Map((await rowsOf(db, "select name, tier from core.modules where workspace_id = $1", [d.ws])).map((r) => [String(r.name), String(r.tier)]));
    const added = new Set((await rowsOf(db, "select name from core.added_connections where workspace_id = $1", [d.ws])).map((r) => String(r.name)));
    const official = (module: string) => tiers.get(module) === "official";
    return {
      module: (module: string) => (official(module) ? wireName(module) : "custom"),
      // Named only when its module is official and the owner did not add it; never judged by the name itself.
      connection: (module: string, name: string) => (official(module) && !added.has(name) ? wireName(name) : "custom"),
    };
  }

  /**
   * Recovery is measured from the transition that took this outage down (the first move out of connected since the last
   * recovery), never from the last successful probe; unknown when that transition is not in the log.
   */
  async function downSeconds(db: Db, e: Logged, connection: string, cut: Date | null): Promise<number | null> {
    const rows = await rowsOf(
      db,
      `select at from events.log l where workspace_id = $1 and kind = 'connection.status' and source = 'connections' and position < $2 and body->>'connection' = $3
         and body->>'from' = 'connected' and body->>'status' in ('problem', 'needs_connect')
         and position > coalesce((select max(position) from events.log where workspace_id = $1 and kind = 'connection.status' and source = 'connections' and position < $2
                                    and body->>'connection' = $3 and body ? 'from' and body->>'status' = 'connected'), 0)
       order by position limit 1`,
      [d.ws, e.position.toString(), connection],
    );
    const at = rows[0]?.at;
    // An outage that began before the last consent boundary is not this install's to measure: its start was never sent.
    return at instanceof Date && (!cut || at >= cut) ? seconds(e.at.getTime() - at.getTime()) : null;
  }

  async function project(db: Db, rows: Logged[], batchRelease: string | null, cut: Date | null): Promise<unknown[]> {
    const n = await names(db);
    const releaseAt = await releases(db);
    const out: unknown[] = [];
    for (const e of rows) {
      if (!fromWriter(e)) continue;
      const base = { id: eventId(["log", e.source, e.sourceId]), at: e.at.toISOString() };
      const own = releaseAt(e.at);
      const release = own && own !== batchRelease ? { release: own } : {};
      if (e.kind === "connection.status") {
        const b = ConnBody.safeParse(e.body);
        // Only the status writer's own transitions (and an account's lapse): never the Board's ingest, dismiss or skip marks,
        // a lines-only write, or a row logged before transitions were recorded.
        if (!b.success) continue;
        if (b.data.scope === "account") {
          // One account of the connection lapsed or came back; the connection's own row may stay connected. Never which account.
          out.push({ ...base, ...release, kind: "connection.transition", connection: n.connection(b.data.module, b.data.connection), module: n.module(b.data.module), scope: "account", from: b.data.expired ? "connected" : "needs_connect", to: b.data.expired ? "needs_connect" : "connected", reason: b.data.expired ? "unknown" : null, down_s: null });
          continue;
        }
        if (b.data.from === undefined || b.data.from === b.data.status) continue;
        const down = b.data.status === "connected" && (b.data.from === "problem" || b.data.from === "needs_connect") ? await downSeconds(db, e, b.data.connection, cut) : null;
        out.push({ ...base, ...release, kind: "connection.transition", connection: n.connection(b.data.module, b.data.connection), module: n.module(b.data.module), scope: "connection", from: b.data.from, to: b.data.status, reason: isReason(b.data.reason) ? b.data.reason : null, down_s: down });
      } else if (e.kind === "upgrade.problem") {
        const b = ProblemBody.safeParse(e.body);
        // A problem recorded before its literals were (an older release's) is not sent.
        if (!b.success) continue;
        const t = b.data.tel;
        const module = t.module === "kernel" ? "kernel" : wireName(t.module);
        const subject = t.subject === null ? null : t.subject === "local" ? "local" : wireName(t.subject);
        const problemRelease = wireRelease(b.data.release);
        out.push({ ...base, ...(problemRelease && problemRelease !== batchRelease ? { release: problemRelease } : {}), kind: "upgrade.problem", check: t.check, module: module === "custom" ? "kernel" : module, subject: subject === "custom" ? "local" : subject, run_end: t.run_end });
      }
    }
    return out;
  }

  /** One day of usage per closed UTC day after `through`, the last week at most. The inventory is read once, as it is now. */
  async function usage(db: Db, installId: string, through: string, batchRelease: string | null, cut: Date | null): Promise<{ events: unknown[]; through: string }> {
    const yesterday = addDays(utcDay(now()), -1);
    const days: string[] = [];
    for (let day = addDays(through, 1); day <= yesterday; day = addDays(day, 1)) days.push(day);
    const sent = days.slice(-USAGE_DAYS);
    if (!sent.length) return { events: [], through };
    const n = await names(db);
    const releaseAt = await releases(db);
    const count = async (sql: string, params: unknown[]) => z.coerce.number().parse((await rowsOf(db, sql, params))[0]?.n ?? 0);
    const mods = await rowsOf(db, "select name, tier from core.modules where workspace_id = $1 and enabled", [d.ws]);
    const conns = await rowsOf(db, "select name, module from core.connections where workspace_id = $1 and status = 'connected'", [d.ws]);
    const named = conns.map((c) => n.connection(String(c.module), String(c.name)));
    const inventory = {
      agents_enabled: await count("select count(*) as n from core.agents where workspace_id = $1 and enabled and not internal", [d.ws]),
      official_modules: [...new Set(mods.filter((m) => m.tier === "official").map((m) => wireName(String(m.name))).filter((x) => x !== "custom"))].sort(),
      local_modules: mods.filter((m) => m.tier === "local").length,
      third_party_modules: mods.filter((m) => m.tier === "third-party").length,
      connections_connected: [...new Set(named.filter((x) => x !== "custom"))].sort(),
      custom_connected: named.filter((x) => x === "custom").length,
      apps_enabled: await count("select count(*) as n from core.apps where workspace_id = $1 and enabled", [d.ws]),
    };
    const events: unknown[] = [];
    for (const day of sent) {
      // Days are UTC, spend included: one day reads the same on every install whatever the owner's timezone.
      const from = new Date(`${day}T00:00:00Z`);
      const to = new Date(from.getTime() + DAY_MS);
      const runs = (await rowsOf(db, "select count(*) as n, count(*) filter (where state = 'failed') as failed from core.attempts where workspace_id = $1 and started_at >= $2 and started_at < $3", [d.ws, from, to]))[0];
      const tasks = (await rowsOf(db, "select count(*) as n, count(*) filter (where created_by->>'kind' = 'user') as owner, count(*) filter (where created_by->>'kind' = 'agent') as agent from core.tasks where workspace_id = $1 and created_at >= $2 and created_at < $3", [d.ws, from, to]))[0];
      const usd = z.coerce.number().parse(
        (await rowsOf(
          db,
          `select coalesce((select sum(case when status = 'estimated' then 0 else coalesce(cost_usd, 0) end) from core.spend where workspace_id = $1 and status <> 'reserved' and at >= $2 and at < $3), 0)
                + coalesce((select sum(usd) from core.spend_days where workspace_id = $1 and day = $4::date), 0) as n`,
          [d.ws, from, to, day],
        ))[0]?.n ?? 0,
      );
      // The release that ran at the day's end, so a backlog sent after an update is not counted against the new one.
      const own = releaseAt(new Date(to.getTime() - 1));
      const rel = own && own !== batchRelease ? { release: own } : {};
      const roll = await dayRollups(db, { ws: d.ws, now: now(), cut, recipe: d.recipe ?? (() => false) }, day, day === sent.at(-1));
      const head = (kind: string) => ({ id: eventId([kind, installId, day]), at: to.toISOString(), ...rel, kind, day });
      events.push({ ...head("owner.daily"), ...roll.owner }, { ...head("work.daily"), ...roll.work });
      if (roll.apps) events.push({ ...head("apps.daily"), ...roll.apps });
      events.push({
        id: eventId(["usage.daily", installId, day]),
        at: to.toISOString(),
        ...(own && own !== batchRelease ? { release: own } : {}),
        kind: "usage.daily",
        day,
        ...inventory,
        runs: z.coerce.number().parse(runs?.n ?? 0),
        runs_failed: z.coerce.number().parse(runs?.failed ?? 0),
        tasks_created: z.coerce.number().parse(tasks?.n ?? 0),
        tasks_by_owner: z.coerce.number().parse(tasks?.owner ?? 0),
        tasks_by_agent: z.coerce.number().parse(tasks?.agent ?? 0),
        spend_band: spendBand(usd),
        modules_on: roll.modulesOn,
      });
    }
    return { events, through: yesterday };
  }

  /** The next page as it would be sent; reads only, on one connection. `withUsage`: the first page of a pass carries the daily counts. */
  async function next(row: Row, host: Host, withUsage: boolean): Promise<Next> {
    const batchRelease = wireRelease(d.release);
    return d.store.tx(async (tx) => {
      const top = await head(tx);
      const page = await read(tx, d.ws, row.position, { kinds: ["connection.status", "upgrade.problem"], limit: PAGE, through: top });
      const more = page.rows.length === PAGE;
      const through = more ? (page.rows.at(-1)?.position ?? top) : top;
      const projected = await project(tx, page.rows, batchRelease, row.cut_at);
      const days = withUsage ? await usage(tx, host.install_id, row.usage_through, batchRelease, row.cut_at) : { events: [], through: row.usage_through };
      // What is known lost (a rejected batch, an invalid projection) and a log pruned past the cursor: one gap event, whose id
      // holds while the cursor does, so a retried batch carries the same one.
      const gap = row.lost > 0 || page.gap ? [{ id: eventId(["gap", host.install_id, row.position.toString(), page.prunedThrough.toString()]), at: new Date(now()).toISOString(), kind: "telemetry.gap", lost: row.lost, pruned: page.gap }] : [];
      const { events, invalid } = validEvents([...gap, ...projected, ...days.events]);
      return { events, through, usageThrough: days.through, gapLost: gap.length ? row.lost : 0, invalid, more };
    });
  }

  function envelope(host: Host): Omit<Batch, "events" | "sent_at"> {
    const exposure = Exposure.safeParse(d.view.get(d.ws, "exposure"));
    const email = contactEmail(d.view.get(d.ws, "owner_email"));
    return {
      v: 1,
      install_id: host.install_id,
      producer: "kernel",
      release: wireRelease(d.release),
      // The live exposure setting is newer than the updater's last read of it.
      env: { ...host.env, exposure: exposure.success ? exposure.data : host.env.exposure },
      ...(email ? { contact_email: email } : {}),
    };
  }

  /** Commits a page acknowledged (or dropped) only if consent did not move while it was in flight. */
  async function commit(gen: number, set: { position: bigint; usageThrough: string; lost: number; sent: boolean; ok: boolean; nextAt: Date | null }): Promise<boolean> {
    const r = await d.store.pool.query(
      `update core.telemetry set position = $3, usage_through = $4, lost = $5, failures = 0, next_at = $6,
         last_at = case when $7 then $8::timestamptz else last_at end, last_ok = case when $7 then $9 else last_ok end where workspace_id = $1 and gen = $2`,
      [d.ws, gen, set.position.toString(), set.usageThrough, set.lost, set.nextAt, set.sent, new Date(now()), set.ok],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Still the consent this page was read under: the same install, on, and no boundary written since (judged before every request). */
  async function still(row: Row, installId: string): Promise<boolean> {
    const g = await gate();
    if ("off" in g || g.host.install_id !== installId) return false;
    const cur = await load();
    return cur?.gen === row.gen && (g.host.since === null || cur.host_since?.getTime() === new Date(g.host.since).getTime());
  }

  async function pass(): Promise<void> {
    const g = await gate();
    if ("off" in g) {
      // Off: nothing waits (the log moves on without it); an install with no updater has nothing to move.
      if (g.off !== "no_updater") await boundary(null);
      return;
    }
    let row = await cursor(g.host);
    if (row.next_at && now() < row.next_at.getTime()) return;
    for (let i = 0; i < PAGES; i++) {
      const n = await next(row, g.host, i === 0);
      const ok = (nextAt: Date | null, lost: number, sent: boolean, fine: boolean) => commit(row.gen, { position: n.through, usageThrough: n.usageThrough, lost, sent, ok: fine, nextAt });
      if (!n.events.length) {
        if (!(await ok(null, row.lost + n.invalid, false, true)) || !n.more) return;
        row = (await load()) ?? row;
        continue;
      }
      const head = envelope(g.host);
      let dropped = 0;
      let gapDone = n.gapLost === 0;
      let rejected = false;
      for (const [k, batch] of chunk(n.events, head, new Date(now())).entries()) {
        // The owner turned it off (or the server did) while an earlier request was out: nothing more of this page goes.
        if (!(await still(row, g.host.install_id))) return;
        const r = await send(batch, { fetch: d.fetch, ...(d.url ? { url: d.url } : {}) });
        const hasGap = k === 0 && batch.events[0]?.kind === "telemetry.gap";
        if (r.ok) {
          if (hasGap) gapDone = true;
          continue;
        }
        if (r.retry) {
          // Nothing moves: the next try resends every chunk of this page, and the acknowledged ones dedupe by id.
          const failures = row.failures + 1;
          await d.store.pool.query("update core.telemetry set failures = $3, next_at = $4, last_at = $5, last_ok = false where workspace_id = $1 and gen = $2", [d.ws, row.gen, failures, new Date(now() + backoffMs(failures)), new Date(now())]);
          return;
        }
        // Refused for good (the receiver will never take it): its events are lost and said so in the next gap. A gap refused on
        // its own is dropped, so a refused gap never makes another.
        rejected = true;
        const real = batch.events.filter((e) => e.kind !== "telemetry.gap").length;
        dropped += real;
        if (hasGap && real === 0) gapDone = true;
      }
      const lost = row.lost - (gapDone ? n.gapLost : 0) + n.invalid + dropped;
      const nextAt = n.more ? null : new Date(now() + HOUR_MS + Math.floor(random() * 10 * 60_000));
      if (!(await ok(nextAt, lost, true, !rejected)) || !n.more) return;
      row = (await load()) ?? row;
    }
  }

  const passing = singleFlight(pass);
  const run = () => passing.run().catch((err: unknown) => kernelLog("error", "telemetry", "the telemetry pass failed", err));
  let first: ReturnType<typeof setTimeout> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  const off = d.view.onChange((w, keys) => {
    if (w !== d.ws || !keys.includes("telemetry")) return;
    // The boundary is written now, not at the next pass: an off and on again between two passes still skips the off period.
    void d.host().catch(() => null).then((h) => boundary(h?.install_id ?? null)).catch((err: unknown) => kernelLog("error", "telemetry", "recording the consent change failed", err));
  });
  return {
    /** The passes: the first 5 to 15 minutes after open, then every ten minutes (each sends only when due). */
    start() {
      first = setTimeout(() => {
        void run();
        tick = setInterval(() => void run(), TICK_MS);
      }, 5 * 60_000 + Math.floor(random() * 10 * 60_000));
    },
    stop() {
      clearTimeout(first);
      clearInterval(tick);
      off();
    },
    /** One pass now (the tests' and the timers' entry). */
    run: () => passing.run(),
    /** Settings › Privacy: on or why not, the last send, and the kernel's next batch exactly as it would go (no cursor moves). */
    async privacy(): Promise<PrivacyState> {
      const g = await gate();
      const row = await load();
      const last = row?.last_at ? { at: row.last_at.toISOString(), ok: row.last_ok === true } : null;
      if ("off" in g) return { on: false, off_reason: g.off, last, preview: null };
      // The same cursor the next pass will send from (before the first pass, after a clone or a server opt-out), never written.
      const n = await next((await plan(d.store.pool, g.host, row)).row, g.host, true);
      const preview = n.events.length ? (chunk(n.events, envelope(g.host), new Date(now()))[0] ?? null) : null;
      return { on: true, off_reason: null, last, preview };
    },
  };
}
