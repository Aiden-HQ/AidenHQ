// Product telemetry, the kernel's half (docs/operations/telemetry.md): connection transitions and upgrade problems paged from the
// event log with one acknowledged cursor (`core.telemetry`), plus a daily usage count, sent to the team's receiver. What may be
// sent is the contract in kinds/telemetry.ts; everything here is projected from typed fields and official names, never from
// text. The updater sends its own update outcomes and owns the install id and the server's opt-out (GET /status `telemetry`);
// the kernel sends only while that says on and the owner's latest saved word (`telemetryConsent`) is not off.
import { z } from "zod";
import { read, type Logged } from "../events/index.ts";
import { type WorkspaceId, log as kernelLog } from "../kinds/index.ts";
import { type Batch, HealedBy, Reason, type TelemetryEvent, type TelemetryHost, Status, backoffMs, chunk, contactEmail, eventId, send, validEvents, wireName, wireRelease } from "../kinds/telemetry.ts";
import { singleFlight } from "../proc/index.ts";
import { hourAfter, hourly, recordMilestones } from "./telemetry-runs.ts";
import { telemetryConsent, type SettingsView } from "../settings/index.ts";
import { BOARD_HEALTH, BoardHealthBody } from "./telemetry-board.ts";
import type { Store, Tx } from "../store/index.ts";
import { HOUR_KIND, hourEvents } from "./telemetry-health.ts";
import { dayRollups } from "./telemetry-work.ts";

/** How many log rows one page reads, and how many pages one pass sends at most. */
const PAGE = 500;
const PAGES = 10;
/** One pass's wall-clock budget, and each read's deadline: a small or busy host never spends more on telemetry. */
const PASS_MS = 60_000;
const QUERY_MS = 10_000;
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
  /** The owner's email and exposure (what the envelope carries); consent is read from the revisions, never this view. */
  view: Pick<SettingsView, "get">;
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
  /** Whether a loaded module's manifest (`module` null: the core) lists `tool` on connection `name`, for naming failed tools. */
  shippedTool?(module: string | null, name: string, tool: string): boolean;
};

// `usage_through` is read as its calendar text: a SQL date decoded into a JS Date lands at local midnight and moves the day.
const COLS = "install_id, position, usage_through::text as usage_through, hours_through, lost, failures, gen, next_at, last_at, last_ok, host_since, cut_at, consent_cut, gap_at, usage_pending";
const Row = z.object({
  install_id: z.string().nullable(),
  position: z.coerce.bigint(),
  usage_through: z.iso.date(),
  hours_through: z.date().nullable(),
  lost: z.number(),
  failures: z.number(),
  gen: z.number(),
  next_at: z.date().nullable(),
  last_at: z.date().nullable(),
  last_ok: z.boolean().nullable(),
  host_since: z.date().nullable(),
  cut_at: z.date().nullable(),
  consent_cut: z.string().nullable(),
  gap_at: z.date().nullable(),
  // `hours`: where the hourly kinds' cursor goes once these are acknowledged (telemetry-runs.ts).
  usage_pending: z.object({ through: z.iso.date(), hours: z.iso.datetime().nullable().optional(), events: z.array(z.unknown()) }).nullable(),
});
type Row = z.infer<typeof Row>;

const ConnBody = z.object({ connection: z.string(), module: z.string(), status: Status, from: Status.optional(), reason: z.string().nullable().optional(), scope: z.enum(["connection", "account", "app"]).optional(), expired: z.boolean().optional(), was: Status.optional(), by: z.literal("person").optional(), signin: z.enum(["first", "again"]).optional(), cause: z.string().optional(), open: z.boolean().optional(), how: HealedBy.optional(), worked: z.boolean().optional(), account: z.string().optional(), need: z.object({ key: z.string(), reason: z.string(), open: z.boolean() }).optional() });
type ConnBody = z.infer<typeof ConnBody>;
/** What a logged row moved (the connection, one account, an agent's own app or one need): from what to what, and why. */
type Status = z.infer<typeof Status>;
type Move = { scope: "connection" | "account" | "app" | "need"; from: Status; to: Status; reason: Reason | null };
function moveOf(b: ConnBody): Move | null {
  const why = isReason(b.reason) ? b.reason : null;
  // One part asked for the owner while the connection stays as it is: said as a connection that needs connecting.
  const asks = (scope: Move["scope"], open: boolean, reason: Reason | null): Move => ({ scope, from: open ? "connected" : "needs_connect", to: open ? "needs_connect" : "connected", reason: open ? (reason ?? "unknown") : null });
  if (b.scope === "account") return { ...asks("account", b.expired === true, why), ...(b.was ? { from: b.was } : {}) };
  if (b.scope === "app") return b.open === undefined ? null : asks("app", b.open, why);
  if (b.need) return asks("need", b.need.open, isReason(b.need.reason) ? b.need.reason : null);
  // Never the Board's ingest, dismiss or skip marks, a lines-only write, or a row logged before transitions were recorded.
  if (b.from === undefined || (b.from === b.status && !b.signin)) return null;
  return { scope: "connection", from: b.from, to: b.status, reason: why };
}
/** Which account or need a row moved, to match an end with its start: read here only, never sent. */
const partOf = (b: ConnBody) => b.need?.key ?? b.account ?? null;
const ProblemBody = z.object({
  release: z.string(),
  tel: z.object({ check: z.enum(["module", "settings", "connection", "schedule", "runs"]), module: z.string(), subject: z.string().nullable(), run_end: z.enum(["failed", "harness_failed", "refused"]).nullable() }),
});
const isReason = (r: unknown): r is Reason => Reason.safeParse(r).success;
/** The reasons only a person's sign-in ends: among an outage's, the one that explains it best. */
const SIGN_IN = new Set<Reason>(["unauthorized", "refresh_refused", "no_refresh_token", "module_refused", "app_changed", "release_changed", "scopes_added", "app_outdated"]);
/** The writer each projected kind must come from: a module may append a declared kind of its own, never as these. */
const WRITERS: Record<string, string> = { "connection.status": "connections", "upgrade.problem": "core", [BOARD_HEALTH]: "core", [HOUR_KIND]: "core" };
const fromWriter = (e: Logged) => WRITERS[e.kind] === e.source && e.actor.kind === "system";

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => utcDay(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);
const laterDay = (a: string, b: string) => (a > b ? a : b);
const seconds = (ms: number) => Math.min(MAX_SECONDS, Math.max(0, Math.round(ms / 1000)));
const Exposure = z.enum(["public", "tailscale", "local", "gateway"]);
const rowsOf = async (db: Db, sql: string, params: unknown[]) => (await db.query(sql, params)).rows;

/** Module tiers and the connections the owner added (their names are the owner's words, never sent). */
export async function officialNames(db: Db, ws: WorkspaceId) {
  const tiers = new Map((await rowsOf(db, "select name, tier from core.modules where workspace_id = $1", [ws])).map((r) => [String(r.name), String(r.tier)]));
  const added = new Set((await rowsOf(db, "select name from core.added_connections where workspace_id = $1", [ws])).map((r) => String(r.name)));
  const official = (module: string) => tiers.get(module) === "official";
  return {
    module: (module: string) => (official(module) ? wireName(module) : "custom"),
    // Named only when its module is official and the owner did not add it; never judged by the name itself.
    connection: (module: string, name: string) => (official(module) && !added.has(name) ? wireName(name) : "custom"),
  };
}

/** What a pass projects: the events, where the cursor goes once they are acknowledged, and what the pending gap reported. */
type Pending = NonNullable<Row["usage_pending"]>;
type Next = { events: TelemetryEvent[]; through: bigint; usageThrough: string; hoursThrough: Date | null; usage: Pending | null; gapLost: number; gapAt: Date | null; invalid: number; more: boolean };

export function startTelemetry(d: Deps) {
  const now = d.now ?? Date.now;
  const random = d.random ?? Math.random;
  const load = async (db: Db = d.store.pool): Promise<Row | undefined> => {
    const r = (await rowsOf(db, `select ${COLS} from core.telemetry where workspace_id = $1`, [d.ws]))[0];
    return r ? Row.parse(r) : undefined;
  };
  const head = async (db: Db) => z.coerce.bigint().parse((await db.query("select position from events.heads where workspace_id = $1", [d.ws])).rows[0]?.position ?? 0);

  /** On, with the updater's host and the owner's consent; or why not. An unreachable updater is no answer, never an opt-out. */
  async function gate(): Promise<{ host: Host; cut: string | null } | { off: Off; cut: string | null }> {
    const consent = await telemetryConsent(d.store.pool, d.ws);
    const host = await d.host().catch(() => null);
    if (!host) return { off: "no_updater", cut: consent.cut };
    if (host.off) return { off: host.off_reason ?? "env", cut: consent.cut };
    if (!consent.on) return { off: "setting", cut: consent.cut };
    return { host, cut: consent.cut };
  }

  /**
   * Consent changed, or it is off: nothing logged so far is ever sent, nor today's usage (the day overlaps the off period), and
   * a send in flight never commits (`gen`). A row is made if none exists, so turning on later starts from here too.
   */
  async function boundary(installId: string | null, cut: string | null): Promise<void> {
    await d.store.tx(async (tx) => {
      const at = await head(tx);
      await tx.query(
        `insert into core.telemetry (workspace_id, install_id, position, usage_through, cut_at, consent_cut, hours_through) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (workspace_id) do update set position = excluded.position, usage_through = excluded.usage_through, hours_through = excluded.hours_through, install_id = coalesce(excluded.install_id, core.telemetry.install_id),
           lost = 0, failures = 0, next_at = null, gen = core.telemetry.gen + 1, cut_at = excluded.cut_at, consent_cut = excluded.consent_cut, gap_at = null, usage_pending = null`,
        [d.ws, installId, at.toString(), utcDay(now()), new Date(now()), cut, hourAfter(new Date(now()))],
      );
    });
  }

  /**
   * The cursor the next send reads from, computed without writing (the sender writes it; the Privacy preview only reads it):
   * - none yet: at the first log row of the last day (an existing install sends the current release's day, never the 14 days the
   *   log keeps), with yesterday's usage next;
   * - the updater's id changed (a cloned host re-rolled it): at the head, today skipped, nothing pending kept;
   * - the updater's consent boundary moved (an opt-out on the server that came and went between two passes): past what was logged
   *   before it, and its day.
   */
  async function plan(db: Db, host: Host, row: Row | undefined, consentCut: string | null): Promise<{ row: Row; changed: boolean }> {
    const at = new Date(now());
    let r: Row;
    let changed = !row || row.install_id !== host.install_id;
    if (!row) {
      const first = (await rowsOf(db, "select min(position) - 1 as p from events.log where workspace_id = $1 and at >= $2", [d.ws, new Date(now() - DAY_MS)]))[0]?.p;
      const position = first === null || first === undefined ? await head(db) : z.coerce.bigint().parse(first);
      r = { install_id: host.install_id, position, usage_through: addDays(utcDay(now()), -2), hours_through: null, lost: 0, failures: 0, gen: 0, next_at: null, last_at: null, last_ok: null, host_since: null, cut_at: null, consent_cut: null, gap_at: null, usage_pending: null };
      // The owner's last saved word on telemetry is a boundary too: nothing logged before it, nor its day, is this cursor's.
      const cut = consentCut ? new Date(consentCut) : null;
      if (cut && !Number.isNaN(cut.getTime())) {
        const before = (await rowsOf(db, "select max(position) as p from events.log where workspace_id = $1 and at < $2", [d.ws, cut]))[0]?.p;
        const skip = before === null || before === undefined ? position : z.coerce.bigint().parse(before);
        r = { ...r, position: skip > position ? skip : position, usage_through: laterDay(r.usage_through, utcDay(cut.getTime())), cut_at: cut };
      }
    } else if (row.install_id !== null && row.install_id !== host.install_id) {
      r = { ...row, install_id: host.install_id, position: await head(db), usage_through: utcDay(now()), hours_through: hourAfter(at), lost: 0, failures: 0, next_at: null, cut_at: at, gap_at: null, usage_pending: null };
    } else r = { ...row, install_id: host.install_id };
    const since = host.since ? new Date(host.since) : null;
    if (since && r.host_since?.getTime() !== since.getTime()) {
      changed = true;
      // Never backwards: only what was logged before the boundary is skipped, with the day it fell in.
      const before = (await rowsOf(db, "select max(position) as p from events.log where workspace_id = $1 and at < $2", [d.ws, since]))[0]?.p;
      const skip = before === null || before === undefined ? r.position : z.coerce.bigint().parse(before);
      const hours = hourAfter(since);
      r = { ...r, host_since: since, position: skip > r.position ? skip : r.position, usage_through: laterDay(r.usage_through, utcDay(since.getTime())), hours_through: r.hours_through && r.hours_through > hours ? r.hours_through : hours, cut_at: r.cut_at && r.cut_at > since ? r.cut_at : since, usage_pending: null };
    }
    return { row: r, changed };
  }

  /** The cursor for this install, as `plan` says, written under the row lock a consent boundary takes too. */
  async function cursor(host: Host, cut: string | null): Promise<Row> {
    return d.store.tx(async (tx) => {
      const found = (await tx.query(`select ${COLS} from core.telemetry where workspace_id = $1 for update`, [d.ws])).rows[0];
      const p = await plan(tx, host, found ? Row.parse(found) : undefined, cut);
      if (!p.changed) return p.row;
      const r = p.row;
      // A first cursor loses to a boundary written meanwhile (`do nothing` on a row that is not ours): that one is newer.
      await tx.query(
        `insert into core.telemetry (workspace_id, install_id, position, usage_through, lost, failures, next_at, host_since, cut_at, gap_at, usage_pending, consent_cut, hours_through) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $13, $14)
         on conflict (workspace_id) do update set install_id = excluded.install_id, position = excluded.position, usage_through = excluded.usage_through, lost = excluded.lost,
           failures = excluded.failures, next_at = excluded.next_at, host_since = excluded.host_since, cut_at = excluded.cut_at, gap_at = excluded.gap_at, usage_pending = excluded.usage_pending,
           hours_through = excluded.hours_through, gen = core.telemetry.gen + 1
         where $12::boolean`,
        [d.ws, r.install_id, r.position.toString(), r.usage_through, r.lost, r.failures, r.next_at, r.host_since, r.cut_at, r.gap_at, r.usage_pending && JSON.stringify(r.usage_pending), found !== undefined, cut, r.hours_through],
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

  /**
   * Each recovery's outage: its downtime, from the transition that took it down (its first move out of connected since the last
   * recovery), never from the last successful probe, and its cause (the reason only a sign-in ends, when one came, else the last
   * given; the owner's own disconnect only when nothing else was wrong). Neither is known when that transition is not in the log or
   * came before the last consent boundary (its start was never this install's to send). One read for the whole page.
   */
  async function outages(db: Db, recoveries: Logged[], cut: Date | null): Promise<Map<bigint, { down: number | null; cause: Reason | null; worked: boolean }>> {
    const out = new Map<bigint, { down: number | null; cause: Reason | null; worked: boolean }>();
    if (!recoveries.length) return out;
    const conns = [...new Set(recoveries.map((e) => ConnBody.parse(e.body).connection))];
    const last = recoveries.reduce((m, e) => (e.position > m ? e.position : m), 0n);
    const rows = (await rowsOf(
      db,
      `select position, at, body from events.log
        where workspace_id = $1 and kind = 'connection.status' and source = 'connections' and body->>'connection' = any($2) and position < $3 order by position`,
      [d.ws, conns, last.toString()],
    )).flatMap((r) => {
      const b = ConnBody.safeParse(r.body);
      const move = b.success ? moveOf(b.data) : null;
      return b.success && move ? [{ position: z.coerce.bigint().parse(r.position), at: z.date().parse(r.at), connection: b.data.connection, part: partOf(b.data), move, worked: b.data.worked }] : [];
    });
    for (const e of recoveries) {
      const b = ConnBody.parse(e.body);
      const scope = moveOf(b)?.scope;
      const part = partOf(b);
      // A row from before parts were logged does not say which account moved.
      if ((scope === "account" || scope === "need") && part === null) continue;
      let start: Date | null = null;
      let cause: Reason | null = null;
      let worked = true;
      for (const r of rows) {
        if (r.connection !== b.connection || r.move.scope !== scope || r.part !== part || r.position >= e.position) continue;
        if (r.move.to === "connected") [start, cause] = [null, null];
        else {
          if (r.move.from === "connected") [start, worked] = [start ?? r.at, r.worked !== false];
          const why = r.move.reason;
          if (start && why && !(cause && SIGN_IN.has(cause)) && !(cause && why === "owner")) cause = why;
        }
      }
      const known = start && (!cut || start >= cut) ? start : null;
      out.set(e.position, { down: known ? seconds(e.at.getTime() - known.getTime()) : null, cause: known ? cause : null, worked });
    }
    return out;
  }

  /** The page's rows as contract events, and the health hours known lost (telemetry-health.ts could not write them). */
  async function project(db: Db, rows: Logged[], batchRelease: string | null, cut: Date | null): Promise<{ out: unknown[]; lost: number }> {
    const n = await officialNames(db, d.ws);
    const releaseAt = await releases(db);
    const own = rows.filter(fromWriter);
    const recovered = own.filter((e) => {
      const b = ConnBody.safeParse(e.body);
      return e.kind === "connection.status" && b.success && moveOf(b.data)?.to === "connected";
    });
    const ended = await outages(db, recovered, cut);
    const out: unknown[] = [];
    let lost = 0;
    for (const e of own) {
      const base = { id: eventId(["log", e.source, e.sourceId]), at: e.at.toISOString() };
      const at = releaseAt(e.at);
      const release = at && at !== batchRelease ? { release: at } : {};
      if (e.kind === "connection.status") {
        const b = ConnBody.safeParse(e.body);
        const move = b.success ? moveOf(b.data) : null;
        if (!b.success || !move) continue;
        const was = ended.get(e.position);
        // Who ended it is the action's own word: a need's end names nobody, and nor does a row from before it was logged.
        const by = b.data.by ?? (b.data.how && "itself");
        // A connection the owner disconnected to sign in again held one before: the log remembers what its row forgot.
        const signin = b.data.signin && (was?.cause && was.worked ? "again" : b.data.signin);
        const back = move.to === "connected" ? { ...(by ? { by } : {}), ...(signin ? { signin } : {}), ...(by === "itself" && b.data.how ? { how: b.data.how } : {}), cause: was?.cause ?? (isReason(b.data.cause) ? b.data.cause : null) }
          : b.data.worked === undefined ? {} : { worked: b.data.worked };
        out.push({ ...base, ...release, kind: "connection.transition", connection: n.connection(b.data.module, b.data.connection), module: n.module(b.data.module), ...move, down_s: was?.down ?? null, ...back });
      } else if (e.kind === BOARD_HEALTH) {
        // Already counted from the catalogue when logged (telemetry-board.ts); its hour is the event's time.
        const b = BoardHealthBody.safeParse(e.body);
        // Counts begun before the last consent boundary (taken while telemetry was off) are never sent.
        if (!b.success || (cut && Date.parse(b.data.from) < cut.getTime())) continue;
        out.push({ ...base, ...release, at: b.data.hour, kind: "board.health", actions: b.data.actions, live: b.data.live });
      } else if (e.kind === "upgrade.problem") {
        const b = ProblemBody.safeParse(e.body);
        // A problem recorded before its literals were (an older release's) is not sent.
        if (!b.success) continue;
        const t = b.data.tel;
        const module = t.module === "kernel" ? "kernel" : wireName(t.module);
        const subject = t.subject === null ? null : t.subject === "local" ? "local" : wireName(t.subject);
        const problemRelease = wireRelease(b.data.release);
        out.push({ ...base, ...(problemRelease && problemRelease !== batchRelease ? { release: problemRelease } : {}), kind: "upgrade.problem", check: t.check, module: module === "custom" ? "kernel" : module, subject: subject === "custom" ? "local" : subject, run_end: t.run_end });
      } else if (e.kind === HOUR_KIND) {
        // One hour of error fingerprints and the kernel's liveness (telemetry-health.ts), under the release that ran as it ended.
        const h = hourEvents({ sourceId: e.sourceId, body: e.body }, eventId, cut);
        for (const x of h.events) out.push({ ...x, ...release });
        lost += h.lost;
      }
    }
    return { out, lost };
  }

  /** One day of usage per closed UTC day after `through`, the last week at most: counts only, the inventory read once. */
  async function usage(db: Db, installId: string, u: { through: string; cut: Date | null }, batchRelease: string | null): Promise<{ events: unknown[]; through: string }> {
    const through = u.through;
    const yesterday = addDays(utcDay(now()), -1);
    const days: string[] = [];
    for (let day = addDays(through, 1); day <= yesterday; day = addDays(day, 1)) days.push(day);
    const sent = days.slice(-USAGE_DAYS);
    if (!sent.length) return { events: [], through };
    const first = sent[0] ?? yesterday;
    const n = await officialNames(db, d.ws);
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
    // Days are UTC: one day reads the same on every install whatever the owner's timezone. Counted per day by the
    // database, one statement each, over the window only.
    const range = [d.ws, new Date(`${first}T00:00:00Z`), new Date(`${addDays(yesterday, 1)}T00:00:00Z`)];
    const byDay = async (sql: string) => new Map((await rowsOf(db, sql, range)).map((r) => [String(r.day), r]));
    const runs = await byDay("select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*) as n, count(*) filter (where state = 'failed') as failed from core.attempts where workspace_id = $1 and started_at >= $2 and started_at < $3 group by 1");
    const tasks = await byDay("select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*) as n, count(*) filter (where created_by->>'kind' = 'user') as owner, count(*) filter (where created_by->>'kind' = 'agent') as agent from core.tasks where workspace_id = $1 and created_at >= $2 and created_at < $3 group by 1");
    const num = (v: unknown) => z.coerce.number().parse(v ?? 0);
    const events: unknown[] = [];
    for (const day of sent) {
      const to = new Date(`${addDays(day, 1)}T00:00:00Z`);
      // The release that ran at the day's end, so a backlog sent after an update is not counted against the new one.
      const own = releaseAt(new Date(to.getTime() - 1));
      const r = runs.get(day);
      const t = tasks.get(day);
      // Owner interactions, work quality and apps for the day (lifecycle/telemetry-work.ts); the newest day carries the snapshot.
      // Under a savepoint: a rollup that fails (its deadline, a bad row) loses only its own events, never the day's usage or the pass.
      await db.query("savepoint rollups");
      const roll = await dayRollups(db, { ws: d.ws, now: now(), cut: u.cut, recipe: d.recipe ?? (() => false) }, day, day === sent.at(-1)).then(
        async (r) => (await db.query("release savepoint rollups"), r),
        async (err: unknown) => {
          await db.query("rollback to savepoint rollups");
          kernelLog("error", "telemetry", `the rollups of ${day} failed; that day's are not sent`, err);
          return null;
        },
      );
      const head = (kind: string) => ({ id: eventId([kind, installId, day]), at: to.toISOString(), ...(own && own !== batchRelease ? { release: own } : {}), kind, day });
      if (roll) events.push({ ...head("owner.daily"), ...roll.owner }, { ...head("work.daily"), ...roll.work }, ...(roll.apps ? [{ ...head("apps.daily"), ...roll.apps }] : []));
      events.push({
        id: eventId(["usage.daily", installId, day]),
        at: to.toISOString(),
        ...(own && own !== batchRelease ? { release: own } : {}),
        kind: "usage.daily",
        day,
        ...inventory,
        runs: num(r?.n),
        runs_failed: num(r?.failed),
        tasks_created: num(t?.n),
        tasks_by_owner: num(t?.owner),
        tasks_by_agent: num(t?.agent),
        ...(roll ? { modules_on: roll.modulesOn } : {}),
      });
    }
    return { events, through: yesterday };
  }

  /**
   * The next page as it would be sent; reads only, on one connection, each read with a deadline. `withUsage`: the first page of a
   * pass carries the daily counts, the ones first built for it if a send of them is still pending (a retry resends the same).
   */
  /** The daily counts and the hourly kinds (runs, model and tool calls, setup milestones: telemetry-runs.ts), built once per send. */
  async function counts(tx: Db, row: Row, host: Host, batchRelease: string | null): Promise<Pending> {
    const days = await usage(tx, host.install_id, { through: row.usage_through, cut: row.cut_at }, batchRelease);
    const releaseAt = await releases(tx);
    const stamp = (at: Date) => {
      const own = releaseAt(at);
      return own && own !== batchRelease ? { release: own } : {};
    };
    const hours = await hourly(tx, { ws: d.ws, installId: host.install_id, through: row.hours_through, cut: row.cut_at, now: now(), names: { ...(await officialNames(tx, d.ws)), shipped: d.shippedTool ?? (() => false) }, stamp });
    return { through: days.through, hours: hours.through?.toISOString() ?? null, events: [...days.events, ...hours.events] };
  }

  async function next(row: Row, host: Host, withUsage: boolean): Promise<Next> {
    const batchRelease = wireRelease(d.release);
    return d.store.tx(async (tx) => {
      await tx.query(`set local statement_timeout = ${QUERY_MS}`);
      const top = await head(tx);
      const page = await read(tx, d.ws, row.position, { kinds: ["connection.status", "upgrade.problem", BOARD_HEALTH, HOUR_KIND], limit: PAGE, through: top });
      const more = page.rows.length === PAGE;
      const through = more ? (page.rows.at(-1)?.position ?? top) : top;
      const { out: projected, lost: hoursLost } = await project(tx, page.rows, batchRelease, row.cut_at);
      const days: Pending | null = !withUsage ? null : (row.usage_pending ?? (await counts(tx, row, host, batchRelease)));
      // What is known lost (a rejected batch, an invalid projection) and a log pruned past the cursor: one gap event, the same on
      // every retry (its id holds while the cursor does; its time is kept from when it was first seen).
      const gapAt = row.lost > 0 || page.gap ? (row.gap_at ?? new Date(now())) : null;
      const gap = gapAt ? [{ id: eventId(["gap", host.install_id, row.position.toString(), page.prunedThrough.toString()]), at: gapAt.toISOString(), kind: "telemetry.gap", lost: row.lost, pruned: page.gap }] : [];
      const { events, invalid } = validEvents([...gap, ...projected, ...(days?.events ?? [])]);
      const hoursThrough = days && days.hours !== undefined ? (days.hours === null ? null : new Date(days.hours)) : row.hours_through;
      return { events, through, usageThrough: days?.through ?? row.usage_through, hoursThrough, usage: days && days.events.length ? days : null, gapLost: gap.length ? row.lost : 0, gapAt, invalid: invalid + hoursLost, more };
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
  async function commit(gen: number, set: { position: bigint; usageThrough: string; hoursThrough: Date | null; lost: number; sent: boolean; ok: boolean; nextAt: Date | null }): Promise<boolean> {
    const r = await d.store.pool.query(
      `update core.telemetry set position = $3, usage_through = $4, lost = $5, failures = 0, next_at = $6, hours_through = $10, gap_at = case when $5 > 0 then $8::timestamptz end, usage_pending = null,
         last_at = case when $7 then $8::timestamptz else last_at end, last_ok = case when $7 then $9 else last_ok end where workspace_id = $1 and gen = $2`,
      [d.ws, gen, set.position.toString(), set.usageThrough, set.lost, set.nextAt, set.sent, new Date(now()), set.ok, set.hoursThrough],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * Still the consent this page was read under, judged before every request: the owner's word and the cursor from the database;
   * and before a page's later requests (the first follows the pass's own gate at once) the updater's opt-out and id as well.
   */
  async function still(row: Row, cut: string | null, host: Host | null): Promise<boolean> {
    const consent = await telemetryConsent(d.store.pool, d.ws);
    const cur = await load();
    if (!consent.on || consent.cut !== cut || cur?.gen !== row.gen) return false;
    if (!host) return true;
    const now = await d.host().catch(() => null);
    return now !== null && !now.off && now.install_id === host.install_id && now.since === host.since;
  }

  /** The last pass's verdict: off (the server's opt-out included) until a pass finds it on. */
  let sending = false;

  async function pass(): Promise<void> {
    const started = now();
    // Recorded whatever the consent: it is local, and one reached while off falls before the boundary, so it is never sent.
    await recordMilestones(d.store.pool, d.ws, new Date(now()));
    const g = await gate();
    sending = !("off" in g);
    const row0 = await load();
    // Off, or the owner's word moved since this cursor followed it: nothing logged so far waits (the log moves on without it).
    if ("off" in g || (row0 !== undefined && row0.consent_cut !== g.cut)) {
      if (!("off" in g) || g.off !== "no_updater") await boundary("host" in g ? g.host.install_id : null, g.cut);
      if ("off" in g) return;
    }
    let row = await cursor(g.host, g.cut);
    if (row.next_at && now() < row.next_at.getTime()) return;
    for (let i = 0; i < PAGES && now() - started < PASS_MS; i++) {
      const n = await next(row, g.host, i === 0);
      const ok = (nextAt: Date | null, lost: number, sent: boolean, fine: boolean) => commit(row.gen, { position: n.through, usageThrough: n.usageThrough, hoursThrough: n.hoursThrough, lost, sent, ok: fine, nextAt });
      if (!n.events.length) {
        if (!(await ok(null, row.lost + n.invalid, false, true)) || !n.more) return;
        row = (await load()) ?? row;
        continue;
      }
      // What a retry must resend unchanged: the gap's time and the days' counts as first built.
      if (n.gapAt || n.usage) await d.store.pool.query("update core.telemetry set gap_at = coalesce(gap_at, $3), usage_pending = coalesce(usage_pending, $4) where workspace_id = $1 and gen = $2", [d.ws, row.gen, n.gapAt, n.usage && JSON.stringify(n.usage)]);
      const head = envelope(g.host);
      let dropped = 0;
      let gapDone = n.gapLost === 0;
      let rejected = false;
      for (const [k, batch] of chunk(n.events, head, new Date(now())).entries()) {
        // The owner turned it off (or on and off again) while an earlier request was out: nothing more of this page goes.
        if (!(await still(row, g.cut, k > 0 ? g.host : null))) return;
        const r = await send(batch, { fetch: d.fetch, ...(d.url ? { url: d.url } : {}) });
        const hasGap = k === 0 && batch.events[0]?.kind === "telemetry.gap";
        if (r.ok) {
          if (hasGap) gapDone = true;
          // What the receiver refused is lost and said in the next gap; it is never resent.
          dropped += r.rejected;
          if (r.rejected) rejected = true;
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
    },
    /** One pass now (the tests' and the timers' entry). */
    run: () => passing.run(),
    /** Whether the last pass found telemetry on, the server's opt-out included (the Board's health counts only then). */
    sending: () => sending,
    /** Settings › Privacy: on or why not, the last send, and the kernel's next batch exactly as it would go (no cursor moves). */
    async privacy(): Promise<PrivacyState> {
      const g = await gate();
      const row = await load();
      const last = row?.last_at ? { at: row.last_at.toISOString(), ok: row.last_ok === true } : null;
      if ("off" in g) return { on: false, off_reason: g.off, last, preview: null };
      // A consent change the next pass has not followed yet: it will send nothing logged before it.
      if (row && row.consent_cut !== g.cut) return { on: true, off_reason: null, last, preview: null };
      // The same cursor the next pass will send from (before the first pass, after a clone or a server opt-out), never written.
      const n = await next((await plan(d.store.pool, g.host, row, g.cut)).row, g.host, true);
      const preview = n.events.length ? (chunk(n.events, envelope(g.host), new Date(now()))[0] ?? null) : null;
      return { on: true, off_reason: null, last, preview };
    },
  };
}
