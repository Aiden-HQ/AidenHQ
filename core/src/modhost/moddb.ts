import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import type { WorkspaceId } from "../kinds/index.ts";
import { within } from "../proc/index.ts";
import { loginPool as storeLogin, lockCatalog, type Store } from "../store/index.ts";
import type { LoadedModule } from "./registry.ts";
import { errText } from "../kinds/index.ts";

// `list`: every secret's name, which the share scan reads to keep each value out of a shared module. A write is seen by `get`
// at once and its promise settles once it is stored (`vault.ts`).
/** `reread`: the name read again from where it is stored, for a caller that must see another process's latest write (a token
 *  under its lock), through the caller's own connection `db` so it never waits on a second one. */
export type Vault = { get(name: string): string | undefined; put(name: string, value: string): Promise<void>; remove(name: string): Promise<void>; list(): string[]; reread?(name: string, db: { query(sql: string, params: unknown[]): Promise<{ rows: unknown[] }> }): Promise<void> };
export type ModDb = {
  // One parameterised statement, confined to the module's schema and ending by the call's absolute deadline (epoch ms).
  // `alive` is asked before committing, so a call that ended meanwhile leaves nothing behind.
  query(module: string, sql: string, params: unknown[], deadline: number, o?: { tx?: pg.PoolClient; alive?(): boolean }): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  begin(module: string, deadline: number): Promise<pg.PoolClient>;
  provision(m: LoadedModule): Promise<{ ok: true } | { refused: string }>;
  close(): Promise<void>;
};

const MAX_ROWS = 10_000;
const LEDGER = "aidenhq_migrations";
// A migration waits at most this long, for a lock or a statement, then the module is refused and the rest load on.
const MIGRATION_MS = 60_000;
// A file may declare, beside it in `<file>.accepted`, its own sha first and then the ledger shas a shipped release left
// for it in another form (one sha256 per line; blank and `#` lines skipped). Only that file, at that sha, accepts them.
function acceptedLedgerShas(dir: string, file: string, sha: string): Set<string> {
  const at = join(dir, `${file}.accepted`);
  if (!existsSync(at)) return new Set();
  const [current, ...before] = readFileSync(at, "utf8").split(/\s+/).filter((s) => /^[0-9a-f]{64}$/.test(s));
  return current === sha ? new Set(before) : new Set();
}
// Statements that would end or split a host-managed transaction or change the login's identity.
const TX_CONTROL = /^(begin|commit|rollback|end|abort|start|savepoint|release|prepare|set (session |local )?(role|session authorization)|reset (role|session))( |$)/;

// The statement's first words as PostgreSQL reads them: comments (nested block comments included) and whitespace
// between tokens skipped, stopping at the first quote or symbol.
function leadingWords(sql: string): string {
  const words: string[] = [];
  let i = 0;
  while (i < sql.length && words.length < 4) {
    if (/\s/.test(sql.charAt(i))) i++;
    else if (sql.startsWith("--", i)) {
      while (i < sql.length && sql.charAt(i) !== "\n") i++;
    } else if (sql.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      } while (depth > 0 && i < sql.length);
    } else if (/[A-Za-z_]/.test(sql.charAt(i))) {
      let j = i;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql.charAt(j))) j++;
      words.push(sql.slice(i, j).toLowerCase());
      i = j;
    } else break;
  }
  return words.join(" ");
}
const ident = pg.escapeIdentifier;
// A module name's `-` is `_` in its schema and role names (module names hold no `_`), so none needs quoting.
const sqlName = (module: string) => module.replaceAll("-", "_");
const schemaOf = (module: string) => `mod_${sqlName(module)}`;

class Expired extends Error {
  constructor() {
    super("the call's deadline passed before the database answered");
  }
}

// Each module with migrations gets its own schema and two logins that hold no other role and no rights elsewhere: the
// migrator owns the schema and runs the module's migration files, recording each in a ledger only it may append to;
// the runtime login behind `db.query` reads and writes the migrator's tables. Nothing runs on a privileged login
// switched to a module role. Role names are cluster-wide, so they carry a tag of this database, and one workspace
// claims a module's schema for good.
export function modDb(o: { databaseUrl: string; admin: () => Store; store: Store; ws: WorkspaceId; vault: Vault }): ModDb {
  const pools = new Map<string, pg.Pool>();
  let tag: string | undefined;
  const roleOf = async (module: string) => {
    if (!tag) {
      const { rows } = await o.store.pool.query("select current_database() as db");
      tag = createHash("sha256").update(String(rows[0]?.db)).digest("hex").slice(0, 8);
    }
    return { runtime: `mod_${tag}_r_${sqlName(module)}`, migrator: `mod_${tag}_m_${sqlName(module)}` };
  };
  const password = (key: string) => {
    let p = o.vault.get(key);
    if (!p) {
      p = randomBytes(24).toString("base64url");
      void o.vault.put(key, p);
    }
    return p;
  };
  const loginPool = (user: string, pass: string, max: number) => storeLogin(o.databaseUrl, user, pass, max);
  const poolOf = (module: string) => {
    const p = pools.get(module);
    if (!p) throw new Error(`module ${module} has no database`);
    return p;
  };
  // A client from the module's pool by the deadline; one that arrives later goes straight back.
  const client = async (module: string, deadline: number) => {
    const pending = poolOf(module).connect();
    return within(pending, deadline - Date.now(), () => {
      void pending.then((c) => c.release(), () => undefined);
      throw new Expired();
    });
  };
  // `begin` opens the transaction in the same round trip: a statement's setup is one simple-protocol query, not three.
  const run = async (c: pg.PoolClient, module: string, sql: string, params: unknown[], deadline: number, begin = false) => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Expired();
    await c.query(`${begin ? "begin; " : ""}set local search_path = ${ident(schemaOf(module))}; set local statement_timeout = ${Math.max(1, Math.floor(ms))}`);
    if (Date.now() >= deadline) throw new Expired();
    // The extended protocol takes one statement only, even with no parameters.
    const q: pg.QueryConfig & { queryMode: "extended" } = { text: sql, values: params, queryMode: "extended" };
    const r = await c.query(q);
    const rows: Record<string, unknown>[] = r.rows.slice(0, MAX_ROWS);
    return { rows, rowCount: r.rowCount ?? rows.length };
  };
  return {
    async query(module, sql, params, deadline, q) {
      if (TX_CONTROL.test(leadingWords(sql))) throw new Error("transactions are the host's: use db.tx");
      if (q?.tx) return run(q.tx, module, sql, params, deadline);
      const c = await client(module, deadline);
      try {
        const out = await run(c, module, sql, params, deadline, true);
        if (q?.alive && !q.alive()) throw new Error("the call ended before the statement committed");
        await c.query("commit");
        return out;
      } catch (err) {
        await c.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
    async begin(module, deadline) {
      const c = await client(module, deadline);
      await c.query("begin");
      return c;
    },
    async provision(m) {
      if (m.manifest.migrations !== true) return { ok: true };
      if (m.name.length > 40) return { refused: "a module with migrations has a name of at most 40 characters" };
      const schema = schemaOf(m.name);
      const claim = await o.store.pool.query(
        "insert into core.module_schemas (workspace_id, module, schema) values ($1, $2, $3) on conflict (schema) do nothing returning 1",
        [o.ws, m.name, schema],
      );
      if (!claim.rowCount) {
        const mine = await o.store.pool.query("select 1 from core.module_schemas where workspace_id = $1 and module = $2 and schema = $3", [o.ws, m.name, schema]);
        if (!mine.rowCount) return { refused: `another module or workspace in this database holds the schema ${schema}` };
      }
      const role = await roleOf(m.name);
      const pass = { runtime: password(`pg/runtime/${m.name}`), migrator: password(`pg/migrator/${m.name}`) };
      const admin = o.admin();
      try {
        await admin.tx(async (tx) => {
          await lockCatalog(tx);
          for (const [r, p] of [[role.runtime, pass.runtime], [role.migrator, pass.migrator]] as const) {
            const exists = await tx.query("select 1 from pg_roles where rolname = $1", [r]);
            await tx.query(`${exists.rowCount ? "alter" : "create"} role ${ident(r)} login noinherit nocreatedb nocreaterole nobypassrls password ${pg.escapeLiteral(p)}`);
            await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${pg.escapeLiteral(r)}); end $$`);
            await tx.query(`revoke create on schema public from ${ident(r)}`);
          }
          await tx.query(`create schema if not exists ${ident(schema)} authorization ${ident(role.migrator)}`);
          // The ledger is the kernel's: the migrator appends in its migration's own transaction, the runtime can't touch it.
          await tx.query(`create table if not exists ${ident(schema)}.${LEDGER} (file text primary key, sha256 text not null, applied_at timestamptz not null default now())`);
          await tx.query(`alter table ${ident(schema)}.${LEDGER} owner to current_user`);
          await tx.query(`revoke all on ${ident(schema)}.${LEDGER} from public`);
          await tx.query(`grant select, insert on ${ident(schema)}.${LEDGER} to ${ident(role.migrator)}`);
          // History recorded before this ledger existed counts as applied.
          await tx.query(`insert into ${ident(schema)}.${LEDGER} (file, sha256) select file, sha256 from core.module_migrations where workspace_id = $1 and module = $2 on conflict do nothing`, [o.ws, m.name]);
        });
      } finally {
        await admin.close();
      }
      const migrator = await loginPool(role.migrator, pass.migrator, 1);
      try {
        // The runtime login gets the migrator's tables, now and as later migrations add them.
        await migrator.query(`grant usage on schema ${ident(schema)} to ${ident(role.runtime)}`);
        await migrator.query(`alter default privileges in schema ${ident(schema)} grant select, insert, update, delete on tables to ${ident(role.runtime)}`);
        await migrator.query(`alter default privileges in schema ${ident(schema)} grant usage, select, update on sequences to ${ident(role.runtime)}`);
        const r = await migrate(m, migrator, schema);
        if ("refused" in r) return r;
        for (const w of m.manifest.worklist ?? []) {
          const col = await migrator.query("select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3 and data_type = 'timestamp with time zone'", [schema, w.table, w.due]);
          if (!col.rowCount) return { refused: `worklist ${w.table}.${w.due} is not a timestamptz column of this module's schema` };
          const fails = w.fails ? await migrator.query("select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3 and data_type in ('integer', 'bigint', 'smallint')", [schema, w.table, w.fails]) : undefined;
          if (fails && !fails.rowCount) return { refused: `worklist ${w.table}.${w.fails} is not an integer column of this module's schema` };
        }
        for (const r of m.manifest.retention ?? []) {
          const col = await migrator.query("select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3 and data_type = 'timestamp with time zone'", [schema, r.table, r.time_column]);
          if (!col.rowCount) return { refused: `retention ${r.table}.${r.time_column} is not a timestamptz column of this module's schema` };
        }
        await migrator.query(`grant select, insert, update, delete on all tables in schema ${ident(schema)} to ${ident(role.runtime)}`);
      } finally {
        await migrator.end();
      }
      await pools.get(m.name)?.end();
      pools.set(m.name, await loginPool(role.runtime, pass.runtime, 3));
      return { ok: true };
    },
    async close() {
      await Promise.all([...pools.values()].map((p) => p.end()));
    },
  };

  // Forward-only, one transaction per file on the module's own login, which records the file in the module's ledger in
  // that same transaction; the kernel copies the ledger into core.module_migrations and refuses a file edited after it
  // was applied.
  async function migrate(m: LoadedModule, pool: pg.Pool, schema: string): Promise<{ ok: true } | { refused: string }> {
    // One read of the module's ledger and one insert of its rows into the kernel's copy.
    const record = async () => {
      const { rows } = await pool.query(`select file, sha256 from ${ident(schema)}.${LEDGER}`);
      if (rows.length) {
        await o.store.pool.query("insert into core.module_migrations (workspace_id, module, file, sha256) select $1, $2, * from unnest($3::text[], $4::text[]) on conflict do nothing", [o.ws, m.name, rows.map((r) => String(r.file)), rows.map((r) => String(r.sha256))]);
      }
      return new Map(rows.map((r) => [String(r.file), String(r.sha256)]));
    };
    const done = await record();
    const dir = join(m.dir, "migrations");
    if (!existsSync(dir)) return { ok: true };
    let applied = false;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = readFileSync(join(dir, file), "utf8");
      const sha = createHash("sha256").update(sql).digest("hex");
      const was = done.get(file);
      if (was === sha) continue;
      if (was !== undefined) {
        // A declared predecessor already built this file's shape: treat it as applied and let later files converge.
        if (acceptedLedgerShas(dir, file, sha).has(was)) continue;
        return { refused: `migration ${file} was edited after it was applied` };
      }
      const c = await pool.connect();
      try {
        await c.query("begin");
        await c.query(`set local search_path = ${ident(schema)}`);
        await c.query(`set local statement_timeout = ${MIGRATION_MS}`);
        await c.query(`set local lock_timeout = ${MIGRATION_MS}`);
        // Run through plpgsql EXECUTE, which refuses BEGIN, COMMIT and ROLLBACK: a file can't commit its changes apart
        // from its ledger row. The random quote tags can't occur in the file, so nothing in it ends the quoting.
        const q = () => `$m${randomBytes(12).toString("hex")}$`;
        const [outer, inner] = [q(), q()];
        await c.query(`do ${outer} begin execute ${inner}${sql}${inner}; end ${outer}`);
        await c.query(`insert into ${ident(schema)}.${LEDGER} (file, sha256) values ($1, $2)`, [file, sha]);
        await c.query("commit");
        applied = true;
      } catch (err) {
        await c.query("rollback").catch(() => undefined);
        return { refused: `migration ${file} failed: ${errText(err)}` };
      } finally {
        c.release();
      }
    }
    if (applied) await record();
    return { ok: true };
  }
}
