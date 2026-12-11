import { afterAll, expect, test } from "bun:test";
import { costLedger } from "../../src/board/index.ts";
import { scorecard } from "../../src/board/reads/agents.ts";
import { trace } from "../../src/board/reads/trace.ts";
import { AgentId, AttemptId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { COUNTED, openTaskSpend } from "../../src/policy/index.ts";
import { withDb } from "../harness.ts";
import { serialCostLedger, rowScanOpenTaskSpend } from "../serial-cost-ledger.ts";

type Db = Awaited<ReturnType<typeof withDb>>;
let shared: Promise<{ db: Db; ws: WorkspaceId }> | undefined;
afterAll(async () => {
  await (await shared)?.db.drop();
});

const NOW = new Date("2026-12-10T12:00:00Z");
const H = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * H);
// Each zone is read at its own `now`: two zones whose midnight is skipped or repeated (Santiago 2026-09-06, Azores 2026-10-25).
const ZONES: [string, Date][] = [
  ["UTC", NOW],
  ["Asia/Dubai", NOW],
  ["America/New_York", NOW],
  ["America/Santiago", new Date("2026-09-06T12:00:00Z")],
  ["Atlantic/Azores", new Date("2026-10-25T12:00:00Z")],
];
const EDGES = ["2026-09-05T03:30:00Z", "2026-09-05T04:30:00Z", "2026-09-06T03:30:00Z", "2026-09-06T04:30:00Z", "2026-09-06T10:00:00Z", "2026-10-24T23:30:00Z", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-10-25T10:00:00Z"];

// Spend across zones' day edges and the 7, 30 and 60 day spans: settled, estimated, interrupted, running and stale
// reservations, an envelope with its children, a standing chat task, a pruned and an imported total.
function seed() {
  return (shared ??= seedOnce());
}
async function seedOnce() {
  const db = await withDb();
  try {
    return await fill(db);
  } catch (err) {
    await db.drop();
    throw err;
  }
}
async function fill(db: Db) {
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    const agent = async (key: string, model: string) => AgentId.parse((await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, $2, $3, $4) returning id", [ws, key, key.toUpperCase(), model])).rows[0].id);
    const a = await agent("a", "m1");
    const b = await agent("b", "m2");
    let n = 0;
    const task = async (status: string, o: { chat?: AgentId; agent?: AgentId } = {}) => {
      n++;
      return TaskId.parse(
        (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority, status, chat_agent) values ($1, $2, $3, $4, '{"kind":"system"}', 'owner', $5, $6) returning id`, [ws, n, `task ${n}`, o.agent ?? a, status, o.chat ?? null])).rows[0].id,
      );
    };
    const t1 = await task("open");
    const t2 = await task("open", { chat: b, agent: b });
    const t3 = await task("done");
    const t4 = await task("open", { agent: b });
    const attempt = async (id: string, agentId: AgentId, taskId: TaskId, state: string) => {
      await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [ws, `w-${id}`, agentId, taskId]);
      await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence, state) values ($1, $2, $3, $4, $2, $5, 'owner', 1, $6)", [ws, id, agentId, taskId, `w-${id}`, state]);
      return AttemptId.parse(id);
    };
    const r1 = await attempt("r1", a, t1, "running");
    const r2 = await attempt("r2", b, t2, "running");
    const r3 = await attempt("r3", a, t3, "done");
    const r4 = await attempt("r4", b, t4, "failed");
    let k = 0;
    const row = async (attemptId: string | null, status: string, hoursAgo: number, o: { cost?: number; reserved?: number; model?: string | null; component?: string | null; tokens?: object; parent?: string; effect?: string } = {}) => {
      k++;
      return (
        await tx.query(
          `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, model, component, tokens, parent_id, at)
           values ($1, $2, $3, 's', 1, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
          [ws, attemptId, o.effect ?? `k${k}`, status, o.reserved ?? o.cost ?? 0, o.cost ?? null, o.model === undefined ? "gpt" : o.model, o.component ?? null, o.tokens ? JSON.stringify(o.tokens) : null, o.parent ?? null, at(hoursAgo)],
        )
      ).rows[0].id as string;
    };
    // Around the owner's midnights: Dubai's is 20:00Z, New York's 05:00Z.
    for (const [i, h] of [0.5, 3, 7.5, 8.5, 11, 11.5, 12, 15, 16, 24, 30, 36, 47, 80, 130, 170, 200, 400, 600, 700, 900, 1300, 1500, 1800].entries()) {
      await row(i % 2 ? r1 : r2, "settled", h, { cost: 0.013 * (i + 1) + 0.001 * i, model: i % 3 === 0 ? "gpt" : i % 3 === 1 ? "claude" : null, component: i % 4 === 0 ? "sandbox" : i % 4 === 1 ? "review" : null, tokens: { input: 100 * i, cached: 10 * i, output: 5 * i } });
    }
    await row(r1, "settled", 2, { cost: 1.37, model: "opus" });
    await row(r2, "estimated", 4, { cost: 0.77, reserved: 0.77 });
    await row(r2, "interrupted", 6, { cost: 0.31 });
    await row(r3, "settled", 5, { cost: 0.41 });
    await row(r4, "settled", 7, { cost: 0.29 });
    await row(r1, "reserved", 0.1, { reserved: 0.53 });
    await row(r4, "reserved", 0.1, { reserved: 0.47 });
    await row(null, "settled", 9, { cost: 0.19, model: "gpt", component: "check" });
    const env = await row(r1, "settled", 8, { cost: 0.6, component: "sandbox", effect: "env-1" });
    await row(r1, "settled", 8, { cost: 0.23, parent: env, effect: "env-1:call" });
    for (const [i, e] of EDGES.entries()) await row(i % 2 ? r1 : r2, "settled", (NOW.getTime() - Date.parse(e)) / H, { cost: 0.07 * (i + 1) });
    await tx.query("insert into core.task_spend_pruned (workspace_id, task_id, usd) values ($1, $2, 2.5)", [ws, t1]);
    await tx.query("insert into core.spend_imported (workspace_id, day, agent_id, task_id, usd) values ($1, '2026-12-01', $2, $3, 1.75)", [ws, a, t1]);
    await tx.query("insert into core.spend_imported (workspace_id, day, agent_id, task_id, usd) values ($1, '2026-12-02', $2, $3, 0.5)", [ws, b, t2]);
  });
  return { db, ws };
}

for (const [zone, NOW] of ZONES) {
  test(`the open tasks' spend reads the same as the per-row COUNTED scan (${zone})`, async () => {
    const { db, ws } = await seed();
    const [now, old] = await db.store.tx(async (tx) => [
      await openTaskSpend(tx, ws, { now: NOW, timezone: zone, limit: 10 }),
      await rowScanOpenTaskSpend(tx, ws, { now: NOW, timezone: zone, limit: 10 }),
    ]);
    expect(now.length).toBeGreaterThan(2);
    expect(now).toEqual(old);
  });

  test(`the cost ledger reads the same in one pass as in serial aggregates (${zone})`, async () => {
    const { db, ws } = await seed();
    // A zone the limits name, and one only the board's own setting names (no limits).
    for (const limits of [{ dayUsd: 10, monthUsd: 100, timezone: zone }, undefined]) {
      for (const win of [
        { from: new Date(NOW.getTime() - 30 * 24 * H), to: NOW, bucket: "day" as const },
        { from: new Date(NOW.getTime() - 50 * H), to: NOW, bucket: "hour" as const },
        { from: new Date(NOW.getTime() - 90 * 24 * H), to: new Date(NOW.getTime() - 40 * 24 * H), bucket: "day" as const },
      ]) {
        const o = { ...win, now: NOW, limits, tz: zone };
        const [now, old] = await db.store.tx(async (tx) => [await costLedger(tx, ws, o), await serialCostLedger(tx, ws, o)]);
        if (win.from.getTime() === NOW.getTime() - 30 * 24 * H) expect(now.totals.calls).toBeGreaterThan(0);
        // The cap's own read (the meter, and `openTaskSpend` above) is not this ledger's.
        expect(JSON.parse(JSON.stringify(now))).toEqual(JSON.parse(JSON.stringify({ ...old, overview: { ...old.overview, limits: now.overview.limits } })));
      }
    }
  });
}

test("an estimated row and a stale reservation count 0 on the run-list view, the scorecard and the trace", async () => {
  const { db, ws } = await seed();
  const q = async (sql: string, p: unknown[] = []) => (await db.store.pool.query(sql, [ws, ...p])).rows;
  const sum = async (attempt: string) => Number((await q("select coalesce(sum(usd), 0)::float8 as usd from core.ledger where workspace_id = $1 and attempt_id = $2", [attempt]))[0].usd);
  // r2 has an estimated 0.77 beside its settled rows; r4's 0.47 reservation outlived its failed attempt; r1's is a live call's.
  const settled = async (attempt: string) => Number((await q("select coalesce(sum(cost_usd), 0)::float8 as usd from core.spend where workspace_id = $1 and attempt_id = $2 and status not in ('estimated', 'reserved')", [attempt]))[0].usd);
  expect(await sum("r2")).toBeCloseTo(await settled("r2"), 9);
  expect(await sum("r4")).toBeCloseTo(0.29, 9);
  expect(await sum("r1")).toBeCloseTo((await settled("r1")) + 0.53, 9);

  const t = (await db.store.tx((tx) => trace(tx, ws, "r2")))!;
  expect(t.ledger.find((r) => r.status === "estimated")?.usd).toBeCloseTo(0.77, 9);
  expect(t.usd).toBeCloseTo(await settled("r2"), 9);

  const b = (await q("select id from core.agents where workspace_id = $1 and key = 'b'"))[0].id;
  const card = await db.store.tx((tx) => scorecard(tx, ws, b, { now: NOW, tz: "UTC" }));
  const week = Number((await q("select coalesce(sum(s.cost_usd), 0)::float8 as usd from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id where s.workspace_id = $1 and a.agent_id = $2 and s.at::date >= $3::date and s.status not in ('estimated', 'reserved') and s.component is distinct from 'sandbox'", [b, "2026-12-04"]))[0].usd);
  expect(card.cost.usd).toBeCloseTo(week, 9);
});

test("core.ledger counts every spend row as the policy's COUNTED does", async () => {
  const { db, ws } = await seed();
  const { rows } = await db.store.pool.query(
    `select s.id, l.usd::float8 as view, (${COUNTED})::float8 as counted from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
     join core.ledger l on l.workspace_id = s.workspace_id and l.id = s.id where s.workspace_id = $1`,
    [ws],
  );
  expect(rows.length).toBeGreaterThan(30);
  expect(rows.filter((r) => Math.abs(r.view - r.counted) > 1e-9)).toEqual([]);
});
