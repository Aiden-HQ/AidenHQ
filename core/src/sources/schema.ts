import { COLUMN_TYPES, HOST_COLUMNS, HOST_TABLES, SourceDecl, type ParsedSourceDecl, type Table, type ViewDecl } from "@aidenhq/core-sdk";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { loginPool, lockCatalog, RESERVED_TABLES, type Store, type Tx } from "../store/index.ts";

export type Vault = { get(name: string): string | undefined; put(name: string, value: string): void };
export type SchemaDeps = { databaseUrl: string; admin: () => Store; store: Store; vault: Vault };

const ident = pg.escapeIdentifier;
const lit = pg.escapeLiteral;
const DDL_MS = 60_000;
// How `format_type` names each vocabulary type, so a re-applied declaration is compared as Postgres stores it.
const STORED: Record<string, string> = {
  text: "text", boolean: "boolean", integer: "integer", bigint: "bigint", numeric: "numeric", real: "real",
  "double precision": "double precision", date: "date", timestamptz: "timestamp with time zone", jsonb: "jsonb",
  "text[]": "text[]", "integer[]": "integer[]",
};
const VOCABULARY = new Set<string>(COLUMN_TYPES);
const RESERVED_COLUMNS = new Set<string>(HOST_COLUMNS);

export const schemaOf = (source: string) => `src_${source}`;

// Every check runs before any SQL: a refusal names the table and column. The declaration is untrusted module output.
export function validateDecl(raw: unknown): ParsedSourceDecl {
  const parsed = SourceDecl.safeParse(raw);
  if (!parsed.success) throw new Error(`source declaration refused: ${parsed.error.issues.map((i) => `${i.path.join(".") || "source"}: ${i.message}`).join("; ")}`);
  const d = parsed.data;
  if (d.name.length > 40) throw new Error(`source ${d.name}: a source name is at most 40 characters`);
  const names = new Set<string>();
  for (const t of d.tables) {
    const where = `source ${d.name} table ${t.name}`;
    if (RESERVED_TABLES.has(t.name)) throw new Error(`${where}: the name is the kernel's (${[...RESERVED_TABLES].join(", ")})`);
    if (names.has(t.name)) throw new Error(`${where}: declared twice`);
    names.add(t.name);
    for (const [col, type] of Object.entries(t.cols)) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(col)) throw new Error(`${where} column ${col}: not a plain lowercase identifier`);
      if (RESERVED_COLUMNS.has(col)) throw new Error(`${where} column ${col}: the name is the kernel's (${HOST_COLUMNS.join(", ")})`);
      if (!VOCABULARY.has(type)) throw new Error(`${where} column ${col}: type ${JSON.stringify(type)} is not one of ${COLUMN_TYPES.join(", ")}`);
    }
    const declared = (role: string, cols: readonly string[]) => {
      for (const c of cols) if (!Object.hasOwn(t.cols, c)) throw new Error(`${where} column ${c}: named in ${role} but not declared in cols`);
    };
    declared("key", t.key);
    declared("tracked", t.tracked);
    declared("search", t.search ?? []);
    declared("scope", t.scope ? [t.scope] : []);
    declared("url", t.url ? [t.url] : []);
    declared("announce.resource", t.announce ? [t.announce.resource] : []);
    // A derived event has only its row, which names no namespace: an event-keyed source announces through its own events.
    if (t.announce && d.namespace === "event") throw new Error(`${where}: announce derives events with no namespace, and this source keys events by their own (namespace: event): emit the events on the item instead`);
    declared("deleted", t.deleted ? [t.deleted] : []);
    declared("edited", t.edited ? [t.edited] : []);
    declared("seen", t.seen ? [t.seen] : []);
    if (t.deleted && t.cols[t.deleted] !== "boolean") throw new Error(`${where} column ${t.deleted}: deleted must be a boolean column`);
    if (t.edited && t.cols[t.edited] !== "timestamptz") throw new Error(`${where} column ${t.edited}: edited must be a timestamptz column`);
    if (t.seen && (t.cols[t.seen] !== "timestamptz" || t.key.includes(t.seen))) throw new Error(`${where} column ${t.seen}: seen must be a timestamptz column outside the key`);
  }
  // The views the declaration derives from its tables and change log join the hand-written ones, so every consumer reads one list; a hand-written view may read a derived one, so those come first.
  const sch = ident(schemaOf(d.name));
  const derived: ViewDecl[] = [
    ...d.tables.flatMap((t) => {
      if (!t.view) return [];
      for (const h of t.view.hide ?? []) {
        if (!Object.hasOwn(t.cols, h)) throw new Error(`source ${d.name} table ${t.name} view ${t.view.name}: hides ${h}, which is not a column`);
        // `tsv` carries the words of every searched column, so a hidden one must not be searched.
        if (t.search?.includes(h)) throw new Error(`source ${d.name} table ${t.name} view ${t.view.name}: hides ${h}, which the table searches (its tsv would still carry the words)`);
      }
      const cols = [...Object.keys(t.cols).filter((c) => !t.view!.hide?.includes(c)), "baseline", "first_seen_at", "ingested_at", "seq", ...(t.search?.length ? ["tsv"] : [])];
      return [{ name: t.view.name, comment: t.view.comment, select: `SELECT ${cols.map(ident).join(", ")} FROM ${sch}.${ident(t.name)}` }];
    }),
    ...(d.changes ? [{ name: "changes", comment: d.changes.comment, select: `SELECT seq, entity, entity_id, scope${d.changes.scope ? ` AS ${ident(d.changes.scope)}` : ""}, field, old_value, new_value, ${d.changes.url === false ? "" : "url, "}observed_at, false AS baseline FROM ${sch}.change` }] : []),
  ];
  d.views = [...derived, ...d.views];
  for (const v of d.views) {
    if (names.has(v.name) || RESERVED_TABLES.has(v.name)) throw new Error(`source ${d.name} view ${v.name}: the name is already a table`);
    names.add(v.name);
  }
  return d;
}

// One statement each: every generated statement runs alone through the extended protocol.
export function tableDdl(schema: string, t: Table): string[] {
  const s = ident(schema);
  const cols = Object.entries(t.cols).map(([c, type]) => `  ${ident(c)} ${type}${t.key.includes(c) ? " NOT NULL" : ""}`);
  // 'simple': no stemming or stop words, so product names, codes and handles match as written.
  const tsv = t.search?.length ? [`  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', ${t.search.map((c) => `coalesce(${ident(c)}, '')`).join(" || ' ' || ")})) STORED`] : [];
  const body = [
    "  workspace_id uuid NOT NULL",
    ...cols,
    ...tsv,
    "  baseline boolean NOT NULL DEFAULT false",
    "  first_seen_at timestamptz NOT NULL DEFAULT now()",
    "  ingested_at timestamptz NOT NULL DEFAULT now()",
    "  seq bigint NOT NULL DEFAULT nextval('src_meta.seq')",
    `  PRIMARY KEY (${["workspace_id", ...t.key].map(ident).join(", ")})`,
  ];
  return [
    `CREATE TABLE IF NOT EXISTS ${s}.${ident(t.name)} (\n${body.join(",\n")}\n)`,
    `CREATE INDEX IF NOT EXISTS ${ident(`${t.name}_seq`)} ON ${s}.${ident(t.name)} (seq)`,
    ...(tsv.length ? [`CREATE INDEX IF NOT EXISTS ${ident(`${t.name}_tsv`)} ON ${s}.${ident(t.name)} USING gin (tsv)`] : []),
  ];
}

function commonDdl(schema: string): string[] {
  const s = ident(schema);
  return [
    `CREATE TABLE IF NOT EXISTS ${s}.change (
  seq bigint PRIMARY KEY DEFAULT nextval('src_meta.seq'),
  workspace_id uuid NOT NULL,
  entity text NOT NULL,
  entity_id text NOT NULL,
  scope text,
  field text NOT NULL,
  old_value text,
  new_value text,
  url text,
  observed_at timestamptz NOT NULL DEFAULT now()
)`,
    `CREATE INDEX IF NOT EXISTS change_entity ON ${s}.change (workspace_id, entity, entity_id)`,
  ];
}

const Col = z.object({ table: z.string(), column: z.string(), type: z.string() });
const Key = z.object({ table: z.string(), cols: z.array(z.string()) });

// The connection a loaded source's events are logged under: the receipt prune keeps a connection's receipts back to the oldest
// range its sources still owe.
export async function recordConnection(store: Store, ws: WorkspaceId, source: string, connection: string): Promise<void> {
  await store.pool.query("update core.source_schemas set connection = $3 where workspace_id = $1 and source = $2 and connection is distinct from $3", [ws, source, connection]);
}

// Each source has its own schema, owned by its own login that holds no other role: all module-supplied DDL and view SQL
// runs as that login, so nothing a module writes can reach beyond its schema. Role names are cluster-wide, so they carry
// a tag of this database, and one workspace claims a source's schema for good.
export async function applySchema(d: SchemaDeps, ws: WorkspaceId, module: string, raw: unknown): Promise<ParsedSourceDecl> {
  const decl = validateDecl(raw);
  const schema = schemaOf(decl.name);
  const statements = [...commonDdl(schema), ...decl.tables.flatMap((t) => tableDdl(schema, t))];
  const sha = createHash("sha256").update(JSON.stringify(decl)).digest("hex");
  const claim = await d.store.pool.query(
    "insert into core.source_schemas (workspace_id, source, module, schema) values ($1, $2, $3, $4) on conflict (schema) do nothing returning 1",
    [ws, decl.name, module, schema],
  );
  if (!claim.rowCount) {
    const mine = await d.store.pool.query("select module from core.source_schemas where workspace_id = $1 and schema = $2", [ws, schema]);
    if (!mine.rowCount) throw new Error(`another workspace in this database holds source ${decl.name}'s schema`);
    if (mine.rows[0]?.module !== module) throw new Error(`source ${decl.name} belongs to module ${String(mine.rows[0]?.module)}, not ${module}`);
  }
  const role = await ownerRole(d.store, decl.name);
  const password = passwordOf(d.vault, `sources/${schema}.pw`);
  const admin = d.admin();
  const owner = await admin.pool.connect();
  try {
    // One pinned session holds the lock across every step, so two loaders never interleave on one schema.
    await owner.query("select pg_advisory_lock(hashtext($1))", [schema]);
    try {
      // Fixed statements only: no module-supplied text reaches the owner connection.
      // The pinned session autocommits: the login's catalog changes are one short transaction under the catalog lock.
      await owner.query("begin");
      try {
        await lockCatalog(owner);
        const exists = await owner.query("select 1 from pg_roles where rolname = $1", [role]);
        await owner.query(`${exists.rowCount ? "alter" : "create"} role ${ident(role)} login noinherit nocreatedb nocreaterole nobypassrls password ${lit(password)}`);
        await owner.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${lit(role)}); end $$`);
        await owner.query(`revoke create on schema public from ${ident(role)}`);
        await owner.query("commit");
      } catch (err) {
        await owner.query("rollback").catch(() => undefined);
        throw err;
      }
      await owner.query(`create schema if not exists ${ident(schema)} authorization ${ident(role)}`);
      await owner.query(`revoke all on schema ${ident(schema)} from public`);
      await owner.query(`grant usage on schema src_meta to ${ident(role)}`);
      // A declaration already applied whole leaves its views alone: replacing one takes an exclusive lock that queues behind every reader.
      const applied = await d.store.pool.query("select ddl_sha256 from core.source_schemas where workspace_id = $1 and source = $2", [ws, decl.name]);
      await asSchemaRole(d.databaseUrl, { ws, role, password, schema }, decl, statements, applied.rows[0]?.ddl_sha256 === sha);
      await owner.query(`grant usage on schema ${ident(schema)} to aidenhq_app, agents_open`);
      // The writer gets the tables only: it never reads a module's view, whose functions would run with its rights.
      const tables = [...HOST_TABLES, ...decl.tables.map((t) => t.name)].map((t) => `${ident(schema)}.${ident(t)}`);
      await owner.query(`grant select, insert, update, delete on ${tables.join(", ")} to aidenhq_app`);
      // Readers see the views and the tables declared open, never the other tables behind them.
      const readable = [...decl.views.map((v) => v.name), ...decl.tables.filter((t) => t.open).map((t) => t.name)];
      await owner.query(`revoke all on all tables in schema ${ident(schema)} from agents_open`);
      for (const name of readable) await owner.query(`grant select on ${ident(schema)}.${ident(name)} to agents_open`);
      await owner.query("update core.source_schemas set ddl_sha256 = $3, views = $4, applied_at = now() where workspace_id = $1 and source = $2", [ws, decl.name, sha, readable]);
    } finally {
      await owner.query("select pg_advisory_unlock(hashtext($1))", [schema]);
    }
  } finally {
    owner.release();
    await admin.close();
  }
  return decl;
}

async function asSchemaRole(databaseUrl: string, as: { ws: WorkspaceId; role: string; password: string; schema: string }, decl: ParsedSourceDecl, statements: string[], applied: boolean) {
  const { ws, role, password, schema } = as;
  const pool = await loginPool(databaseUrl, role, password, 1);
  const c = await pool.connect();
  const run = (text: string, values: unknown[] = []) => {
    // The extended protocol takes exactly one statement, so a declaration carrying a second one fails here.
    const q: pg.QueryConfig & { queryMode: "extended" } = { text, values, queryMode: "extended" };
    return c.query(q);
  };
  try {
    await c.query("begin");
    await c.query(`set local statement_timeout = ${DDL_MS}`);
    await c.query(`set local lock_timeout = ${DDL_MS}`);
    await c.query(`set local search_path = ${ident(schema)}`);
    // The apps' grant reconcile holds this lock: taken before any DDL, so a grant never lands on a view this load drops and
    // the two never wait on each other's catalog rows.
    await c.query("select pg_advisory_xact_lock(hashtext('core.apps.reconcile:' || $1))", [ws]);
    const before = await existing(run, schema);
    for (const t of decl.tables) refuseChanges(schema, t, before);
    for (const sql of statements) await run(sql);
    for (const t of decl.tables) {
      for (const [col, type] of Object.entries(t.cols)) {
        if (!before.cols.has(`${t.name}.${col}`)) await run(`ALTER TABLE ${ident(schema)}.${ident(t.name)} ADD COLUMN IF NOT EXISTS ${ident(col)} ${type}`);
      }
    }
    // Views exist as the applied declaration made them: nothing to replace unless one is missing (dropped since).
    const held = applied && decl.views.length > 0 && Number((await run("select count(*) as n from pg_class where relnamespace = $1::regnamespace and relkind = 'v' and relname = any($2::text[])", [schema, decl.views.map((v) => v.name)])).rows[0]?.n) === decl.views.length;
    for (const v of held ? [] : decl.views) {
      // The select goes last, after a newline, so a trailing comment in it can swallow nothing the kernel wrote.
      const create = (verb: string) => run(`${verb} VIEW ${ident(schema)}.${ident(v.name)} AS\n${v.select}`);
      // Postgres replaces a view only when its old columns keep their places: one that inserts, moves or drops a column is
      // dropped and created again in this transaction, keeping every role's read of it (an app's included); a view that depends
      // on it refuses the drop by name.
      await c.query("savepoint view_replace");
      try {
        await create("CREATE OR REPLACE");
      } catch (e) {
        if (!(e instanceof pg.DatabaseError) || e.code !== "42P16") throw e;
        await c.query("rollback to savepoint view_replace");
        const readers = await run(
          `select distinct a.grantee::regrole::text as role from pg_class c, aclexplode(c.relacl) a
           where c.oid = $1::regclass and a.privilege_type = 'SELECT' and a.grantee <> c.relowner and a.grantee <> 0`,
          [`${ident(schema)}.${ident(v.name)}`],
        );
        await run(`DROP VIEW ${ident(schema)}.${ident(v.name)}`);
        await create("CREATE");
        for (const r of readers.rows) await run(`GRANT SELECT ON ${ident(schema)}.${ident(v.name)} TO ${String(r.role)}`);
      }
      if (v.comment !== undefined) await run(`COMMENT ON VIEW ${ident(schema)}.${ident(v.name)} IS ${lit(v.comment)}`);
    }
    // A table whose declaration no longer searches loses its tsv column and index, now that no view of this load reads it.
    for (const t of decl.tables) {
      if (!t.search?.length && before.tsv.has(t.name)) {
        await run(`DROP INDEX IF EXISTS ${ident(schema)}.${ident(`${t.name}_tsv`)}`);
        await run(`ALTER TABLE ${ident(schema)}.${ident(t.name)} DROP COLUMN IF EXISTS tsv`);
      }
    }
    // Nothing a module supplied may run later with another role's rights: no trigger, rule or function in the schema.
    const code = await run(
      `select (select count(*) from pg_trigger t join pg_class r on r.oid = t.tgrelid where r.relnamespace = $1::regnamespace and not t.tgisinternal)
            + (select count(*) from pg_rewrite w join pg_class r on r.oid = w.ev_class where r.relnamespace = $1::regnamespace and w.rulename <> '_RETURN')
            + (select count(*) from pg_proc p where p.pronamespace = $1::regnamespace) as n`,
      [schema],
    );
    if (Number(code.rows[0]?.n) !== 0) throw new Error(`source ${decl.name}: its schema holds a trigger, rule or function, which a source may not create`);
    await c.query("commit");
  } catch (err) {
    await c.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    c.release();
    await pool.end();
  }
}

type Existing = { cols: Map<string, string>; keys: Map<string, string[]>; tsv: Map<string, string> };
async function existing(run: (sql: string, v?: unknown[]) => Promise<pg.QueryResult>, schema: string): Promise<Existing> {
  const cols = await run(
    `select c.relname as table, a.attname as column, format_type(a.atttypid, a.atttypmod) as type
     from pg_attribute a join pg_class c on c.oid = a.attrelid
     where c.relnamespace = $1::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
    [schema],
  );
  const keys = await run(
    `select c.relname as table, array_agg(a.attname order by k.ord)::text[] as cols
     from pg_index i join pg_class c on c.oid = i.indrelid
     cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
     join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
     where c.relnamespace = $1::regnamespace and i.indisprimary group by c.relname`,
    [schema],
  );
  const tsv = await run(
    `select c.relname as table, pg_get_expr(d.adbin, d.adrelid) as expr from pg_attrdef d join pg_class c on c.oid = d.adrelid
     join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum where c.relnamespace = $1::regnamespace and a.attname = 'tsv'`,
    [schema],
  );
  return {
    tsv: new Map(tsv.rows.map((r) => z.object({ table: z.string(), expr: z.string() }).parse(r)).map((r) => [r.table, r.expr])),
    cols: new Map(cols.rows.map((r) => Col.parse(r)).map((r) => [`${r.table}.${r.column}`, r.type])),
    keys: new Map(keys.rows.map((r) => Key.parse(r)).map((r) => [r.table, r.cols])),
  };
}

// Only additive changes apply: a new table or column. A changed type or key is refused, naming the table and column.
function refuseChanges(schema: string, t: Table, e: Existing) {
  const key = e.keys.get(t.name);
  if (!key) return;
  const want = ["workspace_id", ...t.key];
  if (key.join(",") !== want.join(",")) throw new Error(`source table ${schema}.${t.name}: key (${key.join(", ")}) cannot change to (${want.join(", ")})`);
  // The search column is generated once: a changed search list is refused, never silently ignored. Dropping the whole
  // list is the one allowed change (the loader drops the column and its index after the views are replaced).
  const expr = e.tsv.get(t.name);
  const search = t.search ?? [];
  // The columns the stored expression reads, in order (Postgres quotes an identifier only where it must).
  const stored = expr === undefined ? [] : [...expr.matchAll(/coalesce\(("?)([a-z_][a-z0-9_]*)\1,/gi)].map((m) => m[2]);
  const covered = stored.join(",") === search.join(",");
  if (search.length > 0 && (expr === undefined || !covered)) throw new Error(`source table ${schema}.${t.name}: search (${search.join(", ")}) cannot change on an existing table`);
  for (const [col, type] of Object.entries(t.cols)) {
    const had = e.cols.get(`${t.name}.${col}`);
    if (had !== undefined && had !== STORED[type]) throw new Error(`source table ${schema}.${t.name} column ${col}: type ${had} cannot change to ${type}`);
  }
}

async function ownerRole(store: Store, source: string): Promise<string> {
  const { rows } = await store.pool.query("select current_database() as db");
  return `src_${createHash("sha256").update(String(rows[0]?.db)).digest("hex").slice(0, 8)}_${source}`;
}

function passwordOf(vault: Vault, key: string): string {
  let p = vault.get(key);
  if (!p) {
    p = randomBytes(24).toString("base64url");
    void vault.put(key, p);
  }
  return p;
}

// The login a source's schema-scoped reads run as (`sources.read`): its owner role, with the vault's password.
async function schemaLogin(d: Pick<SchemaDeps, "databaseUrl" | "store" | "vault">, source: string): Promise<pg.Pool> {
  return loginPool(d.databaseUrl, await ownerRole(d.store, source), passwordOf(d.vault, `sources/${schemaOf(source)}.pw`), 2);
}

// The read grants of one non-module login (an app's): USAGE on each listed source's schema and SELECT on exactly its
// readable relations (its views and open tables), and neither on every other source schema of the workspace. Identifiers come from the catalog, never the caller,
// except the role, which must exist. Idempotent: run again whenever an app's sources or a source's views change. `tx` is
// an owner-role transaction, so a caller holding a transaction-scoped lock applies the grants under it.
export async function grantSourceReads(tx: Tx, ws: WorkspaceId, role: string, sources: readonly string[]): Promise<void> {
  {
    const r = await tx.query("select 1 from pg_roles where rolname = $1", [role]);
    if (!r.rowCount) throw new Error(`role ${role} does not exist`);
    const { rows } = await tx.query("select source, schema, views from core.source_schemas where workspace_id = $1 and applied_at is not null", [ws]);
    for (const row of rows.map((x) => z.object({ source: z.string(), schema: z.string(), views: z.array(z.string()) }).parse(x))) {
      // Only the relations the current declaration publishes, and only those that exist.
      const views = await tx.query("select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = any($2) and c.relkind in ('r', 'p', 'v', 'm')", [row.schema, row.views]);
      const names = views.rows.map((v) => `${ident(row.schema)}.${ident(String(v.relname))}`);
      if (sources.includes(row.source)) {
        await tx.query(`grant usage on schema ${ident(row.schema)} to ${ident(role)}`);
        await tx.query(`revoke all on all tables in schema ${ident(row.schema)} from ${ident(role)}`);
        if (names.length) await tx.query(`grant select on ${names.join(", ")} to ${ident(role)}`);
      } else {
        await tx.query(`revoke all on all tables in schema ${ident(row.schema)} from ${ident(role)}`);
        await tx.query(`revoke usage on schema ${ident(row.schema)} from ${ident(role)}`);
      }
    }
  }
}

const READ_ROWS = 10_000;

// `sources.read`: a source's declared read, on its own schema login, in a read-only transaction bounded by the call's
// deadline, returning at most 10,000 rows. `$1` is always the workspace. Only the source's own module may run it.
export function sourceReader(d: Pick<SchemaDeps, "databaseUrl" | "store" | "vault">) {
  const pools = new Map<string, Promise<pg.Pool>>();
  return {
    async read(ws: WorkspaceId, caller: { module: string }, decl: ParsedSourceDecl, name: string, params: unknown[], deadlineMs: number): Promise<{ rows: Record<string, unknown>[] } | { refused: string }> {
      const owner = await d.store.pool.query("select module from core.source_schemas where workspace_id = $1 and source = $2", [ws, decl.name]);
      if (owner.rows[0]?.module !== caller.module) return { refused: `only module ${String(owner.rows[0]?.module ?? "(none)")} may read source ${decl.name}` };
      if (!Object.hasOwn(decl.reads, name)) return { refused: `source ${decl.name} declares no read ${name}` };
      const sql = decl.reads[name] ?? "";
      let pool = pools.get(decl.name);
      if (!pool) {
        pool = schemaLogin(d, decl.name);
        pools.set(decl.name, pool);
        pool.catch(() => pools.delete(decl.name));
      }
      const c = await (await pool).connect();
      try {
        await c.query("begin transaction read only");
        await c.query(`set local statement_timeout = ${Math.max(1, Math.floor(deadlineMs))}`);
        // The cap is applied by Postgres, so a large result is never buffered; the read goes last, after a newline.
        const q: pg.QueryConfig & { queryMode: "extended" } = { text: `SELECT * FROM (\n${sql}\n) AS r LIMIT ${READ_ROWS}`, values: [ws, ...params], queryMode: "extended" };
        const r = await c.query(q);
        await c.query("commit");
        return { rows: r.rows };
      } catch (err) {
        await c.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
    async close() {
      await Promise.all([...pools.values()].map((p) => p.then((x) => x.end(), () => undefined)));
    },
  };
}

const AGENT_ROWS = 1_001;
// A bulk export asks past the delivered-page cap (one page's 1,001 plus a row to prove more remain).
const AGENT_ROWS_MAX = 20_001;

/**
 * The read agents' SQL runs as (`warehouse_query`, `source_new`: the apps platform's warehouse tools): a login of its own and
 * a member of `agents_open`, so it reads exactly the views granted to agents (and `src_meta.ingest_run`) and nothing else.
 * One read-only statement under the call's deadline, at most 1,001 rows unless the caller names a bounded `rows` (a bulk
 * export, never a model-facing page). The connection is destroyed afterwards, never
 * pooled: session state a statement left behind (an advisory lock a rollback keeps) reaches no later query. `searchPath`
 * names schemas a module granted agents_open (its own tables); an identifier that is not plain is refused.
 */
export function warehouseReader(d: Pick<SchemaDeps, "databaseUrl" | "admin" | "store" | "vault">) {
  let login: Promise<{ role: string; password: string }> | undefined;
  const provision = async () => {
    const { rows } = await d.store.pool.query("select current_database() as db");
    const role = `agents_read_${createHash("sha256").update(String(rows[0]?.db)).digest("hex").slice(0, 8)}`;
    const password = passwordOf(d.vault, "sources/agents-read.pw");
    const admin = d.admin();
    try {
      await admin.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtext('core.agents-read'))");
        await lockCatalog(tx);
        const exists = await tx.query("select 1 from pg_roles where rolname = $1", [role]);
        await tx.query(`${exists.rowCount ? "alter" : "create"} role ${ident(role)} login inherit nocreatedb nocreaterole nobypassrls password ${lit(password)}`);
        await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${lit(role)}); end $$`);
        await tx.query(`revoke create on schema public from ${ident(role)}`);
        await tx.query(`grant agents_open to ${ident(role)}`);
      });
    } finally {
      await admin.close();
    }
    return { role, password };
  };
  return {
    async query(sql: string, values: unknown[], o: { timeoutMs: number; searchPath?: string[]; rows?: number }): Promise<Record<string, unknown>[]> {
      const limit = o.rows ?? AGENT_ROWS;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > AGENT_ROWS_MAX) throw new Error(`a read asks for 1 to ${AGENT_ROWS_MAX} rows`);
      login ??= provision();
      const { role, password } = await login.catch((err: unknown) => {
        login = undefined;
        throw err;
      });
      const path = o.searchPath ?? [];
      if (path.some((s) => !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(s))) throw new Error("searchPath names plain schema identifiers");
      const url = new URL(d.databaseUrl);
      url.username = role;
      url.password = password;
      for (const k of ["user", "password", "options"]) url.searchParams.delete(k);
      const c = new pg.Client({ connectionString: url.toString() });
      c.on("error", () => undefined);
      await c.connect();
      try {
        await c.query("begin transaction read only");
        await c.query(`set local statement_timeout = ${Math.max(1, Math.floor(o.timeoutMs))}`);
        if (path.length) await c.query(`set local search_path = ${path.map(ident).join(", ")}`);
        const q: pg.QueryConfig & { queryMode: "extended" } = { text: `SELECT * FROM (\n${sql}\n) AS r LIMIT ${limit}`, values, queryMode: "extended" };
        const r = await c.query(q);
        return r.rows;
      } finally {
        await c.end().catch(() => undefined);
      }
    },
  };
}
