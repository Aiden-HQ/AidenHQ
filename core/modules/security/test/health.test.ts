import { expect, spyOn, test } from "bun:test";
import { isMap, type HostApi } from "@aidenhq/core-sdk";
import { bindCheckFns, type Checks } from "../../../src/code/index.ts";
import { resultHash, runCheck, signReceipt, verifyReceipt, type CodeHost } from "../../../src/sandbox/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { saveSetting } from "../../../test/module-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { packResult } from "../recipe/scan.ts";
import { reportHealth, stateOf } from "../src/health.ts";
import { recordRound } from "../src/rounds.ts";
import { securityWorld } from "./world.ts";

// Security's scan health reaches the fleet's settler through `module.health`: a failed pass is degraded until a later clean pass.

const SIGNER = "receipt-signer-for-tests";
const HEAD = "a".repeat(40);
const FRESH = new Date().toISOString();

type Script = { failing: boolean; failResult?: boolean };

function bindChecks(h: HostWorld, script: Script): void {
  const outcomes = new Map<string, { repo: string; sha: string; run: string; hash: string; packed?: ReturnType<typeof packResult> }>();
  const store = h.core.store;
  const codeHost: CodeHost = {
    reachable: async () => true,
    as: async () => ({ token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async () => ({ token: "", expiresAt: new Date(8.64e15) }),
    remote: (repo) => `https://example.test/${repo}.git`,
    isPublic: async () => false,
    openPulls: async () => [],
  };
  const checks: Checks = {
    run: async (b) => {
      const id = await runCheck(store, b, { limits: h.core.settings.limits });
      const target = String(b.spec?.target ?? "");
      const packed = script.failing ? undefined : packResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target, findings: [] }], zerowire: [] });
      outcomes.set(String(id), { repo: b.repo, sha: b.sha, run: b.run, hash: b.recipe.hash, ...(packed ? { packed } : {}) });
      return id;
    },
    result: async (_tx, _ws, id) => {
      if (script.failResult) throw new Error("checks.result is down");
      const o = outcomes.get(String(id));
      if (!o) return undefined;
      if (!o.packed) {
        return {
          state: "exited",
          result: null,
          receipt: signReceipt(SIGNER, { check: String(id), repo: o.repo, head: o.sha, run: o.run, judge: null, policy: null, hash: o.hash, verdict: "fail", ran: true, summary: "grype db update failed", at: FRESH }),
        };
      }
      const text = JSON.stringify(o.packed.result);
      return {
        state: "exited",
        result: { exitCode: 0, timedOut: false, verdict: null, result: text, log: "" },
        receipt: signReceipt(SIGNER, { check: String(id), repo: o.repo, head: o.sha, run: o.run, judge: null, policy: null, hash: o.hash, verdict: "pass", ran: true, summary: "scripted", at: FRESH, result: resultHash(text) }),
      };
    },
    verify: (receipt, binding) => verifyReceipt(SIGNER, receipt, binding),
    kept: async (id) => {
      const o = outcomes.get(String(id));
      return o?.packed ? new TextEncoder().encode(o.packed.keep) : undefined;
    },
  };
  bindCheckFns(h.host, { store, ws: h.ws, checks, codeHost, listed: () => true, git: { remoteTip: async () => HEAD } });
}

// One world for the file, emptied before each journey.
const script: Script = { failing: false };
const fresh = sharedWorld(
  async () => {
    const h = await securityWorld();
    bindChecks(h, script);
    return h;
  },
  async (h) => {
    script.failing = false;
    script.failResult = false;
    await saveSetting(h, "instance_repo", "fleet/inst");
  },
);
let h: HostWorld;

let position = 1_000_000;
const roundOf = (value: unknown): number | undefined => {
  if (!isMap(value) || value.kind !== "call" || value.tool !== "security_record_scan" || !isMap(value.args)) return undefined;
  return typeof value.args.round === "number" ? value.args.round : undefined;
};
const tick = async (x: HostWorld): Promise<number | undefined> => {
  const res = await x.host.workers.invoke("security", "subscriber:security.on_security", { events: [{ position: String(position++), kind: "security.tick", body: {} }] }, 30_000, {});
  if (!("ok" in res)) throw new Error(res.why);
  const effects = Array.isArray(res.value) ? res.value : [];
  return effects.map(roundOf).find((r): r is number => r !== undefined);
};
const record = async (x: HostWorld, round: number): Promise<void> => {
  const res = await x.host.workers.invoke("security", "tool:security.security_record_scan", { round }, 30_000, { bound: { connection: "security", account: "default" } });
  if (!("ok" in res)) throw new Error(res.why);
};
const healthRows = async (x: HostWorld) => (await x.db.owner.pool.query("select detail from core.module_health where module = 'security'")).rows;
const incidents = async (x: HostWorld) =>
  (await x.db.owner.pool.query("select t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker = 'incident:security|health' order by t.created_at")).rows.map((r) => String(r.status));

test("stateOf names a failed pass as degraded with its failure, and a clean pass (even written 0) as ok with evidence", () => {
  const at = new Date("2026-12-18T04:45:26.000Z");
  expect(stateOf(undefined)).toEqual({ state: "unknown" });
  expect(stateOf(null)).toEqual({ state: "unknown" });

  const failed = stateOf({ id: 12, recordedAt: at, finishedAt: null, written: 0, failure: "failed: no target scanned (every check of the round failed)" });
  expect(failed).toEqual({ state: "degraded", detail: expect.stringContaining("failed: no target scanned (every check of the round failed)") });
  if (failed.state !== "degraded") throw new Error("expected degraded");
  expect(failed.detail).toContain("2026-12-18T04:45:26.000Z");
  expect(failed.detail.length).toBeLessThanOrEqual(300);

  // Whitespace is normalised before the 300-character cap; an empty failure text is still a failure.
  const long = stateOf({ id: 13, recordedAt: at, finishedAt: null, written: 0, failure: `grype exited 1\n\t${"x".repeat(900)}` });
  if (long.state !== "degraded") throw new Error("expected degraded");
  expect(long.detail).toHaveLength(300);
  expect(long.detail).not.toContain("\n");
  expect(long.detail).not.toContain("\t");
  expect(stateOf({ id: 14, recordedAt: at, finishedAt: null, written: 0, failure: "" })).toEqual({ state: "degraded", detail: expect.stringContaining("failed:") });

  const clean = stateOf({ id: 15, recordedAt: at, finishedAt: at, written: 0, failure: null });
  expect(clean).toEqual({ state: "ok", evidence: expect.stringContaining("2026-12-18T04:45:26.000Z") });
  expect(clean).toEqual({ state: "ok", evidence: expect.stringContaining("pass 15") });
  expect(clean).toEqual({ state: "ok", evidence: expect.stringContaining("inventory finished 2026-12-18T04:45:26.000Z") });
  expect(clean).toEqual({ state: "ok", evidence: expect.stringContaining("written: 0") });
  expect(stateOf({ id: 16, recordedAt: at, finishedAt: at, written: 4, failure: null })).toEqual({ state: "ok", evidence: expect.stringContaining("written: 4") });
  // A pass with no inventory scanned nothing: it is not evidence that a failure recovered.
  expect(stateOf({ id: 17, recordedAt: at, finishedAt: null, written: 0, failure: null })).toEqual({ state: "unknown" });
});

test("reportHealth reads and publishes under the advisory lock, keeps the observed success as evidence, retries after a refused host call, and never suppresses a correction", async () => {
  let pass: { id: number; recorded_at: string; finished_at: string | null; written: number; failure: string | null } | undefined;
  let refuse = false;
  const told: unknown[] = [];
  const steps: string[] = [];
  const ctx = {
    db: {
      query: async () => ({ rows: [], rowCount: 0 }),
      tx: async <T>(fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => Promise<T>): Promise<T> => {
        steps.push("begin");
        const out = await fn({
          query: async (sql: string) => {
            steps.push(/pg_advisory_xact_lock/.test(sql) ? "lock" : "read");
            return { rows: pass ? [pass] : [] };
          },
        });
        steps.push("commit");
        return out;
      },
    },
    host: async (fn: string, args: unknown) => {
      if (fn !== "module.health") throw new Error(`unexpected host call ${fn}`);
      steps.push("publish");
      if (refuse) {
        refuse = false;
        throw new Error("the kernel is unavailable");
      }
      told.push(args);
      return null;
    },
  } as unknown as HostApi;
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await reportHealth(ctx);
    expect(told).toEqual([]);
    expect(steps).toEqual(["begin", "lock", "read", "commit"]);
    pass = { id: 7, recorded_at: "2026-12-10T01:02:03.000Z", finished_at: null, written: 0, failure: "failed: no target scanned" };
    await reportHealth(ctx);
    await reportHealth(ctx);
    // The same pass is told again rather than suppressed: a late report from an older worker is corrected by the next one.
    expect(told).toEqual([
      { state: "degraded", detail: expect.stringContaining("failed: no target scanned") },
      { state: "degraded", detail: expect.stringContaining("failed: no target scanned") },
    ]);
    steps.length = 0;
    pass = { id: 8, recorded_at: "2026-12-10T02:03:04.000Z", finished_at: "2026-12-10T02:03:04.000Z", written: 0, failure: null };
    refuse = true;
    await reportHealth(ctx);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(told).toHaveLength(2);
    expect(steps).toEqual(["begin", "lock", "read", "publish"]);
    await reportHealth(ctx);
    expect(told).toEqual([
      { state: "degraded", detail: expect.stringContaining("failed: no target scanned") },
      { state: "degraded", detail: expect.stringContaining("failed: no target scanned") },
      { state: "ok", evidence: expect.stringContaining("written: 0") },
    ]);
    expect(steps).toEqual(["begin", "lock", "read", "publish", "begin", "lock", "read", "publish", "commit"]);
  } finally {
    logged.mockRestore();
  }
});

test("a failed pass makes security degraded in fleet health, and a later clean pass clears the row and resolves the incident", async () => {
  h = await fresh();
  const sql = (q: string, a: unknown[] = []) => h.db.owner.pool.query(q, a);
  // A recorded round inside the 20-hour window keeps the tick from laying another.
  await sql("insert into mod_security.rounds (started_at, recorded_at) values (now(), now())");
  await sql("insert into mod_security.passes (recorded_at, written, failure) values ($1, 0, $2)", ["2026-12-10T01:02:03.000Z", "failed: no target scanned (every check of the round failed)"]);
  await tick(h);
  const rows = await healthRows(h);
  expect(rows).toHaveLength(1);
  const detail = String(rows[0]?.detail);
  expect(detail).toContain("2026-12-10T01:02:03.000Z");
  expect(detail).toContain("failed: no target scanned (every check of the round failed)");
  expect(detail.length).toBeLessThanOrEqual(300);
  expect(await incidents(h)).toEqual(["open"]);

  await sql("insert into mod_security.passes (recorded_at, finished_at, written, failure) values ($1, $2, 0, null)", ["2026-12-10T02:03:04.000Z", "2026-12-10T02:03:04.000Z"]);
  await tick(h);
  expect(await healthRows(h)).toEqual([]);
  expect(await incidents(h)).toEqual(["done"]);
});

test("a tick whose advance throws still reports the persisted failure", async () => {
  h = await fresh();
  const sql = (q: string, a: unknown[] = []) => h.db.owner.pool.query(q, a);
  const check = "chk_advancefail000000000000000000001";
  await sql("insert into core.sandboxes (workspace_id, id, kind, spec, deadline_at) values ($1, $2, 'check', $3, now() + interval '1 hour')", [h.ws, check, JSON.stringify({ module: "security", run: "scan", repo: "fleet/inst", sha: HEAD, recipe: { hash: "recipe-hash" } })]);
  const round = Number((await sql("insert into mod_security.rounds (started_at) values (now()) returning id")).rows[0]?.id);
  await sql("insert into mod_security.scans (round, target, repo, sha, anchor, status, check_id, check_hash, started_at) values ($1, 'repo:instance', 'fleet/inst', $2, true, 'running', $3, 'recipe-hash', now())", [round, HEAD, check]);
  await sql("insert into mod_security.passes (recorded_at, written, failure) values ($1, 0, $2)", ["2026-12-10T03:04:05.000Z", "failed: no target scanned (every check of the round failed)"]);
  script.failResult = true;
  await expect(tick(h)).rejects.toThrow("checks.result is down");
  const rows = await healthRows(h);
  expect(rows).toHaveLength(1);
  expect(String(rows[0]?.detail)).toContain("failed: no target scanned (every check of the round failed)");
});

test("a round whose checks all fail leaves security degraded, and the next successful round clears it", async () => {
  h = await fresh();
  script.failing = true;
  expect(await tick(h)).toBe(1);
  // The kernel runs the settle call as security-status; the tool writes the failed pass and reports its health.
  await record(h, 1);
  const rows = await healthRows(h);
  expect(rows).toHaveLength(1);
  expect(String(rows[0]?.detail)).toContain("no target scanned");
  expect(await incidents(h)).toEqual(["open"]);

  // 20 hours on, the next round scans the target clean and writes nothing new: that clean pass clears the degraded state.
  await h.db.owner.pool.query("update mod_security.rounds set started_at = now() - interval '21 hours' where id = 1");
  script.failing = false;
  expect(await tick(h)).toBe(2);
  await record(h, 2);
  expect(await healthRows(h)).toEqual([]);
  expect(await incidents(h)).toEqual(["done"]);
  expect((await h.db.owner.pool.query("select written, failure from mod_security.passes order by id")).rows).toEqual([
    { written: 0, failure: expect.stringContaining("no target scanned") },
    { written: 0, failure: null },
  ]);
}, 30_000);

test("a pass that scanned no inventory does not clear a degraded incident", async () => {
  h = await fresh();
  const sql = (q: string, a: unknown[] = []) => h.db.owner.pool.query(q, a);
  await sql("insert into mod_security.rounds (started_at, recorded_at) values (now(), now())");
  await sql("insert into mod_security.passes (recorded_at, written, failure) values ($1, 0, $2)", ["2026-12-10T01:02:03.000Z", "failed: no target scanned (every check of the round failed)"]);
  await tick(h);
  expect(await incidents(h)).toEqual(["open"]);

  // The SBOM directory or its index was missing: settle recorded a clean-looking pass with no inventory and nothing scanned.
  await sql("insert into mod_security.passes (recorded_at, finished_at, written, failure, notes) values ($1, null, 0, null, array['no inventory yet'])", ["2026-12-10T02:03:04.000Z"]);
  await tick(h);
  expect(await healthRows(h)).toHaveLength(1);
  expect(await incidents(h)).toEqual(["open"]);

  await sql("insert into mod_security.passes (recorded_at, finished_at, written, failure) values ($1, $1, 0, null)", ["2026-12-10T03:03:04.000Z"]);
  await tick(h);
  expect(await healthRows(h)).toEqual([]);
  expect(await incidents(h)).toEqual(["done"]);
});

test("a health report past the call's room is cut so the scan pass still completes", async () => {
  const failed = { id: 1, recorded_at: new Date().toISOString(), finished_at: null, written: 0, failure: "failed: no target scanned" };
  let publishes = 0;
  const ctx = (deadline: number) =>
    ({
      call: { deadline: () => deadline },
      db: {
        query: async () => ({ rows: [], rowCount: 0 }),
        tx: async (fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => Promise<unknown>) =>
          fn({ query: async () => ({ rows: [failed] }) }),
      },
      host: async (fn: string) => {
        if (fn !== "module.health") throw new Error(`unexpected host call ${fn}`);
        publishes += 1;
        return new Promise<null>(() => undefined);
      },
    }) as unknown as HostApi;

  const started = Date.now();
  expect(await recordRound(ctx(Date.now() + 5_120), 1)).toEqual({ round: 1, already: true });
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(publishes).toBe(1);

  // Less than the work pass's 5 s reserve left: the report is skipped and the round returns at once.
  publishes = 0;
  const quick = Date.now();
  expect(await recordRound(ctx(quick + 4_000), 1)).toEqual({ round: 1, already: true });
  expect(Date.now() - quick).toBeLessThan(500);
  expect(publishes).toBe(0);
});

// A HostApi database over the module schema, one pooled connection per transaction: two contexts see the same advisory locks.
function moduleDb(x: HostWorld): HostApi["db"] {
  const queryOn = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> }): HostApi["db"]["query"] =>
    async (sql, params = []) => {
      const r = await c.query(sql, params);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    };
  return {
    query: async (sql, params = []) => {
      const c = await x.db.owner.pool.connect();
      try {
        await c.query("set search_path to mod_security");
        return await queryOn(c)(sql, params);
      } finally {
        c.release();
      }
    },
    tx: async (fn) => {
      const c = await x.db.owner.pool.connect();
      try {
        await c.query("begin");
        await c.query("set local search_path to mod_security");
        const out = await fn({ query: queryOn(c) });
        await c.query("commit");
        return out;
      } catch (err) {
        await c.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
  };
}

test("concurrent reports serialize on the newest pass, so an older read never lands after a newer one", async () => {
  h = await fresh();
  const sql = (q: string, a: unknown[] = []) => h.db.owner.pool.query(q, a);
  await sql("insert into mod_security.passes (recorded_at, written, failure) values ($1, 0, $2)", ["2026-12-10T01:00:00.000Z", "failed: no target scanned"]);
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let inFirst!: () => void;
  const firstHeld = new Promise<void>((r) => (inFirst = r));
  const db = moduleDb(h);
  const first = {
    db,
    host: async (fn: string, args: unknown) => {
      if (fn !== "module.health") throw new Error(`unexpected host call ${fn}`);
      order.push(`old:${(args as { state: string }).state}`);
      inFirst();
      await held;
      return null;
    },
  } as unknown as HostApi;
  const second = {
    db,
    host: async (fn: string, args: unknown) => {
      if (fn !== "module.health") throw new Error(`unexpected host call ${fn}`);
      order.push(`new:${(args as { state: string }).state}`);
      return null;
    },
  } as unknown as HostApi;

  const oldWorker = reportHealth(first);
  await firstHeld;
  // The clean pass commits while the old publish is in flight: the replacement worker must wait for the lock, read the
  // newer pass and publish it after the old one, never before.
  await sql("insert into mod_security.passes (recorded_at, finished_at, written, failure) values ($1, $1, 0, null)", ["2026-12-10T02:00:00.000Z"]);
  const newWorker = reportHealth(second);
  await until(
    "the replacement worker waits for the health lock",
    async () => ((await sql("select 1 from pg_locks where locktype = 'advisory' and not granted and ((classid::bigint << 32) | objid::bigint) = hashtext('security.health')::bigint")).rows.length > 0) || undefined,
  );
  expect(order).toEqual(["old:degraded"]);
  release();
  await Promise.all([oldWorker, newWorker]);
  expect(order).toEqual(["old:degraded", "new:ok"]);
});
