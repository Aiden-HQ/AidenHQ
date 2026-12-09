import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastSlot } from "../../src/schedule/index.ts";
import { startScheduler } from "../../src/work/index.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A module's `ticks:`: the scheduler posts `<module>.tick` once per slot (keyed by tick and slot, so a second scheduler or a
// pass after a restart posts nothing more), with no agent and no task, and it reaches only that module's own subscriber.

// One boot serves both tests: the module set holds the zoneless tick too, and the first test reads only its own module's rows.
let x: Awaited<ReturnType<typeof hostWorld>>;
beforeAll(async () => {
  x = await hostWorld({ moduleTicks: true, dirs: { official: modules(true) }, livenessMs: 10_000 });
}, 120_000);
afterAll(async () => {
  await x?.close();
});

const YEARLY = "0 3 1 1 *";
// The latest due slot of the yearly line when the test runs: the running scheduler posts that one, in any year.
const SLOT = lastSlot(YEARLY, "UTC", new Date())?.toISOString() ?? "";

function modules(clock = false): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-ticks-"));
  const write = (name: string, manifest: string, main: string) => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    mkdirSync(join(dir, name, "migrations"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\n${manifest}\n`);
    writeFileSync(join(dir, name, "migrations", "0001_heard.sql"), "create table heard (kind text not null, body jsonb not null);\n");
    writeFileSync(join(dir, name, "src", "main.ts"), main);
  };
  const heard = `export default { ops: { subscriber: async (_rest, input, ctx) => { for (const e of input.events) await ctx.db.query("insert into heard (kind, body) values ($1, $2)", [e.kind, JSON.stringify(e.body)]); return []; } } };`;
  // A yearly line, so the real clock never fires it during the test.
  write("beater", `ticks:\n  beat:\n    schedule: "${YEARLY}"\n    timezone: UTC\nsubscribes:\n  beater:\n    handler: on_tick\n    filter:\n      kind: [beater.tick]`, heard);
  // A tick naming no zone runs in the install's.
  if (clock) write("clock", `ticks:\n  daily:\n    schedule: "0 9 * * *"`, heard);
  // Another module naming beater's events hears none of its ticks.
  write("listener", `subscribes:\n  beater:\n    handler: on_beat\n    filter:\n      kind: [beater.tick]`, heard);
  return dir;
}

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
