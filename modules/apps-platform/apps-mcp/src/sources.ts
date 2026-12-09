// Agents' read side of the warehouse (shared sources, docs/design/sources.md):
//   warehouse_query  one read-only SELECT as the `readonly` login (grants are the real control);
//   source_new       rows of a source view newer than the caller's cursor, with a code filter;
//   source_ack       advances that cursor once the caller has handled the rows.
// The cursor is keyed by the caller's Paperclip agent id (the kernel's assertion, never a tool argument), the view and the filter.
// Cursor writes go through the superuser psql path apps-mcp already uses, with values passed as psql variables;
// `readonly` has no write grant.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { WAREHOUSE } from "./database.js";

type View = { time: string; channel?: string; repo?: string; project?: string; tsv?: boolean; skip?: string };
/** One source as its module contributes it to the warehouse's point (modules/warehouse/schemas/sources.json). */
export type Source = { schema: string; about: string; identity?: "users"; module: string; views: ({ name: string; exclude?: { column: string; value: string } } & Omit<View, "skip">)[] };

/**
 * The sources agents read, compiled to config/points/warehouse.json (`sources`; compile refuses a schema contributed twice):
 * those with views. None when the warehouse module is off.
 */
export const SOURCES: Source[] = (() => {
  const file = process.env.WAREHOUSE_POINTS_FILE ?? "/config/points/warehouse.json";
  const list: Partial<Source>[] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).sources ?? []) : [];
  return list.filter((s): s is Source => !!s.views?.length);
})();

/**
 * The views source_new serves and which columns its filters use (tsv: full-text `q`). The schema checks every name as an
 * identifier and an exclude value as a plain word, so the SQL built from them carries nothing a module wrote freely.
 */
export const VIEWS: Record<string, View> = Object.fromEntries(SOURCES.flatMap((s) => s.views.map(({ name, exclude, ...v }) => [
  `${s.schema}.${name}`, { ...v, ...(exclude ? { skip: `${exclude.column} IS DISTINCT FROM '${exclude.value}'` } : {}) },
])));

export interface Filter { channels?: string[]; repos?: string[]; projects?: string[]; q?: string; include_baseline?: boolean }

const ROWS = 200; // warehouse_query row cap
const BYTES = 200_000; // warehouse_query result cap, enforced in SQL (capped below)
// source_new may ask for up to 500 rows, so its page gets a larger byte budget that the documented limit can reach. It
// is still a cap: a page ended by it returns fewer rows and says so (`capped`).
const SOURCE_BYTES = 1_000_000;
const ROW_CHARS = 20_000; // one row's JSON at most (a longer row comes back as {_truncated_row: <its first ROW_CHARS characters>})

/**
 * Wraps a query whose rows are (n, r): r a row's JSON text cut to ROW_CHARS, n its order. Postgres keeps a running byte
 * total and sends r only while it stays within the cap (later rows come back with r null), so no large row or result
 * ever reaches apps-mcp.
 */
const capped = (inner: string, bytes: number) =>
  `SELECT n, CASE WHEN total <= ${bytes} THEN r END AS r FROM (
     SELECT n, r, sum(octet_length(r)) OVER (ORDER BY n ROWS UNBOUNDED PRECEDING) AS total FROM (${inner}) a
   ) b ORDER BY n`;
const rowText = (alias: string) => `left((to_jsonb(${alias}) - 'tsv')::text, ${ROW_CHARS})`;

/** Capped rows back to objects: stops at the first row the byte cap withheld. */
function parseRows(rows: { r: string | null }[]): { rows: Record<string, unknown>[]; cut: boolean } {
  const out: Record<string, unknown>[] = [];
  for (const { r } of rows) {
    if (r == null) return { rows: out, cut: true };
    try {
      out.push(JSON.parse(r));
    } catch {
      out.push({ _truncated_row: r });
    }
  }
  return { rows: out, cut: false };
}

/**
 * source_new's SQL: rows after the cursor (or, with no cursor yet, written in the last day), oldest first, filtered,
 * excluding baseline rows unless asked. Rows younger than 5 seconds wait for the next call, so a writer's transaction
 * that took a lower seq but committed later isn't skipped.
 */
export function newRowsSql(view: string, f: Filter, cursor: number | null, limit: number): { text: string; values: unknown[] } {
  const v = VIEWS[view];
  if (!v) throw new Error(`unknown view ${view} (one of ${Object.keys(VIEWS).join(", ")})`);
  const values: unknown[] = [];
  const p = (x: unknown) => (values.push(x), `$${values.length}`);
  const where = [cursor == null ? `${v.time} > now() - interval '1 day'` : `seq > ${p(cursor)}`, `${v.time} < now() - interval '5 seconds'`];
  if (!f.include_baseline) where.push("NOT baseline");
  if (v.skip) where.push(v.skip);
  for (const [k, col] of [["channels", v.channel], ["repos", v.repo], ["projects", v.project]] as const) {
    const list = f[k];
    if (!list?.length) continue;
    if (!col) throw new Error(`${view} has no ${k} filter`);
    where.push(`${col} = ANY(${p(list)}::text[])`);
  }
  if (f.q) {
    if (!v.tsv) throw new Error(`${view} has no full-text column; q works on ${Object.keys(VIEWS).filter((k) => VIEWS[k]!.tsv).join(", ")}`);
    where.push(`tsv @@ websearch_to_tsquery('simple', ${p(f.q)})`);
  }
  return { text: capped(`SELECT seq AS n, ${rowText("v")} AS r FROM ${view} v WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ${p(limit)}`, SOURCE_BYTES), values };
}

export interface WarehouseDeps {
  pool: Pick<pg.Pool, "connect" | "query">;
  sql: (script: string, vars: Record<string, string>) => Promise<string>; // superuser psql (platform.ts); stdout
}

/**
 * The Fleet Ops detector's two scope lists (`/internal/sources`), from src_meta.ingest_run.
 *   failing: every pass failed for 24 hours, counted from its first failure after its last good pass; recording within 8 days.
 *            A scope needs at least two failed passes since then: one failure with no pass after it is not "every pass has
 *            failed", and that is the shape a scope left behind by a rename has (nothing syncs it any more).
 *   short:   its last two finished passes both fetched fewer records than the source held; recording within 8 days.
 *            Its 8-day cut clause (a newest pass cut with no finish since) covers only a scope whose writer has ever reported
 *            completion in this era (a finished pass, or a total). A writer that never sets either keeps writing rows without
 *            the marker, so it is not cut and is in neither list.
 * Both apply one condition: a scope whose newest pass carries `status = 'retired'` (its source stopped syncing it, e.g. an
 * org dropped from the source's configured list) is in neither list. Its last failure would otherwise stay "latest" for up
 * to 8 days while nothing syncs it; a re-added scope whose latest pass is normal again returns by itself.
 *
 * A `status = 'gap'` row is not a pass: the feed may have missed records, but it neither succeeded nor failed. A `status =
 * 'running'` row is not a pass either: it is the start marker a writer writes before its pass runs, so it neither refreshes
 * `last_ok` nor poses as the scope's latest pass while the pass is still going. Both are left out of every list here — the
 * newest finished row is what a scope's failing/short state is read from, neither is one of the "last two finished passes", and
 * a scope with only such rows (a writer naming a source it has no pass for) is in neither list.
 */
export async function scopeIssues(d: Pick<WarehouseDeps, "pool">): Promise<{ failing: Record<string, unknown>[]; short: Record<string, unknown>[] }> {
  // Each scope's newest row that is not a marker: a gap or a running start row is not a pass, so it neither makes nor clears an
  // incident (a failed feed stays failed through a gap, and a stuck pass stays a failure while it runs). A scope whose only rows
  // are markers has no row here, so it is in neither list. A retired newest pass drops the scope from both lists below.
  const pass = `pass AS (SELECT DISTINCT ON (source, scope) source, scope, error, status, finished_at FROM src_meta.ingest_run WHERE status IS DISTINCT FROM 'gap' AND status IS DISTINCT FROM 'running' ORDER BY source, scope, finished_at DESC)`;
  // A retirement is a cutoff for the scope's history: a re-added scope starts fresh, so failures or completed passes from
  // before its retirement never reopen its key or shorten its pass list (the owner's re-add is a new sync, not an old one).
  const since = `since AS (SELECT source, scope, max(finished_at) AS at FROM src_meta.ingest_run WHERE status = 'retired' GROUP BY source, scope)`;
  // A retired, gap or running row has no error, but it is a marker, not a good pass: it must not count as the scope's last good pass.
  const f = await d.pool.query(
    `WITH ${since}, ok AS (SELECT i.source, i.scope, max(i.finished_at) AS last_ok FROM src_meta.ingest_run i LEFT JOIN since s USING (source, scope) WHERE i.error IS NULL AND i.status IS DISTINCT FROM 'retired' AND i.status IS DISTINCT FROM 'gap' AND i.status IS DISTINCT FROM 'running' AND i.finished_at > COALESCE(s.at, '-infinity') GROUP BY i.source, i.scope),
          fails AS (SELECT i.source, i.scope, count(*) AS n, min(i.finished_at) AS first FROM src_meta.ingest_run i LEFT JOIN since s USING (source, scope) LEFT JOIN ok USING (source, scope) WHERE i.error IS NOT NULL AND i.finished_at > GREATEST(COALESCE(ok.last_ok, '-infinity'), COALESCE(s.at, '-infinity')) GROUP BY i.source, i.scope), ${pass}
     SELECT p.source, p.scope, left(p.error, 500) AS error, ok.last_ok AS since, f.n AS passes
     FROM pass p JOIN fails f USING (source, scope) LEFT JOIN ok USING (source, scope)
     WHERE p.error IS NOT NULL AND p.finished_at > now() - interval '8 days' AND p.status IS DISTINCT FROM 'retired'
       AND f.n >= 2 AND f.first < now() - interval '24 hours'
     ORDER BY p.source, p.scope`,
  );
  // The scope's newest pass (a cut one included), so the completeness key can say what its current state is: when it last
  // ran, whether it finished, and the writer's own reason when it stopped early.
  // `detail` came after the pass counters: a warehouse that has the counters but not `detail` keeps its short scopes, with no
  // cut reason to quote.
  const latest = (detail: boolean) => `latest AS (SELECT DISTINCT ON (i.source, i.scope) i.source, i.scope, i.finished_at AS latest_at, i.finished AS latest_finished, ${detail ? "left(i.detail, 500)" : "NULL::text"} AS detail, left(i.error, 500) AS latest_error
          FROM src_meta.ingest_run i LEFT JOIN since s USING (source, scope)
          WHERE i.status IS DISTINCT FROM 'gap' AND i.status IS DISTINCT FROM 'running' AND i.status IS DISTINCT FROM 'retired' AND i.finished_at > COALESCE(s.at, '-infinity')
          ORDER BY i.source, i.scope, i.finished_at DESC)`;
  // The last finished pass is any finished pass, not only the ones with a total: a finished pass that reported no total still
  // finished, so it is the time the key says the scope last read whole.
  const done = `done AS (SELECT i.source, i.scope, max(i.finished_at) AS last_finished_at
          FROM src_meta.ingest_run i LEFT JOIN since s USING (source, scope)
          WHERE i.error IS NULL AND i.finished IS TRUE AND i.status IS DISTINCT FROM 'gap' AND i.status IS DISTINCT FROM 'running' AND i.status IS DISTINCT FROM 'retired' AND i.finished_at > COALESCE(s.at, '-infinity')
          GROUP BY i.source, i.scope)`;
  // The scope's finished passes that reported a total, newest first: the counts the key quotes are the two that opened it,
  // even when they have aged out of the evidence window (a persistent cut still names them as the last thing it measured).
  const counted = `counted AS (SELECT i.source, i.scope, i.total, i.fetched, i.finished_at, row_number() OVER (PARTITION BY i.source, i.scope ORDER BY i.finished_at DESC) AS n
          FROM src_meta.ingest_run i JOIN pass p USING (source, scope) LEFT JOIN since s USING (source, scope)
          WHERE i.error IS NULL AND i.finished IS TRUE AND i.total IS NOT NULL AND p.status IS DISTINCT FROM 'retired' AND i.status IS DISTINCT FROM 'gap' AND i.status IS DISTINCT FROM 'running' AND i.finished_at > COALESCE(s.at, '-infinity'))`;
  const last = `last AS (SELECT DISTINCT ON (source, scope) source, scope, total, fetched, finished_at AS last_counted_at FROM counted ORDER BY source, scope, finished_at DESC)`;
  // Whether the scope's writer has ever reported completion since its last retirement: a finished pass, or a pass that
  // reported a total. A writer that never sets either writes rows without the marker on every pass, so its newest row is
  // not evidence of a cut and the 8-day clause below must not list it.
  const completes = `completes AS (SELECT l.source, l.scope, EXISTS (SELECT 1 FROM src_meta.ingest_run w WHERE w.source = l.source AND w.scope = l.scope AND (w.finished IS TRUE OR w.total IS NOT NULL) AND w.finished_at > COALESCE(s.at, '-infinity')) AS reports_completion
          FROM latest l LEFT JOIN since s USING (source, scope))`;
  // The two-pass count test: the last two finished passes that reported a total were both short. Its age decides only whether
  // the scope is listed now; a scope that keeps being cut keeps quoting the counts, so the open key still names the records
  // it last measured missing even after they age out of the listing window.
  const recent = `recent AS (SELECT source, scope, count(*) = 2 AND bool_and(fetched < total) AS shortfall, max(finished_at) AS last_short_at FROM counted WHERE n <= 2 GROUP BY source, scope)`;
  // A scope whose newest pass is cut and that has not finished for 8 days stays in the list even without that count history:
  // fresh cut rows that keep arriving are the evidence, so an already-open key cannot disappear while the scope keeps being
  // cut. The clause covers only a scope whose writer reports completion; one that never does writes an unfinished row on
  // every pass without meaning it was cut, so its absence from the counts above is no evidence either.
  // `short` says the last two counted passes were both short: the key quotes its counts as a shortfall only then, whether or
  // not they are recent enough to list the scope on their own.
  const shortSql = (detail: boolean) =>
    `WITH ${since}, ${pass}, ${latest(detail)}, ${done}, ${counted}, ${last}, ${recent}, ${completes}
     SELECT l.source, l.scope, n.total, n.fetched, n.last_counted_at, d.last_finished_at, l.latest_at, l.latest_finished, l.detail, l.latest_error, coalesce(r.shortfall, false) AS short, coalesce(c.reports_completion, false) AS reports_completion
     FROM latest l LEFT JOIN last n USING (source, scope) LEFT JOIN done d USING (source, scope) LEFT JOIN recent r USING (source, scope) LEFT JOIN completes c USING (source, scope)
     WHERE (r.shortfall IS TRUE AND r.last_short_at > now() - interval '8 days')
        OR (c.reports_completion IS TRUE AND l.latest_finished IS FALSE AND l.latest_error IS NULL AND l.latest_at > now() - interval '8 days'
            AND (d.last_finished_at IS NULL OR d.last_finished_at < now() - interval '8 days'))
     ORDER BY l.source, l.scope`;
  // The failing read above already proves the table exists, so a 42703 here is a pass column the provisioner has not added
  // yet. Without `detail` alone the counts still stand; without the counters there are no short-scope claims to make.
  const short = await d.pool
    .query(shortSql(true))
    .catch((err: unknown) => {
      if (!(err instanceof Error && "code" in err && err.code === "42703")) throw err;
      return d.pool.query(shortSql(false)).catch((again: unknown) => {
        if (again instanceof Error && "code" in again && again.code === "42703") return { rows: [] };
        throw again;
      });
    });
  return { failing: f.rows, short: short.rows };
}

/**
 * Each source's last good pass and whether its latest pass failed (`/internal/sources`' `sources`), for the Fleet Steward's
 * source check. Retired scopes are left out: their marker is not a pass, so it may neither pose as a fresh good pass (masking
 * a failed org) nor keep a source whose every scope was retired looking alive. A source with no scope still syncing drops out.
 * A re-added scope's last good pass is counted from its re-add (the retirement cut its history), so a success from before it
 * left the config never delays the alert on its new failures.
 *
 * A `status = 'gap'` or `status = 'running'` row is left out the same way: neither is a pass, so neither may refresh `last_ok`
 * (a gap or a pass still running masking a genuinely dead feed) nor pose as the latest pass (their NULL error would report a
 * failed feed as healthy). A source whose only rows are markers has no scope left and drops out, which is what a marker-only
 * name like the phantom `gmail_feed` is.
 *
 * A security target's own ingest_run row carries that target's finding ("absent from this pass's SBOM inventory"), not a
 * failed pass, so it is neither the source's good pass nor its failure; the CVE `pass` row decides both. A newer success in
 * another security scope (the Zero Wire feed) never reads over a failed pass: a broken scanner that still fetches its feed
 * is exactly the case this check must not hide.
 */
export async function sourceHealth(d: Pick<WarehouseDeps, "pool">): Promise<Record<string, unknown>[]> {
  const r = await d.pool.query(
    `WITH latest AS (SELECT DISTINCT ON (source, scope) source, scope, status, error, finished_at FROM src_meta.ingest_run WHERE status IS DISTINCT FROM 'gap' AND status IS DISTINCT FROM 'running' ORDER BY source, scope, finished_at DESC),
          since AS (SELECT source, scope, max(finished_at) AS at FROM src_meta.ingest_run WHERE status = 'retired' GROUP BY source, scope)
     SELECT i.source, max(i.finished_at) FILTER (WHERE i.error IS NULL AND i.status IS DISTINCT FROM 'retired' AND i.status IS DISTINCT FROM 'gap' AND i.status IS DISTINCT FROM 'running' AND i.finished_at > COALESCE(s.at, '-infinity')
              AND (i.source <> 'security' OR i.scope = 'pass')) AS last_ok,
            CASE WHEN i.source = 'security'
              THEN bool_or(l.error IS NOT NULL) FILTER (WHERE i.scope IN ('pass', 'zerowire'))
              ELSE (array_agg(l.error IS NOT NULL ORDER BY l.finished_at DESC))[1] END AS failing
     FROM src_meta.ingest_run i JOIN latest l USING (source, scope) LEFT JOIN since s USING (source, scope)
     WHERE l.status IS DISTINCT FROM 'retired'
     GROUP BY i.source
     ORDER BY i.source`,
  );
  return r.rows;
}

/** The readonly pool, from the warehouse app's vault dir (apps-mcp's /secrets/apps); undefined while it has no password. */
export function readonlyPool(secretsDir: string): pg.Pool | undefined {
  let password = "";
  try {
    password = readFileSync(`${secretsDir}/warehouse/READONLY_PASSWORD`, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!password) return undefined;
  const pool = new pg.Pool({ host: WAREHOUSE.container, port: WAREHOUSE.port, database: WAREHOUSE.db, user: "readonly", password, max: 4, connectionTimeoutMillis: 10_000 });
  pool.on("error", () => undefined);
  return pool;
}

/**
 * One statement, read-only, 15 s, at most ROWS rows. The extended protocol refuses a second statement. The connection is
 * closed afterwards, never pooled: what the agent's SQL left on its session (a session-level advisory lock, which a ROLLBACK
 * keeps) reaches no later query.
 */
export async function warehouseQuery(d: WarehouseDeps, sql: string): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const body = sql.trim().replace(/;\s*$/, "");
  if (!body) throw new Error("empty query");
  const c = await d.pool.connect();
  try {
    await c.query("BEGIN READ ONLY");
    await c.query("SET LOCAL statement_timeout = '15s'");
    const inner = `SELECT row_number() OVER () AS n, ${rowText("_q")} AS r FROM (${body}\n) _q LIMIT ${ROWS + 1}`;
    const r = await c.query({ text: capped(inner, BYTES), queryMode: "extended" } as pg.QueryConfig);
    const got = parseRows(r.rows.slice(0, ROWS));
    return { rows: got.rows, truncated: got.cut || r.rows.length > ROWS || got.rows.some((x) => "_truncated_row" in x) };
  } finally {
    // ignore: the rollback of a failed write; the write's own error is handled around it
    await c.query("ROLLBACK").catch(() => undefined);
    c.release(true);
  }
}

/**
 * The cursor a read keeps: '' unfiltered, else a hash of its scopes and words, so acking a filtered read never moves
 * another read's cursor past rows that filter didn't return. include_baseline only adds rows, so it isn't part of it.
 */
function filterKey(f: Filter): string {
  const list = (x?: string[]) => [...new Set(x ?? [])].sort();
  const n = { channels: list(f.channels), repos: list(f.repos), projects: list(f.projects), q: f.q?.trim() ?? "" };
  if (!n.channels.length && !n.repos.length && !n.projects.length && !n.q) return "";
  return createHash("sha256").update(JSON.stringify(n)).digest("hex").slice(0, 16);
}
/** A cursor token: the seq, then `.<filter key>` for a filtered read. */
const TOKEN = /^(\d{1,18})(?:\.([0-9a-f]{16}))?$/;

/**
 * Refuses scope values (channels, repos, projects) with no row in the view's source: a guessed name would read nothing
 * and say nothing. A changes view has rows only for changed entities, so every view of the same source counts.
 */
async function checkScopes(d: WarehouseDeps, view: string, f: Filter): Promise<void> {
  const schema = view.slice(0, view.indexOf("."));
  const bad: string[] = [];
  for (const [k, field] of [["channels", "channel"], ["repos", "repo"], ["projects", "project"]] as const) {
    const want = [...new Set(f[k] ?? [])];
    if (!want.length) continue;
    const homes = Object.entries(VIEWS).filter(([n, v]) => n.startsWith(`${schema}.`) && v[field]).map(([n, v]) => [n, v[field]!] as const);
    const missing = await d.pool.query(`SELECT u FROM unnest($1::text[]) u WHERE ${homes.map(([n, c]) => `NOT EXISTS (SELECT 1 FROM ${n} WHERE ${c} = u)`).join(" AND ")}`, [want]);
    const all = homes.map(([n, c]) => `SELECT ${c} AS s FROM ${n}`).join(" UNION ");
    for (const { u } of missing.rows.slice(0, 5) as { u: string }[]) {
      // Suggest values sharing the last part of the name (acme/bridge → bridge/bridge), else a few that exist.
      const like = `%${u.split("/").pop()!.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
      const near = await d.pool.query(`SELECT s FROM (${all}) x WHERE s ILIKE $1 ORDER BY s LIMIT 6`, [like]);
      const some = near.rows.length ? near.rows : (await d.pool.query(`SELECT s FROM (${all}) x WHERE s IS NOT NULL ORDER BY s LIMIT 10`)).rows;
      bad.push(`${u} (${near.rows.length ? "did you mean" : "some that exist:"} ${some.map((r: { s: string }) => r.s).join(", ")})`);
    }
    if (missing.rows.length > 5) bad.push(`and ${missing.rows.length - 5} more`);
  }
  if (bad.length) throw new Error(`${view}: nothing ingested for ${bad.join("; ")}. Filter only by values that exist (look them up with warehouse_query); nothing was read.`);
}

export async function sourceNew(d: WarehouseDeps, agentId: string, view: string, f: Filter, limit: number) {
  const key = filterKey(f);
  newRowsSql(view, f, null, limit); // the view and its filters exist, before their values are looked up
  await checkScopes(d, view, f);
  // A filtered read starts after the later of its own cursor and the unfiltered one (whose reads covered every scope), or a
  // day back.
  const cur = await d.pool.query("SELECT filter_key, seq FROM src_meta.cursor WHERE agent_id = $1 AND view = $2 AND filter_key IN ('', $3)", [agentId, view, key]);
  // A view's rows are never deleted, so its seq only grows: a stored cursor past the newest seq cannot be a read position
  // in this view (a cursor from before a seq reset, or from another column), and would keep `seq > cursor` false forever.
  const top = await d.pool.query(`SELECT max(seq) AS seq FROM ${view}`);
  const newest = top.rows[0]?.seq == null ? null : Number(top.rows[0].seq);
  const stored = cur.rows.length ? Math.max(...cur.rows.map((r) => Number(r.seq))) : null;
  const cursor = stored != null && (newest == null || stored > newest) ? null : stored;
  const q = newRowsSql(view, f, cursor, limit);
  const r = await d.pool.query(q.text, q.values);
  const got = parseRows(r.rows);
  const last = got.rows.length ? r.rows[got.rows.length - 1].n : undefined; // n = the row's seq
  const seq = last != null ? String(last) : cursor != null ? String(cursor) : null;
  return {
    rows: got.rows,
    // Ack this once the rows are handled; the next call with the same filter starts after it.
    cursor: seq != null && key ? `${seq}.${key}` : seq,
    // True when the page is smaller than `limit` because the size guard withheld its remaining rows.
    capped: got.cut,
    byte_cap: SOURCE_BYTES,
    more: got.cut || r.rows.length === limit,
  };
}

export async function sourceAck(d: WarehouseDeps, agentId: string, view: string, cursor: string): Promise<{ view: string; cursor: string }> {
  if (!VIEWS[view]) throw new Error(`unknown view ${view}`);
  const m = TOKEN.exec(cursor);
  if (!m) throw new Error("cursor must be the cursor source_new returned");
  // A cursor past the view's newest row is not a position in it (a seq reset, or a timestamp acked as a cursor): refuse it,
  // so a bad ack can't wedge the read again.
  const top = await d.pool.query(`SELECT max(seq) AS seq FROM ${view}`);
  const newest = top.rows[0]?.seq == null ? null : Number(top.rows[0].seq);
  if (newest == null || Number(m[1]) > newest) throw new Error(`cursor is past the newest row in ${view}; pass the cursor source_new returned`);
  await d.sql(
    // Move forward, but never store a position past the view's newest row: a cursor that is already past it (a seq reset
    // or a foreign value) is replaced by this ack, so the next read resumes from real rows instead of staying stuck.
    `INSERT INTO src_meta.cursor (agent_id, view, filter_key, seq) VALUES (:'agent', :'view', :'key', :'seq'::bigint)
     ON CONFLICT (agent_id, view, filter_key) DO UPDATE SET seq = CASE
       WHEN src_meta.cursor.seq > (SELECT COALESCE(max(seq), 0) FROM ${view}) THEN EXCLUDED.seq
       ELSE GREATEST(src_meta.cursor.seq, EXCLUDED.seq) END, updated_at = now();`,
    { agent: agentId, view, key: m[2] ?? "", seq: m[1]! },
  );
  return { view, cursor };
}

/**
 * Security Watch's verdict (src_security.verdict, shown on the findings view while the finding is unchanged), over one
 * finding or a group it verified together: explicit finding ids, or the exact package + version + vuln_id scope (optionally
 * narrowed by target). The rows' current severity, fix and presence are copied in by the statement itself, so a verdict
 * lapses when they change.
 */
export interface FindingScope {
  finding_id?: string;
  finding_ids?: string[];
  package?: string;
  version?: string;
  vuln_id?: string;
  targets?: string[];
}

/** One call records one verdict a person can read and audit: a group over this many rows is refused, not swept in. */
export const VERDICT_MAX_IDS = 200;

const scopeText = (s: FindingScope) => `${s.package} ${s.version} ${s.vuln_id}${s.targets?.length ? ` on ${s.targets.join(", ")}` : ""}`;

/** The concrete finding ids a scope names: validated ids checked to exist, or the exact scope resolved in SQL. */
async function resolveFindings(d: Pick<WarehouseDeps, "pool">, s: FindingScope): Promise<string[]> {
  const explicit = s.finding_id != null ? [s.finding_id] : s.finding_ids;
  const scoped = s.package != null || s.version != null || s.vuln_id != null;
  if (s.finding_id != null && s.finding_ids) throw new Error("give finding_id or finding_ids, not both");
  if (explicit && scoped) throw new Error("give finding_id / finding_ids, or a package + version + vuln_id scope, not both");
  if (scoped && !(s.package != null && s.version != null && s.vuln_id != null)) throw new Error("an exact scope needs package, version and vuln_id together");
  if (s.targets && !scoped) throw new Error("targets narrows the package + version + vuln_id scope; give that scope too");
  if (s.targets?.length === 0) throw new Error("targets is empty; drop it or name the targets to narrow the scope to");
  if (explicit) {
    const ids = [...new Set(explicit)];
    if (ids.length > VERDICT_MAX_IDS) throw new Error(`${ids.length} finding ids is over the ${VERDICT_MAX_IDS} one call may record; split the group`);
    // The readonly pool reaches the curated view, not the private base table.
    const r = await d.pool.query("SELECT finding_id FROM src_security.findings WHERE finding_id = ANY($1::text[])", [ids]);
    const have = new Set(r.rows.map((x) => String(x.finding_id)));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) throw new Error(`no finding ${missing.join(", ")}`);
    return ids;
  }
  if (!scoped) throw new Error("give finding_id, finding_ids, or package + version + vuln_id");
  const values: unknown[] = [s.package, s.version, s.vuln_id];
  let where = "package = $1 AND version = $2 AND vuln_id = $3";
  if (s.targets?.length) {
    values.push(s.targets);
    where += ` AND target = ANY($${values.length}::text[])`;
  }
  // count(*) OVER () counts the whole match before LIMIT, so a refusal can name how many rows the scope reaches.
  const r = await d.pool.query(`SELECT finding_id, count(*) OVER () AS total FROM src_security.findings WHERE ${where} ORDER BY finding_id LIMIT ${VERDICT_MAX_IDS + 1}`, values);
  const total = Number(r.rows[0]?.total ?? 0);
  if (!total) throw new Error(`no finding matches ${scopeText(s)}`);
  if (total > VERDICT_MAX_IDS) throw new Error(`${total} findings match ${scopeText(s)}, over the ${VERDICT_MAX_IDS} one call may record; narrow it with targets or finding_ids`);
  return r.rows.map((x) => String(x.finding_id));
}

export async function findingVerdict(d: WarehouseDeps, agentName: string, scope: FindingScope, verdict: "not-affected" | "confirmed", reason: string) {
  const ids = await resolveFindings(d, scope);
  // One INSERT over every resolved id: one statement, so the group's verdicts land together or not at all.
  await d.sql(
    `INSERT INTO src_security.verdict (finding_id, verdict, reason, by_agent, at_severity, at_fixed_version, at_fix_state, at_present)
     SELECT finding_id, :'verdict', :'reason', :'agent', severity, fixed_version, fix_state, present FROM src_security.finding WHERE finding_id IN (SELECT value FROM jsonb_array_elements_text(:'ids'::jsonb))
     ON CONFLICT (finding_id) DO UPDATE SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, by_agent = EXCLUDED.by_agent, decided_at = now(),
       at_severity = EXCLUDED.at_severity, at_fixed_version = EXCLUDED.at_fixed_version, at_fix_state = EXCLUDED.at_fix_state, at_present = EXCLUDED.at_present;`,
    { ids: JSON.stringify(ids), verdict, reason, agent: agentName },
  );
  return { finding_ids: ids, count: ids.length, verdict };
}

/** Every readable source view with its columns (through the read-only login), for the owner's Claude's build guide. */
export async function sourceViews(d: Pick<WarehouseDeps, "pool">): Promise<{ source: string; about: string; views: { name: string; columns: string[] }[] }[]> {
  const names = Object.keys(VIEWS);
  if (!names.length) return [];
  const r = await d.pool.query("SELECT table_schema || '.' || table_name AS v, column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema || '.' || table_name = ANY($1::text[]) ORDER BY table_schema, table_name, ordinal_position", [names]);
  const cols = new Map<string, string[]>();
  for (const x of r.rows as { v: string; c: string; t: string }[]) cols.set(x.v, [...(cols.get(x.v) ?? []), `${x.c} ${x.t}`]);
  return SOURCES.map((s) => ({ source: s.schema.replace(/^src_/, ""), about: s.about, views: s.views.map((v) => ({ name: v.name, columns: cols.get(`${s.schema}.${v.name}`) ?? [] })) }));
}

// Small: the owner MCP fences every string of the reply on its own, which adds to its size.
const SAMPLE = { rows: 10, field: 200, bytes: 3000 };
/** A few of a view's newest real rows, capped small (rows, field length, total bytes): the owner's Claude builds against real data. Rows are untrusted data. */
export async function sourceSample(d: WarehouseDeps, source: string, view: string, limit: number): Promise<{ view: string; rows: Record<string, unknown>[]; truncated: boolean }> {
  const schema = source.startsWith("src_") ? source : `src_${source}`;
  const key = `${schema}.${view}`;
  const v = VIEWS[key];
  if (!v) throw new Error(`no readable view ${key}; views of ${schema}: ${SOURCES.filter((s) => s.schema === schema).flatMap((s) => s.views.map((x) => x.name)).join(", ") || "none (no such source)"}`);
  const n = Math.max(1, Math.min(SAMPLE.rows, Math.trunc(limit) || 5));
  const r = await warehouseQuery(d, `SELECT * FROM ${key}${v.skip ? ` WHERE ${v.skip}` : ""} ORDER BY ${v.time} DESC LIMIT ${n}`);
  let truncated = r.truncated;
  // A structured value (a JSON column) is clipped as its text, so no field outgrows the budget.
  const clip = (x: unknown) => {
    const t = x !== null && typeof x === "object" ? JSON.stringify(x) : x;
    return typeof t === "string" && t.length > SAMPLE.field ? ((truncated = true), `${t.slice(0, SAMPLE.field)}…`) : t;
  };
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const row of r.rows.slice(0, n)) {
    const out = Object.fromEntries(Object.entries(row).map(([k, x]) => [k, clip(x)]));
    const size = JSON.stringify(out).length;
    // A row that doesn't fit is left out (a later, smaller one may).
    if (bytes + size > SAMPLE.bytes) { truncated = true; continue; }
    bytes += size;
    rows.push(out);
  }
  return { view: key, rows, truncated };
}
