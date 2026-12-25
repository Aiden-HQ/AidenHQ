import { expect, test } from "bun:test";
import { append, prune, pruneKeys, read } from "../../src/events/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { withDb } from "../harness.ts";

const sys = { kind: "system" } as const;
const ev = (sourceId: string) => ({ source: "test", sourceId, kind: "test.event", actor: sys, body: { sourceId } });

async function setup() {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  return { db, ws };
}

test("event positions follow commit order", async () => {
  const { db, ws } = await setup();
  const a = await db.store.pool.connect();
  const b = await db.store.pool.connect();
  try {
    await a.query("begin");
    expect(await append(a, ws, ev("a"))).toEqual({ position: 1n });

    await b.query("begin");
    const bPid = (await b.query("select pg_backend_pid() as pid")).rows[0].pid;
    const bAppend = append(b, ws, ev("b"));
    // B is blocked on the head lock that A holds.
    for (;;) {
      const w = await db.owner.tx((tx) => tx.query("select wait_event_type from pg_stat_activity where pid = $1", [bPid]));
      if (w.rows[0]?.wait_event_type === "Lock") break;
      await Bun.sleep(5);
    }
    await a.query("commit");

    const first = await db.store.tx((tx) => read(tx, ws, 0n, { limit: 10 }));
    expect(first.rows.map((r) => [r.position, r.sourceId])).toEqual([[1n, "a"]]);
    const checkpoint = first.rows.at(-1)?.position ?? 0n;

    expect(await bAppend).toEqual({ position: 2n });
    await b.query("commit");
    const next = await db.store.tx((tx) => read(tx, ws, checkpoint, { limit: 10 }));
    expect(next.rows.map((r) => [r.position, r.sourceId])).toEqual([[2n, "b"]]);

    expect(await db.store.tx((tx) => append(tx, ws, ev("a")))).toEqual({ duplicate: true });
    expect(await db.store.tx((tx) => append(tx, ws, ev("c")))).toEqual({ position: 3n });
  } finally {
    a.release();
    b.release();
    await db.drop();
  }
});

test("prune never lowers the head", async () => {
  const { db, ws } = await setup();
  try {
    for (const id of ["a", "b"]) await db.store.tx((tx) => append(tx, ws, ev(id)));
    // Only a contiguous prefix goes: an old row above a kept one stays, so pruned_through never skips a kept event.
    await db.owner.tx((tx) => tx.query("update events.log set at = at - interval '1 day' where position = 2"));
    expect(await prune(db.store, ws, new Date(Date.now() - 3_600_000))).toBe(0);
    // One row per batch: the batches still cut one contiguous prefix.
    expect(await prune(db.store, ws, new Date(Date.now() + 60_000), 1)).toBe(2);
    const after = await db.store.tx((tx) => read(tx, ws, 0n, { limit: 10 }));
    expect(after).toEqual({ rows: [], gap: true, prunedThrough: 2n });
    expect(await db.store.tx((tx) => append(tx, ws, ev("c")))).toEqual({ position: 3n });
    expect((await db.store.tx((tx) => read(tx, ws, 2n, { limit: 10 }))).gap).toBe(false);
  } finally {
    await db.drop();
  }
});

test("prune drops routing reach rows once their positions are behind the watermark", async () => {
  const { db, ws } = await setup();
  try {
    for (const id of ["a", "b"]) await db.store.tx((tx) => append(tx, ws, ev(id)));
    const reach = (after: bigint, through: bigint) =>
      db.owner.tx((tx) => tx.query("insert into core.event_reach (workspace_id, after_position, through_position, reached_at) values ($1, $2, $3, now())", [ws, after.toString(), through.toString()]));
    await reach(0n, 2n);
    // Only the first event is old enough: pruned_through moves to 1; the range straddling it still covers event 2 and stays.
    await db.owner.tx((tx) => tx.query("update events.log set at = at - interval '2 days' where workspace_id = $1 and position = 1", [ws]));
    expect(await prune(db.store, ws, new Date(Date.now() - 3_600_000))).toBe(1);
    expect((await db.owner.tx((tx) => tx.query("select after_position, through_position from core.event_reach where workspace_id = $1", [ws]))).rows).toEqual([{ after_position: "0", through_position: "2" }]);
    // The log and the reach range behind the watermark both go.
    await db.owner.tx((tx) => tx.query("update events.log set at = at - interval '2 days' where workspace_id = $1 and position = 2", [ws]));
    expect(await prune(db.store, ws, new Date(Date.now() - 3_600_000))).toBe(1);
    expect((await db.owner.tx((tx) => tx.query("select 1 from core.event_reach where workspace_id = $1", [ws]))).rows).toHaveLength(0);
  } finally {
    await db.drop();
  }
});

test("the receipt outlives the log: a re-read after the log is pruned is still a duplicate, until the receipt itself ages out", async () => {
  const { db, ws } = await setup();
  try {
    expect(await db.store.tx((tx) => append(tx, ws, ev("a")))).toEqual({ position: 1n });
    expect(await db.store.tx((tx) => append(tx, ws, ev("b")))).toEqual({ position: 2n });
    // An imported event keeps its own past time; its receipt ages from when it was taken.
    const old = new Date(Date.now() - 60 * 86_400_000);
    expect(await db.store.tx((tx) => append(tx, ws, { ...ev("old"), at: old }))).toEqual({ position: 3n });
    // The log forgets all three (its 14 days), the receipts stay.
    await db.owner.tx((tx) => tx.query("update events.log set at = at - interval '20 days' where workspace_id = $1 and source_id <> 'old'", [ws]));
    expect(await prune(db.store, ws, new Date(Date.now() - 14 * 86_400_000))).toBe(3);
    expect(await db.store.tx((tx) => append(tx, ws, ev("a")))).toEqual({ duplicate: true });
    expect(await db.store.tx((tx) => append(tx, ws, { ...ev("old"), at: old }))).toEqual({ duplicate: true });
    // A receipt past its own retention goes; the announcement can then be made again (an explicit replay), at the next position.
    await db.owner.tx((tx) => tx.query("update events.keys set at = at - interval '40 days' where workspace_id = $1 and source_id = 'a'", [ws]));
    expect(await pruneKeys(db.store, ws, new Date(Date.now() - 30 * 86_400_000), 1)).toBe(1);
    expect(await db.store.tx((tx) => append(tx, ws, ev("a")))).toEqual({ position: 4n });
    expect(await db.store.tx((tx) => append(tx, ws, ev("b")))).toEqual({ duplicate: true });
  } finally {
    await db.drop();
  }
});

test("a duplicate rolled back with its savepoint leaves no receipt and no hole", async () => {
  const { db, ws } = await setup();
  try {
    await db.store.tx(async (tx) => {
      await tx.query("savepoint x");
      expect(await append(tx, ws, ev("a"))).toEqual({ position: 1n });
      await tx.query("rollback to savepoint x");
      expect(await append(tx, ws, ev("b"))).toEqual({ position: 1n });
    });
    expect(await db.store.tx((tx) => append(tx, ws, ev("a")))).toEqual({ position: 2n });
    const keys = await db.owner.tx((tx) => tx.query("select source_id from events.keys where workspace_id = $1 order by source_id", [ws]));
    expect(keys.rows.map((r) => r.source_id)).toEqual(["a", "b"]);
  } finally {
    await db.drop();
  }
});
