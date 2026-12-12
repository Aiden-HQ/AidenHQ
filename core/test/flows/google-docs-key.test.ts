import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { docsDecl } from "../../modules/google/src/source.ts";
import { sourcesDb } from "../fixtures/source-world.ts";

// `src_docs.doc` is keyed by account. A key cannot be widened beside the old one, so the migration rewrites it before the new
// declaration loads (the loader refuses a changed key); rows follow the workspace's Drive accounts, history follows the first.
const MIGRATION = readFileSync(new URL("../fixtures/squashed-migrations/202612101930_google_docs_account.sql", import.meta.url), "utf8");

const oldDecl = () => {
  const t = docsDecl.tables[0]!;
  const { account: _a, listed_at: _l, ...cols } = t.cols;
  const { seen: _s, ...rest } = t;
  const { namespace: _n, reads: _r, ...decl } = docsDecl;
  return { ...decl, tables: [{ ...rest, key: ["source", "doc_id"], cols }], views: [] };
};

test("the migration keys existing documents by account, copies them to every Drive account and moves the change history", async () => {
  const w = await sourcesDb();
  try {
    const q = (sql: string, values: unknown[] = []) => w.db.owner.pool.query(sql, values);
    await w.apply(oldDecl(), "google");
    for (const account of ["b", "a"]) {
      await q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'docs', $2, now())", [w.ws, account]);
      await q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms) values ($1, 'docs', $2, 'drive', 'starting', 'keep', 30, 60000)", [w.ws, account]);
    }
    await q("insert into src_docs.doc (workspace_id, source, doc_id, title, source_updated_at, revision, trashed, baseline) values ($1, 'drive', 'f1', 'Roadmap', '2030-01-01', '7', false, false)", [w.ws]);
    const seq = Number((await q("select seq from src_docs.doc where doc_id = 'f1'")).rows[0].seq);
    await q("insert into src_docs.change (workspace_id, entity, entity_id, field, old_value, new_value) values ($1, 'doc', 'drive/f1', 'title', 'Plan', 'Roadmap')", [w.ws]);
    // A retained announcement receipt: the account's key, the old id (`drive:<mailbox>:<file>:<revision>`) and the revision.
    await q("insert into events.keys (workspace_id, source, source_id) values ($1, 'google_workspace', 'a/drive:owner@example.com:f1:7/7'), ($1, 'google_workspace', 'a/drive:owner@example.com:f1:2030-01-01T00:00:00.000Z/2030-01-01T00:00:00.000Z'), ($1, 'microsoft', 'a/drive:x:y:1/1')", [w.ws]);

    await q(MIGRATION);
    // Two Drive accounts: each owes its window from activation, so every migrated row is verified with Drive by its account's walk.
    expect((await q("select account, owed_from is not null as owed from core.source_scopes where source = 'docs' order by account")).rows).toEqual([{ account: "a", owed: true }, { account: "b", owed: true }]);
    const rows = (await q("select account, doc_id, baseline, seq, listed_at from src_docs.doc order by account")).rows;
    expect(rows.map((r) => [r.account, r.doc_id, r.baseline])).toEqual([["a", "f1", false], ["b", "f1", true]]);
    expect(Number(rows[0].seq)).toBe(seq);
    expect((await q("select entity_id from src_docs.change")).rows.map((r) => r.entity_id)).toEqual(["drive/a/f1"]);
    const keys = (await q("select source, source_id from events.keys where source_id like 'drive/%' order by source_id")).rows;
    expect(keys).toEqual([
      { source: "google_workspace", source_id: "drive/f1/2030-01-01T00:00:00.000Z" },
      { source: "google_workspace", source_id: "drive/f1/7" },
    ]);

    // The new declaration loads on the migrated table, and the migration run again changes nothing.
    await w.apply(docsDecl, "google");
    await q(MIGRATION);
    expect(Number((await q("select count(*) as n from src_docs.doc")).rows[0].n)).toBe(2);
    expect((await q("select account, key from (select a.attname as account, 1 as key from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = 'src_docs.doc'::regclass and i.indisprimary) k order by account")).rows.map((r) => r.account)).toEqual(["account", "doc_id", "source", "workspace_id"]);
  } finally {
    await w.close();
  }
}, 60_000);

test("an install whose docs source never loaded is left alone", async () => {
  const w = await sourcesDb();
  try {
    await w.db.owner.pool.query(MIGRATION);
    expect((await w.db.owner.pool.query("select to_regclass('src_docs.doc') is null as none")).rows[0].none).toBe(true);
  } finally {
    await w.close();
  }
}, 60_000);
