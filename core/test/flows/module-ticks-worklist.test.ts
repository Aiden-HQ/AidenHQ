import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleRetention } from "../../src/modhost/index.ts";
import { consumerGate } from "../../src/runtime/index.ts";
import { lastSlot } from "../../src/schedule/index.ts";
import { detectorLists, startScheduler } from "../../src/work/index.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

type X = Awaited<ReturnType<typeof hostWorld>>;

// A test module on disk: its manifest (plus the lines a test adds), one migration and a main file.
function writeModule(dir: string, name: string, extra: string, sql: string, main = "export default { ops: {} };") {
  mkdirSync(join(dir, name, "src"), { recursive: true });
  mkdirSync(join(dir, name, "migrations"), { recursive: true });
  writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\n${extra}\n`);
  writeFileSync(join(dir, name, "migrations", "0001_t.sql"), sql);
  writeFileSync(join(dir, name, "src", "main.ts"), main);
}

// A module's `ticks:`: the scheduler posts `<module>.tick` once per slot (keyed by tick and slot, so a second scheduler or a
// pass after a restart posts nothing more), with no agent and no task, and it reaches only that module's own subscriber.
describe("ticks", () => {
  // One boot serves both tests: the module set holds the zoneless tick too, and the first test reads only its own module's rows.
  let x: X;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ahq-ticks-"));
    const heard = `export default { ops: { subscriber: async (_rest, input, ctx) => { for (const e of input.events) await ctx.db.query("insert into heard (kind, body) values ($1, $2)", [e.kind, JSON.stringify(e.body)]); return []; } } };`;
    const sql = "create table heard (kind text not null, body jsonb not null);\n";
    // A yearly line, so the real clock never fires it during the test.
    writeModule(dir, "beater", `ticks:\n  beat:\n    schedule: "${YEARLY}"\n    timezone: UTC\nsubscribes:\n  beater:\n    handler: on_tick\n    filter:\n      kind: [beater.tick]`, sql, heard);
    // A tick naming no zone runs in the install's.
    writeModule(dir, "clock", `ticks:\n  daily:\n    schedule: "0 9 * * *"`, sql, heard);
    // Another module naming beater's events hears none of its ticks.
    writeModule(dir, "listener", `subscribes:\n  beater:\n    handler: on_beat\n    filter:\n      kind: [beater.tick]`, sql, heard);
    x = await hostWorld({ moduleTicks: true, dirs: { official: dir }, livenessMs: 10_000 });
  }, 120_000);
  afterAll(async () => {
    await x?.close();
  });

  const YEARLY = "0 3 1 1 *";
  // The latest due slot of the yearly line when the test runs: the running scheduler posts that one, in any year.
  const SLOT = lastSlot(YEARLY, "UTC", new Date())?.toISOString() ?? "";

  test("a tick is posted once per slot, with no agent, and reaches only its own module's subscriber", async () => {
    expect(await x.q("select module, name, cron, tz from core.module_ticks where module = 'beater'")).toEqual([{ module: "beater", name: "beat", cron: YEARLY, tz: "UTC" }]);
    const ticks = async () => x.q("select source, source_id, kind, body from events.log where kind = 'beater.tick'");
    // Due now: the running scheduler posts the latest due slot once and moves on to the next.
    await x.q("update core.module_ticks set next_at = $1 where module = 'beater'", [SLOT]);
    await until("the tick", async () => ((await ticks()).length ? true : undefined), 30_000);
    expect(await ticks()).toEqual([{ source: "beater", source_id: `tick:beat:${SLOT}`, kind: "beater.tick", body: { name: "beat", slot: SLOT } }]);
    expect(new Date(String((await x.q("select next_at from core.module_ticks where module = 'beater'"))[0]?.next_at)).getTime()).toBeGreaterThan(Date.now());
    // A pass that finds the same slot due again (a restart before the cursor moved, a second scheduler) posts nothing more.
    await x.q("update core.module_ticks set next_at = $1 where module = 'beater'", [SLOT]);
    const again = startScheduler(x.core.store, { engine: x.core.engine, now: () => new Date(Date.parse(SLOT) + 60_000), attests: () => false });
    await again.ticks();
    await again.close();
    expect(await ticks()).toHaveLength(1);
    // Its own subscriber hears it; another module's selector naming it does not, and no agent or task was made.
    const owner = async (sql: string) => (await x.db.owner.pool.query(sql)).rows;
    await until("the tick delivered", async () => ((await owner('select 1 from "mod_beater".heard')).length ? true : undefined), 30_000);
    expect(await owner('select kind, body from "mod_beater".heard')).toEqual([{ kind: "beater.tick", body: { name: "beat", slot: SLOT } }]);
    await until("the listener's pass", async () => (Number((await x.q("select position from core.subscriptions where module = 'listener'"))[0]?.position) > 0 ? true : undefined), 30_000);
    expect(await owner('select 1 from "mod_listener".heard')).toEqual([]);
    expect(await x.q("select 1 from core.tasks")).toEqual([]);
  }, 120_000);

  test("a tick naming no zone moves with the install's timezone", async () => {
    const tick = async (name: string) => (await x.q("select tz, next_at from core.module_ticks where name = $1", [name]))[0];
    const before = await tick("daily");
    await x.q("insert into core.settings (workspace_id, key, value) values ($1, 'timezone', to_jsonb($2::text)) on conflict (workspace_id, key) do update set value = excluded.value", [x.ws, "Pacific/Kiritimati"]);
    await x.host.timezoneChanged();
    const after = await tick("daily");
    expect(after?.tz).toBe("Pacific/Kiritimati");
    expect(after?.next_at).not.toEqual(before?.next_at);
    // A tick with its own zone stays.
    expect((await tick("beat"))?.tz).toBe("UTC");
  }, 120_000);
});

// A module's `worklist:` makes a dead or wedged dispatcher visible: rows due past their grace, or asked for again and again,
// list the module in fleet status. A module's `retention:` names a log-like table the kernel's hourly pass prunes by age.
describe("worklist and retention", () => {
  let x: X;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ahq-worklist-"));
    const list = (due: string, fails = "") => `worklist:\n  - { table: items, due: ${due}${fails} }`;
    writeModule(dir, "chaser", list("next_at", ", fails: fails"), "create table items (next_at timestamptz, fails int not null default 0);\n");
    writeModule(dir, "broken", list("next_at"), "create table items (next_at text);\n");
    const keep = (col: string) => `retention:\n  - { table: log, time_column: ${col}, days: 7 }`;
    writeModule(dir, "keeper", keep("at"), "create table log (n int, at timestamptz);\n");
    writeModule(dir, "badkeep", keep("at"), "create table log (n int, at text);\n");
    x = await hostWorld({ dirs: { official: dir } });
  }, 120_000);
  afterAll(async () => {
    await x?.close();
  });

  test("rows due past the grace list the module; a recent or null due does not; a module whose column is not timestamptz is refused", async () => {
    const now = new Date();
    const ago = (m: number) => new Date(now.getTime() - m * 60_000);
    const stale = async () => (await x.core.store.tx((tx) => detectorLists(tx, x.ws, now, { gate: consumerGate(x.host) }))).stale_worklist.items;
    await x.db.owner.pool.query('insert into "mod_chaser".items (next_at) values ($1), ($2), (null)', [ago(2), ago(15)]);
    expect(await stale()).toEqual([{ module: "chaser", table: "items", oldest: ago(15), owed: 1, failing: 0 }]);
    await x.db.owner.pool.query('delete from "mod_chaser".items where next_at < $1', [ago(10)]);
    expect(await stale()).toEqual([]);
    // A row asked for again and again lists the module however recently it fell due.
    await x.db.owner.pool.query('update "mod_chaser".items set fails = 5 where next_at is not null');
    expect(await stale()).toEqual([{ module: "chaser", table: "items", oldest: ago(2), owed: 0, failing: 1 }]);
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
});
