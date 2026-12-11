import { afterEach, expect, test } from "bun:test";
import { chargeChild, reserveEnvelope } from "../../src/policy/index.ts";
import { attemptDb } from "../attempt-world.ts";

type Db = Awaited<ReturnType<typeof attemptDb>>["db"];
const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.drop();
});

async function setup() {
  const x = await attemptDb();
  dbs.push(x.db);
  return x;
}

test("a task cap under the envelope's size still starts the run, its envelope sized to the cap", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 2 };
  const env = await x.envelope(5, limits);
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(2);
  await x.child(env, 1.5, limits);
  // Each call is still held to the cap as it is charged.
  expect(await chargeChild(x.db.store, env, 1, "m", limits)).toMatchObject({ kind: "refused", code: "task_limit" });
});

test("a task near its cap starts a run with what is left; one with nothing left is refused", async () => {
  const x = await setup();
  const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 20 };
  const spend = (usd: number, key: string) =>
    x.db.owner.tx((tx) => tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd) values ($1, 'run-1', $2, $2, 1, 'settled', $3, $3)", [x.ws, key, usd]));
  await spend(16, "earlier");
  const env = await x.envelope(5, limits);
  expect(Number((await x.q("select reserved_usd from core.spend where id = $1", [env.id]))[0].reserved_usd)).toBe(4);
  await spend(4, "more");
  expect(await x.db.store.tx((tx) => reserveEnvelope(tx, x.owner, "code:b", 5, limits))).toMatchObject({ kind: "refused", code: "task_limit" });
});
