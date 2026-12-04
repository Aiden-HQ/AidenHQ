// The app's own database (`database: warehouse` in its registry entry): a pooled client for the login the platform made for it,
// a `sql` tag for parameterised queries, and the migrations in `migrations/` applied once at start. The platform puts the login's
// URL at /run/secrets/DATABASE_URL and sets its search_path to the app's own schema, so plain table names are the app's.
// Node runs this file as it is (types are stripped), so keep to erasable TypeScript, and import it with its `.ts` extension.
import { readFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import pg from "pg"

/** A query and its values: build it with the `sql` tag, never by joining strings. */
export class Sql {
  text: string
  values: unknown[]
  constructor(text: string, values: unknown[]) {
    this.text = text
    this.values = values
  }
}

/**
 * A parameterised query: every `${value}` becomes a $n placeholder, so values never reach the SQL text. A `${sql`...`}` inside
 * one is spliced in with its own values (a fragment, or `view()` from sources.ts).
 */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): Sql {
  let text = strings[0]!
  const out: unknown[] = []
  values.forEach((v, i) => {
    if (v instanceof Sql) {
      const base = out.length
      text += v.text.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + base}`)
      out.push(...v.values)
    } else {
      out.push(v)
      text += `$${out.length}`
    }
    text += strings[i + 1]!
  })
  return new Sql(text, out)
}

let pool: pg.Pool | undefined
/** The app's pool, created on first use from its DATABASE_URL secret (`DATABASE_URL_FILE` points a local run elsewhere). */
export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: readFileSync(process.env.DATABASE_URL_FILE || "/run/secrets/DATABASE_URL", "utf8").trim(), max: 5 })
    pool.on("error", (err) => console.error("database pool:", err.message)) // an idle connection that dropped: the pool replaces it
  }
  return pool
}

/** The rows a query returns. */
export async function query<T = Record<string, unknown>>(q: Sql): Promise<T[]> {
  return (await db().query(q.text, q.values)).rows as T[]
}

/** The least a connection needs to be migrated on: a pg client, or anything else with `query(text, values?)` (tests). */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
}

const LOCK = 7_242_001 // one migrator at a time per database, however many replicas start together

/**
 * Applies each `*.sql` file in `dir` that hasn't run yet, in file-name order (`001_create_items.sql`, `002_...`), each in its own
 * transaction together with its row in `schema_migrations`, so a failed file leaves nothing behind and the next start retries
 * it. A file that has run is never read again: change the schema with a new file. Returns the names it applied.
 */
export async function migrate(c: Queryable, dir = "migrations"): Promise<string[]> {
  const files = (await readdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e)))).filter((f) => f.endsWith(".sql")).sort()
  const applied: string[] = []
  await c.query("SELECT pg_advisory_lock($1)", [LOCK])
  try {
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
    const done = new Set(((await c.query("SELECT name FROM schema_migrations")).rows as { name: string }[]).map((r) => r.name))
    for (const f of files) {
      if (done.has(f)) continue
      const body = await readFile(join(dir, f), "utf8")
      await c.query("BEGIN")
      try {
        await c.query(body)
        await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f])
        await c.query("COMMIT")
      } catch (e) {
        await c.query("ROLLBACK")
        throw new Error(`migration ${f} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      applied.push(f)
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock($1)", [LOCK])
  }
  return applied
}

/** Call once before the server listens: runs the pending migrations on one pooled connection. */
export async function ready(dir = "migrations"): Promise<void> {
  const c = await db().connect()
  try {
    const applied = await migrate(c, dir)
    if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`)
  } finally {
    c.release()
  }
}
