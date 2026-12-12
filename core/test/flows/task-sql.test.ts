import { afterAll, beforeAll, expect, test } from "bun:test";
import { ARMED, CLOSED_TASK, ELIGIBLE_SQL, FAILED, OPEN_TASK, OWED, PARKED } from "../../src/kinds/index.ts";
import { withDb } from "../harness.ts";

let db: Awaited<ReturnType<typeof withDb>>;
beforeAll(async () => {
  db = await withDb();
});
afterAll(async () => db?.drop());

// One table over the states a pending row and a task can be in: the predicates every query shares answer the same for the scheduler,
// the unarmed check and the Board's counts.
test("a task's status and a pending row's state read the same in every query that asks", async () => {
  const status = await db.store.tx((tx) =>
    tx.query(`select status, ${OPEN_TASK()} as open, ${OPEN_TASK("t")} as open_aliased, ${CLOSED_TASK("t")} as closed from (values ('open'), ('waiting_owner'), ('done'), ('cancelled')) t(status) order by 1`),
  );
  expect(status.rows.map((r) => [r.status, r.open, r.open_aliased, r.closed])).toEqual([["cancelled", false, false, true], ["done", false, false, true], ["open", true, true, false], ["waiting_owner", true, true, false]]);

  // live_run, revision, acked, failed_rev, due now?
  const rows: [string, string | null, number, number, number | null, boolean, Record<string, boolean>][] = [
    ["idle", null, 1, 1, null, true, { armed: false, owed: false, failed: false, parked: false, eligible: false }],
    ["owed and due", null, 2, 1, null, true, { armed: true, owed: true, failed: false, parked: false, eligible: true }],
    ["owed, not due yet", null, 2, 1, null, false, { armed: true, owed: true, failed: false, parked: false, eligible: false }],
    ["running", "r1", 2, 1, null, true, { armed: true, owed: true, failed: false, parked: false, eligible: false }],
    ["failed and left", null, 2, 1, 2, true, { armed: false, owed: false, failed: true, parked: true, eligible: false }],
    ["failed, then more input", null, 3, 1, 2, true, { armed: true, owed: true, failed: true, parked: false, eligible: true }],
    ["running after a failure", "r2", 3, 1, 2, true, { armed: true, owed: true, failed: false, parked: false, eligible: false }],
  ];
  const got = await db.store.tx((tx) =>
    tx.query(
      `select name, ${ARMED("p")} as armed, ${OWED("p")} as owed, ${FAILED("p")} as failed, ${PARKED("p")} as parked, ${ELIGIBLE_SQL("p", "$1")} as eligible
       from (values ${rows.map((r, i) => `('${r[0]}', ${r[1] === null ? "null::text" : `'${r[1]}'`}, ${r[2]}, ${r[3]}, ${r[4] ?? "null::int"}, ${r[5] ? "'1970-01-01'" : "'2999-01-01'"}::timestamptz, ${i})`).join(", ")}) p(name, live_run, revision, acked, failed_rev, due_at, n) order by n`,
      [new Date("2000-01-01")],
    ),
  );
  expect(got.rows.map((r) => [r.name, { armed: r.armed, owed: r.owed, failed: r.failed, parked: r.parked, eligible: r.eligible }])).toEqual(rows.map((r) => [r[0], r[6]]));
});
