import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  lockAgentsRead, lockAppRole, lockAppSchema, lockFiling, lockAppsReconcile, lockAppRoute, lockAppThread, lockAutonomy, lockBlockers, lockChat, lockDeclarations, lockHostRevisions, lockIncident, lockKeyWraps, lockMemory, lockNotice, lockNotifyBrake,
  lockCredentials, lockNumbering, lockPart, lockProof, lockRevisions, lockSetupLink, lockSigninPage, lockSpendPage, lockSpendKey, lockOutsideAdmit, lockConnectWait, lockOutsideSpend, lockBoundStart, lockSummon, lockTeam, lockVolume, tryLockRoutine, tryLockVolume,
} from "../../src/store/index.ts";
import { AgentId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { withDb } from "../harness.ts";

let db: Awaited<ReturnType<typeof withDb>>;
beforeAll(async () => {
  db = await withDb();
});
afterAll(async () => db?.drop());

type Q = Parameters<typeof lockNumbering>[0];
// Each lock against the key text its callers used before the keys moved to store/locks.ts: a spelling that drifted would take a
// different lock and lose the exclusion silently. [name, take it, the former key, its parameters]
const W = WorkspaceId.parse("11111111-1111-4111-8111-111111111111");
const A = AgentId.parse("22222222-2222-4222-8222-222222222222");
const T = TaskId.parse("33333333-3333-4333-8333-333333333333");
const cases: [string, (tx: Q) => Promise<unknown>, string, unknown[]][] = [
  ["lockNumbering", (tx) => lockNumbering(tx, W), "hashtext('core.tasks.number:' || $1)", [W]],
  ["lockDeclarations", (tx) => lockDeclarations(tx, W), "hashtext('core.declarations:' || $1)", [W]],
  ["lockPart", (tx) => lockPart(tx, T, A), "hashtext('core.part:' || $1 || ':' || $2)", [T, A]],
  ["lockChat", (tx) => lockChat(tx, W, A, "slack:C1"), "hashtextextended('core.chat:' || $1 || ':' || $2 || ':' || $3, 0)", [W, A, "slack:C1"]],
  ["lockBlockers", (tx) => lockBlockers(tx, W), "hashtext('core.task_blockers:' || $1)", [W]],
  ["lockTeam", (tx) => lockTeam(tx, W, "web"), "hashtext('core.team:' || $1 || ':' || $2)", [W, "web"]],
  ["tryLockRoutine", (tx) => tryLockRoutine(tx, W, "mod", "daily#2"), "hashtext('core.routine:' || $1 || ':' || $2 || ':' || split_part($3, '#', 1))", [W, "mod", "daily"]],
  ["lockAppsReconcile", (tx) => lockAppsReconcile(tx, W), "hashtext('core.apps.reconcile:' || $1)", [W]],
  ["lockIncident", (tx) => lockIncident(tx, W, "m:x"), "hashtextextended($1, 0)", [`${W}:m:x`]],
  ["lockSigninPage", (tx) => lockSigninPage(tx, "signin:k"), "hashtextextended($1, 0)", ["signin:k"]],
  ["lockSpendPage", (tx) => lockSpendPage(tx, "core.spend-page:k"), "hashtextextended($1, 0)", ["core.spend-page:k"]],
  ["lockAutonomy", (tx) => lockAutonomy(tx, W, "exclusive"), "hashtext('core.autonomy:' || $1)", [W]],
  ["lockAutonomy (shared)", (tx) => lockAutonomy(tx, W, "shared"), "hashtext('core.autonomy:' || $1)", [W]],
  ["lockRevisions", (tx) => lockRevisions(tx, "save-1"), "hashtext('core.revisions:' || $1)", ["save-1"]],
  ["lockHostRevisions", (tx) => lockHostRevisions(tx, W), "hashtext('core.revisions.host:' || $1)", [W]],
  ["lockNotice", (tx) => lockNotice(tx, W, "k"), "hashtextextended($1, 0)", [`core.notices:${W}:k`]],
  ["lockNotifyBrake", (tx) => lockNotifyBrake(tx, W, T), "hashtextextended($1, 0)", [`core.notify_brake:${W}:${T}`]],
  ["lockSpendKey", (tx) => lockSpendKey(tx, W, "task:1"), "hashtextextended('core.spend.key:' || $1 || ':' || $2, 0)", [W, "task:1"]],
  ["lockOutsideAdmit", (tx) => lockOutsideAdmit(tx, W), "hashtext('core.outside.admit:' || $1)", [W]],
  ["lockOutsideSpend", (tx) => lockOutsideSpend(tx), "hashtext('core.outside.spend')", []],
  ["lockBoundStart", (tx) => lockBoundStart(tx), "hashtext('core.outside.start')", []],
  ["lockMemory", (tx) => lockMemory(tx, W, A), "hashtextextended('memory:' || $1 || ':' || $2, 0)", [W, A]],
  ["lockAgentsRead", (tx) => lockAgentsRead(tx), "hashtext('core.agents-read')", []],
  ["lockAppRole", (tx) => lockAppRole(tx, W, "dash", "a@b.c"), "hashtextextended($1, 0)", [`app-role:${W}:dash:a@b.c`]],
  ["lockAppRoute", (tx) => lockAppRoute(tx, "dash"), "hashtext($1)", ["apps-route:dash"]],
  ["lockAppThread", (tx) => lockAppThread(tx, W, "dash"), "hashtext($1)", [`app-thread:${W}:dash`]],
  ["lockSummon", (tx) => lockSummon(tx, W, "slack", "C1:1"), "hashtext($1)", [`summon:${W}:slack:C1:1`]],
  ["lockKeyWraps", (tx) => lockKeyWraps(tx), "hashtext('aidenhq.key_wraps')", []],
  ["lockSetupLink", (tx) => lockSetupLink(tx, W), "hashtextextended($1, 0)", [`setup-link:${W}`]],
  ["lockAppSchema", (tx) => lockAppSchema(tx, "app_dash"), "hashtext($1)", ["app_dash"]],
  ["lockFiling", (tx) => lockFiling(tx, `no-computers:${W}`), "hashtext($1)", [`no-computers:${W}`]],
  ["lockConnectWait", (tx) => lockConnectWait(tx, W), "hashtextextended('connect:' || $1, 0)", [W]],
  ["lockVolume", (tx) => lockVolume(tx, "vol-a"), "hashtextextended($1, 0)", ["vol-a"]],
  ["lockCredentials", (tx) => lockCredentials(tx, W, "gmail", "me@x.test"), "hashtextextended($1, 0)", [`core.credentials:${W}:gmail/me@x.test`]],
  ["lockProof", (tx) => lockProof(tx, W, "proof:r1:"), "hashtextextended($1, 0)", [`${W}:proof:r1:`]],
];

for (const [name, take, key, params] of cases) {
  test(`${name} holds the key its callers used before`, async () => {
    const holder = await db.store.pool.connect();
    const probe = await db.store.pool.connect();
    try {
      await holder.query("begin");
      await take(holder);
      await probe.query("begin");
      // Held here (a probe on the old key finds it taken), and a different key is free.
      const taken = await probe.query(`select pg_try_advisory_xact_lock(${key}) as got`, params);
      expect(taken.rows[0]?.got).toBe(false);
      const other = await probe.query("select pg_try_advisory_xact_lock(hashtextextended('some other key', 0)) as got");
      expect(other.rows[0]?.got).toBe(true);
    } finally {
      await holder.query("rollback");
      await probe.query("rollback");
      holder.release();
      probe.release();
    }
  });
}

// A shared lock admits another shared holder and refuses an exclusive one; an exclusive holder refuses both. A claim reads autonomy shared,
// so two claims never wait on each other, and a save (exclusive) waits for the claims in flight.
test("lockAutonomy shared admits other readers and refuses a save, exclusive refuses everyone", async () => {
  const key = "hashtext('core.autonomy:' || $1)";
  const holder = await db.store.pool.connect();
  const probe = await db.store.pool.connect();
  try {
    for (const [mode, sharedOk, exclusiveOk] of [["shared", true, false], ["exclusive", false, false]] as const) {
      await holder.query("begin");
      await lockAutonomy(holder, W, mode);
      await probe.query("begin");
      expect((await probe.query(`select pg_try_advisory_xact_lock_shared(${key}) as got`, [W])).rows[0]?.got).toBe(sharedOk);
      expect((await probe.query(`select pg_try_advisory_xact_lock(${key}) as got`, [W])).rows[0]?.got).toBe(exclusiveOk);
      await probe.query("rollback");
      await holder.query("rollback");
    }
  } finally {
    await probe.query("rollback");
    await holder.query("rollback");
    holder.release();
    probe.release();
  }
});

test("tryLockRoutine takes a free routine and finds a slot's line holding it", async () => {
  const holder = await db.store.pool.connect();
  const probe = await db.store.pool.connect();
  try {
    await holder.query("begin");
    expect(await tryLockRoutine(holder, W, "mod", "daily#2")).toBe(true);
    await probe.query("begin");
    expect(await tryLockRoutine(probe, W, "mod", "daily")).toBe(false);
    expect(await tryLockRoutine(probe, W, "mod", "other")).toBe(true);
  } finally {
    await probe.query("rollback");
    await holder.query("rollback");
    holder.release();
    probe.release();
  }
});

test("tryLockVolume takes a free volume and finds a held one taken", async () => {
  const holder = await db.store.pool.connect();
  const probe = await db.store.pool.connect();
  try {
    await holder.query("begin");
    await lockVolume(holder, "vol-b");
    await probe.query("begin");
    expect(await tryLockVolume(probe, "vol-b")).toBe(false);
    expect(await tryLockVolume(probe, "vol-c")).toBe(true);
  } finally {
    await holder.query("rollback");
    await probe.query("rollback");
    holder.release();
    probe.release();
  }
});
