// Shared sources (docs/design/sources.md): the writer side. Each source writer logs in to the warehouse as src_<source>, owns schema src_<source> (its module's warehouse.sources entry; apps-mcp creates both) and writes through this: typed upserts that keep first_seen_at, bump src_meta.seq on any difference and log tracked-field changes, a baseline flag for first syncs, per-scope sync state, one src_meta.ingest_run per pass. No LLM: ingest is code.
// Modules import it from npm (@aidenhq/sdk/source-store) at an exact pin (pg is a peer dependency): a change here needs a package.json version bump, which publishes it.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import pg from "pg";

/** Long text is cut to about 4 KB by default; the row keeps a <field>_truncated flag and its url for the rest. */
const TEXT_CAP = 4096;

/** How long one ingest pass may run before `run` ends it. The pool already bounds each SQL statement, so the unbounded part is
 * an outbound call. The default sits above a velocity backfill and below the 105-minute stretch a hung writer was observed to
 * take. A writer whose longest pass is longer passes its own budget (`deadlineMs`), as the security scanner does for a grouped
 * SBOM scan. */
const PASS_DEADLINE_MS = 100 * 60_000;

/** How long the start row `run` awaits may go unanswered. The pool's server-side `statement_timeout` does not bound a
 * connection that stopped answering, and an awaited start row that never returns would keep the writer's timer from re-arming.
 * The row is observation only, so waiting longer than this buys nothing. A caller's own shorter `deadlineMs` caps it. */
const START_BOUND_MS = 10_000;

/** How long the finish row may go unanswered. It is written after the pass ended, and must not keep the writer stopped either,
 * but a bound shorter than the pool's own 60 s `statement_timeout` would report a pass that did its work as failed. */
const FINISH_BOUND_MS = 65_000;

/** A start marker's `status`: a pass is running, not a completed or failed one. Readers leave it out of `last_ok` and of the
 * latest-result check, as they do `gap`, so a pass that is still running neither counts as a good pass nor clears a failure;
 * the pass's own finish row (`status` NULL) is what they read. */
const RUNNING_STATUS = "running";

/** How long a writer stays off the warehouse after a connect-level failure (DNS or refused): every poll's query fails at once
 * until this passes, then one probe tries again, so a fresh install that has not deployed the warehouse yet does not attempt a
 * connection (or log a failure) on every poll. The probe keeps retrying, so the writer recovers on its own once the warehouse
 * comes up. */
const UNREACHABLE_RETRY_MS = 60_000;

/** The failures that mean the warehouse is not there yet (`pg` rejects before any statement): a name that does not resolve and a
 * port nothing listens on. A timeout or an auth error is not this: the warehouse exists and the query should surface it. */
const UNREACHABLE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);
const unreachableCode = (err: unknown): string | undefined => {
  // as: an error crossing the boundary from `pg`/Node has its code on it (or on its cause), which is all this reads.
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof e?.code === "string" ? e.code : typeof e?.cause?.code === "string" ? e.cause.code : undefined;
  return code && UNREACHABLE.has(code) ? code : undefined;
};

/** The writer's negative cache of an unreachable warehouse: the failure, when it may probe again, and whether that probe is
 * running (the gate stays shut meanwhile). */
type Unreachable = { code: string; probeAt: number; probing: boolean };

/** One of `pool`'s own methods called with `pool` as `this`; a non-promise answer (a callback `connect()`) is undefined. */
const poolCall = (method: unknown, pool: pg.Pool, args: unknown[]): Promise<unknown> | undefined => {
  // as: a method read off the pool is a function, which the proxy checked before calling this.
  const fn = method as (...a: unknown[]) => unknown;
  const got = fn.apply(pool, args);
  return got instanceof Promise ? got : undefined;
};

/** The pass the current async work belongs to. `run` marks its context abandoned when its deadline fires, and the warehouse
 * pool refuses work from an abandoned context: the pass stops at its next query instead of writing its stale result beside
 * the retry that already replaced it. A nested `run` inherits its parent's flag. */
type PassRun = { source: string; scope: string; abandoned: boolean; parent?: PassRun; clients: Set<pg.PoolClient> };
const passRuns = new AsyncLocalStorage<PassRun>();

/** Clients a pass holds but has not released. At its deadline they are destroyed: a statement that never settles would otherwise
 * never reach its `finally`, holding a pool slot for good (and keeping a writer's `pool.end()` waiting forever). A nested pass's
 * clients are destroyed with its parent's, since the parent's deadline abandons both. */
function destroyHeldClients(dead: PassRun): void {
  for (let s: PassRun | undefined = dead; s; s = s.parent) {
    for (const c of s.clients) {
      // ignore: `release` is guarded, so one already released by the pass's own finally is a no-op
      try { c.release(new Error(`ingest pass ${s.source}/${s.scope} was abandoned at its deadline`)); } catch { /* ignore: already gone */ }
    }
    s.clients.clear();
  }
}

function abandonedRun(): PassRun | undefined {
  for (let r = passRuns.getStore(); r; r = r.parent) if (r.abandoned) return r;
  return undefined;
}

/** Whether this pass may still write: false once its deadline fired, so a query or connection it starts after that is refused. */
function refused(): never {
  const dead = abandonedRun();
  throw new Error(`ingest pass ${dead?.source}/${dead?.scope} was abandoned at its deadline; its warehouse use is refused`);
}

/** A pool client with the same fence: a client handed out before the deadline is still refused its next query after it, so a
 * pass that was waiting for a connection (or between statements on one) cannot write its stale result once abandoned. The
 * rest of the client (release, escape) is its own, bound to it as `pg` sets them on the client. `ROLLBACK` is let through: it
 * only undoes the abandoned pass's open transaction, and refusing it would leave that transaction open on a client the pool
 * hands to the retry, whose `COMMIT` would then land the abandoned pass's stale write. For the same reason an abandoned client
 * is destroyed on release rather than returned to the pool, so no error path can leave its unfinished transaction reusable. */
const undoOnly = (args: unknown[]) => String(args[0] ?? "").trim().toUpperCase() === "ROLLBACK";
function fencedClient(c: pg.PoolClient): pg.PoolClient {
  const held = passRuns.getStore();
  let released = false;
  const client = new Proxy(c, {
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown;
      if (typeof v !== "function") return v;
      if (prop === "query") return (...args: unknown[]) => (abandonedRun() && !undoOnly(args) ? refused() : (v as (...a: unknown[]) => unknown).apply(target, args));
      // `release(err)` destroys the client when `err` is set; an abandoned client may still hold an open transaction. Releasing
      // twice (the deadline's destroy, then the pass's own `finally`) is a no-op rather than a second release into the pool.
      if (prop === "release")
        return (err?: Error | boolean) => {
          if (released) return;
          released = true;
          held?.clients.delete(client);
          target.release(abandonedRun() ? (err ?? true) : err);
        };
      return (v as (...a: unknown[]) => unknown).bind(target);
    },
  }) as pg.PoolClient;
  // Tracked so the deadline can destroy it even when a statement never settles and its `finally` never runs.
  held?.clients.add(client);
  return client;
}

/** The pool with one extra rule: a query or connection from an abandoned pass throws instead of reaching the warehouse, so the
 * pass stops at its next call however it awaits the result (`pool.query(...)`, `.rows`, or a pool client in `upsert`, whose
 * `finally` still releases it). A client acquired before the deadline is fenced too, so it cannot write afterwards. That throw
 * lands in the pass promise `run` has already abandoned, which handles its rejection. Everything else (end, on, the fields) is
 * the pool's own. */
function fencedPool(pool: pg.Pool): pg.Pool {
  return new Proxy(pool, {
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown;
      if (typeof v !== "function") return v;
      if (prop === "query") return (...args: unknown[]) => (abandonedRun() && !undoOnly(args) ? refused() : (v as (...a: unknown[]) => unknown).apply(target, args));
      if (prop === "connect")
        return (...args: unknown[]) => {
          if (abandonedRun()) return refused();
          const got = (v as (...a: unknown[]) => unknown).apply(target, args);
          // `connect()` with a callback returns nothing (the callback gets the client); otherwise it returns the pool's promise.
          if (!got) return got;
          return typeof (got as Promise<pg.PoolClient>).then === "function" ? (got as Promise<pg.PoolClient>).then(fencedClient) : fencedClient(got as pg.PoolClient);
        };
        // `on` keeps the pool as `this`: an EventEmitter's registration calls its listener with it.
      return (v as (...args: unknown[]) => unknown).bind(target);
    },
  });
}

export function capText(s: string | null | undefined, cap = TEXT_CAP): { text: string | null; truncated: boolean } {
  if (s == null) return { text: null, truncated: false };
  const clean = s.replace(/\u0000/g, "");
  const buf = Buffer.from(clean, "utf8");
  if (buf.length <= cap) return { text: clean, truncated: false };
  return { text: buf.subarray(0, cap).toString("utf8").replace(/�+$/, ""), truncated: true };
}

/** A source table. `cols` maps every written column to its Postgres type (key columns included). Changes to `tracked` columns of an existing row go to <schema>.change (a jsonb column per key, `<col>.<key>`) unless the write is a baseline. */
export interface Table {
  name: string;
  key: string[];
  cols: Record<string, string>;
  tracked: string[];
  scope?: string; // column copied into change.scope (repo, project, channel) so consumers can filter changes
  url?: string; // column copied into change.url
  search?: string[]; // text columns behind a generated full-text column `tsv` (GIN-indexed; source_new's `q`)
}

/** People in a source, keyed by the source's own id: consumers resolve people by id, never by a model-read name. */
export const USERS: Table = { name: "users", key: ["user_id"], cols: { user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean" }, tracked: [] };

export type Row = Record<string, unknown>;
type Upserted = "new" | "changed" | "same";

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier ${s}`);
  return s;
};

export function tableDdl(schema: string, t: Table): string {
  const cols = Object.entries(t.cols).map(([c, type]) => `  ${ident(c)} ${type}${t.key.includes(c) ? " NOT NULL" : ""}`);
  // 'simple': no stemming or stop words, so product names, codes and handles match as written.
  const tsv = t.search?.length ? `  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', ${t.search.map((c) => `coalesce(${ident(c)}, '')`).join(" || ' ' || ")})) STORED,\n` : "";
  return `CREATE TABLE IF NOT EXISTS ${ident(schema)}.${ident(t.name)} (
${cols.join(",\n")},
${tsv}  baseline boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  ingested_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL DEFAULT nextval('src_meta.seq'),
  PRIMARY KEY (${t.key.map(ident).join(", ")})
);
CREATE INDEX IF NOT EXISTS ${t.name}_seq ON ${schema}.${t.name} (seq);${tsv ? `\nCREATE INDEX IF NOT EXISTS ${t.name}_tsv ON ${schema}.${t.name} USING gin (tsv);` : ""}`;
}

function commonDdl(schema: string): string {
  const s = ident(schema);
  return `CREATE TABLE IF NOT EXISTS ${s}.scope (
  scope text PRIMARY KEY,
  baselined_at timestamptz,
  cursor text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ${s}.change (
  seq bigint PRIMARY KEY DEFAULT nextval('src_meta.seq'),
  entity text NOT NULL,
  entity_id text NOT NULL,
  scope text,
  field text NOT NULL,
  old_value text,
  new_value text,
  url text,
  observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS change_entity ON ${s}.change (entity, entity_id);`;
}

const asText = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v : v instanceof Date ? v.toISOString() : JSON.stringify(v));
const capped = (v: unknown) => capText(asText(v)).text;

/**
 * What a writer measured on one pass: `total` is the source's own count for the scope and `fetched` the distinct records
 * the pass read. Both are recorded whenever the writer measured them, whether or not the pass finished. `finished` is true
 * only when the pass ran from the scope's start to its end, so its counters are comparable with another finished pass; a
 * pass that stopped early (budget, a resume inside a bulk edit) sets it false and still records its counters. A pass that
 * declares nothing leaves it unset, and that records NULL: a dormant pass is not a cut, so no reader reads it as one.
 */
export type Pass = { total?: number; fetched?: number; finished?: boolean; detail?: string };

export class SourceStore {
  private migrated = false;
  /** Set after a connect-level failure: no query or connection reaches the pool, and no failure is logged, until it is due. */
  private unreachable?: Unreachable;
  /** The first outage and its code, logged once; cleared when a probe reaches the warehouse again. */
  private warned = false;
  readonly schema: string;
  readonly pool: pg.Pool;
  private readonly now: () => number;
  // Plain fields (no parameter properties): the warehouse search service runs this file directly with Node's type stripping.
  constructor(schema: string, pool: pg.Pool, o: { now?: () => number } = {}) {
    this.schema = ident(schema);
    this.now = o.now ?? Date.now;
    this.pool = this.unreachableAware(fencedPool(pool));
  }

  /** Whether the warehouse is known to be down right now: calls skip the pool (and log nothing) until the next probe is due. */
  get down(): boolean {
    return this.unreachable !== undefined && this.now() < this.unreachable.probeAt;
  }

  /** Records a connect-level failure and warns about it the first time: every later probe inside the interval stays silent. Shared
   * with `run` for a pass whose start row met the failure, before the wrapped pool saw it. */
  private offline(code: string): void {
    this.unreachable = { code, probeAt: this.now() + UNREACHABLE_RETRY_MS, probing: false };
    if (this.warned) return;
    this.warned = true;
    // ignore: a source module installs its own pino logger; this file has none to hand.
    console.warn(`warehouse unreachable (${code}); source writes back off for ${UNREACHABLE_RETRY_MS / 1000} s and retry, so a fresh install without the warehouse deployed stays quiet`);
  }

  /** Wraps the pool so a connect-level failure backs the writer off for `UNREACHABLE_RETRY_MS` and is logged once. Calls made
   * while backed off reject at once with the cached failure (no connection, no log); the one call due after the interval probes
   * and the gate stays shut until it settles. That probe clears the backoff when it reaches the warehouse and extends it when it
   * does not. A call that merely finishes while an outage is open never clears it: only the probe for that same outage can, so a
   * slow query that began before the outage cannot report it healthy. Everything else passes through. */
  private unreachableAware(pool: pg.Pool): pg.Pool {
    /** Records a call's outcome against the outage it began in (undefined for a call that began healthy). A success or a
     * statement error proves the warehouse is reachable again, but only while no newer outage has replaced that one. */
    const settle = (err: unknown, beganIn: Unreachable | undefined): void => {
      const code = unreachableCode(err);
      if (code) {
        this.offline(code);
        return;
      }
      if (this.unreachable !== undefined && this.unreachable === beganIn) {
        this.unreachable = undefined;
        if (this.warned) console.info("warehouse reachable again; source writes resume");
        this.warned = false;
      }
    };
    /** The gate: during an outage a call is refused with the cached failure, unless it is the one outstanding probe. */
    const admit = (cb?: (...a: unknown[]) => void): { ok: true; probe?: Unreachable } | { ok: false; value: unknown } => {
      const open = this.unreachable;
      if (!open) return { ok: true };
      const wait = open.probeAt - this.now();
      if (wait > 0 || open.probing) {
        // The cached failure keeps the network code, so a caller that inspects it (or logs it) sees what the first probe saw.
        const err = Object.assign(new Error(`warehouse unreachable (${open.code}); next probe in ${Math.max(0, Math.ceil(wait / 1000))} s`), { code: open.code });
        // `pg`'s callback form returns nothing and hands the error to the callback; a promise caller gets the rejection.
        if (cb) {
          queueMicrotask(() => cb(err));
          return { ok: false, value: undefined };
        }
        return { ok: false, value: Promise.reject(err) };
      }
      open.probing = true;
      return { ok: true, probe: open };
    };
    const dispatch = (method: unknown, args: unknown[]): unknown => {
      const last = args.at(-1);
      // as: `pg`'s callback form puts its callback as the trailing argument; any other trailing value is a query parameter.
      const cb = typeof last === "function" ? (last as (...a: unknown[]) => void) : undefined;
      const begunIn = this.unreachable;
      const gate = admit(cb);
      if (!gate.ok) return gate.value;
      try {
        return forward(method, args, cb, begunIn);
      } catch (err) {
        // A synchronous throw (the abandoned-pass fence) reaches neither settlement handler, so the probe slot it holds is freed here.
        if (gate.probe) gate.probe.probing = false;
        throw err;
      }
    };
    const forward = (method: unknown, args: unknown[], cb: ((...a: unknown[]) => void) | undefined, begunIn: Unreachable | undefined): unknown => {
      // Keep every argument `pg` hands the callback: `connect(cb)`'s `(err, client, release)` carries a third, and a caller
      // that checks out a client releases it through that one.
      const settled = (...a: unknown[]) => {
        settle(a[0], begunIn);
        if (cb) cb(...a);
      };
      const invoke = (a: unknown[]) => {
        // as: the proxy returned only functions here, and `pg`'s method is called with the pool as `this`.
        const fn = method as (...x: unknown[]) => unknown;
        return fn.apply(pool, a);
      };
      if (cb) {
        // The caller's callback is wrapped so the probe sees whether the warehouse answered, not just that `pg` returned.
        const got = invoke([...args.slice(0, -1), settled]);
        // `pg` answers a callback call with nothing; an implementation that also returns a promise has it handled here.
        if (got instanceof Promise) got.then(() => undefined, () => undefined);
        return undefined;
      }
      const got = poolCall(method, pool, args);
      return (got ?? Promise.resolve(undefined)).then(
        (r) => (settle(undefined, begunIn), r),
        (err: unknown) => {
          settle(err, begunIn);
          throw err;
        },
      );
    };
    return new Proxy(pool, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (typeof v !== "function") return v;
        if (prop === "query" || prop === "connect") return (...args: unknown[]) => dispatch(v, args);
        // as: any other pool method is a function, which the branch above returned unbound only for fields.
        return (v as (...args: unknown[]) => unknown).bind(target);
      },
    });
  }

  /** The writer's store, or undefined while it can't be (no password file). WAREHOUSE_HOST defaults to the warehouse app's container on the `sources` network (compose.yaml), which no app joins. */
  static fromEnv(source: string, env = process.env): SourceStore | undefined {
    const file = env.WAREHOUSE_PASSWORD_FILE;
    let password = "";
    try {
      password = file ? readFileSync(file, "utf8").trim() : "";
    } catch {
      return undefined;
    }
    if (!password) return undefined;
    const role = `src_${source}`;
    const pool = new pg.Pool({ host: env.WAREHOUSE_HOST || "app-warehouse-postgres-1", port: Number(env.WAREHOUSE_PORT || 5432), database: "warehouse", user: role, password, max: 3, connectionTimeoutMillis: 10_000, statement_timeout: 60_000 });
    pool.on("error", () => undefined); // idle-client errors surface on the next query
    return new SourceStore(role, pool);
  }

  async migrate(ddl: string): Promise<void> {
    if (this.migrated) return;
    const c = await this.pool.connect();
    try {
      await c.query("SELECT pg_advisory_lock(hashtext($1))", [this.schema]);
      try {
        await c.query(`${commonDdl(this.schema)}\n${ddl}`);
      } finally {
        await c.query("SELECT pg_advisory_unlock(hashtext($1))", [this.schema]);
      }
      this.migrated = true;
    } finally {
      c.release();
    }
  }

  async scope(scope: string): Promise<{ baselined: boolean; cursor: string | null }> {
    const r = await this.pool.query(`SELECT baselined_at, cursor FROM ${this.schema}.scope WHERE scope = $1`, [scope]);
    return { baselined: !!r.rows[0]?.baselined_at, cursor: r.rows[0]?.cursor ?? null };
  }

  async scopesByPrefix(prefix: string): Promise<Map<string, { baselined: boolean; cursor: string | null; syncedAt: number }>> {
    const r = await this.pool.query(`SELECT scope, baselined_at, cursor, updated_at FROM ${this.schema}.scope WHERE starts_with(scope, $1)`, [prefix]);
    return new Map(r.rows.map((x) => [x.scope, { baselined: !!x.baselined_at, cursor: x.cursor ?? null, syncedAt: new Date(x.updated_at).getTime() }]));
  }

  async saveScope(scope: string, cursor: string | null, baselined = false): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.schema}.scope (scope, cursor, baselined_at) VALUES ($1, $2, CASE WHEN $3 THEN now() END)
       ON CONFLICT (scope) DO UPDATE SET cursor = COALESCE(EXCLUDED.cursor, ${this.schema}.scope.cursor),
         baselined_at = COALESCE(${this.schema}.scope.baselined_at, EXCLUDED.baselined_at), updated_at = now()`,
      [scope, cursor, baselined],
    );
  }

  /** Insert or update one row by key: new rows carry `baseline`; an existing row is rewritten only when a written column differs (seq, ingested_at bumped), tracked differences logged unless `baseline`. */
  async upsert(t: Table, row: Row, o: { baseline: boolean }): Promise<Upserted> {
    for (let attempt = 0; ; attempt++) {
      const c = await this.pool.connect();
      try {
        await c.query("BEGIN");
        const r = await this.upsertIn(c, t, row, o.baseline);
        await c.query("COMMIT");
        return r;
      } catch (err) {
        // ignore: the rollback of a failed write; the write's own error is handled below
        await c.query("ROLLBACK").catch(() => undefined);
        // Two writers inserted the same new row at once: the second retries as an update.
        if ((err as { code?: string }).code === "23505" && attempt === 0) continue;
        throw err;
      } finally {
        c.release();
      }
    }
  }

  private async upsertIn(c: pg.PoolClient, t: Table, row: Row, baseline: boolean): Promise<Upserted> {
    const s = this.schema;
    const cols = Object.keys(t.cols).filter((k) => k in row);
    const vals = cols.map((k) => (t.cols[k] === "jsonb" && row[k] != null ? JSON.stringify(row[k]) : row[k]));
    const typed = cols.map((k, i) => `$${i + 1}::${t.cols[k]} AS ${ident(k)}`).join(", ");
    const on = t.key.map((k) => `o.${ident(k)} = n.${ident(k)}`).join(" AND ");
    const diff = cols.filter((k) => !t.key.includes(k)).map((k) => `(o.${k} IS DISTINCT FROM n.${k}) AS "d_${k}", o.${k} AS "o_${k}"`);
    const q = `WITH n AS (SELECT ${typed}) SELECT true AS found${diff.length ? `, ${diff.join(", ")}` : ""}
      FROM n JOIN ${s}.${t.name} o ON ${on} FOR UPDATE OF o`;
    const cur = (await c.query(q, vals)).rows[0];
    if (!cur) {
      const names = [...cols, "baseline"].map(ident).join(", ");
      await c.query(`INSERT INTO ${s}.${t.name} (${names}) VALUES (${cols.map((k, i) => `$${i + 1}::${t.cols[k]}`).join(", ")}, $${cols.length + 1})`, [...vals, baseline]);
      return "new";
    }
    const changed = cols.filter((k) => cur[`d_${k}`]);
    if (!changed.length) return "same";
    const keyVals = t.key.map((k) => row[k]);
    // Only the parameters this statement uses (Postgres can't type an unused one).
    const used = [...changed, ...t.key];
    const sets = changed.map((k, i) => `${ident(k)} = $${i + 1}::${t.cols[k]}`).join(", ");
    const where = t.key.map((k, i) => `${ident(k)} = $${changed.length + i + 1}::${t.cols[k]}`).join(" AND ");
    // A row that changes after its baseline is no longer baseline: it is a recent change.
    await c.query(`UPDATE ${s}.${t.name} SET ${sets},${baseline ? "" : " baseline = false,"} ingested_at = now(), seq = nextval('src_meta.seq') WHERE ${where}`, used.map((k) => vals[cols.indexOf(k)]));
    if (baseline) return "changed";
    const entityId = keyVals.map(String).join("/");
    const scope = t.scope ? asText(row[t.scope]) : null;
    const url = t.url ? asText(row[t.url]) : null;
    for (const k of changed.filter((f) => t.tracked.includes(f))) {
      const pairs: [string, unknown, unknown][] =
        t.cols[k] === "jsonb"
          ? jsonDiff(cur[`o_${k}`], row[k]).map(([sub, a, b]) => [`${k}.${sub}`, a, b])
          : [[k, cur[`o_${k}`], row[k]]];
      for (const [field, a, b] of pairs)
        await c.query(`INSERT INTO ${s}.change (entity, entity_id, scope, field, old_value, new_value, url) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [t.name, entityId, scope, field, capped(a), capped(b), url]);
    }
    return "changed";
  }

  /**
   * One ingest pass: records src_meta.ingest_run (rows = rows written with a difference), rethrows failures. `commit`: the
   * git HEAD a repo target was read at. The writer records the counters it measured on the pass (`pass.total`,
   * `pass.fetched`) and sets `pass.finished` only when the pass ran from its start to the scope's end; a pass that stopped
   * early (budget, a resume inside a bulk edit) still records its counters with `finished` false. A pass that leaves
   * `finished` unset records NULL, so a dormant pass is not read as one cut short. A failed pass keeps its counters NULL,
   * so a failure is never read as a comparison. The Fleet Steward flags scopes whose last two finished passes both fetched
   * fewer than the source's total.
   *
   * A pass that runs past `deadlineMs` (100 minutes by default) is ended as failed, with a message naming the source, scope and
   * elapsed time, and the writer's timer re-arms as after any pass, so one wedged outbound call no longer stops that writer.
   * Before `fn` runs, a start row (`status` 'running', `error` NULL) is written so a reader can tell a running pass from one that
   * was never scheduled; it is not a good pass or a failed one, and the finish row below is unchanged.
   *
   * The deadline ends this pass and fences the work it started: the work keeps running, but any warehouse query or connection
   * it makes afterwards never reaches the warehouse, so it cannot write a stale result over the retry that replaced it. A writer
   * whose legitimate pass is longer than the default passes `deadlineMs` (the security scanner does). The start and finish rows
   * are bounded client-side too (10 s, and just above the pool's statement timeout), so a warehouse that stops answering them
   * neither keeps the writer stopped nor records a pass that did its work as failed.
   */
  async run(source: string, scope: string, fn: (pass: Pass) => Promise<number>, meta: { commit?: string | null; deadlineMs?: number } = {}): Promise<number> {
    const started = new Date();
    const deadlineMs = meta.deadlineMs ?? PASS_DEADLINE_MS;
    // The marker and finish rows are observation only; a warehouse that stops answering them must not keep the writer stopped.
    const startBound = Math.min(START_BOUND_MS, deadlineMs);
    let rows = 0;
    let error: string | null = null;
    const pass: Pass = {};
    // A pass run inside another (a module's sub-scope) is abandoned with its parent, but its own rows still land.
    const state: PassRun = { source, scope, abandoned: false, parent: passRuns.getStore(), clients: new Set() };
    // This pass's own rows are written outside any context: a pass nested in an abandoned one still records its outcome. Each
    // takes its own client and destroys it when it does not answer: a timed-out `pool.query` would keep the wedged connection
    // checked out (an unanswered insert can hold a slot for the whole pass, and the scanner's `pool.end()` behind it), where
    // `release(err)` removes it. A client that answers is released as usual.
    const write = (q: string, v: unknown[], bound: number) =>
      passRuns.exit(async () => {
        const c = await this.pool.connect();
        let timedOut = false;
        try {
          return await withTimeout(c.query(q, v), bound, `ingest_run start row for ${source}/${scope}`);
        } catch (err) {
          timedOut = (err as { timedOut?: boolean }).timedOut === true;
          throw err;
        } finally {
          // Destroy a connection that did not answer; return a healthy one to the pool.
          if (timedOut) c.release(new Error("ingest_run row had no answer"));
          else c.release();
        }
      });
    try {
      // The marker is observation only: a pass whose start row is lost or unanswered still runs and still writes its finish row.
      await write(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status) VALUES ($1, $2, $3, 0, NULL, $4)`, [source, scope, started, RUNNING_STATUS], startBound).catch((err) => {
        // An unreachable warehouse warned once when the store backed off (the wrapped pool records the first failure), so a row
        // that cannot be written then is not news; going through this path must not move the retry deadline again.
        if (!unreachableCode(err)) console.warn(`ingest_run start row not written for ${source}/${scope}: ${why(err)}`);
      });
      rows = await passRuns.run(state, () => withDeadline(fn(pass), { ms: deadlineMs, source, scope, started, state }));
      return rows;
    } catch (err) {
      error = String((err as Error).message ?? err).slice(0, 500);
      throw err;
    } finally {
      try {
        const core = [source, scope, started, rows, error, meta.commit || null];
        const counters = [...core, error ? null : (pass.total ?? null), error ? null : (pass.fetched ?? null)];
        const statements: [string, unknown[]][] = [
          [`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, commit, total, fetched, finished, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [...counters, pass.finished ?? null, pass.detail?.slice(0, 200) ?? null]],
          [`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, commit, total, fetched, finished) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [...counters, pass.finished ?? null]],
          [`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, commit, total, fetched) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, counters],
          [`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, commit) VALUES ($1, $2, $3, $4, $5, $6)`, core],
        ];
        // A warehouse the provisioner has not migrated yet rejects the newer columns (42703): keep the row on the widest
        // statement it accepts. Any other insert error is not the column order's to fix.
        for (const [i, [q, v]] of statements.entries()) {
          try {
            await write(q, v, FINISH_BOUND_MS);
            break;
          } catch (err) {
            if ((err as { code?: string }).code !== "42703" || i === statements.length - 1) throw err;
          }
        }
      } catch (insert) {
        const why = String((insert as Error)?.message ?? insert).slice(0, 300);
        // A failed insert never masks the pass's own error. A pass that succeeded throws it, unless the warehouse
        // simply did not answer the row. An unreachable warehouse warned once when the store backed off, so that case is not
        // logged here again — but it is still thrown, so a caller that reads a resolved pass as "its row landed" (feedHealth)
        // is not misled into advancing its state.
        // as: a caught value may be anything thrown; read only the `timedOut` flag `withTimeout` sets on its own error.
        if (error !== null || (insert as { timedOut?: boolean }).timedOut) {
          if (!unreachableCode(insert)) console.warn(`ingest_run row not written for ${source}/${scope}: ${why}`);
        } else throw insert;
      }
    }
  }

  /** A gap marker: a stretch the feed may have missed, for `<source>`'s `<scope>`. Not a failure (`error` stays NULL), not `retired`; the scope's next normal pass row (status null) is its recovery and is what a reader's newest-row query clears on. Resolves `true` only when the row landed: an absent warehouse makes it `false` without throwing, so a caller that keeps a local gap flag (feedHealth) knows not to advance it. */
  async gap(source: string, scope: string, whyText: string): Promise<boolean> {
    // A gap marker is best effort; the pass it describes already failed and the next pass records its own recovery. What the
    // caller needs is whether it landed, not why it did not (an unreachable store already warned once).
    let landed = true;
    await passRuns.exit(() => this.pool.query(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status, detail) VALUES ($1, $2, now(), 0, NULL, 'gap', $3)`, [source, scope, whyText])).catch(() => void (landed = false));
    return landed;
  }

  /**
   * A source's sync on a timer: `pass` runs `firstMs` after the start (a minute by default), then `everyMs` after each pass ends,
   * so passes never overlap. Its result is logged as `<name> done`, a failure as `<name> failed`, and the timer keeps going.
   */
  static schedule(name: string, pass: () => Promise<unknown>, o: { everyMs: number; firstMs?: number; log: { info(f: object, msg: string): void; warn(f: object, msg: string): void } }): { stop(): void } {
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const next = (ms: number) => { if (!stopped) (timer = setTimeout(tick, ms)).unref?.(); };
    async function tick() {
      try {
        o.log.info({ result: await pass() }, `${name} done`);
      } catch (err) {
        o.log.warn({ err: String((err as Error)?.message ?? err).slice(0, 300) }, `${name} failed`);
      }
      next(o.everyMs);
    }
    next(o.firstMs ?? 60_000);
    return { stop: () => { stopped = true; clearTimeout(timer); } };
  }
}

const why = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

/** `work`, or a rejection naming `what` once `ms` passes. The losing promise keeps its own rejection handled so a write that
 * fails late cannot crash the writer as an unhandled rejection. */
async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} had no answer within ${Math.max(1, Math.round(ms / 1000))} s`), { timedOut: true })), ms);
    timer.unref?.();
  });
  work.catch(() => undefined); // ignore: the race below handles it while it is still the winner
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `work`, or a rejection naming `<source>/<scope>` and how long it ran once `ms` passes, marking the pass's context abandoned so
 * its later warehouse use is fenced out. The abandoned work is not cancelled (Promise.race cannot); its own rejection is handled
 * so it cannot crash the writer.
 */
async function withDeadline<T>(work: Promise<T>, p: { ms: number; source: string; scope: string; started: Date; state: PassRun }): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const span = (n: number) => (n < 60_000 ? `${Math.max(0, Math.round(n / 1000))} s` : `${Math.round(n / 60_000)} min`);
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      p.state.abandoned = true;
      destroyHeldClients(p.state);
      reject(new Error(`ingest pass ${p.source}/${p.scope} ran past its ${span(p.ms)} deadline (${span(Date.now() - p.started.getTime())} elapsed); ended as failed`));
    }, p.ms);
    timer.unref?.();
  });
  work.catch(() => undefined); // ignore: the race below handles it while it is still the winner
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function jsonDiff(a: unknown, b: unknown): [string, unknown, unknown][] {
  const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
  const n = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])].sort();
  return keys.filter((k) => stable(o[k] ?? null) !== stable(n[k] ?? null)).map((k) => [k, o[k] ?? null, n[k] ?? null]);
}

/** JSON with object keys sorted (jsonb returns keys in its own order). */
const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);
