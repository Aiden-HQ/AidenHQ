import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { listed } from "./idmap.ts";
import { readOnlyPg, type ReadOnlyPg } from "./legacy.ts";
import type { Counts, StepCtx } from "./index.ts";

// The warehouse (plan Decision 4): `src_*` rows are copied up to a `seq` watermark while legacy is live (`pre`), then
// reconciled by primary key and a hash of every copied column on the quiesced warehouse (`tail`), so a late commit, an
// update, a delete and a redaction that kept its `seq` all land. `app_*` schemas (the apps' own data, owner 2026-12-07)
// are carried whole: their DDL from `pg_dump`, their rows by the same reconciliation. The new side is written through
// the owner store (the plan's bulk-copy exception); the legacy side is only ever read.

/** The DDL of one legacy schema; the cutover verb runs `pg_dump` from the release's Postgres image (plan Tech Stack). */
export type DumpSchema = (legacyUrl: string, schema: string) => Promise<string>;
const run = promisify(execFile);
export const pgDumpSchema: DumpSchema = async (url, schema) =>
  (await run("pg_dump", ["--schema-only", "--no-owner", "--no-privileges", "--schema", schema, url], { maxBuffer: 64 * 1024 * 1024 })).stdout;

const BATCH = 2_000;
// One text form on both sides, so a row hashes the same in the legacy and the new database.
const SESSION = { timezone: "UTC", datestyle: "ISO", intervalstyle: "postgres", extra_float_digits: "1", bytea_output: "hex" };

type Table = { schema: string; name: string; key: string[]; cols: string[]; seq: boolean };
type Target = { cols: Set<string>; key: string[]; ws: boolean; baseline: boolean };
type Diff = { table: string; missing: number; changed: number; extra: number };

const ident = (s: string) => pg.escapeIdentifier(s);
const qual = (t: { schema: string; name: string }) => `${ident(t.schema)}.${ident(t.name)}`;
const SRC = /^src_[a-z0-9_]+$/;
const APP = /^app_[a-z0-9_]+$/;

const TableRow = z.object({ schema: z.string(), name: z.string(), key: z.array(z.string()).nullable(), cols: z.array(z.string()) });
async function legacyTables(wh: ReadOnlyPg): Promise<Table[]> {
  const rows = await wh.rows(
    TableRow,
    `select n.nspname as schema, c.relname as name,
            (select array_agg(a.attname::text order by k.ord) from pg_constraint p cross join unnest(p.conkey) with ordinality k(att, ord)
               join pg_attribute a on a.attrelid = c.oid and a.attnum = k.att where p.conrelid = c.oid and p.contype = 'p') as key,
            array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
                  order by a.attnum)::text[] as cols
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and (n.nspname ~ '^src_[a-z0-9_]+$' or n.nspname ~ '^app_[a-z0-9_]+$')
     order by 1, 2`,
  );
  return rows.map((r) => ({ schema: r.schema, name: r.name, key: r.key ?? [], cols: r.cols, seq: r.cols.includes("seq") }));
}

const Col = z.object({ name: z.string(), key: z.boolean() });
async function targetOf(tx: Tx, t: { schema: string; name: string }): Promise<Target | undefined> {
  const { rows } = await tx.query(
    `select a.attname as name, coalesce(a.attnum = any(p.conkey), false) as key
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
     left join pg_constraint p on p.conrelid = c.oid and p.contype = 'p'
     where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p') order by a.attnum`,
    [t.schema, t.name],
  );
  if (!rows.length) return undefined;
  const cols = rows.map((r) => Col.parse(r));
  const names = new Set(cols.map((c) => c.name));
  return { cols: names, key: cols.filter((c) => c.key).map((c) => c.name), ws: names.has("workspace_id"), baseline: names.has("baseline") };
}

// The columns both sides hold; `workspace_id` and `baseline` exist only on the new side and are filled by the copy.
const sharedCols = (t: Table, n: Target) => t.cols.filter((c) => n.cols.has(c) && c !== "workspace_id");

async function session(tx: Tx) {
  for (const [k, v] of Object.entries(SESSION)) await tx.query("select set_config($1, $2, true)", [k, v]);
}

/** Upserts legacy rows (as JSON objects) into the new table, conflict on its primary key. */
async function upsert(tx: Tx, ws: WorkspaceId, t: Table, n: Target, rows: unknown[]) {
  if (!rows.length) return;
  const cols = sharedCols(t, n);
  const extra = [...(n.ws ? [["workspace_id", "$2::uuid"]] : []), ...(n.baseline && !t.cols.includes("baseline") ? [["baseline", "true"]] : [])];
  const into = [...cols.map(ident), ...extra.map(([c]) => ident(c ?? ""))];
  const from = [...cols.map((c) => `r.${ident(c)}`), ...extra.map(([, v]) => v)];
  const set = cols.filter((c) => !n.key.includes(c)).map((c) => `${ident(c)} = excluded.${ident(c)}`);
  await tx.query(
    `insert into ${qual(t)} (${into.join(", ")}) overriding system value
     select ${from.join(", ")} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb) r
     on conflict (${n.key.map(ident).join(", ")}) do ${set.length ? `update set ${set.join(", ")}` : "nothing"}`,
    [JSON.stringify(rows), ...(n.ws ? [ws] : [])],
  );
}

// Legacy rows in key order, a page at a time, each page after the previous page's last key (keyset paging).
async function* pages(wh: ReadOnlyPg, t: Table, where: string, params: unknown[]): AsyncGenerator<{ key: unknown; row: unknown }[]> {
  const key = t.key.map(ident).join(", ");
  const cols = t.cols.map(ident).join(", ");
  let after: unknown = null;
  for (;;) {
    const p = params.length;
    const rows = await wh.rows(
      z.object({ key: z.unknown(), row: z.unknown() }),
      `select jsonb_build_object(${t.key.map((k) => `'${k.replaceAll("'", "''")}', ${ident(k)}`).join(", ")}) as key, to_jsonb(x) as row
       from (select ${cols} from ${qual(t)} where ${where}
             ${after === null ? "" : `and (${key}) > (select ${key} from jsonb_populate_record(null::${qual(t)}, $${p + 1}::jsonb))`}
             order by ${key} limit ${BATCH}) x`,
      after === null ? params : [...params, JSON.stringify(after)],
    );
    if (!rows.length) return;
    yield rows;
    after = rows.at(-1)?.key;
  }
}

const Seq = z.object({ last: z.coerce.bigint() });
async function watermark(wh: ReadOnlyPg): Promise<bigint> {
  const rows = await wh.rows(Seq, "select coalesce((select last_value from pg_sequences where schemaname = 'src_meta' and sequencename = 'seq'), 0) as last");
  return rows[0]?.last ?? 0n;
}

/** Brings each legacy `app_*` schema into the new database once, with its DDL, owned by its own role. */
async function ensureAppSchemas(owner: Store, legacyUrl: string, schemas: string[], dump: DumpSchema) {
  for (const schema of schemas) {
    const exists = await owner.pool.query("select 1 from pg_namespace where nspname = $1", [schema]);
    if (exists.rowCount) continue;
    // `pg_dump` 17.6+ writes psql meta-commands (`\restrict`); they are not SQL.
    const ddl = (await dump(legacyUrl, schema))
      .split("\n")
      .filter((l) => !l.startsWith("\\"))
      .join("\n");
    await owner.tx(async (tx) => {
      await tx.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = ${pg.escapeLiteral(schema)}) then create role ${ident(schema)} nologin; end if; end $$`);
      await tx.query(ddl);
      // pg_dump's `set_config('search_path', '', false)` outlives the statement; put it back for the rest of this session.
      await tx.query("reset search_path");
      await tx.query(`alter schema ${ident(schema)} owner to ${ident(schema)}`);
      const { rows } = await tx.query(
        `select c.relname as name, c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')`,
        [schema],
      );
      for (const r of rows.map((x) => z.object({ name: z.string(), kind: z.string() }).parse(x))) {
        const what = r.kind === "S" ? "sequence" : r.kind === "v" ? "view" : r.kind === "m" ? "materialized view" : r.kind === "f" ? "foreign table" : "table";
        // A sequence owned by a column moves with its table.
        if (r.kind === "S") {
          const owned = await tx.query("select 1 from pg_depend d join pg_class s on s.oid = d.objid where s.relname = $1 and s.relnamespace = $2::regnamespace and d.deptype in ('a', 'i')", [r.name, schema]);
          if (owned.rowCount) continue;
        }
        await tx.query(`alter ${what} ${ident(schema)}.${ident(r.name)} owner to ${ident(schema)}`);
      }
    });
  }
}

/** `pre`: copies `src_*` rows up to the legacy `seq` watermark and every keyed `app_*` row, while legacy runs. */
export async function warehousePre(ctx: StepCtx, dump: DumpSchema): Promise<Counts> {
  const wh = readOnlyPg(ctx.src.warehouseUrl, SESSION);
  try {
    const mark = await watermark(wh);
    const tables = await legacyTables(wh);
    await ensureAppSchemas(ctx.owner, ctx.src.warehouseUrl, [...new Set(tables.filter((t) => APP.test(t.schema)).map((t) => t.schema))], dump);
    let legacy = 0;
    let imported = 0;
    for (const t of tables) {
      if (!t.key.length || (SRC.test(t.schema) && !t.seq)) continue;
      const n = await ctx.owner.tx((tx) => targetOf(tx, t));
      if (!n) continue;
      const [where, params] = t.seq && SRC.test(t.schema) ? ["seq <= $1", [mark.toString()]] : ["true", []];
      for await (const page of pages(wh, t, where, params)) {
        legacy += page.length;
        await ctx.owner.tx(async (tx) => (await session(tx), upsert(tx, ctx.ws, t, n, page.map((p) => p.row))));
        imported += page.length;
      }
    }
    return { legacy, imported, dropped: {} };
  } finally {
    await wh.end();
  }
}

const hashOf = (cols: string[], alias = "") => `md5(row(${cols.map((c) => `${alias}${ident(c)}`).join(", ")})::text)`;
const keyOf = (key: string[], alias = "") => `jsonb_build_object(${key.map((k) => `'${k.replaceAll("'", "''")}', ${alias}${ident(k)}`).join(", ")})`;

/**
 * Loads the legacy table's `(key, hash of the shared columns)` into a temporary table of this transaction and counts
 * what differs: legacy keys missing on the new side, rows whose hash differs, and new rows legacy no longer has.
 */
async function stageKeys(tx: Tx, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<Diff> {
  const cols = sharedCols(t, n);
  await tx.query("create temp table if not exists cutover_keys (k jsonb primary key, h text not null) on commit drop");
  await tx.query("truncate cutover_keys");
  const legacyHashes = { ...t, cols: t.key };
  for await (const page of pagesOf(wh, legacyHashes, t, cols)) await tx.query("insert into cutover_keys select k, h from jsonb_to_recordset($1::jsonb) as x(k jsonb, h text)", [JSON.stringify(page)]);
  const scope = n.ws ? `n.workspace_id = $1` : "true";
  const { rows } = await tx.query(
    `select (select count(*) from cutover_keys l where not exists (select 1 from ${qual(t)} n where ${scope} and ${keyOf(t.key, "n.")} = l.k))::int as missing,
            (select count(*) from cutover_keys l join ${qual(t)} n on ${keyOf(t.key, "n.")} = l.k and ${scope} where ${hashOf(cols, "n.")} <> l.h)::int as changed,
            (select count(*) from ${qual(t)} n where ${scope} and not exists (select 1 from cutover_keys l where l.k = ${keyOf(t.key, "n.")}))::int as extra`,
    n.ws ? [ws] : [],
  );
  const d = z.object({ missing: z.number(), changed: z.number(), extra: z.number() }).parse(rows[0]);
  return { table: `${t.schema}.${t.name}`, ...d };
}

// The legacy `(key, hash)` pairs of a table in key order, paged like `pages`.
async function* pagesOf(wh: ReadOnlyPg, _keys: Table, t: Table, cols: string[]): AsyncGenerator<{ k: unknown; h: string }[]> {
  const key = t.key.map(ident).join(", ");
  let after: unknown = null;
  for (;;) {
    const rows = await wh.rows(
      z.object({ k: z.unknown(), h: z.string() }),
      `select ${keyOf(t.key)} as k, ${hashOf(cols)} as h from ${qual(t)}
       ${after === null ? "" : `where (${key}) > (select ${key} from jsonb_populate_record(null::${qual(t)}, $1::jsonb))`}
       order by ${key} limit ${BATCH * 5}`,
      after === null ? [] : [JSON.stringify(after)],
    );
    if (!rows.length) return;
    yield rows;
    after = rows.at(-1)?.k;
  }
}

/** Makes one keyed table equal legacy over every shared column: upserts missing and changed rows, deletes gone ones. */
async function reconcile(owner: Store, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<number> {
  return owner.tx(async (tx) => {
    await session(tx);
    const d = await stageKeys(tx, wh, ws, t, n);
    if (!d.missing && !d.changed && !d.extra) return 0;
    const cols = sharedCols(t, n);
    const scope = n.ws ? `n.workspace_id = $1` : "true";
    const stale = await tx.query(
      `select l.k from cutover_keys l where not exists (select 1 from ${qual(t)} n where ${scope} and ${keyOf(t.key, "n.")} = l.k and ${hashOf(cols, "n.")} = l.h)`,
      n.ws ? [ws] : [],
    );
    const keys = stale.rows.map((r) => z.object({ k: z.unknown() }).parse(r).k);
    for (let i = 0; i < keys.length; i += BATCH) {
      const want = JSON.stringify(keys.slice(i, i + BATCH));
      const key = t.key.map(ident).join(", ");
      const rows = await wh.rows(
        z.object({ row: z.unknown() }),
        `select to_jsonb(x) as row from (select ${t.cols.map(ident).join(", ")} from ${qual(t)}
           where (${key}) in (select ${key} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb))) x`,
        [want],
      );
      await upsert(tx, ws, t, n, rows.map((r) => r.row));
    }
    await tx.query(`delete from ${qual(t)} n where ${scope} and not exists (select 1 from cutover_keys l where l.k = ${keyOf(t.key, "n.")})`, n.ws ? [ws] : []);
    return d.missing + d.changed + d.extra;
  });
}

/** A table with no primary key (only `app_*` may have one; the census refuses a keyless `src_*`) is copied whole. */
async function copyWhole(owner: Store, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<number> {
  return owner.tx(async (tx) => {
    await session(tx);
    await tx.query(`delete from ${qual(t)}${n.ws ? " where workspace_id = $1" : ""}`, n.ws ? [ws] : []);
    const rows = await wh.rows(z.object({ row: z.unknown() }), `select to_jsonb(x) as row from (select ${t.cols.map(ident).join(", ")} from ${qual(t)}) x`);
    const cols = sharedCols(t, n);
    for (let i = 0; i < rows.length; i += BATCH)
      await tx.query(
        `insert into ${qual(t)} (${[...cols, ...(n.ws ? ["workspace_id"] : [])].map(ident).join(", ")}) overriding system value
         select ${[...cols.map((c) => `r.${ident(c)}`), ...(n.ws ? ["$2::uuid"] : [])].join(", ")} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb) r`,
        [JSON.stringify(rows.slice(i, i + BATCH).map((r) => r.row)), ...(n.ws ? [ws] : [])],
      );
    return rows.length;
  });
}

const SeqRow = z.object({ schema: z.string(), name: z.string(), last: z.coerce.bigint().nullable(), called: z.boolean() });
/** Sets each carried sequence to legacy's value; `src_meta.seq` never goes lower than it already is. */
async function sequences(owner: Store, wh: ReadOnlyPg) {
  const rows = await wh.rows(
    SeqRow,
    `select schemaname as schema, sequencename as name, last_value as last, last_value is not null as called from pg_sequences
     where schemaname = 'src_meta' or schemaname ~ '^app_[a-z0-9_]+$'`,
  );
  for (const s of rows) {
    if (s.last === null) continue;
    const name = `${ident(s.schema)}.${ident(s.name)}`;
    const exists = await owner.pool.query("select 1 from pg_sequences where schemaname = $1 and sequencename = $2", [s.schema, s.name]);
    if (!exists.rowCount) continue;
    if (s.schema === "src_meta") await owner.pool.query(`select setval($1::regclass, greatest((select last_value from ${name}), $2::bigint))`, [name, s.last.toString()]);
    else await owner.pool.query("select setval($1::regclass, $2::bigint, $3)", [name, s.last.toString(), s.called]);
  }
}

/** `tail`, on the quiesced warehouse: every carried table made equal to legacy, then the sequences set. */
export async function warehouseTail(ctx: StepCtx, dump: DumpSchema): Promise<Counts> {
  const wh = readOnlyPg(ctx.src.warehouseUrl, SESSION);
  try {
    const tables = await legacyTables(wh);
    await ensureAppSchemas(ctx.owner, ctx.src.warehouseUrl, [...new Set(tables.filter((t) => APP.test(t.schema)).map((t) => t.schema))], dump);
    let missing = 0;
    for (const t of tables) {
      const n = await ctx.owner.tx((tx) => targetOf(tx, t));
      if (!n) {
        missing++;
        await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "warehouse_table", ref: `${t.schema}.${t.name}`, why: "no table of that name in the new core" }));
        continue;
      }
      if (t.key.length) await reconcile(ctx.owner, wh, ctx.ws, t, n);
      else await copyWhole(ctx.owner, wh, ctx.ws, t, n);
    }
    await sequences(ctx.owner, wh);
    return { legacy: tables.length, imported: tables.length - missing, dropped: missing ? { no_table: missing } : {} };
  } finally {
    await wh.end();
  }
}

/** Verification's warehouse check (Task 8): every carried table whose rows differ from legacy over the shared columns. */
export async function warehouseDiff(owner: Store, ws: WorkspaceId, warehouseUrl: string): Promise<Diff[]> {
  const wh = readOnlyPg(warehouseUrl, SESSION);
  try {
    const out: Diff[] = [];
    for (const t of await legacyTables(wh)) {
      if (!t.key.length) continue;
      const d = await owner.tx(async (tx) => {
        await session(tx);
        const n = await targetOf(tx, t);
        return n ? stageKeys(tx, wh, ws, t, n) : undefined;
      });
      if (d && (d.missing || d.changed || d.extra)) out.push(d);
    }
    return out;
  } finally {
    await wh.end();
  }
}
