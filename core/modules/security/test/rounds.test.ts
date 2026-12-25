// The scan's trigger and its pass, against the module's real store with the kernel's host functions scripted: a round starts,
// runs one check per target, and is recorded once as one pass.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isMap, parseManifest, type HostApi } from "@aidenhq/core-sdk";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { packResult } from "../recipe/scan.ts";
import { advance, onCheck, recordRound } from "../src/rounds.ts";
import { writePass } from "../src/record.ts";
import { stateOf } from "../src/health.ts";
import { onSecurity } from "../src/subscriber.ts";
import { moduleRetention } from "../../../src/modhost/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { securityWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
const fresh = sharedWorld(() => securityWorld());
let h: HostWorld;

type Row = Record<string, unknown>;
const iso = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));

async function store(x: HostWorld) {
  const c = await x.db.owner.pool.connect();
  await c.query("set search_path to mod_security");
  // A migration file is several statements, which `pg` answers with one result each: the test reads the last.
  const query = (sql: string, params: unknown[] = []) => c.query(sql, params).then((res) => {
    const r: { rows: Row[]; rowCount: number | null } = Array.isArray(res) ? res[res.length - 1] : res;
    return { rows: r.rows.map(iso), rowCount: r.rowCount ?? 0 };
  });
  const db = {
    query,
    tx: async <T>(fn: (q: { query: typeof query }) => Promise<T>): Promise<T> => {
      await c.query("begin");
      try {
        const v = await fn({ query });
        await c.query("commit");
        return v;
      } catch (e) {
        await c.query("rollback");
        throw e;
      }
    },
  };
  return { db, query, release: () => c.release() };
}

const finding = (target: string, over: Row = {}) => ({ target, package: "openssl", version: "3.0.1", vuln_id: "CVE-2026-0001", finding_id: `${target}-f1`, target_kind: "repo", severity: "high", fixed_version: "3.0.2", fix_state: "fixed", ...over });
const FRESH = new Date().toISOString();

/** What a scan check kept for one target, packed as the recipe packs it. */
const kept = (targets: unknown[], over: Row = {}) => packResult({ finishedAt: FRESH, imagesComplete: true, targets, zerowire: [], ...over } as never);

type Script = { started: { check: string; repo: string; spec: Row; key?: string }[]; events: unknown[]; failing: Set<string>; noReceipt?: Record<string, number>; gone?: Record<string, number>; hold?: boolean; appendFails?: number; health?: Row[]; images?: string[]; clean?: string[] };
function hostFor(x: { db: HostApi["db"] }, script: Script, over: { apps?: Row[] } = {}): HostApi {
  const checks = new Map<string, { target: string; check: string; attempt: number }>();
  const byKey = new Map<string, string>();
  const attempts = new Map<string, number>();
  const seen = new Set<string>();
  const partOf = (t: { target: string; check: string }) => {
    const clean = (target: string): boolean => script.clean?.includes(target) === true;
    if (t.target.startsWith("app:")) return kept([{ target: t.target, findings: clean(t.target) ? [] : [finding(t.target)] }]);
    const targets: unknown[] = [{ target: t.target, findings: clean(t.target) ? [] : [finding(t.target)] }];
    if (t.check === "scan") {
      targets.push({ target: "host", findings: clean("host") ? [] : [finding("host", { finding_id: "host-f1", package: "glibc" })] });
      for (const image of script.images ?? []) targets.push({ target: image, findings: clean(image) ? [] : [finding(image, { finding_id: `${image}-f1`, target_kind: "image" })] });
    }
    return kept(targets);
  };
  const host = async (fn: string, args: unknown): Promise<unknown> => {
    const a = args as Row;
    if (fn === "module.health") {
      (script.health ??= []).push(a);
      return null;
    }
    if (fn === "settings.read") return { instance_repo: { value: "fleet/inst" }, github_product_repo: { value: "fleet/prod" } };
    if (fn === "checks.app_repos") return over.apps ?? [{ app: "notes", repo: "fleet/notes" }];
    if (fn === "checks.heads") return (a.repos as { repo: string }[]).map((r) => ({ repo: r.repo, sha: createHash("sha1").update(r.repo).digest("hex") }));
    if (fn === "checks.run") {
      const target = String((a.spec as Row).target);
      const key = typeof a.key === "string" ? a.key : undefined;
      const existing = key ? byKey.get(key) : undefined;
      if (existing) return { id: existing, hash: `hash-${a.check}` };
      script.started.push({ check: String(a.check), repo: String(a.repo), spec: a.spec as Row, ...(key ? { key } : {}) });
      const attempt = (attempts.get(target) ?? 0) + 1;
      attempts.set(target, attempt);
      const id = `check-${script.started.length}`;
      checks.set(id, { target, check: String(a.check), attempt });
      if (key) byKey.set(key, id);
      return { id, hash: `hash-${a.check}` };
    }
    if (fn === "checks.result") {
      if (script.hold) return { state: "running" };
      const t = checks.get(String(a.id));
      if (!t) throw new Error("no check");
      if ((script.gone?.[t.target] ?? 0) >= t.attempt) throw new Error("no check");
      if ((script.noReceipt?.[t.target] ?? 0) >= t.attempt) return { state: "exited", receipt: null };
      const part = partOf(t);
      return { state: "exited", result: { result: JSON.stringify(part.result) }, receipt: { verdict: script.failing.has(t.target) ? "fail" : "pass", summary: "scripted" }, _kept: part.keep };
    }
    if (fn === "checks.verify") return { ok: true };
    if (fn === "checks.kept") {
      const t = checks.get(String(a.id));
      if (!t) throw new Error("no check");
      const part = partOf(t);
      return { kept: part.keep };
    }
    throw new Error(`unscripted ${fn}`);
  };
  const append = async (e: unknown) => {
    if (script.appendFails && script.appendFails > 0) {
      script.appendFails -= 1;
      throw new Error("append down");
    }
    const sourceId = isMap(e) && typeof e.sourceId === "string" ? e.sourceId : "";
    if (seen.has(sourceId)) return { duplicate: true as const };
    seen.add(sourceId);
    script.events.push(e);
    return { position: String(script.events.length) };
  };
  return { call: { deadline: () => Date.now() + 30_000 }, db: x.db, host, events: { append } } as unknown as HostApi;
}

test("one check per target runs and the round is one pass", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const ctx = hostFor(s, script);
  const owed = await advance(ctx, "11");
  // The anchor (the product repo, with the host and images) first, then each other repo and app, each named by its findings' target.
  expect(script.started.map((c) => [c.check, c.repo, c.spec.target])).toEqual([["scan", "fleet/prod", "repo:product"], ["scan-repo", "fleet/inst", "repo:instance"], ["scan-repo", "fleet/notes", "app:notes"]]);
  expect(owed).toEqual([{ position: "11", kind: "call", connection: "security", tool: "security_record_scan", ref: "round:1", args: { round: 1 } }]);
  // The next tick inside the day starts nothing and owes nothing more than the same record (the tool records a round once).
  expect(await recordRound(ctx, 1)).toMatchObject({ round: 1, written: 4, failure: null });
  expect(script.events).toHaveLength(1);
  expect(await recordRound(ctx, 1)).toEqual({ round: 1, already: true });
  expect(await advance(ctx, "12")).toEqual([]);
  expect(script.started).toHaveLength(3);
  const passes = await s.query("select written, failure from passes");
  expect(passes.rows).toEqual([{ written: 4, failure: null }]);
  expect((await s.query("select target from findings order by target")).rows.map((r) => r.target)).toEqual(["app:notes", "host", "repo:instance", "repo:product"]);
  s.release();
});

test("two passes over one round claim one check at a time", async () => {
  h = await fresh();
  const a = await store(h), b = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(), hold: true };
  // Both passes finish the transaction that reads the round's running scan before either goes on: the claim is made in
  // that transaction, so the pass that loses the lock sees the winner's claim and starts no second check.
  let arrived = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  const barrier = async () => {
    if (++arrived === 2) release();
    await both;
  };
  const gated = (x: { db: HostApi["db"] }): HostApi["db"] => ({
    ...x.db,
    tx: async (fn) => {
      let checked = false;
      const out = await x.db.tx((q) => fn({ query: (sql, params) => { if (/select \* from scans where round = \$1 and status = 'running'/.test(sql)) checked = true; return q.query(sql, params); } }));
      if (checked) await barrier();
      return out;
    },
  });
  const ctxA = hostFor({ db: gated(a) }, script);
  const ctxB = hostFor({ db: gated(b) }, script);
  try {
    await Promise.all([advance(ctxA, "1"), advance(ctxB, "2")]);
    expect(script.started.map((c) => c.spec.target)).toEqual(["repo:product"]);
  } finally {
    a.release();
    b.release();
  }
});

test("the settle effect's tool is in the module's calls and held by its calls.as identity", async () => {
  h = await fresh();
  const s = await store(h);
  const owed = await advance(hostFor(s, { started: [], events: [], failing: new Set() }), "50");
  const settle = owed[0];
  expect(settle).toMatchObject({ kind: "call", connection: "security", tool: "security_record_scan" });
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const listed = manifest.calls?.tools?.["security"];
  expect(listed ?? []).toContain(settle?.kind === "call" ? settle.tool : "");
  const as = manifest.calls?.as;
  expect(as).toBe("security-status");
  const granted = typeof as === "string" ? manifest.agents?.[as]?.connections?.["security"] : undefined;
  expect(Array.isArray(granted) ? granted : []).toContain("security_record_scan");
  s.release();
});

test("a settle whose record throws is recorded failed and the next round can start", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const ctx = hostFor(s, script);
  await advance(ctx, "60");
  const failing: HostApi = {
    ...ctx,
    db: {
      ...s.db,
      tx: (fn) => s.db.tx((q) => fn({ query: (sql, params) => (/security\.seq/.test(sql) ? Promise.reject(new Error("injected record failure")) : q.query(sql, params)) })),
    },
  };
  expect(await recordRound(failing, 1)).toMatchObject({ round: 1, written: 0, failure: expect.stringContaining("could not be recorded") });
  expect((await s.query("select recorded_at is not null as over from rounds where id = 1")).rows).toEqual([{ over: true }]);
  expect((await s.query("select written, failure is not null as failed, cardinality(notes) as n from passes order by id desc limit 1")).rows).toEqual([{ written: 0, failed: true, n: 0 }]);
  // The round is over; once its day has passed a later tick lays the next one.
  await s.query("update rounds set started_at = now() - interval '21 hours' where id = 1");
  expect(await advance(ctx, "61")).toMatchObject([{ args: { round: 2 } }]);
  expect((await s.query("select count(*)::int as n from rounds")).rows).toEqual([{ n: 2 }]);
  s.release();
});

test("retention: a round recorded 90 days ago leaves with its scans, an open round stays, and a pass stays until a later one replaces it", async () => {
  h = await fresh();
  const s = await store(h);
  const old = "now() - interval '100 days'";
  await s.query(`insert into rounds (id, started_at, recorded_at) values (901, ${old}, ${old}), (902, ${old}, ${old}), (903, now(), null)`);
  for (const r of [901, 902, 903]) await s.query("insert into scans (round, target, repo, sha) values ($1, 'repo:product', 'a/b', 'c')", [r]);
  await s.query("delete from passes");
  const q = { query: (sql: string, params: unknown[] = []) => s.query(sql, params) };
  await writePass(q.query, { finishedAt: null, written: 1, failure: null, notes: [] });
  await s.query(`update passes set recorded_at = ${old}`);
  await moduleRetention(h.host, new Date());
  expect((await s.query("select count(*)::int as n from passes")).rows).toEqual([{ n: 1 }]);
  await writePass(q.query, { finishedAt: null, written: 2, failure: null, notes: [] });
  await s.query(`update passes set superseded_at = ${old} where superseded_at is not null`);
  await moduleRetention(h.host, new Date(Date.now() + 91 * 86_400_000));
  expect((await s.query("select written from passes")).rows).toEqual([{ written: 2 }]);
  expect((await s.query("select id from rounds where id >= 901 order by id")).rows).toEqual([{ id: "903" }]);
  expect((await s.query("select round from scans where round >= 901 order by round")).rows).toEqual([{ round: "903" }]);
  s.release();
});

test("a settle owing past its bounded wait is a failed pass, and the next round can start", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const ctx = hostFor(s, script);
  expect(await advance(ctx, "70")).toMatchObject([{ args: { round: 1 } }]);
  await s.query("update rounds set settle_owed_at = now() - interval '91 minutes' where id = 1");
  expect(await advance(ctx, "71")).toEqual([]);
  expect((await s.query("select failure from passes order by id desc limit 1")).rows).toEqual([{ failure: expect.stringContaining("not settled within") }]);
  expect((await s.query("select recorded_at is not null as over from rounds where id = 1")).rows).toEqual([{ over: true }]);
  await s.query("update rounds set started_at = now() - interval '21 hours' where id = 1");
  expect(await advance(ctx, "72")).toMatchObject([{ args: { round: 2 } }]);
  s.release();
});

test("a completion event lost after the round is recorded is retried once by its stable source id", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(), appendFails: 1 };
  const ctx = hostFor(s, script);
  await advance(ctx, "80");
  // The record commits, but its announcement is lost before it lands: the marker keeps the round owing it.
  await expect(recordRound(ctx, 1)).rejects.toThrow("append down");
  expect((await s.query("select recorded_at is not null as recorded, scan_done_pending from rounds where id = 1")).rows).toEqual([{ recorded: true, scan_done_pending: true }]);
  expect(script.events).toEqual([]);
  // An acknowledgement lost after the append landed leaves the marker set; the retry sees the duplicate and clears it.
  let clearFails = 1;
  const lossy: HostApi = {
    ...ctx,
    db: {
      ...s.db,
      query: (sql: string, params?: unknown[]) => {
        if (clearFails > 0 && /scan_done_pending = false/.test(sql)) {
          clearFails -= 1;
          return Promise.reject(new Error("clear down"));
        }
        return s.db.query(sql, params);
      },
    },
  };
  await expect(recordRound(lossy, 1)).rejects.toThrow("clear down");
  expect((await s.query("select scan_done_pending from rounds where id = 1")).rows).toEqual([{ scan_done_pending: true }]);
  // The next tick still offers the same call, and running it appends no second event before clearing the marker.
  expect(await advance(ctx, "81")).toContainEqual({ position: "81", kind: "call", connection: "security", tool: "security_record_scan", ref: "scan-done:1", args: { round: 1 } });
  expect(await recordRound(ctx, 1)).toEqual({ round: 1, already: true });
  expect(script.events).toHaveLength(1);
  expect(script.events[0]).toMatchObject({ kind: "security.scan_done", sourceId: "scan:round:1", body: expect.objectContaining({ written: 4 }) });
  expect((await s.query("select scan_done_pending from rounds where id = 1")).rows).toEqual([{ scan_done_pending: false }]);
  expect(await advance(ctx, "82")).toEqual([]);
  expect(script.events).toHaveLength(1);
  s.release();
});

// One round per row: the targets whose checks fail, and what the one pass records.
const FAILED_CHECKS: { name: string; seq: string; failing: string[]; recorded: Record<string, unknown>; notes: number; over: boolean }[] = [
  { name: "a check that failed leaves its target unverified in the one pass", seq: "20", failing: ["app:notes"], recorded: { written: 3, failure: null, notes: 1 }, notes: 1, over: true },
  { name: "a round with every check failed is a failed pass, and the round is over so the next one can start", seq: "30", failing: ["repo:product", "repo:instance", "app:notes"], recorded: { written: 0, failure: expect.stringContaining("no target scanned") }, notes: 3, over: true },
];
for (const c of FAILED_CHECKS) {
  test(c.name, async () => {
    h = await fresh();
    const s = await store(h);
      const ctx = hostFor(s, { started: [], events: [], failing: new Set(c.failing) });
    await advance(ctx, c.seq);
    expect(await recordRound(ctx, 1)).toMatchObject(c.recorded);
    const passes = (await s.query("select failure is not null as failed, cardinality(notes) as n, notes from passes")).rows;
    expect(passes).toHaveLength(1);
    const pass = passes[0];
    expect(pass?.n).toBe(c.notes);
    for (const t of c.failing) expect(String(pass?.notes)).toContain(t);
    expect(pass?.failed).toBe(c.failing.length === 3);
    expect((await s.query("select recorded_at is not null as over from rounds")).rows).toEqual([{ over: c.over }]);
    s.release();
  });
}

test("a check that ends with no receipt is retried with a fresh key and the round still records in the same pass", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(), noReceipt: { "repo:product": 1, "repo:instance": 1, "app:notes": 1 } };
  const ctx = hostFor(s, script);
  expect(await advance(ctx, "110")).toMatchObject([{ args: { round: 1 } }]);
  for (const target of ["repo:product", "repo:instance", "app:notes"]) {
    const runs = script.started.filter((c) => String(c.spec.target) === target);
    expect(runs.map((c) => c.key)).toEqual([expect.stringMatching(/^scan:\d+$/), expect.stringMatching(/^scan:\d+:2$/)]);
  }
  expect(await recordRound(ctx, 1)).toMatchObject({ round: 1, written: 4, failure: null });
  expect((await s.query("select target, status, attempts from scans order by id")).rows).toEqual([
    { target: "repo:product", status: "done", attempts: 2 },
    { target: "repo:instance", status: "done", attempts: 2 },
    { target: "app:notes", status: "done", attempts: 2 },
  ]);
  expect((await s.query("select failure from passes")).rows).toEqual([{ failure: null }]);
  s.release();
});

test("a check with no receipt stops at the attempt bound and fails its target with the attempt count", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(), noReceipt: { "repo:instance": 99 }, gone: { "app:notes": 99 } };
  const ctx = hostFor(s, script);
  expect(await advance(ctx, "120")).toMatchObject([{ args: { round: 1 } }]);
  expect(script.started.filter((c) => String(c.spec.target) === "repo:instance").map((c) => c.key)).toEqual([expect.stringMatching(/^scan:\d+$/), expect.stringMatching(/^scan:\d+:2$/), expect.stringMatching(/^scan:\d+:3$/)]);
  expect(script.started.filter((c) => String(c.spec.target) === "app:notes")).toHaveLength(3);
  expect(script.started.filter((c) => String(c.spec.target) === "repo:product")).toHaveLength(1);
  expect((await s.query("select target, status, attempts, why from scans order by id")).rows).toEqual([
    { target: "repo:product", status: "done", attempts: 1, why: null },
    { target: "repo:instance", status: "failed", attempts: 3, why: "the check ended with no receipt after 3 attempts" },
    { target: "app:notes", status: "failed", attempts: 3, why: "the check ended with no receipt after 3 attempts (the kernel no longer holds it)" },
  ]);
  expect(await recordRound(ctx, 1)).toMatchObject({ round: 1, written: 2, failure: null, notes: 2 });
  const pass = (await s.query("select failure, notes from passes")).rows[0];
  expect(pass?.failure).toBeNull();
  const notes = Array.isArray(pass?.notes) ? pass.notes.map(String) : [];
  expect(notes).toContainEqual(expect.stringContaining("repo:instance: the check ended with no receipt after 3 attempts"));
  expect(notes).toContainEqual(expect.stringContaining("app:notes: the check ended with no receipt after 3 attempts (the kernel no longer holds it)"));
  s.release();
});

test("a check that ends with a fail receipt fails its target on the first attempt without retrying", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(["repo:instance"]) };
  const ctx = hostFor(s, script);
  expect(await advance(ctx, "130")).toMatchObject([{ args: { round: 1 } }]);
  expect(script.started).toHaveLength(3);
  expect(script.started.filter((c) => String(c.spec.target) === "repo:instance").map((c) => c.key)).toEqual([expect.stringMatching(/^scan:\d+$/)]);
  expect((await s.query("select target, status, attempts, why from scans where target = 'repo:instance'")).rows).toEqual([
    { target: "repo:instance", status: "failed", attempts: 1, why: "the check failed: scripted" },
  ]);
  expect(await recordRound(ctx, 1)).toMatchObject({ round: 1, written: 3, failure: null, notes: 1 });
  s.release();
});

test("the attempts migration counts a check already started before the upgrade", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("alter table scans drop column attempts");
  await s.query("insert into rounds (id) values (801)");
  await s.query("insert into scans (round, target, repo, sha, status, check_id) values (801, 'repo:product', 'a/b', 'c', 'running', 'check-old'), (801, 'repo:instance', 'a/b', 'c', 'queued', null)");
  await s.query(readFileSync(new URL("../migrations/0016_scan_attempts.sql", import.meta.url), "utf8"));
  expect((await s.query("select target, attempts from scans where round = 801 order by target")).rows).toEqual([
    { target: "repo:instance", attempts: 0 },
    { target: "repo:product", attempts: 1 },
  ]);
  s.release();
});

test("two passes that read one no-receipt result start only one retry", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set(), hold: true };
  const base = hostFor(s, script);
  expect(await advance(base, "140")).toEqual([]);
  script.hold = false;
  script.noReceipt = { "repo:product": 1 };

  // Both passes read the same no-receipt result before either moves the scan on; one pass's stale requeue waits until the
  // other has linked the retry's check, so only a guarded transition leaves that retry in place.
  let readers = 0;
  let releaseReaders!: () => void;
  const bothRead = new Promise<void>((resolve) => (releaseReaders = resolve));
  let retryLinked!: () => void;
  const linked = new Promise<void>((resolve) => (retryLinked = resolve));
  const withHost = (ctx: HostApi): HostApi => ({
    ...ctx,
    host: async (fn: string, args: unknown) => {
      const id = isMap(args) && typeof args.id === "string" ? args.id : "";
      if (fn === "checks.result" && id === "check-1" && readers < 2) {
        readers += 1;
        if (readers === 2) releaseReaders();
        await bothRead;
      }
      return ctx.host(fn, args);
    },
  });
  const ctxA = withHost({
    ...base,
    db: {
      ...base.db,
      query: (sql: string, params?: unknown[]) => {
        const out = base.db.query(sql, params);
        if (/set check_id = \$2/.test(sql)) void out.then(() => retryLinked());
        return out;
      },
    },
  });
  const ctxB = withHost({
    ...base,
    db: { ...base.db, query: (sql: string, params?: unknown[]) => (/status = 'queued', check_id = null/.test(sql) ? linked.then(() => base.db.query(sql, params)) : base.db.query(sql, params)) },
  });
  await Promise.all([advance(ctxA, "141"), advance(ctxB, "142")]);
  expect(script.started.filter((c) => String(c.spec.target) === "repo:product").map((c) => c.key)).toEqual([expect.stringMatching(/^scan:\d+$/), expect.stringMatching(/^scan:\d+:2$/)]);
  expect((await s.query("select status, attempts from scans where target = 'repo:product'")).rows).toEqual([{ status: "done", attempts: 2 }]);
  expect(await recordRound(base, 1)).toMatchObject({ round: 1, written: 4, failure: null });
  s.release();
});

test("an anchor check failure fails the pass and names the anchor for host and image, and a later clean pass clears it", async () => {
  h = await fresh();
  const s = await store(h);
  const image = "image:acme/app:1";
  // The anchor alone inventories host and images: earlier findings stay present and unverified while it fails.
  await s.query(
    `insert into findings (finding_id, target, package, version, vuln_id, target_kind, severity, fixed_version, fix_state, present)
     values ('host-f1', 'host', 'glibc', '3.0.1', 'CVE-2026-0001', 'host', 'high', '3.0.2', 'fixed', true),
            ('img-f1', $1, 'openssl', '3.0.1', 'CVE-2026-0001', 'image', 'high', '3.0.2', 'fixed', true)`,
    [image],
  );
  const script: Script = { started: [], events: [], failing: new Set(["repo:product"]), images: [image], clean: ["host", image] };
  const ctx = hostFor(s, script);
  await advance(ctx, "10");
  const first = await recordRound(ctx, 1);
  if ("already" in first) throw new Error("expected the first round to record");
  expect(first.failure).toBe("failed: the anchor scan check failed: the check failed: scripted; host and image findings are unverified");
  const passRow = async () => (await s.query("select id, recorded_at, finished_at, written, failure, notes from passes order by id desc limit 1")).rows[0];
  const stateOfPass = (row: Row) => stateOf({
    id: Number(row.id),
    recordedAt: new Date(String(row.recorded_at)),
    finishedAt: row.finished_at ? new Date(String(row.finished_at)) : null,
    written: Number(row.written),
    failure: typeof row.failure === "string" ? row.failure : null,
  });
  const failedPass = await passRow();
  if (!failedPass) throw new Error("expected the failed pass");
  const notes = Array.isArray(failedPass.notes) ? failedPass.notes.map(String) : [];
  expect(notes.join("\n")).not.toContain("absent from this pass's SBOM inventory");
  expect(notes).toContainEqual(expect.stringContaining("host: the anchor scan check failed: the check failed: scripted"));
  expect(notes).toContainEqual(expect.stringContaining(`${image}: the anchor scan check failed: the check failed: scripted`));
  expect(stateOfPass(failedPass)).toMatchObject({ state: "degraded", detail: expect.stringContaining("anchor scan check failed") });
  expect((await s.query("select target, present from findings where target = any($1::text[]) order by target", [["host", image]])).rows).toEqual([
    { target: "host", present: true },
    { target: image, present: true },
  ]);
  // 20 hours on the anchor scans them clean: the failure clears, health returns to ok, and the now-scanned findings resolve.
  await s.query("update rounds set started_at = now() - interval '21 hours' where id = 1");
  script.failing = new Set();
  expect(await advance(ctx, "11")).toMatchObject([{ args: { round: 2 } }]);
  const second = await recordRound(ctx, 2);
  if ("already" in second) throw new Error("expected the second round to record");
  expect(second.failure).toBeNull();
  const cleanPass = await passRow();
  if (!cleanPass) throw new Error("expected the clean pass");
  expect(stateOfPass(cleanPass)).toMatchObject({ state: "ok" });
  expect((await s.query("select target, present from findings where target = any($1::text[]) order by target", [["host", image]])).rows).toEqual([
    { target: "host", present: false },
    { target: image, present: false },
  ]);
  s.release();
});

test("a remediation's fix task is asked for once per batch however many targets and vulnerabilities carry it, and no day cap files fewer", async () => {
  h = await fresh();
  const mk = (id: string, target: string, vuln = "CVE-2026-0001", pkg = "glibc") => ({ position: String(Math.random()).slice(2), source: "security", kind: "security.finding", actor: { kind: "connector", connection: "security" }, body: { resource: target, kind: "security.finding", data: { finding_id: id, target, package: pkg, version: "2.36", vuln_id: vuln, severity: "high", present: true } } });
  const run = async (events: unknown[]) => ((await h!.host.workers.invoke("security", "subscriber:security.on_security", { events }, 20_000, {})) as { ok: true; value: Record<string, unknown>[] }).value;
  const first = await run([mk("a", "image:one"), mk("b", "image:two"), mk("b2", "image:one", "CVE-2026-0002")]);
  expect(first).toHaveLength(1);
  // Another batch for the same package version asks for the same filing key: the kernel returns the task that exists.
  expect((await run([mk("c", "host")])).map((e) => e.key)).toEqual([first[0]?.key]);
  // Thirty more source versions in one day: each is asked for.
  const many = await run(Array.from({ length: 30 }, (_, i) => mk(`d${i}`, "host", "CVE-2026-1000", `pkg${i}`)));
  expect(new Set(many.map((e) => e.key)).size).toBe(30);
});

test("scan_status says why no pass exists", async () => {
  h = await fresh();
  const status = async () => {
    const r = await h!.host.workers.invoke("security", "tool:security.scan_status", {}, 20_000, { bound: { connection: "security", account: "default" } } as never);
    if (!("ok" in r)) throw new Error(r.why);
    return r.value as { state: string; why: string; last_pass: unknown };
  };
  expect(await status()).toMatchObject({ state: "not_started", last_pass: null, why: expect.stringContaining("no scan has been recorded") });
});

test("two names for one tree share one check, and each keeps its own findings", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const ctx = hostFor(s, script, { apps: [{ app: "twin", repo: "fleet/prod" }, { app: "notes", repo: "fleet/notes" }] });
  await advance(ctx, "40");
  expect(script.started.map((c) => c.spec.target)).toEqual(["repo:product", "repo:instance", "app:notes"]);
  expect(await recordRound(ctx, 1)).toMatchObject({ written: 5, failure: null });
  const rows = (await s.query("select target, finding_id, target_kind from findings where package = 'openssl' order by target")).rows;
  expect(rows.map((r) => r.target)).toEqual(["app:notes", "app:twin", "repo:instance", "repo:product"]);
  expect(new Set(rows.map((r) => r.finding_id)).size).toBe(4);
  expect(rows.find((r) => r.target === "app:twin")?.target_kind).toBe("app");
  s.release();
});

test("a store upgraded with verdicts keeps a non-KEV one and reopens one whose KEV listing it cannot prove it judged", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query(`insert into findings (finding_id, target, package, version, vuln_id, target_kind, severity, fixed_version, fix_state, present, kev, kev_added, aliases, locations, verdict, verdict_reason, verdict_by, verdict_at, at_severity, at_fixed_version, at_fix_state, at_present)
    values ('judged', 'image:a', 'openssl', '1', 'CVE-judged', 'repo', 'high', '3.0.2', 'fixed', true, null, null, '{}', '{}', 'confirmed', 'reachable', 'security-watch', now(), 'high', '3.0.2', 'fixed', true),
           ('late', 'image:a', 'zlib', '1', 'CVE-late', 'repo', 'high', '3.0.2', 'fixed', true, true, '2026-12-01', '{}', '{}', 'confirmed', 'reachable', 'security-watch', now(), 'high', '3.0.2', 'fixed', true)`);
  // The schema before this change had no KEV snapshot, so those columns arrive empty on every verdict already recorded.
  await s.query("alter table findings drop column at_kev, drop column at_kev_added");
  await s.query(readFileSync(new URL("../migrations/0007_verdict_kev.sql", import.meta.url), "utf8"));
  // A non-KEV row proves the (absent) listing it judged; a KEV row's listing may have been recorded after the verdict, so
  // its snapshot stays unproven and the sweep re-judges it.
  expect((await s.query("select finding_id, at_kev from findings order by finding_id")).rows).toEqual([
    { finding_id: "judged", at_kev: null },
    { finding_id: "late", at_kev: null },
  ]);
  const before = (await s.query("select verdict, seq::text as seq from findings where finding_id = 'judged'")).rows;
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const pass = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a", findings: [finding("image:a", { finding_id: "judged", version: "1", vuln_id: "CVE-judged" }), finding("image:a", { finding_id: "late", package: "zlib", version: "1", vuln_id: "CVE-late", kev: true, kev_added: "2026-12-01" })] }], zerowire: [] });
  expect((await record(s.query, pass, new Date())).written).toBe(0);
  expect((await s.query("select finding_id, verdict, seq::text as seq from findings where finding_id = 'judged'")).rows).toEqual(before.map((r) => ({ finding_id: "judged", ...r })));
  // The one it may not have judged is reopened, not silently kept.
  expect((await s.query("select verdict, verdict_at from findings where finding_id = 'late'")).rows).toEqual([{ verdict: null, verdict_at: null }]);
  s.release();
});

test("a pass settles a target holding more findings than one page, creating, updating and resolving across pages", async () => {
  h = await fresh();
  const s = await store(h);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const many = (n: number, skip = -1) => Array.from({ length: n }, (_, i) => finding("image:big", { finding_id: `big-${i}`, package: `pkg${String(i).padStart(5, "0")}`, vuln_id: `CVE-${i}` })).filter((_, i) => i !== skip);
  const pass = (findings: unknown[]) => parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:big", findings }], zerowire: [] });
  expect((await record(s.query, pass(many(4_500)), new Date())).written).toBe(4_500);
  // Again: nothing new; one gone resolves; one new is created.
  const next = [...many(4_500, 7), ...many(4_501).slice(4_500)];
  expect((await record(s.query, pass(next), new Date())).written).toBe(2);
  expect((await s.query("select count(*)::int as n from findings where present")).rows[0]?.n).toBe(4_500);
  s.release();
});

test("a 20,000-finding pass settles in bounded statements and preserves every finding transition", async () => {
  h = await fresh();
  const s = await store(h);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");

  let statements = 0;
  const q = (sql: string, params: unknown[] = []) => {
    statements += 1;
    return s.query(sql, params);
  };
  const db: HostApi["db"] = {
    query: q,
    tx: (fn) => s.db.tx(async ({ query }) => fn({ query: (sql, params) => { statements += 1; return query(sql, params); } })),
  };
  const txRecord = (pass: Parameters<typeof record>[1], at: Date) => s.db.tx(({ query }) => record((sql, params) => { statements += 1; return query(sql, params); }, pass, at));

  const bigInitial = (i: number, over: Row = {}) => finding("image:big", { target_kind: "image", finding_id: `big-${i}`, package: `pkg-${String(i).padStart(5, "0")}`, version: "1.0.0", vuln_id: `CVE-2026-${String(i).padStart(5, "0")}`, severity: "high", fixed_version: "1.0.1", fix_state: "fixed", epss: i >= 20 && i < 30 ? 0.2 : 0.05, epss_percentile: 0.5, ...over });
  const bigNext = (i: number) => {
    if (i < 10) return bigInitial(i, { severity: "critical", fixed_version: "1.0.2", epss: 0.2, epss_percentile: 0.9 });
    if (i < 20) return bigInitial(i, { epss: 0.2, epss_percentile: 0.9 });
    if (i < 30) return bigInitial(i, { epss: 0.05, epss_percentile: 0.2 });
    return bigInitial(i);
  };
  const bigNew = Array.from({ length: 10 }, (_, i) => finding("image:big", { target_kind: "image", finding_id: `big-new-${i}`, package: `newpkg-${i}`, version: "1.0.0", vuln_id: `CVE-NEW-${i}`, severity: "medium", fixed_version: null, fix_state: null, epss: 0.01, epss_percentile: 0.1 }));
  const bigInitialList = Array.from({ length: 20_000 }, (_, i) => bigInitial(i));
  const bigNextList = [
    ...Array.from({ length: 20_000 }, (_, i) => i).filter((i) => i < 40 || i >= 50).map(bigNext),
    ...bigNew,
  ];

  const retiredTarget = "image:aidenhq/retired";
  const oldTarget = "image:aidenhq/app:old";
  const newTarget = "image:aidenhq/app:new";
  const scopedTarget = "image:aidenhq/scoped";
  const stalePresentTarget = "image:aidenhq/stale-present";
  const staleScopedTarget = "image:aidenhq/stale-scoped";
  const shared = { package: "shared-pkg", version: "1.0.0", vuln_id: "CVE-SHARED" };
  const retiredInitial = Array.from({ length: 3 }, (_, i) => finding(retiredTarget, { target_kind: "image", finding_id: `retired-${i}`, package: `retpkg-${i}`, version: "1.0.0", vuln_id: `CVE-RET-${i}` }));
  const oldInitial = [
    finding(oldTarget, { target_kind: "image", finding_id: "old-shared", ...shared }),
    finding(oldTarget, { target_kind: "image", finding_id: "old-only", package: "old-only", version: "1.0.0", vuln_id: "CVE-OLD" }),
  ];
  const newInitial = [finding(newTarget, { target_kind: "image", finding_id: "new-shared", ...shared })];
  const scopedInitial = Array.from({ length: 2 }, (_, i) => finding(scopedTarget, { target_kind: "image", finding_id: `scoped-${i}`, package: `scopedpkg-${i}`, version: "1.0.0", vuln_id: `CVE-SCOPED-${i}` }));
  const stalePresentInitial = [finding(stalePresentTarget, { target_kind: "image", finding_id: "stale-present-0", package: "stale-present-pkg", version: "1.0.0", vuln_id: "CVE-STALE-P" })];
  const staleScopedInitial = [finding(staleScopedTarget, { target_kind: "image", finding_id: "stale-scoped-0", package: "stale-scoped-pkg", version: "1.0.0", vuln_id: "CVE-STALE-S" })];

  const wire = (guid: string, title: string, cve: string) => ({ guid, title, url: `https://radar.test/${guid}`, published: "2026-12-01T10:00:00.000Z", summary: title, cves: [cve], exploitation: "Exploitation observed." });
  const initialWires = [wire("w1", "CVE-1 briefing", "CVE-1"), wire("w2", "CVE-2 briefing", "CVE-2"), wire("w3", "CVE-3 briefing", "CVE-3")];
  const nextWires = [wire("w1", "CVE-1 briefing", "CVE-1"), wire("w2", "CVE-2 briefing updated", "CVE-2"), wire("w3", "CVE-3 briefing", "CVE-3"), wire("w4", "CVE-4 briefing", "CVE-4")];

  const initialRaw = {
    finishedAt: FRESH,
    imagesComplete: true,
    targets: [
      { target: "image:big", findings: bigInitialList },
      { target: retiredTarget, findings: retiredInitial },
      { target: oldTarget, findings: oldInitial },
      { target: newTarget, findings: newInitial },
      { target: scopedTarget, findings: scopedInitial },
      { target: stalePresentTarget, findings: stalePresentInitial },
      { target: staleScopedTarget, findings: staleScopedInitial },
    ],
    zerowire: initialWires,
  };
  const initialFindings = 20_000 + 3 + 2 + 1 + 2 + 1 + 1;
  const packed = packResult(initialRaw as never);
  const roundId = Number((await s.query("insert into rounds default values returning id")).rows[0]?.id);
  await s.query("insert into scans (round, target, repo, sha, anchor, status, check_id, check_hash) values ($1, 'image:big', 'fleet/prod', 'sha', true, 'done', 'check-big', 'hash-big')", [roundId]);

  const appended = new Set<string>();
  const append = async (e: unknown) => {
    const sourceId = isMap(e) && typeof e.sourceId === "string" ? e.sourceId : "";
    if (appended.has(sourceId)) return { duplicate: true as const };
    appended.add(sourceId);
    return { position: String(appended.size) };
  };
  const ctx = {
    call: { deadline: () => Date.now() + 30_000 },
    db,
    host: async (fn: string) => {
      if (fn === "module.health") return null;
      if (fn === "checks.result") return { state: "exited", result: { result: JSON.stringify(packed.result) }, receipt: { verdict: "pass", summary: "scripted" } };
      if (fn === "checks.verify") return { ok: true };
      if (fn === "checks.kept") return { kept: packed.keep };
      throw new Error(`unscripted ${fn}`);
    },
    events: { append },
  } as unknown as HostApi;

  statements = 0;
  expect(await recordRound(ctx, roundId)).toMatchObject({ round: roundId, written: initialFindings + initialWires.length, failure: null, notes: 0 });
  expect(statements).toBeGreaterThan(0);
  expect(statements).toBeLessThan(100);
  statements = 0;
  expect(await recordRound(ctx, roundId)).toEqual({ round: roundId, already: true });
  expect(statements).toBeLessThan(10);
  expect((await s.query("select count(*)::int as n from passes")).rows).toEqual([{ n: 1 }]);

  // Settle two targets out of scope, then prove a stale pass resolves only the present row while a fresh pass resolves the scoped one.
  const outOfScope = parseResult({
    finishedAt: FRESH,
    imagesComplete: false,
    targets: [
      { target: scopedTarget, outOfScope: "product: fixes arrive by upgrading" },
      { target: staleScopedTarget, outOfScope: "product: fixes arrive by upgrading" },
    ],
    zerowire: [],
  });
  expect((await txRecord(outOfScope, new Date())).written).toBe(3);

  const stale = parseResult({
    finishedAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    imagesComplete: false,
    targets: [
      { target: stalePresentTarget, findings: [] },
      { target: staleScopedTarget, findings: [] },
    ],
    zerowire: [],
  });
  expect((await txRecord(stale, new Date())).written).toBe(1);
  const afterStale = await s.query("select finding_id, present, resolved_at, out_of_scope_reason from findings where finding_id = any($1::text[]) order by finding_id", [["stale-present-0", "stale-scoped-0"]]);
  const stalePresentRow = afterStale.rows.find((r) => r.finding_id === "stale-present-0");
  const staleScopedRow = afterStale.rows.find((r) => r.finding_id === "stale-scoped-0");
  expect(stalePresentRow).toMatchObject({ present: false, resolved_at: expect.any(String), out_of_scope_reason: null });
  expect(staleScopedRow).toMatchObject({ present: false, out_of_scope_reason: "product: fixes arrive by upgrading" });

  const freshScoped = parseResult({ finishedAt: FRESH, imagesComplete: false, targets: [{ target: staleScopedTarget, findings: [] }], zerowire: [] });
  expect((await txRecord(freshScoped, new Date())).written).toBe(1);
  expect((await s.query("select present, resolved_at, resolved_reason, out_of_scope_reason from findings where finding_id = 'stale-scoped-0'")).rows[0]).toMatchObject({ present: false, resolved_at: expect.any(String), resolved_reason: null, out_of_scope_reason: null });

  const watch = ["big-0", "big-10", "big-20", "big-30", "big-40", "big-new-0", "new-shared", "retired-0", "old-shared", "scoped-0"];
  const seqs = async (ids: string[]) => new Map((await s.query("select finding_id, seq::text as seq from findings where finding_id = any($1::text[])", [ids])).rows.map((r) => [String(r.finding_id), String(r.seq)]));
  const wires = async () => new Map((await s.query("select guid, seq::text as seq, title from zerowire")).rows.map((r) => [String(r.guid), { seq: String(r.seq), title: String(r.title) }]));
  const before = await seqs(watch);
  const changedBefore = new Map((await s.query("select finding_id, changed_at from findings where finding_id = any($1::text[])", [["big-0", "big-10", "big-20", "big-30"]])).rows.map((r) => [String(r.finding_id), Date.parse(String(r.changed_at))]));
  const wiresBefore = await wires();

  const pass2 = parseResult({
    finishedAt: FRESH,
    imagesComplete: true,
    targets: [
      { target: "image:big", findings: bigNextList },
      { target: newTarget, findings: newInitial },
      { target: scopedTarget, findings: [] },
    ],
    zerowire: nextWires,
  });
  const now = new Date();
  statements = 0;
  const second = await txRecord(pass2, now);
  expect(second.written).toBe(39);
  expect(second.failure).toBeNull();
  expect(second.plan.retire.map((r) => r.target).sort()).toEqual([oldTarget, retiredTarget].sort());
  expect(statements).toBeGreaterThan(0);
  expect(statements).toBeLessThan(100);
  expect((await s.query("select written, failure from passes order by id desc limit 1")).rows).toEqual([{ written: 39, failure: null }]);

  const after = await seqs(watch);
  for (const id of ["big-0", "big-10", "big-20", "big-40"]) expect(BigInt(String(after.get(id))) > BigInt(String(before.get(id)))).toBe(true);
  expect(BigInt(String(after.get("big-new-0"))) > 0n).toBe(true);
  expect(after.get("big-30")).toBe(before.get("big-30"));
  expect(after.get("new-shared")).toBe(before.get("new-shared"));

  const row = async (id: string) => (await s.query("select present, severity, epss, epss_percentile, resolved_at, resolved_reason, out_of_scope_reason, evidence_only, first_seen_at, last_seen, changed_at, seq::text as seq from findings where finding_id = $1", [id])).rows[0] ?? {};
  const changed = await row("big-0");
  expect(changed).toMatchObject({ present: true, severity: "critical", epss: 0.2, epss_percentile: 0.9, resolved_at: null, resolved_reason: null, out_of_scope_reason: null, evidence_only: false });
  expect(Date.parse(String(changed.last_seen))).toBe(now.getTime());
  expect(Date.parse(String(changed.changed_at)) > (changedBefore.get("big-0") ?? 0)).toBe(true);
  const crossedUp = await row("big-10");
  expect(crossedUp).toMatchObject({ present: true, severity: "high", epss: 0.2 });
  expect(Date.parse(String(crossedUp.changed_at)) > (changedBefore.get("big-10") ?? 0)).toBe(true);
  const crossedDown = await row("big-20");
  expect(crossedDown).toMatchObject({ present: true, severity: "high", epss: 0.05 });
  expect(Date.parse(String(crossedDown.changed_at)) > (changedBefore.get("big-20") ?? 0)).toBe(true);
  const sighted = await row("big-30");
  expect(sighted).toMatchObject({ present: true, severity: "high", epss: 0.05, seq: before.get("big-30") });
  expect(Date.parse(String(sighted.last_seen))).toBe(now.getTime());
  expect(Date.parse(String(sighted.changed_at))).toBe(changedBefore.get("big-30") ?? 0);
  const resolved = await row("big-40");
  expect(resolved).toMatchObject({ present: false, resolved_reason: null, out_of_scope_reason: null, evidence_only: false });
  expect(Date.parse(String(resolved.resolved_at))).toBe(now.getTime());
  const inserted = await row("big-new-0");
  expect(inserted).toMatchObject({ present: true, severity: "medium", epss: 0.01, resolved_reason: null, out_of_scope_reason: null });
  expect(Date.parse(String(inserted.first_seen_at))).toBe(now.getTime());
  expect(Date.parse(String(inserted.last_seen))).toBe(now.getTime());

  expect(await row("retired-0")).toMatchObject({ present: false, resolved_reason: expect.stringContaining("retired: no container runs this image"), out_of_scope_reason: expect.stringContaining("retired: no container runs this image") });
  expect(await row("old-shared")).toMatchObject({ present: false, resolved_reason: expect.stringContaining(`covered by replacement ${newTarget}`), out_of_scope_reason: expect.stringContaining(`covered by replacement ${newTarget}`) });
  expect(await row("old-only")).toMatchObject({ present: false, resolved_reason: expect.stringContaining(`gone: replacement ${newTarget}`), out_of_scope_reason: expect.stringContaining(`gone: replacement ${newTarget}`) });
  expect(await row("scoped-0")).toMatchObject({ present: false, resolved_reason: null, out_of_scope_reason: null });
  expect((await s.query("select count(*)::int as n from findings")).rows).toEqual([{ n: 20_020 }]);
  expect((await s.query("select count(*)::int as n from findings where present")).rows).toEqual([{ n: 20_001 }]);

  const wiresAfter = await wires();
  expect(wiresAfter.get("w1")).toEqual(wiresBefore.get("w1"));
  expect(wiresAfter.get("w3")).toEqual(wiresBefore.get("w3"));
  expect(BigInt(String(wiresAfter.get("w2")?.seq)) > BigInt(String(wiresBefore.get("w2")?.seq))).toBe(true);
  expect(wiresAfter.get("w2")?.title).toBe("CVE-2 briefing updated");
  expect(wiresAfter.has("w4")).toBe(true);

  // Recording the same large pass again writes nothing and moves no sequence.
  const beforeRepeat = await seqs(watch);
  statements = 0;
  expect((await txRecord(pass2, new Date(now.getTime() + 60_000))).written).toBe(0);
  expect(statements).toBeGreaterThan(0);
  expect(statements).toBeLessThan(100);
  const afterRepeat = await seqs(watch);
  for (const id of watch) expect(afterRepeat.get(id)).toBe(beforeRepeat.get(id));
  expect(await wires()).toEqual(wiresAfter);
  s.release();
});

test("settling pages more than the database's 10,000-row limit of distinct present targets", async () => {
  h = await fresh();
  const s = await store(h);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  await s.query("insert into findings (target, package, version, vuln_id, finding_id, target_kind, severity, present) select 'repo:r' || g, 'pkg', '1', 'CVE-1', 'f-' || g, 'repo', 'low', true from generate_series(1, 10001) g");
  const pass = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "host", findings: [] }], zerowire: [] });
  const recorded = await s.db.tx(({ query }) => record((sql, params) => query(sql, params).then((r) => ({ rows: r.rows.slice(0, 10_000), rowCount: r.rowCount })), pass, new Date()));
  expect(recorded.plan.unverified).toHaveLength(10_001);
  expect(recorded.plan.unverified.some((u) => u.target === "repo:r10001")).toBe(true);
  expect(recorded.written).toBe(0);
  s.release();
});

test("write batches split by encoded size as well as row count", async () => {
  h = await fresh();
  const s = await store(h);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const one = (i: number) => finding("image:huge", { target_kind: "image", finding_id: `huge-${i}`, package: `pkg-${i}`, version: "1.0.0", vuln_id: `CVE-HUGE-${i}`, locations: Array.from({ length: 20 }, (_, j) => `${i}-${j}-${"x".repeat(49_990)}`) });
  const pass = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:huge", findings: Array.from({ length: 5 }, (_, i) => one(i)) }], zerowire: [] });
  let inserts = 0;
  const recorded = await s.db.tx(({ query }) => record((sql, params) => {
    if (sql.startsWith("insert into findings")) inserts += 1;
    return query(sql, params);
  }, pass, new Date()));
  expect(recorded.written).toBe(5);
  expect(inserts).toBeGreaterThan(1);
  s.release();
});

test("a record too large for the worker frame is refused before the write", async () => {
  h = await fresh();
  const s = await store(h);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const huge = finding("image:oversize", { target_kind: "image", finding_id: "huge-1", package: "pkg", version: "1", vuln_id: "CVE-HUGE", locations: ['"'.repeat(3_500_000)] });
  const pass = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:oversize", findings: [huge] }], zerowire: [] });
  let inserts = 0;
  await expect(s.db.tx(({ query }) => record((sql, params) => {
    if (sql.startsWith("insert into findings")) inserts += 1;
    return query(sql, params);
  }, pass, new Date()))).rejects.toThrow("12 MiB");
  expect(inserts).toBe(0);
  expect((await s.query("select count(*)::int as n from findings")).rows).toEqual([{ n: 0 }]);
  s.release();
});

// The kernel refuses an event handler every host function but the database; a handler that calls one fails here too.
const dbOnly = (x: { db: HostApi["db"] }): HostApi => ({ db: x.db, host: async (fn: string) => { throw new Error(`event handler called ${fn}`); }, events: { append: async () => { throw new Error("event handler appended"); } } }) as unknown as HostApi;

test("check.finished is database only: a finished check of the open round asks for the work pass, any other asks nothing", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  await advance(hostFor(s, script), "90");
  // The scripted checks end at once; these two are put back as running, as a real round holds them.
  await s.query("update scans set status = 'running' where check_id in ('check-1', 'check-2')");
  const finished = (position: string, sandbox: string) => ({ position, kind: "check.finished", body: { sandbox, gen: 1, verdict: "pass" } });
  const ctx = dbOnly(s);
  expect(await onCheck({ events: [finished("91", "someone-elses-check")] }, ctx)).toEqual([]);
  expect(await onCheck({ events: [{ position: "92", kind: "task.done", body: {} }] }, ctx)).toEqual([]);
  // Two of the round's checks in one page ask once.
  expect(await onCheck({ events: [finished("93", "check-1"), finished("94", "check-2")] }, ctx)).toEqual([{ position: "94", kind: "emit", event: "security.due", body: {} }]);
  // The check ended and was settled: a repeat delivery has nothing running to ask for.
  await s.query("update scans set status = 'done' where check_id = 'check-1'");
  expect(await onCheck({ events: [finished("93", "check-1")] }, ctx)).toEqual([]);
  s.release();
});

test("a finding batch is database only and moves no round; the tick and the due event do the work", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const finding = { position: "100", kind: "security.finding", body: { resource: "host", data: { finding_id: "x1", target: "host", severity: "low", present: true } } };
  expect(await onSecurity({ events: [finding] }, dbOnly(s))).toEqual([]);
  expect((await s.query("select count(*)::int as n from rounds")).rows).toEqual([{ n: 0 }]);
  const effects = await onSecurity({ events: [{ position: "101", kind: "security.due", body: null }] }, hostFor(s, script));
  expect(script.started.length).toBeGreaterThan(0);
  expect(effects).toMatchObject([{ kind: "call", tool: "security_record_scan" }]);
  s.release();
});
