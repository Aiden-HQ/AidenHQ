import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AppStatus } from "../../launcher/protocol.ts";
import { HELD_APPS_MAX_AGE_MS } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import { appsRunWorlds, healthLook, healthTicks, mod, raised, work } from "../apps-world.ts";

// The apps platform's health tick: an outage of a running app opens one incident and a healthy look closes it, a look that could not
// be made is the platform's fault, the updater's held-apps marker hides an app only while the update runs, and the kernel raises
// what stays open (apps-deploy: the deploys the same tick files).

const runWorld = appsRunWorlds();


// The periodic health tick (apps-platform `health`): an outage of a running app opens one incident, a healthy look closes it, and a
// look that could not be made (the launcher or Docker is down) is the platform's fault, never an unhealthy app.
test("the health tick opens one incident per outage, closes it when the app answers again, and treats a failed look as the platform's fault", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  // The tick's subscriber answers the calls it owes; the kernel runs each as the module's own write, as here.
  const tick = async () => {
    const all = z.array(z.object({ kind: z.literal("call"), tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(await healthLook(a));
    for (const c of all) await a.write(c.tool, c.args);
    const owed = all.filter(work);
    expect(owed.every((c) => typeof c.args.gen === "number")).toBe(true);
    return owed;
  };
  const incidents = async () => (await a.db.owner.pool.query('select kind, closed_at is not null as closed from "mod_apps_platform".incidents order by id')).rows;
  const ago = (minutes: number) => a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '${minutes} minutes'`);
  const status = () => a.fake.now.get("dash") ?? (() => { throw new Error("dash is not running"); })();
  const set = (change: Partial<AppStatus>) => a.fake.now.set("dash", { ...status(), ...change });
  // Inside its grace the app is not judged.
  set({ healthy: false });
  await tick();
  expect(await incidents()).toEqual([]);
  await ago(10);
  set({ healthy: true });
  await tick();
  expect(await incidents()).toEqual([]);
  // A look that could not be made, with no incident open, opens none: every app reads unknown.
  a.fake.down.on = true;
  expect([await tick(), await tick()]).toEqual([[], []]);
  expect(await incidents()).toEqual([]);
  expect(await a.events("app.incident")).toHaveLength(0);
  a.fake.down.on = false;
  // Running but not answering: one incident, and a second look joins it instead of opening another.
  set({ healthy: false });
  await tick();
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(1);
  // The event reaches the consumer and starts the app builder's incident routine (not just an appended event).
  const routineTask = await until("the app-incident routine to start a task", async () => (await a.q("select t.id from core.tasks t join core.agents g on g.id = t.assignee_agent_id where g.key = 'app-maintainer' and t.title ilike '%incident%'"))[0]);
  expect(routineTask).toBeDefined();
  // The container went down meanwhile: still the same incident.
  set({ state: "exited", exitCode: 1 });
  await tick();
  expect(await a.events("app.incident")).toHaveLength(1);
  // A look that could not be made opens nothing and closes nothing.
  a.fake.down.on = true;
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: false }]);
  a.fake.down.on = false;
  // It answers again: the incident closes; a later outage is a new one.
  set({ state: "running", healthy: true, exitCode: null });
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: true }]);
  set({ state: "exited", healthy: false });
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: true }, { kind: "exited", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(2);
  // A healthy deploy is the fix: it closes whatever incident is open.
  set({ state: "running", healthy: true });
  await a.write("app_deploy", { name: "dash" });
  expect((await incidents()).map((i) => i.closed)).toEqual([true, true]);
  // A container that is gone altogether is an outage too (the launcher answered: nothing runs).
  await ago(10);
  a.fake.now.delete("dash");
  await tick();
  expect((await incidents()).at(-1)).toEqual({ kind: "exited", closed: false });
  expect(await a.events("app.incident")).toHaveLength(3);
}, 60_000);

test("an incident open half an hour, or an app's third in a day, and an app near its memory limit each raise one kernel incident, closed by the recovery a look sees", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const tick = await healthTicks(a);
  // App status shows the app's CPU and memory now.
  a.fake.used.set("dash", { cpu_pct: 3.5, mem_bytes: 100, mem_limit_bytes: 1000 });
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ status: { stats: { cpu_pct: 3.5, mem_bytes: 100 } } });
  // An incident just opened is the app builder's alone.
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  expect(await raised(a)).toEqual([]);
  // Open half an hour: one kernel incident, once.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set opened_at = now() - interval '31 minutes'");
  await tick();
  await tick();
  expect(await raised(a)).toEqual([{ title: "App incident: dash (unhealthy)", status: "open", body: expect.stringContaining("open 31 minutes") }]);
  // Healthy again: the app's incident closes, and with it the kernel's.
  a.fake.now.set("dash", { ...dash, healthy: true });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => t.status)).toEqual(["done"]);
  // A third incident in a day is escalated on the look after it opens, as a new one.
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  a.fake.now.set("dash", { ...dash, healthy: true });
  await tick();
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => [t.title, t.status])).toEqual([["App incident: dash (unhealthy)", "done"], ["App incident: dash (unhealthy)", "open"]]);
  // Over 90% of its memory limit: one incident while it stays over.
  a.fake.used.set("dash", { cpu_pct: 1, mem_bytes: 950, mem_limit_bytes: 1000 });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => t.title).slice(2)).toEqual(["App resources: dash is using 95% of its memory limit"]);
}, 60_000);

test("an outage seen before a redeploy, or one whose event was never published, is handled as the app now stands", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const incidents = async () => (await a.db.owner.pool.query('select kind, published, closed_at is not null as closed from "mod_apps_platform".incidents order by id')).rows;
  // The write the tick queued for generation 1 runs after the app was redeployed (generation 2): that look is stale, nothing opens.
  await a.write("app_deploy", { name: "dash" });
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 1 })).toEqual({ opened: false });
  expect(await incidents()).toEqual([]);
  // A deploy claim that is fresh keeps the app out of the look; one that is long stale does not.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".ops (app, since) values ('dash', now())");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "x", gen: 2 })).toEqual({ opened: false });
  await a.db.owner.pool.query("update \"mod_apps_platform\".ops set since = now() - interval '1 hour'");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 2 })).toEqual({ opened: true });
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // An incident row whose event was never appended is published by the next look, once, under the same event id.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set published = false");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "again", gen: 2 })).toEqual({ opened: false });
  expect(await a.events("app.incident")).toHaveLength(1);
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // A restart that proves healthy ends a failed deploy's incident, so the next outage wakes the maintainer again.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set kind = 'deploy_failed'");
  await a.write("app_restart", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  expect((await healthLook(a)).filter(work)).toEqual([]);
  expect((await incidents()).map((i) => i.closed)).toEqual([true]);
}, 60_000);

test("a health tick delivered again answers with the calls it first owed, not a list shrunk by what already ran", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  const first = await healthLook(a, "7");
  expect(first.filter(work)).toHaveLength(1);
  for (const c of first) if (c.tool && c.args) await a.write(c.tool, c.args);
  // Its incident is open and published now, which would leave a fresh look with nothing to say.
  expect(await healthLook(a, "7")).toEqual(first);
}, 60_000);

test("a restart between two looks is a crash loop, for an app with no health path (judged by staying up) as for one whose health path keeps answering; the incident shows on app_list", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "pad", grace_sec: 1 });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const tick = await healthTicks(a);
  const pad = () => a.fake.now.get("pad") ?? (() => { throw new Error("pad is not running"); })();
  await tick();
  expect(await a.events("app.incident")).toHaveLength(0);
  a.fake.now.set("pad", { ...pad(), restarts: pad().restarts + 3 });
  await tick();
  expect(await a.events("app.incident")).toHaveLength(1);
  const listed = z.array(z.object({ name: z.string(), incident: z.object({ kind: z.string() }).optional() }).loose()).parse(await a.read("app_list", {}));
  expect(listed.find((x) => x.name === "pad")?.incident?.kind).toBe("unhealthy");
  expect(listed.find((x) => x.name === "dash")?.incident).toBeUndefined();
  // No further restarts: the next look finds it steady, and the incident closes.
  await tick();
  expect((await a.db.owner.pool.query('select closed_at is not null as closed from "mod_apps_platform".incidents')).rows).toEqual([{ closed: true }]);
  // Healthy at every look yet restarted twice since the last: a crash loop the health path hides, for every app.
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  await tick();
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, restarts: dash.restarts + 2 });
  await tick();
  expect(await mod(a, "select kind, detail from <m>.incidents where app = 'dash' and closed_at is null")).toEqual([{ kind: "unhealthy", detail: expect.stringContaining("restarted since the last look") }]);
}, 60_000);

test("an app an update holds down is not judged while an exited app it does not hold is; once the marker clears the outage is raised", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.write("app_deploy", { name: "pad", grace_sec: 1 });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  // The updater stops both app boxes and records dash as held: only pad is judged.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: ["dash"] }));
  a.fake.now.delete("dash");
  a.fake.now.delete("pad");
  await tick();
  expect(await mod(a, "select app, kind, closed_at is not null as closed from <m>.incidents order by id")).toEqual([{ app: "pad", kind: "exited", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(before + 1);
  // dash keeps the last real look the Apps page shows, and opens no rollback watch.
  expect(await mod(a, "select app, state, healthy from <m>.health_seen order by app")).toEqual([
    { app: "dash", state: "running", healthy: true },
    { app: "pad", state: "missing", healthy: false },
  ]);
  expect(await mod(a, "select app from <m>.watch_streaks")).toEqual([]);
  // The update ends and the marker goes: dash's own outage is judged again.
  rmSync(join(a.dataDir, "held-apps.json"), { force: true });
  await tick();
  expect(await mod(a, "select app, kind, closed_at is not null as closed from <m>.incidents order by id")).toEqual([
    { app: "pad", kind: "exited", closed: false },
    { app: "dash", kind: "exited", closed: false },
  ]);
  expect(await a.events("app.incident")).toHaveLength(before + 2);
}, 60_000);

test("a held-apps marker older than an update can run is ignored: an updater that died hides no outage", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now() - HELD_APPS_MAX_AGE_MS - 1, apps: ["dash"] }));
  a.fake.now.delete("dash");
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before + 1);
}, 60_000);

test("an app the update started back is held through its own startup grace, then judged once it passes", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  // The updater brought dash back and recorded when: its old deploy's grace has expired, but it is still starting up.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: [], started: { at: Date.now(), apps: ["dash"] } }));
  a.fake.now.delete("dash");
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before);
  // Past its startup grace the box is judged again: a real outage is not hidden.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: [], started: { at: Date.now() - 61_000, apps: ["dash"] } }));
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before + 1);
  expect(await mod(a, "select app, kind from <m>.incidents order by id")).toEqual([{ app: "dash", kind: "exited" }]);
}, 60_000);

test("after a refused deploy the generation still in service is the one judged", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  const serving = a.fake.now.get("dash");
  if (!serving) throw new Error("dash is not running");
  // Generation 2 is recorded failed (its image never started) while generation 1 keeps serving.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".deploys (app, gen, image, kind, state) values ('dash', 2, 'x', 'deploy', 'failed')");
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  a.fake.now.set("dash", { ...serving, healthy: false });
  expect((await healthLook(a)).filter(work)).toHaveLength(1);
}, 60_000);

test("an app's database login carries the platform's limits, and a query a limit stopped raises one incident for the app's agent", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  const login = await a.host.apps.login("dash");
  const [role] = await a.q("select rolconfig from pg_roles where rolname = $1", [login]);
  expect(role?.rolconfig).toEqual(expect.arrayContaining(["statement_timeout=60s", "transaction_timeout=120s", "idle_in_transaction_session_timeout=60s", "temp_file_limit=1GB", "work_mem=16MB", "max_parallel_workers_per_gather=0", "jit=off"]));
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const tick = await healthTicks(a);
  const before = (await raised(a)).length;
  await tick();
  expect(await raised(a)).toHaveLength(before);
  a.fake.logged.push("error: canceling statement due to statement timeout <script>");
  await tick();
  await tick();
  expect((await raised(a)).slice(before)).toEqual([expect.objectContaining({ title: "App query stopped by a database limit: dash", status: "open", body: expect.stringContaining("canceling statement due to statement timeout  script") })]);
}, 60_000);
