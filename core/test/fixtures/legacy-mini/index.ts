import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { Tx } from "../../../src/store/index.ts";

// `legacy-mini`: synthetic legacy stores built from the real shapes at LEGACY_RELEASE. `schema.json` is every SQLite
// store's DDL, printed read-only from the host by `core/scripts/build-legacy-fixture.ts` (no rows); `paperclip.json` is
// the columns of the Paperclip tables the importer reads, from the host's `information_schema` (no rows). Each test
// seeds the rows it needs; nothing here holds private data.

const Schema = z.object({ sqlite: z.record(z.string(), z.array(z.string())) });
const Paperclip = z.record(z.string(), z.array(z.tuple([z.string(), z.string()])));
const SCHEMA = Schema.parse(JSON.parse(readFileSync(join(import.meta.dirname, "schema.json"), "utf8")));
const PAPERCLIP = Paperclip.parse(JSON.parse(readFileSync(join(import.meta.dirname, "paperclip.json"), "utf8")));

export type LegacyMini = {
  root: string;
  /** Inserts one row into a legacy store's table. */
  insert(store: string, table: string, row: Record<string, SQLInputValue>): void;
  /** Runs raw SQL on a legacy store (a test adding a table the map does not name, or changing a row). */
  exec(store: string, sql: string): void;
  close(): void;
};

/**
 * Every store from `schema.json` under a fresh root (or only `stores`), empty and with the real tables and indexes. `from` is
 * another root (its stores closed) to copy whole instead: the stores come with their rows, and no DDL runs.
 */
export function buildLegacyMini(o: { stores?: string[]; from?: string } = {}): LegacyMini {
  const root = mkdtempSync(join(tmpdir(), "legacy-mini-"));
  if (o.from) cpSync(o.from, root, { recursive: true });
  const open = new Map<string, DatabaseSync>();
  for (const [rel, ddl] of Object.entries(SCHEMA.sqlite)) {
    if (o.stores && !o.stores.includes(rel)) continue;
    if (o.from) {
      if (existsSync(join(root, rel))) open.set(rel, new DatabaseSync(join(root, rel)));
      continue;
    }
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    const db = new DatabaseSync(join(root, rel));
    for (const sql of ddl) db.exec(sql);
    open.set(rel, db);
  }
  const db = (store: string) => {
    const d = open.get(store);
    if (!d) throw new Error(`legacy-mini has no store ${store}`);
    return d;
  };
  return {
    root,
    insert(store, table, row) {
      const cols = Object.keys(row);
      db(store)
        .prepare(`insert into "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) values (${cols.map(() => "?").join(", ")})`)
        .run(...cols.map((c) => row[c] ?? null));
    },
    exec: (store, sql) => db(store).exec(sql),
    close: () => {
      for (const d of open.values()) d.close();
    },
  };
}

/** The Paperclip tables the importer reads, in `schema` of the new Postgres, as the cutover's restored dump holds them. */
export async function paperclipSnapshot(tx: Tx, schema: string): Promise<void> {
  await tx.query(`create schema "${schema}"`);
  for (const [table, cols] of Object.entries(PAPERCLIP)) {
    // Types as Paperclip declares them; constraints left out, so a test seeds only the columns it cares about.
    await tx.query(`create table "${schema}"."${table}" (${cols.map(([c, t]) => `"${c}" ${t}`).join(", ")})`);
  }
}

