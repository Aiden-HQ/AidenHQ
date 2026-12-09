// The database helpers against real Postgres SQL (PGlite): migrations apply once, in order, each in its own transaction, and a
// second start changes nothing; the `sql` tag numbers and splices its values.
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { PGlite } from "@electric-sql/pglite"
import { migrate, sql, type Queryable } from "./db.ts"
import { readView, view } from "./sources.ts"

// What pg's client does: values use the extended protocol, a bare statement list the simple one (several statements).
const on = (pg: PGlite): Queryable => ({
  query: async (text, values) => (values ? await pg.query(text, values) : { rows: (await pg.exec(text)).at(-1)?.rows ?? [] }),
})
const folder = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

// A PGlite instance compiles its Wasm on first use: seconds on a loaded CI runner, past bun's 5 s default.
const PGLITE_MS = 30_000

test("migrations run once, in file order, and a second start applies nothing", async () => {
  const pg = new PGlite()
  const dir = folder({
    "002_add_note.sql": "ALTER TABLE items ADD COLUMN note text; UPDATE items SET note = 'first';",
    "001_create_items.sql": "CREATE TABLE items (id int PRIMARY KEY); INSERT INTO items VALUES (1);",
    "README.md": "not a migration",
  })
  expect(await migrate(on(pg), dir)).toEqual(["001_create_items.sql", "002_add_note.sql"])
  expect(await migrate(on(pg), dir)).toEqual([])
  expect((await pg.query("SELECT * FROM items")).rows).toEqual([{ id: 1, note: "first" }]) // 001 ran before 002, and neither twice
  writeFileSync(join(dir, "003_more.sql"), "INSERT INTO items VALUES (2, 'second');")
  expect(await migrate(on(pg), dir)).toEqual(["003_more.sql"]) // only the new file
  expect((await pg.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => (r as { name: string }).name)).toEqual(["001_create_items.sql", "002_add_note.sql", "003_more.sql"])
}, PGLITE_MS)

test("a failing migration leaves nothing behind and is retried at the next start; no folder is no migrations", async () => {
  const pg = new PGlite()
  const dir = folder({ "001_ok.sql": "CREATE TABLE a (id int);", "002_bad.sql": "CREATE TABLE b (id int); SELECT nope FROM a;" })
  await expect(migrate(on(pg), dir)).rejects.toThrow(/migration 002_bad.sql failed/)
  expect((await pg.query("SELECT to_regclass('b') AS t")).rows).toEqual([{ t: null }]) // rolled back with its row
  writeFileSync(join(dir, "002_bad.sql"), "CREATE TABLE b (id int);")
  expect(await migrate(on(pg), dir)).toEqual(["002_bad.sql"]) // 001 was kept and is not repeated
  expect(await migrate(on(pg), join(dir, "missing"))).toEqual([])
}, PGLITE_MS)

test("sql numbers its values and splices nested fragments with theirs", () => {
  const q = sql`SELECT * FROM t WHERE a = ${1} AND ${sql`b = ${"x"} OR c = ${"y"}`} AND d = ${4}`
  expect(q.text).toBe("SELECT * FROM t WHERE a = $1 AND b = $2 OR c = $3 AND d = $4")
  expect(q.values).toEqual([1, "x", "y", 4])
})
