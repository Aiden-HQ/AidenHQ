import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleRetention } from "../../src/modhost/index.ts";
import { consumerGate } from "../../src/runtime/index.ts";
import { detectorLists } from "../../src/work/index.ts";
import { hostWorld } from "../modhost-world.ts";

// A module's `worklist:` makes a dead or wedged dispatcher visible: rows due past their grace, or asked for again and again,
// list the module in fleet status. A module's `retention:` names a log-like table the kernel's hourly pass prunes by age.

let x: Awaited<ReturnType<typeof hostWorld>>;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-worklist-"));
  const write = (name: string, due: string, sql: string, fails = "") => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    mkdirSync(join(dir, name, "migrations"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\nworklist:\n  - { table: items, due: ${due}${fails} }\n`);
    writeFileSync(join(dir, name, "migrations", "0001_items.sql"), sql);
    writeFileSync(join(dir, name, "src", "main.ts"), "export default { ops: {} };");
  };
  write("chaser", "next_at", "create table items (next_at timestamptz, fails int not null default 0);\n", ", fails: fails");
  write("broken", "next_at", "create table items (next_at text);\n");
  const keep = (name: string, col: string, type: string) => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    mkdirSync(join(dir, name, "migrations"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\nretention:\n  - { table: log, time_column: ${col}, days: 7 }\n`);
    writeFileSync(join(dir, name, "migrations", "0001_log.sql"), `create table log (n int, at ${type});\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), "export default { ops: {} };");
  };
  keep("keeper", "at", "timestamptz");
  keep("badkeep", "at", "text");
  x = await hostWorld({ dirs: { official: dir } });
}, 120_000);
afterAll(async () => {
  await x?.close();
});

test("rows due past the grace list the module; a recent or null due does not; a module whose column is not timestamptz is refused", async () => {
  const now = new Date();
  const ago = (m: number) => new Date(now.getTime() - m * 60_000);
  await x.db.owner.pool.query('insert into "mod_chaser".items (next_at) values ($1), ($2), (null)', [ago(2), ago(15)]);
  const lists = await x.core.store.tx((tx) => detectorLists(tx, x.ws, now, { gate: consumerGate(x.host) }));
  expect(lists.stale_worklist.items).toEqual([{ module: "chaser", table: "items", oldest: ago(15), owed: 1, failing: 0 }]);
  await x.db.owner.pool.query('delete from "mod_chaser".items where next_at < $1', [ago(10)]);
  expect((await x.core.store.tx((tx) => detectorLists(tx, x.ws, now, { gate: consumerGate(x.host) }))).stale_worklist.items).toEqual([]);
  // A row asked for again and again lists the module however recently it fell due.
  await x.db.owner.pool.query('update "mod_chaser".items set fails = 5 where next_at is not null');
  expect((await x.core.store.tx((tx) => detectorLists(tx, x.ws, now, { gate: consumerGate(x.host) }))).stale_worklist.items).toEqual([{ module: "chaser", table: "items", oldest: ago(2), owed: 0, failing: 1 }]);
  const refused = await x.q("select state, why from core.modules where name = 'broken'");
  expect(refused[0]?.state).not.toBe("loaded");
  expect(String(refused[0]?.why)).toContain("worklist items.next_at is not a timestamptz column");
});

test("retention deletes a declared table's rows older than its days, across batches, and keeps the rest; a non-timestamptz column is refused", async () => {
  const now = new Date();
  await x.db.owner.pool.query(`insert into "mod_keeper".log (n, at) select i, $1::timestamptz - interval '8 days' from generate_series(1, 2500) i`, [now]);
  await x.db.owner.pool.query(`insert into "mod_keeper".log (n, at) values (0, $1::timestamptz - interval '6 days')`, [now]);
  await moduleRetention(x.host, now);
  expect((await x.db.owner.pool.query('select n from "mod_keeper".log')).rows).toEqual([{ n: 0 }]);
  const refused = await x.q("select state, why from core.modules where name = 'badkeep'");
  expect(refused[0]?.state).not.toBe("loaded");
  expect(String(refused[0]?.why)).toContain("retention log.at is not a timestamptz column");
});
