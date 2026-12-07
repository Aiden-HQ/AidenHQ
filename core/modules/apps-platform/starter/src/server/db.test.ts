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

test("a source view is a quoted, qualified name that only plain names make", async () => {
  expect(view("github", "issues").text).toBe('"src_github"."issues"')
  expect(() => view("github", 'issues"; DROP TABLE x; --')).toThrow(/not a source or view name/)
  expect(() => view("src_github;", "issues")).toThrow()
  const pg = new PGlite()
  await pg.exec("CREATE SCHEMA src_demo; CREATE VIEW src_demo.items AS SELECT 1 AS id; CREATE TABLE items (id int)") // an app table of the same name
  const q = sql`SELECT id FROM ${view("demo", "items")} WHERE id = ${1}`
  expect((await pg.query(q.text, q.values)).rows).toEqual([{ id: 1 }])
  expect(typeof readView).toBe("function")
}, PGLITE_MS)

test("a literal $1 inside a nested fragment stays literal; a migration that controls transactions is refused", async () => {
  const q = sql`SELECT ${sql`'$1' AS lit, ${"x"} AS v`}, ${2} AS w`
  expect(q.text).toBe("SELECT '$1' AS lit, $1 AS v, $2 AS w")
  expect(q.values).toEqual(["x", 2])
  // The statement check needs no database: a connection that records what it is sent is enough.
  const sent: string[] = []
  const fake: Queryable = { query: async (text) => (sent.push(text), { rows: text.includes("hashtext") ? [{ k: 1 }] : [] }) }
  await expect(migrate(fake, folder({ "001_tx.sql": "BEGIN; CREATE TABLE t (id int); COMMIT;" }))).rejects.toThrow(/controls transactions itself/)
  await expect(migrate(fake, folder({ "001_x.sql": "CREATE TABLE t (id int); COMMIT;" }))).rejects.toThrow(/controls transactions itself/)
  expect(sent.some((t) => t.includes("CREATE TABLE t"))).toBe(false) // refused before it ran
  // A function body with its own BEGIN, in a tag with digits, is fine.
  const fn = "-- BEGIN in a comment\nCREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body1$\nBEGIN\n  RETURN 1;\nEND $body1$;"
  await migrate(fake, folder({ "001_f.sql": fn }))
  expect(sent).toContain(fn)
  // A SQL-language function's BEGIN ATOMIC body is not a transaction command; ABORT is ROLLBACK's synonym.
  const atomic = "CREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;"
  await migrate(fake, folder({ "001_g.sql": atomic }))
  expect(sent).toContain(atomic)
  await expect(migrate(fake, folder({ "001_a.sql": "CREATE TABLE u (id int); ABORT;" }))).rejects.toThrow(/controls transactions itself/)
  expect(view("github", "a_view_name_longer_than_thirty_one_characters").text).toContain("a_view_name_longer_than_thirty_one_characters")
})
