import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// A PR whose round keeps failing (five in a row, about 15
// minutes of its backoff) makes Ship report itself degraded: the kernel carries it to the fleet's settler (test/flows/module-api.test.ts).
// The next round that lands is the evidence of the recovery. A round the pass ran out of room for is no failure.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;
const REPO = "acme/api";
let position = 95_000;

const pass = async (x: ShipWorld, deadlineMs = 30_000) => {
  const r = await x.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position++), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  if (!("ok" in r)) throw new Error(r.why);
};
const health = async (x: ShipWorld) => (await x.q("select detail from core.module_health where module = 'ship'"))[0]?.detail;
const dueNow = (x: ShipWorld, n: number) => x.db.owner.pool.query("update mod_ship.due set next_at = now() where number = $1", [n]);

test("a PR's round fails five times, Ship reports degraded with the failure's words, and the next round that lands reports ok", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 950, 'active', 'label', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at) values ($1, 950, now())", [REPO]);
  // The round can't store what the PR waits on: it fails, and backs off.
  await h.db.owner.pool.query("alter table mod_ship.adoptions add constraint no_wait check (wait_code is null)");
  try {
    for (let i = 1; i <= 5; i++) {
      await dueNow(h, 950);
      await pass(h);
      expect(await health(h)).toEqual(i < 5 ? undefined : expect.stringMatching(/^1 PR round failing 5\+ times in a row; acme\/api#950: 5 tries, the latest: .*no_wait/));
    }
  } finally {
    await h.db.owner.pool.query("alter table mod_ship.adoptions drop constraint no_wait");
  }
  await dueNow(h, 950);
  await pass(h);
  expect(await health(h)).toBeUndefined();
  expect((await h.db.owner.pool.query("select tries from mod_ship.due where number = 950")).rows).toEqual([{ tries: 0 }]);
}, 60_000);

test("a PR the pass runs out of room for five times is cut, not failing: Ship reports nothing", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 5_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 951, 'active', 'label', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at) values ($1, 951, now())", [REPO]);
  for (let i = 0; i < 5; i++) {
    await dueNow(h, 951);
    // A 6 s call leaves 1 s for the 5 s read.
    await pass(h, 6_000);
  }
  expect((await h.db.owner.pool.query("select tries, cuts from mod_ship.due where number = 951")).rows).toEqual([{ tries: 0, cuts: 5 }]);
  expect(await health(h)).toBeUndefined();
}, 60_000);

test("a PR whose reads GitHub refuses until a reset waits for it and is not failing: five such passes report nothing", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const reset = new Date(Date.now() + 3_600_000).toISOString();
  await h.facts({ checks: { state: "pending", failing: 0 }, rateLimitedUntil: reset });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 953, 'active', 'label', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at) values ($1, 953, now())", [REPO]);
  for (let i = 0; i < 5; i++) {
    await dueNow(h, 953);
    await pass(h);
  }
  const row = (await h.db.owner.pool.query("select tries, err, next_at from mod_ship.due where number = 953")).rows[0];
  expect({ tries: row.tries, err: row.err }).toEqual({ tries: 0, err: null });
  expect(Math.abs(new Date(row.next_at).getTime() - Date.parse(reset))).toBeLessThan(5_000);
  expect(await health(h)).toBeUndefined();
}, 60_000);

test("paused, Ship works and observes nothing, so it tells nothing; a PR closed meanwhile no longer counts once it works again", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 952, 'active', 'label', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at, tries, err) values ($1, 952, now() + interval '1 hour', 6, 'pr_state failed')", [REPO]);
  await pass(h);
  expect(await health(h)).toEqual(expect.stringContaining("acme/api#952: 6 tries, the latest: pr_state failed"));
  await h.setting("ship_paused", true);
  await h.db.owner.pool.query("update mod_ship.adoptions set state = 'closed' where number = 952");
  await pass(h);
  expect(await health(h)).toEqual(expect.stringContaining("acme/api#952"));
  await h.setting("ship_paused", false);
  await pass(h);
  expect(await health(h)).toBeUndefined();
}, 60_000);

test("a module-health recovery the owner has to settle first does not stop the stuck-PR incidents: an overdue PR is raised and a closed one resolved on the same pass", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const sql = (q: string, a: unknown[] = []) => h.db.owner.pool.query(q, a);
  await sql("insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why, wait_since) values ($1, 960, 'active', 'label', 'h1', 'checks_running', 'running', now() - interval '3 hours')", [REPO]);
  await sql("insert into mod_ship.due (repo, number, next_at, tries, err) values ($1, 960, now() + interval '1 hour', 6, 'pr_state failed')", [REPO]);
  await pass(h);
  expect(await health(h)).toEqual(expect.stringContaining("acme/api#960"));
  const open = async () => (await h.q("select substr(m.marker, length('incident:ship|') + 1) as cause from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker like 'incident:ship|%' and t.status <> 'done' order by 1")).map((r) => String(r.cause));
  expect(await open()).toEqual(["health", `pr:${REPO}/960:checks_running`]);
  // The health incident now waits on a delivery the owner settles; the PR's round recovers, so Ship says ok, and the kernel refuses.
  await sql("update core.tasks t set status = 'waiting_owner', waiting_on = '{\"kind\":\"delivery\",\"run\":\"r\",\"wait\":\"w\",\"write\":\"w\"}' from core.task_markers m where m.task_id = t.id and m.marker = 'incident:ship|health'");
  await sql("update mod_ship.due set tries = 0, err = null where number = 960");
  await sql("update mod_ship.adoptions set state = 'closed' where number = 960");
  await sql("insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why, wait_since) values ($1, 961, 'active', 'label', 'h1', 'checks_running', 'running', now() - interval '3 hours')", [REPO]);
  await pass(h);
  expect(await open()).toEqual(["health", `pr:${REPO}/961:checks_running`]);
}, 60_000);
