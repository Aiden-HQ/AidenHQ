import type { HostApi } from "@aidenhq/core-sdk";
import { z, isMap } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { Refused, pageRows, parse, who } from "./util.ts";

// The warehouse tools: every source view is readable by every agent granted them, as the
// agents' reader login (the kernel's `warehouse.read`), whose grants are the real control. `source_new` and `source_ack` keep
// each agent's own cursor over a view (`seq` allocated in commit order, so `seq > cursor` never misses a late commit).

const ROWS = 200;
const BYTES = 200_000;
// What a source_new page reads from the warehouse, and the part of it the answer keeps: the model keeps 16,000 characters of a
// tool result (core's TOOL_RESULT_MAX), cut from the end, so the delivered page is bounded here, before its cursor is
// computed, and the cursor names the last row actually delivered. A row is cut to SOURCE_ROW_CHARS, which always fits the
// page. SOURCE_BYTES is the internal fetch guard: it keeps a large result out of the worker, and PAGE_CHARS is the page the
// caller reads.
const SOURCE_BYTES = 40_000;
const SOURCE_ROW_CHARS = 3_000;
const PAGE_CHARS = 12_000;
// A warehouse_query row's JSON is cut here, so one row (escaped, if cut) and its continuation always fit what the model reads.
const ROW_CHARS = 6_000;
const SCHEMA_PART = "src_[a-z0-9_]+";
const VIEW_PART = "[a-z_][a-z0-9_]*";
const VIEW = new RegExp(`^(${SCHEMA_PART})\\.(${VIEW_PART})$`);
export const SOURCE_VIEW_MAX = 100;
// `<view>:<seq>[.<filter>]`: a view up to SOURCE_VIEW_MAX characters, an 18-digit seq and a 16-hex filter key.
export const SOURCE_CURSOR_MAX = SOURCE_VIEW_MAX + 1 + 18 + 1 + 16;
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;
const rowText = (alias: string, chars = ROW_CHARS) => `left((to_jsonb(${alias}) - 'tsv')::text, ${chars})`;
// Wraps a query whose rows are (n, r): r a row's JSON text, n its order. Postgres keeps a running byte total and sends r only
// while it stays within the cap (later rows come back with r null), so no large result ever reaches the worker. `keepFirst`
// sends the first row whatever its size, so a batch always makes progress (a row cannot be split, so one call may overshoot).
const capped = (inner: string, bytes: number, keepFirst = false) =>
  `SELECT n, CASE WHEN ${keepFirst ? "total = octet_length(r) OR " : ""}total <= ${bytes} THEN r END AS r FROM (
     SELECT n, r, sum(octet_length(r)) OVER (ORDER BY n ROWS UNBOUNDED PRECEDING) AS total FROM (${inner}) a
   ) b ORDER BY n`;

const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())), not_kept: z.array(z.string()).default([]) });
const answer = async (ctx: HostApi, sql: string, params: unknown[] = [], searchPath?: string[]) => Rows.parse(await ctx.host("warehouse.read", { sql, params, ...(searchPath ? { search_path: searchPath } : {}) }));
const read = async (...a: Parameters<typeof answer>) => (await answer(...a)).rows;
// Said beside an empty answer, so an agent never takes a copy nobody set up for lost data to restore.
const notKept = (schemas: string[]) => (schemas.length ? `${schemas.join(", ")} ${schemas.length > 1 ? "hold" : "holds"} nothing because the owner keeps no saved copy of ${schemas.length > 1 ? "them" : "it"} here. That is a choice, not a fault: nothing to repair, monitor or propose. Read the source live with its own tools.` : undefined);
// The apps platform's own schema, where the people tables live: agents' SQL finds `people_identities` there unqualified.
async function ownSchema(ctx: HostApi): Promise<string> {
  const r = await ctx.db.query("select current_schema() as s");
  return z.string().parse(r.rows[0]?.s);
}

/** Capped rows back to objects: stops at the first row the byte cap withheld. */
function parseRows(rows: { r?: unknown }[]): { rows: Record<string, unknown>[]; cut: boolean } {
  const out: Record<string, unknown>[] = [];
  for (const { r } of rows) {
    if (typeof r !== "string") return { rows: out, cut: true };
    try {
      const v: unknown = JSON.parse(r);
      out.push(isMap(v) ? v : { _truncated_row: r });
    } catch {
      out.push({ _truncated_row: r });
    }
  }
  return { rows: out, cut: false };
}

const Query = z.strictObject({ sql: z.string().min(1).max(20_000), limit: z.number().int().min(1).max(500).optional(), cursor: z.number().int().min(0).optional() });

/** One read-only SELECT on the shared warehouse: 15 s, whole rows up to about 4k characters a reply, from `cursor` on. */
export async function warehouseQuery(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(Query, input, "warehouse_query");
  const body = a.sql.trim().replace(/;\s*$/, "");
  if (!body) throw new Refused("empty query");
  // The cursor is applied before the row and byte caps, so every row of the result is reachable; the first row always comes.
  const from = a.cursor ?? 0;
  const inner = `SELECT row_number() OVER () AS n, ${rowText("_q")} AS r FROM (${body}\n) _q OFFSET ${from} LIMIT ${ROWS + 1}`;
  const path = [await ownSchema(ctx), "src_meta"];
  const { rows: raw, not_kept } = await answer(ctx, capped(inner, BYTES, true), [], path).catch(async (e: unknown) => {
    const why = e instanceof Error ? e.message : String(e);
    // ignore: without the list, the query's own error is the answer
    const exists = await whatExists(ctx, body, why).catch(() => undefined);
    throw exists ? new Refused(`${why}. ${exists}`.slice(0, HINT_CHARS)) : e;
  });
  const note = notKept(not_kept);
  const got = parseRows(raw.slice(0, ROWS));
  const page = pageRows(got.rows, { ...(a.limit ? { limit: a.limit } : {}) });
  const next = from + page.rows.length;
  const more = page.rows.length < got.rows.length || got.cut || raw.length > ROWS;
  return { rows: page.rows, ...(note ? { note } : {}), truncated: page.rows.some((x) => "_truncated_row" in x), ...(more ? { more: `more rows: call again with cursor ${next}` } : {}) };
}

// ---- Source streams ----

type Stream = { schema: string; view: string; cols: Set<string> };
// The views the reader can see in one source schema (the grants are the control), one row per view with its columns. Asked for
// one schema at a time, so a long column list never meets the read's row cap.
async function columnsOf(ctx: HostApi, schema: string): Promise<Map<string, Set<string>>> {
  const rows = await read(ctx, `SELECT table_name AS v, array_agg(column_name::text ORDER BY ordinal_position) AS c FROM information_schema.columns WHERE table_schema = $1 GROUP BY table_name ORDER BY table_name`, [schema]);
  return new Map(rows.map((r) => [z.string().parse(r.v), new Set(z.array(z.string()).parse(r.c))]));
}
// A stream is a view with `seq`.
async function viewsOf(ctx: HostApi, schema: string): Promise<Map<string, Stream>> {
  const streams = [...(await columnsOf(ctx, schema))].filter(([, cols]) => cols.has("seq"));
  return new Map(streams.map(([view, cols]) => [`${schema}.${view}`, { schema, view, cols }]));
}

const HINT_CHARS = 2_000;
const NAMED = new RegExp(`\\b${SCHEMA_PART}\\.${VIEW_PART}`, "g");
/** What is there, when Postgres says a query named a source view or a column that is not: the schema's views, or the columns of the source views the query names. */
async function whatExists(ctx: HostApi, sql: string, why: string): Promise<string | undefined> {
  const schema = /^relation "(src_[a-z0-9_]+)\.[^"]*" does not exist/.exec(why)?.[1];
  if (schema) {
    const views = [...(await columnsOf(ctx, schema)).keys()];
    return views.length ? `${schema} has ${views.join(", ")}` : `no readable ${schema}: is the source on?`;
  }
  if (!/^column .+ does not exist/.test(why)) return undefined;
  const out: string[] = [];
  for (const name of [...new Set(sql.replaceAll('"', "").toLowerCase().match(NAMED))].slice(0, 4)) {
    const [s = "", view = ""] = name.split(".");
    const cols = (await columnsOf(ctx, s)).get(view);
    if (cols) out.push(`${name} has ${[...cols].join(", ")}`);
  }
  return out.length ? out.join("; ") : undefined;
}
export async function pick(ctx: HostApi, name: string): Promise<{ stream: Stream; siblings: Map<string, Stream> }> {
  const m = VIEW.exec(name);
  if (!m?.[1]) throw new Refused("view is a source view as schema.view, like src_github.issues");
  const siblings = await viewsOf(ctx, m[1]);
  const stream = siblings.get(name);
  if (!stream) {
    const some = siblings.size ? [...siblings.keys()].sort() : [];
    throw new Refused(`unknown view ${name} (${some.length ? `${m[1]} has ${some.join(", ")}` : `no readable ${m[1]}: is the source on?`})`);
  }
  return { stream, siblings };
}

export const Filter = z.object({
  channels: z.array(z.string().max(30)).max(200).optional(),
  repos: z.array(z.string().max(140)).max(200).optional(),
  projects: z.array(z.string().max(140)).max(200).optional(),
  q: z.string().max(500).optional(),
  include_baseline: z.boolean().optional(),
});
export type Filter = z.infer<typeof Filter>;
// The column each filter reads: the first of these the view has (a view's filter columns follow the sources' own names for a
// chat, a repository and a project-like scope). A view with none has no such filter.
const COLUMNS = {
  channels: ["channel_id", "chat_id", "chat_jid", "channel"],
  repos: ["repo"],
  projects: ["project", "space", "team", "workspace", "pipeline", "container", "target", "scope", "type"],
} as const;
const FILTERS = (["channels", "repos", "projects"] as const).map((k) => [k, COLUMNS[k]] as const);
const columnOf = (s: Stream, candidates: readonly string[]) => candidates.find((c) => s.cols.has(c));
// The column a first read looks back a day on.
const timeOf = (s: Stream) => ["ingested_at", "observed_at", "updated_at"].find((c) => s.cols.has(c));

// A GitHub board key (`owner/number`) has a case-insensitive owner and a numeric board number: match a filter on the
// canonical stored key whichever casing the caller uses. Other project-like values (a Jira key, a space key) stay exact.
const canonicalProject = (v: string): string => {
  const at = v.indexOf("/");
  return at > 0 && /^\d+$/.test(v.slice(at + 1)) ? `${v.slice(0, at).toLowerCase()}${v.slice(at)}` : v;
};
const filterValues = (s: Stream, k: (typeof FILTERS)[number][0], list: readonly string[] | undefined): string[] => {
  const values = [...(list ?? [])];
  return k === "projects" && s.schema === "src_github" ? values.map(canonicalProject) : values;
};

const hashFilter = (n: { channels: string[]; repos: string[]; projects: string[]; q: string }): string => {
  if (!n.channels.length && !n.repos.length && !n.projects.length && !n.q) return "";
  return createHash("sha256").update(JSON.stringify(n)).digest("hex").slice(0, 16);
};

/** The cursor a read keeps: '' unfiltered, else a hash of its scopes and words (include_baseline only adds rows, so it is no part of it). GitHub project scopes hash their canonical key, so either owner casing is one cursor. */
function filterKey(s: Stream, f: Filter): string {
  const list = (k: (typeof FILTERS)[number][0], x?: string[]) => [...new Set(filterValues(s, k, x))].sort();
  return hashFilter({ channels: list("channels", f.channels), repos: list("repos", f.repos), projects: list("projects", f.projects), q: f.q?.trim() ?? "" });
}

/** The key a GitHub project filter kept before canonicalization, so an existing mixed-case cursor still applies. */
const rawFilterKey = (f: Filter): string => {
  const list = (x?: string[]) => [...new Set(x ?? [])].sort();
  return hashFilter({ channels: list(f.channels), repos: list(f.repos), projects: list(f.projects), q: f.q?.trim() ?? "" });
};

/** The filter's cursor key and every key a read starts from: its own, the pre-canonical spelling when it differs, and the unfiltered one. */
export function cursorKeys(s: Stream, f: Filter): { key: string; keys: string[] } {
  const key = filterKey(s, f);
  const raw = s.schema === "src_github" && (f.projects ?? []).some((v) => canonicalProject(v) !== v) ? rawFilterKey(f) : key;
  return { key, keys: [...new Set(["", key, raw])] };
}
const TOKEN = new RegExp(`^(${SCHEMA_PART}\\.${VIEW_PART}):(\\d{1,18})(?:\\.([0-9a-f]{16}))?$`);
/** The cursor token names the view that issued it and its filter key, so source_ack can bind a cursor to that view and filter. */
export function cursorToken(view: string, seq: string, key: string): string {
  return `${view}:${seq}${key ? `.${key}` : ""}`;
}

/** The WHERE of a read: after the cursor (or, with none yet, ingested in the last day), filtered, baseline rows left out unless asked. */
function whereOf(s: Stream, f: Filter, cursor: number | null, p: (x: unknown) => string): string {
  const where: string[] = [];
  const time = timeOf(s);
  if (cursor !== null) where.push(`seq > ${p(cursor)}`);
  else if (time) where.push(`${ident(time)} > now() - interval '1 day'`);
  if (s.cols.has("baseline") && !f.include_baseline) where.push("NOT baseline");
  for (const [k, candidates] of FILTERS) {
    const list = f[k];
    if (!list?.length) continue;
    const col = columnOf(s, candidates);
    if (!col) throw new Refused(`${s.schema}.${s.view} has no ${k} filter (it needs a ${candidates.join(", ")} column)`);
    where.push(`${ident(col)} = ANY(${p(filterValues(s, k, list))}::text[])`);
  }
  if (f.q) {
    if (!s.cols.has("tsv")) throw new Refused(`${s.schema}.${s.view} has no full-text column; q works on views with a tsv column`);
    where.push(`tsv @@ websearch_to_tsquery('simple', ${p(f.q)})`);
  }
  return where.length ? `WHERE ${where.join(" AND ")}` : "";
}

/** Rows after the cursor (or, with none yet, ingested in the last day), oldest first, filtered, baseline rows left out unless asked. */
function newRowsSql(s: Stream, f: Filter, cursor: number | null, limit: number): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const p = (x: unknown) => (values.push(x), `$${values.length}`);
  const view = `${ident(s.schema)}.${ident(s.view)}`;
  return { text: capped(`SELECT seq AS n, ${rowText("v", SOURCE_ROW_CHARS)} AS r FROM ${view} v ${whereOf(s, f, cursor, p)} ORDER BY seq LIMIT ${p(limit)}`, SOURCE_BYTES), values };
}

// A row bigger than the whole export file cannot be written, so it is marked for the kernel to refuse with the way past it
// (source_new and an ack); every smaller row is exported whole, however large, so one big row never stalls the batch.
const EXPORT_ROW_BYTES = 32 * 1024 * 1024;

/**
 * A bulk export's rows: whole rows after the cursor, oldest first, filtered, at most `limit` of them and about `bytes` of row
 * JSON. The byte cap ends at a row boundary (a later row comes back with `r` null), so the caller's last written seq is the
 * cursor and no row inside it is skipped; the first row always comes, so a batch never stalls.
 */
export function exportRowsSql(o: { s: Stream; f: Filter; cursor: number | null; limit: number; bytes: number }): { text: string; values: unknown[] } {
  const { s, f, cursor, limit, bytes } = o;
  const values: unknown[] = [];
  const p: (x: unknown) => string = (x) => (values.push(x), `$${values.length}`);
  const view = `${ident(s.schema)}.${ident(s.view)}`;
  const rows = `SELECT seq AS n, (to_jsonb(v) - 'tsv')::text AS t FROM ${view} v ${whereOf(s, f, cursor, p)} ORDER BY seq LIMIT ${p(limit)}`;
  const inner = `SELECT n, CASE WHEN octet_length(t) >= ${EXPORT_ROW_BYTES} THEN jsonb_build_object('_export_oversize_seq', n)::text ELSE t END AS r FROM (${rows}) x`;
  return { text: capped(inner, bytes, true), values };
}

/** The position a read of `view` under `keys` starts after, and the view's newest seq: the later of the filter's own cursors and the unfiltered one, unless a stored one is past the newest row (a seq reset). */
export async function readCursor(ctx: HostApi, o: { agent: string; s: Stream; view: string; keys: string[] }): Promise<{ cursor: number | null; newest: number | null }> {
  const { agent, s, view, keys } = o;
  const cur = await ctx.db.query("select seq from cursors where agent = $1 and view = $2 and filter_key = ANY($3::text[])", [agent, view, keys]);
  const top = await read(ctx, `SELECT max(seq) AS seq FROM ${ident(s.schema)}.${ident(s.view)}`);
  const newest = top[0]?.seq == null ? null : Number(top[0].seq);
  const stored = cur.rows.length ? Math.max(...cur.rows.map((r) => Number(r.seq))) : null;
  return { cursor: stored !== null && (newest === null || stored > newest) ? null : stored, newest };
}

/** Records the last row an export wrote, so one source_ack of its cursor is accepted: a file is complete before this runs, so an interrupted export never moves it. */
export async function recordServed(ctx: HostApi, o: { agent: string; view: string; key: string; seq: number; newest: number | null }): Promise<void> {
  const { agent, view, key, seq, newest } = o;
  // A read can only move this position up; one above the view's newest row is from a seq reset and is replaced.
  await ctx.db.query(
    `insert into served_cursors (agent, view, filter_key, seq) values ($1, $2, $3, $4::bigint)
     on conflict (agent, view, filter_key) do update set seq = case when served_cursors.seq > $5::bigint then excluded.seq else greatest(served_cursors.seq, excluded.seq) end, updated_at = now()`,
    [agent, view, key, seq, newest],
  );
}

/** Refuses scope values with no row in the view's source: a guessed name would read nothing and say nothing. */
export async function checkScopes(ctx: HostApi, s: Stream, f: Filter, siblings: Map<string, Stream>): Promise<void> {
  const bad: string[] = [];
  for (const [k, candidates] of FILTERS) {
    const want = [...new Set(f[k] ?? [])];
    if (!want.length) continue;
    const match = filterValues(s, k, want);
    // A changes view has rows only for changed entities, so every view of the same source counts.
    const homes = [...siblings.values()].flatMap((x) => {
      const col = columnOf(x, candidates);
      return col ? [{ ...x, col }] : [];
    });
    const exists = (u: string) => homes.map((h) => `EXISTS (SELECT 1 FROM ${ident(h.schema)}.${ident(h.view)} WHERE ${ident(h.col)} = ${u})`).join(" OR ");
    const missing = homes.length ? await read(ctx, `SELECT u FROM unnest($1::text[]) u WHERE NOT (${exists("u")})`, [match]) : match.map((u) => ({ u }));
    const every = homes.map((h) => `SELECT ${ident(h.col)} AS s FROM ${ident(h.schema)}.${ident(h.view)}`).join(" UNION ");
    for (const m of missing.slice(0, 5)) {
      const key = z.string().parse(m.u);
      const u = want.find((v) => filterValues(s, k, [v])[0] === key) ?? key;
      const like = `%${(key.split("/").pop() ?? key).toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
      const near = every ? await read(ctx, `SELECT s FROM (${every}) x WHERE s ILIKE $1 ORDER BY s LIMIT 6`, [like]) : [];
      const some = near.length ? near : every ? await read(ctx, `SELECT s FROM (${every}) x WHERE s IS NOT NULL ORDER BY s LIMIT 10`) : [];
      bad.push(`${u} (${near.length ? "did you mean" : "some that exist:"} ${some.map((r) => String(r.s)).join(", ")})`);
    }
    if (missing.length > 5) bad.push(`and ${missing.length - 5} more`);
  }
  const any = bad.length ? await answer(ctx, `SELECT 1 FROM ${ident(s.schema)}.${ident(s.view)} LIMIT 1`) : undefined;
  const none = any && !any.rows.length ? notKept(any.not_kept) : undefined;
  if (none) throw new Refused(none);
  if (bad.length) throw new Refused(`${s.schema}.${s.view}: nothing ingested for ${bad.join("; ")}. Filter only by values that exist (look them up with warehouse_query); nothing was read.`);
}

const NewArgs = Filter.extend({ view: z.string().max(SOURCE_VIEW_MAX), limit: z.number().int().min(1).max(500).optional() }).strict();

/** Rows of a view new since the caller's own cursor for that filter; the caller acks the returned cursor once the rows are handled. */
export async function sourceNew(input: unknown, ctx: HostApi): Promise<unknown> {
  const { view, limit: asked, ...filter } = parse(NewArgs, input, "source_new");
  const limit = asked ?? 100;
  const agent = (await who(ctx)).key;
  const { stream: s, siblings } = await pick(ctx, view);
  const canonical = `${s.schema}.${s.view}`;
  const { key, keys } = cursorKeys(s, filter);
  newRowsSql(s, filter, null, limit);
  // A view may keep a null tsv column only so views over it keep working (it has rows, none searchable): q on it would read nothing and say nothing.
  if (filter.q && (await read(ctx, `SELECT EXISTS (SELECT 1 FROM ${ident(s.schema)}.${ident(s.view)}) AND NOT EXISTS (SELECT 1 FROM ${ident(s.schema)}.${ident(s.view)} WHERE tsv IS NOT NULL) AS never`))[0]?.never) throw new Refused(`${s.schema}.${s.view} has no full-text column; q works on views with a tsv column`);
  await checkScopes(ctx, s, filter, siblings);
  // A filtered read starts after the later of its own cursor and the unfiltered one (whose reads covered every scope), or a day back.
  const cur = await ctx.db.query("select seq from cursors where agent = $1 and view = $2 and filter_key = ANY($3::text[])", [agent, canonical, keys]);
  // A view's rows are never deleted, so its seq only grows: a stored cursor past the newest seq cannot be a read position
  // in this view, and would keep `seq > cursor` false forever.
  const top = await read(ctx, `SELECT max(seq) AS seq FROM ${ident(s.schema)}.${ident(s.view)}`);
  const newest = top[0]?.seq == null ? null : Number(top[0].seq);
  const stored = cur.rows.length ? Math.max(...cur.rows.map((r) => Number(r.seq))) : null;
  const cursor = stored !== null && (newest === null || stored > newest) ? null : stored;
  const q = newRowsSql(s, filter, cursor, limit);
  const { rows: raw, not_kept } = await answer(ctx, q.text, q.values);
  const note = notKept(not_kept);
  const parsed = parseRows(raw);
  // Rows are kept while the page stays within PAGE_CHARS (the first always is): the rest come on the next read, after the ack.
  let kept = 0;
  for (let size = 0; kept < parsed.rows.length; kept++) {
    size += JSON.stringify(parsed.rows[kept]).length + 1;
    if (kept > 0 && size > PAGE_CHARS) break;
  }
  const got = { rows: parsed.rows.slice(0, kept), cut: parsed.cut };
  // Which size guard ended the page: the delivered-page budget (`page_chars`), or the internal fetch guard (`byte_cap`).
  // `limit` ending it is not a size guard. A trimmed page is the common case: PAGE_CHARS is below SOURCE_BYTES, so the page
  // budget ends it first; the fetch guard only ends a page whose rows are bytes-heavy (non-ASCII) enough to pass SOURCE_BYTES
  // before PAGE_CHARS.
  const trimmed = kept < parsed.rows.length;
  const capped = trimmed || got.cut;
  const last = got.rows.length ? raw[got.rows.length - 1]?.n : undefined;
  const seq = last != null ? String(last) : cursor !== null ? String(cursor) : null;
  if (seq !== null) {
    // A read can only move this position up; one above the view's newest row is from a seq reset and is replaced.
    await ctx.db.query(
      `insert into served_cursors (agent, view, filter_key, seq) values ($1, $2, $3, $4::bigint)
       on conflict (agent, view, filter_key) do update set seq = case when served_cursors.seq > $5::bigint then excluded.seq else greatest(served_cursors.seq, excluded.seq) end, updated_at = now()`,
      [agent, canonical, key, seq, newest],
    );
  }
  return {
    rows: got.rows,
    ...(note ? { note } : {}),
    // Ack this once the rows are handled; the next call with the same filter starts after it.
    cursor: seq !== null ? cursorToken(canonical, seq, key) : null,
    capped,
    ...(got.cut && !trimmed ? { byte_cap: SOURCE_BYTES } : {}),
    page_chars: PAGE_CHARS,
    row_chars: SOURCE_ROW_CHARS,
    // A row cut to row_chars is delivered as {_truncated_row}; say so rather than let it read as a whole row.
    rows_truncated: got.rows.some((r) => "_truncated_row" in r),
    more: capped || raw.length === limit,
  };
}

const AckArgs = z.strictObject({ view: z.string().max(SOURCE_VIEW_MAX), cursor: z.string().max(SOURCE_CURSOR_MAX) });

/** Moves the caller's own cursor over a view forward to the cursor source_new returned. It never touches another agent's. */
export async function sourceAck(input: unknown, ctx: HostApi): Promise<{ view: string; cursor: string }> {
  const a = parse(AckArgs, input, "source_ack");
  const agent = (await who(ctx)).key;
  const { stream: s } = await pick(ctx, a.view);
  const canonical = `${s.schema}.${s.view}`;
  const m = TOKEN.exec(a.cursor);
  if (!m) throw new Refused(`cursor must be the cursor source_new returned; call source_new for ${a.view} and ack the cursor it returns`);
  const cursorView = m[1] ?? "";
  const seqText = m[2] ?? "";
  const filterKey = m[3] ?? "";
  if (cursorView !== canonical) {
    throw new Refused(`cursor ${a.cursor} was served for ${cursorView}, not ${a.view}; call source_new for ${a.view} and ack the cursor it returns`);
  }
  const seq = Number(seqText);
  // A cursor past the view's newest row is not a position in it: refuse it, so a bad ack can't wedge the read again.
  const top = await read(ctx, `SELECT max(seq) AS seq FROM ${ident(s.schema)}.${ident(s.view)}`);
  const newest = top[0]?.seq == null ? null : Number(top[0].seq);
  if (newest === null || seq > newest) throw new Refused(`cursor is past the newest row in ${a.view}; pass the cursor source_new returned`);
  const served = await ctx.db.query("select seq from served_cursors where agent = $1 and view = $2 and filter_key = $3", [agent, canonical, filterKey]);
  const servedRaw = served.rows.length ? Number(served.rows[0]?.seq) : null;
  // A position above the view's newest row is stale (a seq reset): it guards nothing in this epoch, so it cannot authorise an ack.
  const servedSeq = servedRaw !== null && servedRaw <= newest ? servedRaw : null;
  if (servedSeq !== null && seq > servedSeq) {
    throw new Refused(`cursor is past what source_new served for ${a.view} (${filterKey ? `filter ${filterKey}` : "unfiltered"}); pass the cursor source_new returned`);
  }
  if (servedSeq === null) {
    // No read has served this cursor in this epoch: only a position the agent already acked may be repeated, so a warehouse_query read
    // (or any ack source_new never returned) cannot move the cursor past rows the agent was not served.
    const cur = await ctx.db.query("select seq from cursors where agent = $1 and view = $2 and filter_key = $3", [agent, canonical, filterKey]);
    const storedRaw = cur.rows.length ? Number(cur.rows[0]?.seq) : null;
    const storedSeq = storedRaw !== null && storedRaw <= newest ? storedRaw : null;
    if (storedSeq === null || seq > storedSeq) {
      throw new Refused(`no source_new read has served a cursor for ${a.view} (${filterKey ? `filter ${filterKey}` : "unfiltered"}) yet; call source_new and ack the cursor it returns`);
    }
  }
  // Forward only, but a stored position already past the view's newest row (a seq reset or a foreign value) is replaced.
  await ctx.db.query(
    `insert into cursors (agent, view, filter_key, seq) values ($1, $2, $3, $4::bigint)
     on conflict (agent, view, filter_key) do update set seq = case when cursors.seq > $5::bigint then excluded.seq else greatest(cursors.seq, excluded.seq) end, updated_at = now()`,
    [agent, canonical, filterKey, seqText, newest],
  );
  return { view: a.view, cursor: a.cursor };
}

// ---- The owner's Claude's look at the sources (the owner MCP's source_sample) ----

// Small: the owner MCP fences every string of the reply on its own, which adds to its size.
const SAMPLE = { rows: 10, field: 200, bytes: 3000 };
const Ident = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const SampleArgs = z.strictObject({ source: Ident.optional(), view: Ident.optional(), limit: z.number().int().min(1).max(SAMPLE.rows).optional() });

/**
 * What the owner's Claude builds against: with no source, the readable sources and their views' names; with a view too, its
 * columns with their SQL types and a few of its newest real rows (history included), capped small (rows, field length, total bytes). Read as the
 * agents' reader login, so it sees exactly what an app's agents see. Each row is a list in the columns' order (a column's name
 * is the source's words too): untrusted data.
 */
export async function sourceSample(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(SampleArgs, input, "source_sample");
  if (!a.source) {
    const rows = await read(ctx, `SELECT table_schema AS s, array_agg(DISTINCT table_name::text ORDER BY table_name::text) AS v FROM information_schema.columns WHERE table_schema LIKE 'src\\_%' AND table_schema <> 'src_meta' GROUP BY table_schema ORDER BY table_schema`);
    return { sources: rows.map((r) => ({ source: String(r.s).replace(/^src_/, ""), views: z.array(z.string()).parse(r.v) })) };
  }
  const schema = a.source.startsWith("src_") ? a.source : `src_${a.source}`;
  const cols = await read(ctx, `SELECT table_name AS v, array_agg(column_name::text ORDER BY ordinal_position) AS c, array_agg(CASE WHEN data_type = 'ARRAY' THEN substr(udt_name::text, 2) || '[]' ELSE data_type::text END ORDER BY ordinal_position) AS t FROM information_schema.columns WHERE table_schema = $1 AND column_name <> 'tsv' GROUP BY table_name ORDER BY table_name`, [schema]);
  const views = new Map(cols.map((r) => [String(r.v), z.array(z.string()).parse(r.c)]));
  const types = new Map(cols.map((r) => [String(r.v), z.array(z.string()).parse(r.t)]));
  if (!a.view) {
    if (!views.size) throw new Refused(`no readable source ${schema}: call source_sample with no source for the list`);
    return { source: schema, views: [...views.keys()] };
  }
  const columns = views.get(a.view);
  if (!columns) throw new Refused(`no readable view ${schema}.${a.view}; views of ${schema}: ${[...views.keys()].join(", ") || "none (no such source)"}`);
  // The newest first: by the view's commit order where it has one, else by its ingest time.
  const order = columns.includes("seq") ? "seq" : ["ingested_at", "observed_at", "updated_at"].find((c) => columns.includes(c));
  // Each field is cut in the database, one character past the limit (so a cut one is seen as cut), keeping the row whole.
  const cut = SAMPLE.field + 1;
  const raw = await read(
    ctx,
    `SELECT (SELECT jsonb_object_agg(k, CASE WHEN jsonb_typeof(v) = 'string' THEN to_jsonb(left(v #>> '{}', ${cut})) WHEN jsonb_typeof(v) IN ('object', 'array') THEN to_jsonb(left(v::text, ${cut})) ELSE v END)
       FROM jsonb_each(to_jsonb(x)) AS e(k, v))::text AS r
     FROM (SELECT * FROM ${ident(schema)}.${ident(a.view)}${order ? ` ORDER BY ${ident(order)} DESC` : ""} LIMIT ${a.limit ?? 5}) x`,
  );
  let truncated = false;
  const rows: unknown[][] = [];
  let bytes = 0;
  for (const { r } of raw) {
    const row = z.record(z.string(), z.unknown()).parse(JSON.parse(String(r)));
    const out = columns.map((c) => {
      const v = row[c];
      return typeof v === "string" && v.length > SAMPLE.field ? ((truncated = true), `${v.slice(0, SAMPLE.field)}…`) : (v ?? null);
    });
    const size = JSON.stringify(out).length;
    // A row that doesn't fit is left out (a later, smaller one may).
    if (bytes + size > SAMPLE.bytes) {
      truncated = true;
      continue;
    }
    bytes += size;
    rows.push(out);
  }
  // Each column's SQL type beside its name: a sampled value shows as text whatever it is.
  return { view: `${schema}.${a.view}`, columns, types: types.get(a.view) ?? [], rows, truncated };
}
