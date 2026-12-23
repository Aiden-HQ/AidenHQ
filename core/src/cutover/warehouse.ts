import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { appLogin } from "../modhost/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { listed, leave, LEFT_BEHIND } from "./idmap.ts";
import { readOnlyPg, type ReadOnlyPg } from "./legacy.ts";
import type { Counts, DumpSchema, StepCtx } from "./step.ts";

// The warehouse (plan Decision 4): `src_*` rows are copied up to a `seq` watermark while legacy is live (`pre`), then
// reconciled by primary key and a hash of every copied column on the quiesced warehouse (`tail`), so a late commit, an
// update, a delete and a redaction that kept its `seq` all land. `app_*` schemas (the apps' own data, owner 2026-12-07)
// are carried whole: their DDL from `pg_dump`, their rows by the same reconciliation, their foreign keys put back once
// every row is in. The new side is written through the owner store (the plan's bulk-copy exception); the legacy side is
// only ever read. Keys and rows travel as JSON text, never JavaScript numbers, so a bigint or numeric stays exact.

const run = promisify(execFile);
export const pgDumpSchema: DumpSchema = async (url, schema) =>
  (await run("pg_dump", ["--schema-only", "--no-owner", "--no-privileges", "--schema", schema, url], { maxBuffer: 64 * 1024 * 1024 })).stdout;

const BATCH = 2_000;
/** The one report row of a legacy install with no warehouse: both warehouse steps read nothing and say why. */
const NO_WAREHOUSE = { kind: "warehouse", ref: "legacy warehouse", why: "legacy had no warehouse Postgres container or data at the cutover: there were no warehouse rows to carry" };
async function noWarehouse(ctx: StepCtx): Promise<Counts> {
  await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, NO_WAREHOUSE));
  return { legacy: 0, imported: 0, dropped: {} };
}
// One text form on both sides, so a row hashes the same in the legacy and the new database.
const SESSION = { timezone: "UTC", datestyle: "ISO", intervalstyle: "postgres", extra_float_digits: "1", bytea_output: "hex" };
// Legacy rows the new tables cannot hold: a pass's start marker (`status = 'running'`); its finished row is carried.
const ROW_FILTER: Record<string, string> = { "src_meta.ingest_run": "status is distinct from 'running'" };

// `json`: the columns of type json or jsonb, whose JSON `null` must stay apart from SQL NULL in the row encoding; `plain`: those
// of type json, carried as their text (through jsonb a document would lose its spacing and duplicate keys, and its hash).
// `left`: on a source's change log, the re-keyed tables (`unkeyed`) whose history stays behind with their rows.
type Table = { schema: string; name: string; key: string[]; cols: string[]; json: string[]; plain: string[]; seq: boolean; left?: string[] };
// `ws`: a core-scoped table (a `src_*` one), whose `workspace_id` and `baseline` the copy fills; an app's own columns of
// those names are its data. `bare`: its key columns with no default, which an inserted row must name.
type Target = { cols: Set<string>; key: string[]; bare: string[]; ws: boolean; baseline: boolean };
type Diff = { table: string; missing: number; changed: number; extra: number };

const ident = (s: string) => pg.escapeIdentifier(s);
const qual = (t: { schema: string; name: string }) => `${ident(t.schema)}.${ident(t.name)}`;
const SRC = /^src_[a-z0-9_]+$/;
const APP = /^app_[a-z0-9_]+$/;
const filterOf = (t: Table) => [ROW_FILTER[`${t.schema}.${t.name}`] ?? "true", ...(t.left?.length ? [`entity <> all(array[${t.left.map(lit).join(", ")}]::text[])`] : [])].join(" and ");
const jsonArray = (items: string[]) => `[${items.join(",")}]`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
// A legacy row as JSON text; each json/jsonb value is boxed as `{"v": value}` (a json one as `{"v": its text}`), so a JSON
// `null` is not SQL NULL. Boxes go in groups of 40 columns: a function takes at most 100 arguments.
const rowJson = (t: Table, alias: string) => {
  const box = (c: string) => `${lit(c)}, case when ${alias}.${ident(c)} is null then null else jsonb_build_object('v', ${alias}.${ident(c)}${t.plain.includes(c) ? "::text" : ""}) end`;
  const groups = Array.from({ length: Math.ceil(t.json.length / 40) }, (_, i) => `jsonb_build_object(${t.json.slice(i * 40, i * 40 + 40).map(box).join(", ")})`);
  return `(${[`to_jsonb(${alias})`, ...groups].join(" || ")})::text`;
};
// The value to insert for a column of a decoded row: a boxed json/jsonb value is unboxed.
const valueOf = (t: Table, c: string) => (t.plain.includes(c) ? `((r.${ident(c)} ->> 'v')::json)` : t.json.includes(c) ? `(r.${ident(c)} -> 'v')` : `r.${ident(c)}`);

const TableRow = z.object({ schema: z.string(), name: z.string(), key: z.array(z.string()).nullable(), cols: z.array(z.string()), json: z.array(z.string()), plain: z.array(z.string()) });
async function legacyTables(wh: ReadOnlyPg): Promise<Table[]> {
  const rows = await wh.rows(
    TableRow,
    `select n.nspname as schema, c.relname as name,
            (select array_agg(a.attname::text order by k.ord) from pg_constraint p cross join unnest(p.conkey) with ordinality k(att, ord)
               join pg_attribute a on a.attrelid = c.oid and a.attnum = k.att where p.conrelid = c.oid and p.contype = 'p') as key,
            array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
                  order by a.attnum)::text[] as cols,
            array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
                  and a.atttypid in ('json'::regtype, 'jsonb'::regtype))::text[] as json,
            array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
                  and a.atttypid = 'json'::regtype)::text[] as plain
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and (n.nspname ~ '^src_[a-z0-9_]+$' or (n.nspname ~ '^app_[a-z0-9_]+$' and n.nspname !~ '_pr_[0-9]+$'))
     order by 1, 2`,
  );
  return rows.map((r) => ({ schema: r.schema, name: r.name, key: r.key ?? [], cols: r.cols, json: r.json, plain: r.plain, seq: r.cols.includes("seq") }));
}

const Col = z.object({ name: z.string(), key: z.boolean(), def: z.boolean() });
async function targetOf(tx: Tx, t: { schema: string; name: string }): Promise<Target | undefined> {
  const { rows } = await tx.query(
    `select a.attname as name, coalesce(a.attnum = any(p.conkey), false) as key, (a.atthasdef or a.attidentity <> '') as def
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
     left join pg_constraint p on p.conrelid = c.oid and p.contype = 'p'
     where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p') order by a.attnum`,
    [t.schema, t.name],
  );
  if (!rows.length) return undefined;
  const cols = rows.map((r) => Col.parse(r));
  const names = new Set(cols.map((c) => c.name));
  const core = SRC.test(t.schema);
  return { cols: names, key: cols.filter((c) => c.key).map((c) => c.name), bare: cols.filter((c) => c.key && !c.def).map((c) => c.name), ws: core && names.has("workspace_id"), baseline: core && names.has("baseline") };
}

// The key columns of a source table the new core re-keyed on a column legacy never had (Drive's `src_docs.doc` gained
// `account`). Its legacy rows have no value for them, so they are not carried: the source's table stays empty and
// its scopes start over in history (cursors.ts importSourceState), as on a fresh install.
const unkeyed = (t: Table, n: Target) => (SRC.test(t.schema) ? n.bare.filter((c) => !t.cols.includes(c) && !(n.ws && c === "workspace_id")) : []);

/** Marks each source's change log with its re-keyed tables: their change rows name the old key, so they stay behind with the rows. */
async function leaveHistory(owner: Store, tables: Table[]) {
  for (const t of tables) {
    const log = tables.find((c) => c.schema === t.schema && c.name === "change");
    if (!log || t === log || !SRC.test(t.schema)) continue;
    const n = await owner.tx((tx) => targetOf(tx, t));
    if (n && unkeyed(t, n).length) log.left = [...(log.left ?? []), t.name];
  }
}

// The columns both sides hold; a core-scoped table's `workspace_id` is the copy's own.
const sharedCols = (t: Table, n: Target) => t.cols.filter((c) => n.cols.has(c) && !(n.ws && c === "workspace_id"));

async function session(tx: Tx) {
  for (const [k, v] of Object.entries(SESSION)) await tx.query("select set_config($1, $2, true)", [k, v]);
  // Carried rows are legacy's as they are: an app's own triggers (an `updated_at`, an audit row) and rules do not fire on the
  // copy. The kernel's database user is the superuser; `src_*` schemas hold none (sources/schema.ts).
  await tx.query("select set_config('session_replication_role', 'replica', true)");
}

/** Upserts legacy rows (JSON object texts) into the new table, conflict on its primary key. */
async function upsert(tx: Tx, ws: WorkspaceId, t: Table, n: Target, rows: string[]) {
  if (!rows.length) return;
  const cols = sharedCols(t, n);
  const extra = [...(n.ws ? [["workspace_id", "$2::uuid"]] : []), ...(n.baseline && !t.cols.includes("baseline") ? [["baseline", "true"]] : [])];
  const into = [...cols.map(ident), ...extra.map(([c]) => ident(c ?? ""))];
  const from = [...cols.map((c) => valueOf(t, c)), ...extra.map(([, v]) => v)];
  const set = cols.filter((c) => !n.key.includes(c)).map((c) => `${ident(c)} = excluded.${ident(c)}`);
  await tx.query(
    `insert into ${qual(t)} (${into.join(", ")}) overriding system value
     select ${from.join(", ")} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb) r
     on conflict (${n.key.map(ident).join(", ")}) do ${set.length ? `update set ${set.join(", ")}` : "nothing"}`,
    [jsonArray(rows), ...(n.ws ? [ws] : [])],
  );
}

const hashOf = (cols: string[], alias = "") => `md5(row(${cols.map((c) => `${alias}${ident(c)}`).join(", ")})::text)`;
const keyOf = (key: string[], alias = "") => `jsonb_build_object(${key.map((k) => `'${k.replaceAll("'", "''")}', ${alias}${ident(k)}`).join(", ")})`;

// Legacy rows in key order, a page at a time after the previous page's last key (keyset paging); `select` names what
// each row carries (its JSON, or its hash).
async function* pages(wh: ReadOnlyPg, t: Table, o: { where: string; params: unknown[]; select: string; size: number }): AsyncGenerator<{ k: string; v: string }[]> {
  const key = t.key.map(ident).join(", ");
  let after: string | null = null;
  for (;;) {
    const p = o.params.length;
    const rows: { k: string; v: string }[] = await wh.rows(
      z.object({ k: z.string(), v: z.string() }),
      `select ${keyOf(t.key, "x.")}::text as k, ${o.select} as v
       from (select ${t.cols.map(ident).join(", ")} from ${qual(t)} where ${o.where} and ${filterOf(t)}
             ${after === null ? "" : `and (${key}) > (select ${key} from jsonb_populate_record(null::${qual(t)}, $${p + 1}::jsonb))`}
             order by ${key} limit ${o.size}) x`,
      after === null ? o.params : [...o.params, after],
    );
    if (!rows.length) return;
    yield rows;
    after = rows.at(-1)?.k ?? null;
  }
}

const Seq = z.object({ last: z.coerce.bigint() });
async function watermark(wh: ReadOnlyPg): Promise<bigint> {
  const rows = await wh.rows(Seq, "select coalesce((select last_value from pg_sequences where schemaname = 'src_meta' and sequencename = 'seq'), 0) as last");
  return rows[0]?.last ?? 0n;
}

const Fk = z.object({ tbl: z.string(), name: z.string(), def: z.string() });
// Set on an app schema in the transaction that carried its DDL: the schema itself may be older (the app's provisioning makes it, empty).
const CARRIED = "aidenhq: carried from legacy";
/** Brings each legacy `app_*` schema into the new database once, with its DDL, created by the app's own login. */
async function ensureAppSchemas(owner: Store, ws: WorkspaceId, legacyUrl: string, schemas: string[], dump: DumpSchema) {
  const db = String((await owner.pool.query("select current_database() as db")).rows[0]?.db);
  for (const schema of schemas) {
    const carried = await owner.pool.query("select 1 from pg_namespace where nspname = $1 and obj_description(oid, 'pg_namespace') = $2", [schema, CARRIED]);
    if (carried.rowCount) continue;
    const role = appLogin(db, schema.slice("app_".length));
    // `pg_dump` 17.6+ writes psql meta-commands (`\restrict`); they are not SQL.
    const ddl = (await dump(legacyUrl, schema))
      .split("\n")
      .filter((l) => !l.startsWith("\\"))
      .join("\n");
    await owner.tx(async (tx) => {
      // Every app object is created by the app's own login (modhost/apps.ts: made without login here when the cutover comes
      // before the app's provisioning, which then gives it its login), so the app owns its tables and nothing in them (a
      // security definer function) runs with more than the app has. The schema is that login's (the provisioning may have
      // made it already, empty); the dump's own `CREATE SCHEMA` is left out.
      await tx.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = ${pg.escapeLiteral(role)}) then create role ${ident(role)} nologin; end if; end $$`);
      await tx.query(`grant ${ident(role)} to current_user`);
      await tx.query(`create schema if not exists ${ident(schema)} authorization ${ident(role)}`);
      await tx.query(`set local role ${ident(role)}`);
      await tx.query(ddl.replace(new RegExp(`^CREATE SCHEMA ${schema};$`, "m"), ""));
      await tx.query("reset role");
      // pg_dump's `set_config('search_path', '', false)` outlives the statement; put it back for the rest of this session.
      await tx.query("reset search_path");
      await tx.query(`comment on schema ${ident(schema)} is ${pg.escapeLiteral(CARRIED)}`);
      // A schema made again (after drift) starts with no foreign keys set aside from its earlier copy.
      await tx.query("delete from cutover.deferred_fks where workspace_id = $1 and schema = $2", [ws, schema]);
    });
  }
}

/** Each app's schema on its own: one whose DDL the new database refuses is left behind by name, with its tables. */
async function ensureEach(ctx: StepCtx, url: string, apps: string[], dump: DumpSchema) {
  for (const app of apps)
    await ensureAppSchemas(ctx.owner, ctx.ws, url, [app], dump).catch((e: unknown) => ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: ${app}`, e)));
}

/** One table's part of the copy: a table that can't be copied is left behind by name, and the others still come. */
async function eachTable(ctx: StepCtx, tables: Table[], one: (t: Table) => Promise<void>): Promise<number> {
  let failed = 0;
  for (const t of tables)
    await one(t).catch(async (e: unknown) => {
      failed++;
      await ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: ${t.schema}.${t.name}`, e));
    });
  return failed;
}

/**
 * Sets aside every live foreign key of the app schemas in `cutover.deferred_fks` (tables copy one at a time, in name
 * order, so a key would refuse a child before its parent), on every run: a re-run after `tail` restored them too. Only
 * keys declared on their own table; a partition's inherited copy follows its parent.
 */
async function deferForeignKeys(owner: Store, ws: WorkspaceId, schemas: string[]) {
  await owner.tx(async (tx) => {
    const fks = await tx.query(
      `select c.conrelid::regclass::text as tbl, c.conname as name, pg_get_constraintdef(c.oid) as def, n.nspname as schema from pg_constraint c
       join pg_namespace n on n.oid = c.connamespace where n.nspname = any($1::text[]) and c.contype = 'f' and c.conparentid = 0`,
      [schemas],
    );
    for (const f of fks.rows.map((x) => Fk.extend({ schema: z.string() }).parse(x))) {
      await tx.query("insert into cutover.deferred_fks (workspace_id, schema, tbl, name, def) values ($1, $2, $3, $4, $5) on conflict do nothing", [ws, f.schema, f.tbl, f.name, f.def]);
      await tx.query(`alter table ${f.tbl} drop constraint ${ident(f.name)}`);
    }
  });
}

/** Puts back every app foreign key set aside at `pre`, validating it against the copied rows; one the rows don't satisfy still holds for new writes, and is listed. */
async function restoreForeignKeys(ctx: StepCtx) {
  const { rows } = await ctx.owner.pool.query("select tbl, name, def from cutover.deferred_fks where workspace_id = $1 order by schema, tbl, name", [ctx.ws]);
  for (const f of rows.map((x) => Fk.parse(x))) {
    const add = (def: string) =>
      ctx.owner.tx(async (tx) => {
        await tx.query(`alter table ${f.tbl} add constraint ${ident(f.name)} ${def}`);
        await tx.query("delete from cutover.deferred_fks where workspace_id = $1 and tbl = $2 and name = $3", [ctx.ws, f.tbl, f.name]);
      });
    await add(f.def).catch(async (e: unknown) => {
      await add(`${f.def.replace(/ NOT VALID$/i, "")} not valid`).catch(() => undefined);
      await ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: ${f.tbl} foreign key ${f.name}`, e));
    });
  }
}

/** `pre`: copies `src_*` rows up to the legacy `seq` watermark and every keyed `app_*` row, while legacy runs. */
export async function warehousePre(ctx: StepCtx, dump: DumpSchema): Promise<Counts> {
  const url = ctx.src.warehouseUrl;
  if (url === null) return noWarehouse(ctx);
  const wh = readOnlyPg(url, SESSION);
  try {
    // The loaded modules' source declarations first: a served source's tables must exist before its legacy rows are copied,
    // or the copy below would leave them behind.
    await ctx.modules?.schemas?.().catch((e: unknown) => ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, "pre.warehouse: source declarations", e)));
    const mark = await watermark(wh);
    const tables = await legacyTables(wh);
    await leaveHistory(ctx.owner, tables);
    const apps = [...new Set(tables.filter((t) => APP.test(t.schema)).map((t) => t.schema))];
    await ensureEach(ctx, url, apps, dump);
    await deferForeignKeys(ctx.owner, ctx.ws, apps);
    let legacy = 0;
    await eachTable(ctx, tables, async (t) => {
      if (!t.key.length || (SRC.test(t.schema) && !t.seq)) return;
      const n = await ctx.owner.tx((tx) => targetOf(tx, t));
      // One with no table in the new core, or re-keyed there, is counted and listed at `tail`.
      if (!n || unkeyed(t, n).length) return;
      const [where, params] = t.seq && SRC.test(t.schema) ? ["seq <= $1", [mark.toString()]] : ["true", []];
      for await (const page of pages(wh, t, { where, params, select: rowJson(t, "x"), size: BATCH })) {
        await ctx.owner.tx(async (tx) => (await session(tx), upsert(tx, ctx.ws, t, n, page.map((p) => p.v))));
        legacy += page.length;
      }
    });
    return { legacy, imported: legacy, dropped: {} };
  } finally {
    await wh.end();
  }
}

/**
 * Loads the legacy table's `(key, hash of the shared columns)` into a temporary table of this transaction and counts
 * what differs: legacy keys missing on the new side, rows whose hash differs, and new rows legacy no longer has.
 */
async function stageKeys(tx: Tx, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<Diff> {
  const cols = sharedCols(t, n);
  await tx.query("create temp table if not exists cutover_keys (k jsonb primary key, h text not null) on commit drop");
  await tx.query("truncate cutover_keys");
  for await (const page of pages(wh, t, { where: "true", params: [], select: hashOf(cols, "x."), size: BATCH * 5 }))
    await tx.query("insert into cutover_keys select k, h from jsonb_to_recordset($1::jsonb) as x(k jsonb, h text)", [jsonArray(page.map((p) => `{"k":${p.k},"h":"${p.v}"}`))]);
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

/** Makes one keyed table equal legacy over every shared column: upserts missing and changed rows, deletes gone ones. */
async function reconcile(owner: Store, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<number> {
  return owner.tx(async (tx) => {
    await session(tx);
    const d = await stageKeys(tx, wh, ws, t, n);
    if (!d.missing && !d.changed && !d.extra) return 0;
    const cols = sharedCols(t, n);
    const scope = n.ws ? `n.workspace_id = $1` : "true";
    const stale = await tx.query(
      `select l.k::text as k from cutover_keys l where not exists (select 1 from ${qual(t)} n where ${scope} and ${keyOf(t.key, "n.")} = l.k and ${hashOf(cols, "n.")} = l.h)`,
      n.ws ? [ws] : [],
    );
    const keys = stale.rows.map((r) => z.object({ k: z.string() }).parse(r).k);
    // Rows legacy no longer has go first: a unique value one of them held may now be a new row's.
    await tx.query(`delete from ${qual(t)} n where ${scope} and not exists (select 1 from cutover_keys l where l.k = ${keyOf(t.key, "n.")})`, n.ws ? [ws] : []);
    const key = t.key.map(ident).join(", ");
    for (let i = 0; i < keys.length; i += BATCH) {
      const rows = await wh.rows(
        z.object({ row: z.string() }),
        `select ${rowJson(t, "x")} as row from (select ${t.cols.map(ident).join(", ")} from ${qual(t)}
           where (${key}) in (select ${key} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb))) x`,
        [jsonArray(keys.slice(i, i + BATCH))],
      );
      await upsert(tx, ws, t, n, rows.map((r) => r.row));
    }
    return d.missing + d.changed + d.extra;
  });
}

/** A table with no primary key (only `app_*` may have one; the census refuses a keyless `src_*`) is copied whole. */
async function copyWhole(owner: Store, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<number> {
  return owner.tx(async (tx) => {
    await session(tx);
    await tx.query(`delete from ${qual(t)}${n.ws ? " where workspace_id = $1" : ""}`, n.ws ? [ws] : []);
    const rows = await wh.rows(z.object({ row: z.string() }), `select ${rowJson(t, "x")} as row from (select ${t.cols.map(ident).join(", ")} from ${qual(t)} where ${filterOf(t)}) x`);
    const cols = sharedCols(t, n);
    for (let i = 0; i < rows.length; i += BATCH)
      await tx.query(
        `insert into ${qual(t)} (${[...cols, ...(n.ws ? ["workspace_id"] : [])].map(ident).join(", ")}) overriding system value
         select ${[...cols.map((c) => valueOf(t, c)), ...(n.ws ? ["$2::uuid"] : [])].join(", ")} from jsonb_populate_recordset(null::${qual(t)}, $1::jsonb) r`,
        [jsonArray(rows.slice(i, i + BATCH).map((r) => r.row)), ...(n.ws ? [ws] : [])],
      );
    return rows.length;
  });
}

// A keyless table compared as a multiset: its row count and the hash of its sorted row hashes, on both sides.
const Bag = z.object({ n: z.number(), h: z.string().nullable() });
async function keylessDiffers(tx: Tx, wh: ReadOnlyPg, ws: WorkspaceId, t: Table, n: Target): Promise<boolean> {
  const cols = sharedCols(t, n);
  const sql = (where: string) => `select count(*)::int as n, md5(string_agg(h, '' order by h)) as h from (select ${hashOf(cols)} as h from ${qual(t)} where ${where}) x`;
  const [legacy] = await wh.rows(Bag, sql(filterOf(t)));
  const mine = Bag.parse((await tx.query(sql(n.ws ? "workspace_id = $1" : "true"), n.ws ? [ws] : [])).rows[0]);
  return legacy?.n !== mine.n || legacy.h !== mine.h;
}

const SeqRow = z.object({ schema: z.string(), name: z.string(), last: z.string().nullable(), called: z.boolean() });
/** Sets each carried sequence to legacy's value; `src_meta.seq` never goes lower than it already is. */
async function sequences(ctx: StepCtx, wh: ReadOnlyPg) {
  const rows = await wh.rows(
    SeqRow,
    `select schemaname as schema, sequencename as name, last_value::text as last, last_value is not null as called from pg_sequences
     where schemaname = 'src_meta' or (schemaname ~ '^app_[a-z0-9_]+$' and schemaname !~ '_pr_[0-9]+$')`,
  );
  for (const s of rows) {
    if (s.last === null) continue;
    const name = `${ident(s.schema)}.${ident(s.name)}`;
    const exists = await ctx.owner.pool.query("select 1 from pg_sequences where schemaname = $1 and sequencename = $2", [s.schema, s.name]);
    if (!exists.rowCount) continue;
    const set = s.schema === "src_meta"
      ? ctx.owner.pool.query(`select setval($1::regclass, greatest((select last_value from ${name}), $2::bigint))`, [name, s.last])
      : ctx.owner.pool.query("select setval($1::regclass, $2::bigint, $3)", [name, s.last, s.called]);
    // The shared source sequence left behind its rows stops the move (verify.ts `sequence`); an app's own is its app's to repair.
    await set.catch((e: unknown) => ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: sequence ${s.schema}.${s.name}`, e)));
  }
}

/** Fills each app materialized view legacy had filled (the schema-only dump makes it `WITH NO DATA`), once its tables are in. */
async function refreshViews(ctx: StepCtx, wh: ReadOnlyPg) {
  const views = await wh.rows(z.object({ schema: z.string(), name: z.string() }), "select schemaname as schema, matviewname as name from pg_matviews where schemaname ~ '^app_[a-z0-9_]+$' and schemaname !~ '_pr_[0-9]+$' and ispopulated order by 1, 2");
  // A view that reads another view waits for it: each pass refreshes what it can, until a pass makes no progress.
  let left = views;
  while (left.length) {
    const failed: typeof left = [];
    let last: unknown;
    for (const v of left) await ctx.owner.pool.query(`refresh materialized view ${qual(v)}`).catch((e: unknown) => (failed.push(v), (last = e)));
    if (failed.length === left.length) {
      const names = failed.map((v) => `${v.schema}.${v.name}`).join(", ");
      return void (await ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: materialized views`, new Error(`${names} could not be refreshed: ${String(last)}`))));
    }
    left = failed;
  }
}

/** `tail`, on the quiesced warehouse: every carried table made equal to legacy, the app keys restored, the sequences set. */
export async function warehouseTail(ctx: StepCtx, dump: DumpSchema): Promise<Counts> {
  const url = ctx.src.warehouseUrl;
  if (url === null) return noWarehouse(ctx);
  const wh = readOnlyPg(url, SESSION);
  try {
    const tables = await legacyTables(wh);
    await leaveHistory(ctx.owner, tables);
    const apps = [...new Set(tables.filter((t) => APP.test(t.schema)).map((t) => t.schema))];
    await ensureEach(ctx, url, apps, dump);
    await deferForeignKeys(ctx.owner, ctx.ws, apps);
    // Before any row: a source or app must never hand out a number the copy already holds, whatever fails after this.
    await sequences(ctx, wh);
    const claimed = ctx.modules?.warehouse() ?? {};
    // The source schemas the new core's modules serve, by schema: their legacy tables are those modules' data.
    const served = new Map((await ctx.owner.pool.query("select schema, module from core.source_schemas where workspace_id = $1", [ctx.ws])).rows.map((r) => [String(r.schema), String(r.module)]));
    let missing = 0;
    let rekeyed = 0;
    // Each table the new core has no table of, in rows: left out for a reason, or lost (verification fails on it).
    const kinds: Record<string, Counts> = {};
    const failed = await eachTable(ctx, tables, async (t) => {
      const n = await ctx.owner.tx((tx) => targetOf(tx, t));
      // Its app's DDL never came, or the app made it after the pre-copy.
      if (!n && APP.test(t.schema)) throw new Error("the new core has no such table: the app's schema did not come, or the app made the table after the pre-copy");
      if (!n) {
        const ref = `${t.schema}.${t.name}`;
        // A table a module declares (`legacy_import.warehouse`) is that module's to carry, and to count, in the modules step.
        const by = Object.entries(claimed).find(([, ts]) => ts.includes(ref))?.[0];
        if (by) {
          await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "warehouse_table", ref, why: `carried by module ${by}'s legacy_import` }));
          return;
        }
        missing++;
        const [count] = await wh.rows(z.object({ n: z.coerce.number() }), `select count(*) as n from ${ident(t.schema)}.${ident(t.name)}`);
        const rows = count?.n ?? 0;
        // A source's own sync position (the legacy writer's `scope`): the new core keeps its own per-scope state and reads the window again.
        const owner = t.name === "scope" ? undefined : served.get(t.schema);
        const why = owner ? `module ${owner} serves ${t.schema} and declares no legacy_import for this table: its rows are not carried` : t.name === "scope" ? "the legacy source writer's sync position: the new core keeps its own per-scope state" : "no table of that name in the new core";
        kinds[ref] = { legacy: rows, imported: 0, dropped: owner || !rows ? {} : { [why]: rows } };
        await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "warehouse_table", ref, why: `${rows} row${rows === 1 ? "" : "s"}: ${why}` }));
        return;
      }
      const lacks = unkeyed(t, n);
      if (lacks.length) {
        rekeyed++;
        const ref = `${t.schema}.${t.name}`;
        const [count] = await wh.rows(z.object({ n: z.coerce.number() }), `select count(*) as n from ${qual(t)}`);
        const rows = count?.n ?? 0;
        const why = `the new core keys it by ${lacks.join(", ")}, which legacy never recorded: its rows and their change history are not carried, and the source reads its history again`;
        kinds[ref] = { legacy: rows, imported: 0, dropped: rows ? { [why]: rows } : {} };
        await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "warehouse_table", ref, why: `${rows} row${rows === 1 ? "" : "s"}: ${why}` }));
        return;
      }
      if (t.key.length) await reconcile(ctx.owner, wh, ctx.ws, t, n);
      else await copyWhole(ctx.owner, wh, ctx.ws, t, n);
      // An app's DDL came from `pre`: a column it added since stays behind, and its other columns are carried.
      const drift = APP.test(t.schema) ? t.cols.filter((c) => !n.cols.has(c)) : [];
      if (drift.length) await ctx.owner.tx((tx) => leave(tx, ctx.ws, ctx.stage, `${ctx.stage}.warehouse: ${t.schema}.${t.name} columns`, new Error(`${drift.join(", ")} appeared after the pre-copy and did not come`)));
      if (t.left?.length) {
        const ref = `${t.schema}.${t.name}`;
        const [count] = await wh.rows(z.object({ n: z.coerce.number() }), `select count(*) as n from ${qual(t)} where entity = any($1::text[])`, [t.left]);
        const rows = count?.n ?? 0;
        const why = `the change history of ${t.left.join(", ")}, whose rows are not carried`;
        if (rows) {
          kinds[ref] = { legacy: rows, imported: 0, dropped: { [why]: rows } };
          await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "warehouse_history", ref, why: `${rows} row${rows === 1 ? "" : "s"} left: ${why}` }));
        }
      }
    });
    await refreshViews(ctx, wh);
    // The pre-copy's own failures are settled here: what still failed is listed as the tail's.
    await ctx.owner.tx((tx) => tx.query("delete from cutover.report where workspace_id = $1 and kind = $2 and starts_with(ref, 'pre.warehouse')", [ctx.ws, LEFT_BEHIND]));
    return { legacy: tables.length, imported: tables.length - missing - rekeyed - failed, dropped: { ...(missing ? { no_table: missing } : {}), ...(rekeyed + failed ? { "not carried": rekeyed + failed } : {}) }, kinds };
  } finally {
    // Whatever stopped the copy, the apps open with their foreign keys (the pre-copy set them aside too).
    await restoreForeignKeys(ctx).finally(() => wh.end());
  }
}

/**
 * Verification's warehouse check (Task 8): every carried table whose rows differ from legacy over the shared columns,
 * and every legacy `app_*` table the new core lacks (a `src_*` one the new manifests dropped is listed at `tail`). A legacy
 * install with no warehouse has nothing to compare.
 */
export async function warehouseDiff(owner: Store, ws: WorkspaceId, warehouseUrl: string | null): Promise<Diff[]> {
  if (warehouseUrl === null) return [];
  const wh = readOnlyPg(warehouseUrl, SESSION);
  try {
    const out: Diff[] = [];
    // A `src_*` table the new manifests dropped is listed at `tail`; any other missing one lost its rows.
    const listedMissing = new Set((await owner.pool.query("select ref from cutover.report where workspace_id = $1 and kind = 'warehouse_table'", [ws])).rows.map((r) => z.string().parse(r.ref)));
    const tables = await legacyTables(wh);
    await leaveHistory(owner, tables);
    for (const t of tables) {
      const d = await owner.tx(async (tx): Promise<Diff | undefined> => {
        await session(tx);
        const n = await targetOf(tx, t);
        if (!n) return APP.test(t.schema) || !listedMissing.has(`${t.schema}.${t.name}`) ? { table: `${t.schema}.${t.name}`, missing: -1, changed: 0, extra: 0 } : undefined;
        // Listed at `tail`: its rows are not carried.
        if (unkeyed(t, n).length) return undefined;
        if (!t.key.length) return (await keylessDiffers(tx, wh, ws, t, n)) ? { table: `${t.schema}.${t.name}`, missing: 0, changed: 1, extra: 0 } : undefined;
        return stageKeys(tx, wh, ws, t, n);
      });
      if (d && (d.missing || d.changed || d.extra)) out.push(d);
    }
    return out;
  } finally {
    await wh.end();
  }
}
