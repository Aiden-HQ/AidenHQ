// The scan's trigger and its pass, against the module's real store with the kernel's host functions scripted: a round starts
// only after the legacy findings are carried in, runs one check per target, and is recorded once as one pass.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isMap, parseManifest, type HostApi } from "@aidenhq/core-sdk";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { packResult } from "../recipe/scan.ts";
import { advance, onCheck, recordRound } from "../src/rounds.ts";
import { writePass } from "../src/record.ts";
import { onSecurity } from "../src/subscriber.ts";
import { seedRows, seedState, seedStep } from "../src/seed.ts";
import { moduleRetention } from "../../../src/modhost/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { securityWorld } from "./world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
// The module's boot has seeded its legacy state; these journeys start before it did.
const fresh = sharedWorld(() => securityWorld(), async (w) => void (await w.db.owner.pool.query("delete from mod_security.seeded")));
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

type Script = { started: { check: string; repo: string; spec: Row }[]; events: unknown[]; failing: Set<string>; appendFails?: number };
function hostFor(x: { db: HostApi["db"] }, script: Script, over: { apps?: Row[] } = {}): HostApi {
  const checks = new Map<string, { target: string; check: string }>();
  const seen = new Set<string>();
  const host = async (fn: string, args: unknown): Promise<unknown> => {
    const a = args as Row;
    if (fn === "settings.read") return { instance_repo: { value: "fleet/inst" }, github_product_repo: { value: "fleet/prod" } };
    if (fn === "checks.app_repos") return over.apps ?? [{ app: "notes", repo: "fleet/notes" }];
    if (fn === "checks.heads") return (a.repos as { repo: string }[]).map((r) => ({ repo: r.repo, sha: createHash("sha1").update(r.repo).digest("hex") }));
    if (fn === "checks.run") {
      script.started.push({ check: String(a.check), repo: String(a.repo), spec: a.spec as Row });
      const id = `check-${script.started.length}`;
      checks.set(id, { target: String((a.spec as Row).target), check: String(a.check) });
      return { id, hash: `hash-${a.check}` };
    }
    const c = checks.get(String(a.id ?? (a.binding as Row | undefined)?.hash ?? ""));
    if (fn === "checks.result") {
      const t = checks.get(String(a.id));
      if (!t) throw new Error("no check");
      const part = t.target.startsWith("app:") ? kept([{ target: t.target, findings: [finding(t.target)] }]) : kept([{ target: t.target, findings: [finding(t.target)] }, ...(t.check === "scan" ? [{ target: "host", findings: [finding("host", { finding_id: "host-f1", package: "glibc" })] }] : [])]);
      return { state: "exited", result: { result: JSON.stringify(part.result) }, receipt: { verdict: script.failing.has(t.target) ? "fail" : "pass", summary: "scripted" }, _kept: part.keep };
    }
    if (fn === "checks.verify") return { ok: true };
    if (fn === "checks.kept") {
      const t = checks.get(String(a.id));
      void c;
      if (!t) throw new Error("no check");
      const part = t.target.startsWith("app:") ? kept([{ target: t.target, findings: [finding(t.target)] }]) : kept([{ target: t.target, findings: [finding(t.target)] }, ...(t.check === "scan" ? [{ target: "host", findings: [finding("host", { finding_id: "host-f1", package: "glibc" })] }] : [])]);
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
  return { db: x.db, host, events: { append } } as unknown as HostApi;
}

test("nothing starts before legacy's findings are carried in; then one check per target runs and the round is one pass", async () => {
  h = await fresh();
  const s = await store(h);
  const script: Script = { started: [], events: [], failing: new Set() };
  const ctx = hostFor(s, script);
  expect(await advance(ctx, "10")).toEqual([]);
  expect(script.started).toEqual([]);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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

test("the settle effect's tool is in the module's calls and held by its calls.as identity", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
  const owed = await advance(hostFor(s, { started: [], events: [], failing: new Set() }), "50");
  const settle = owed[0];
  expect(settle).toMatchObject({ kind: "call", connection: "security", tool: "security_record_scan" });
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const listed = manifest.calls?.["security"];
  expect(Array.isArray(listed) ? listed : []).toContain(settle?.kind === "call" ? settle.tool : "");
  const as = manifest.calls?.["as"];
  expect(as).toBe("security-status");
  const granted = typeof as === "string" ? manifest.agents?.[as]?.connections?.["security"] : undefined;
  expect(Array.isArray(granted) ? granted : []).toContain("security_record_scan");
  s.release();
});

test("a settle whose record throws is recorded failed and the next round can start", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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
    await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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

test("a remediation's fix task is decided once however many targets and vulnerabilities carry it, and only a new one counts against the day", async () => {
  h = await fresh();
  const mk = (id: string, target: string, vuln = "CVE-2026-0001", pkg = "glibc") => ({ position: String(Math.random()).slice(2), source: "security", kind: "security.finding", actor: { kind: "connector", connection: "security" }, body: { resource: target, kind: "security.finding", data: { finding_id: id, target, package: pkg, version: "2.36", vuln_id: vuln, severity: "high", present: true } } });
  const run = async (events: unknown[]) => (await h!.host.workers.invoke("security", "subscriber:security.on_security", { events }, 20_000, {})) as { ok: true; value: Record<string, unknown>[] };
  const first = await run([mk("a", "image:one")]);
  expect(first.value).toHaveLength(1);
  // Another batch, another target's copy or another vulnerability of the same package version: no new effect, and no slot spent.
  expect((await run([mk("b", "image:two"), mk("b2", "image:one", "CVE-2026-0002")])).value).toEqual([]);
  const s = await store(h);
  expect((await s.query("select n from task_days")).rows).toEqual([{ n: 1 }]);
  // The day's cap files no more tasks (the rest wait in the source for the triage).
  for (let i = 0; i < 30; i++) await run([mk(`c${i}`, "host", "CVE-2026-1000", `pkg${i}`)]);
  expect((await s.query("select n from task_days")).rows).toEqual([{ n: 25 }]);
  // The groups the cap stopped are released, so a day with a free slot can still file them.
  expect((await s.query("select count(*)::int as n from task_groups")).rows).toEqual([{ n: 25 }]);
  s.release();
});

test("scan_status says why no pass exists", async () => {
  h = await fresh();
  const status = async () => {
    const r = await h!.host.workers.invoke("security", "tool:security.scan_status", {}, 20_000, { bound: { connection: "security", account: "default" } } as never);
    if (!("ok" in r)) throw new Error(r.why);
    return r.value as { state: string; why: string; last_pass: unknown };
  };
  expect(await status()).toMatchObject({ state: "seeding", last_pass: null, why: expect.stringContaining("carried into this store") });
  const s = await store(h);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
  expect(await status()).toMatchObject({ state: "not_started", last_pass: null, why: expect.stringContaining("no scan has been recorded") });
  s.release();
});

test("legacy's findings are carried so the first scan is no news: ids, verdicts and old change times stand, and only a carried verdict is news to the mirror", async () => {
  h = await fresh();
  const s = await store(h);
  const old = "2026-12-01T03:00:00.000Z";
  const legacy = [
    { ...finding("image:a"), tool: "grype", locations: [], aliases: [], present: true, last_seen: old, first_seen_at: old, ingested_at: old, verdict: "not-affected", verdict_reason: "unused", verdict_by: "vik", verdict_at: old },
    { ...finding("host", { finding_id: "h1", package: "glibc" }), present: true, last_seen: old, ingested_at: old },
  ];
  // The mirror's copy, a page at a time, from the module's declared read.
  const calls: unknown[][] = [];
  const read = async (name: string, params: unknown[]): Promise<Row[]> => (calls.push([name, ...params]), name === "seed" ? (params[0] === "" ? legacy : []) : []);
  const ctx = { db: s.db } as unknown as HostApi;
  expect(await seedStep(ctx, read)).toBe(true);
  expect((await seedState(s.query)).done).toBe(true);
  const got = (await s.query("select finding_id, seq, verdict, at_severity, changed_at from findings order by finding_id")).rows;
  // Every seeded row moves so the mirror fills finding_seq; the verdict and legacy's change time stand.
  expect(got.map(({ seq: _seq, ...rest }) => rest)).toEqual([
    { finding_id: "h1", verdict: null, at_severity: null, changed_at: old },
    { finding_id: "image:a-f1", verdict: "not-affected", at_severity: "high", changed_at: old },
  ]);
  expect(got.every((r) => Number(r.seq) > 0)).toBe(true);
  expect((await s.query("select high::text as high from republish")).rows).toEqual([{ high: String(Math.max(...got.map((r) => Number(r.seq)))) }]);
  // Again changes nothing; a second import of the same rows adds none.
  expect(await seedStep(ctx, read)).toBe(true);
  expect(await seedRows(s.query, legacy)).toBe(0);
  // The first scan that sees the same findings writes nothing and keeps the verdict; one it no longer sees resolves.
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const same = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a", findings: [finding("image:a")] }, { target: "host", findings: [finding("host", { finding_id: "h1", package: "glibc" })] }], zerowire: [] });
  expect((await record(s.query, same, new Date())).written).toBe(0);
  expect((await s.query("select verdict from findings where finding_id = 'image:a-f1'")).rows).toEqual([{ verdict: "not-affected" }]);
  s.release();
});

test("legacy's briefings are carried with a sequence and marked for the mirror as history", async () => {
  h = await fresh();
  const s = await store(h);
  const old = "2026-12-01T03:00:00.000Z";
  const ingested = "2026-12-01T04:00:00.000Z";
  const wire = [{ guid: "zw1", title: "CVE-2026-0001 exploited", published: old, summary: null, cves: ["CVE-2026-0001"], exploitation: "Exploitation observed.", ingested_at: ingested }];
  const read = async (name: string): Promise<Row[]> => (name === "seed_zerowire" ? wire : []);
  const ctx = { db: s.db } as unknown as HostApi;
  expect(await seedStep(ctx, read)).toBe(true);
  const got = (await s.query("select guid, seq::text as seq, republish_seq::text as republish_seq, ingested_at from zerowire")).rows;
  expect(got).toHaveLength(1);
  // A carried briefing gets a real sequence (not 0, which the source never fetches) and the republish mark that makes it history.
  expect(Number(got[0]?.seq) > 0).toBe(true);
  expect(got[0]?.republish_seq).toBe("0");
  // The ingest time the guard's 30-day window reads is legacy's own, not the moment of the seed.
  expect(new Date(String(got[0]?.ingested_at)).toISOString()).toBe(ingested);
  expect((await s.query("select high::text as high from republish")).rows).toEqual([{ high: String(Number(got[0]?.seq)) }]);
  s.release();
});

test("two names for one tree share one check, and each keeps its own findings", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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

test("a legacy verdict that still stood is carried onto its finding, and a lapsed one is not", async () => {
  h = await fresh();
  const s = await store(h);
  const row = (id: string, over: Row = {}) => ({ finding_id: id, target: "image:a", package: id, version: "1", vuln_id: `CVE-${id}`, severity: "high", fixed_version: null, fix_state: null, present: true, ...over });
  await s.query("insert into legacy_verdicts (finding_id, verdict, reason, by_agent, decided_at, at_severity, at_present) values ('kept', 'not-affected', 'unreachable', 'security-watch', now(), 'high', true), ('changed', 'confirmed', 'x', 'security-watch', now(), 'low', true), ('old', 'not-affected', 'x', 'security-watch', now() - interval '31 days', 'high', true)");
  await seedRows(s.query, [row("kept"), row("changed"), row("old"), row("none")]);
  const got = (await s.query("select finding_id, verdict, verdict_reason, at_severity from findings order by finding_id")).rows;
  expect(got).toEqual([
    { finding_id: "changed", verdict: null, verdict_reason: null, at_severity: null },
    { finding_id: "kept", verdict: "not-affected", verdict_reason: "unreachable", at_severity: "high" },
    { finding_id: "none", verdict: null, verdict_reason: null, at_severity: null },
    { finding_id: "old", verdict: null, verdict_reason: null, at_severity: null },
  ]);
  s.release();
});

test("a legacy verdict the seed applies is carried onto its row, and every seeded row is republished as history", async () => {
  h = await fresh();
  const s = await store(h);
  const old = "2026-12-01T03:00:00.000Z";
  const row = (id: string) => ({ finding_id: id, target: "image:a", package: id, version: "1", vuln_id: `CVE-${id}`, severity: "high", fixed_version: null, fix_state: null, present: true, ingested_at: old });
  await seedRows(s.query, [row("kept"), row("none")]);
  // The mirror's cursor stands at the highest sequence it has fetched.
  await s.query("select setval('seq', 500)");
  await s.query("insert into legacy_verdicts (finding_id, verdict, reason, by_agent, decided_at, at_severity, at_present) values ('kept', 'not-affected', 'unreachable', 'security-watch', now(), 'high', true)");
  await seedRows(s.query, [row("kept"), row("none")]);
  // The verdict lands on the row it judged, and both rows get a sequence that republishes them as history.
  const got = (await s.query("select finding_id, verdict, seq::text as seq, changed_at from findings order by finding_id")).rows;
  expect(got.map(({ seq: _seq, ...rest }) => rest)).toEqual([
    { finding_id: "kept", verdict: "not-affected", changed_at: old },
    { finding_id: "none", verdict: null, changed_at: old },
  ]);
  expect(got.every((r) => Number(r.seq) > 0)).toBe(true);
  expect((await s.query("select high::text as high from republish")).rows).toEqual([{ high: String(Math.max(...got.map((r) => Number(r.seq)))) }]);
  // A store seeded before the verdict-sequence fix holds its verdicts at 0: that migration moves those, and only those, once.
  const migrate = () => s.query(readFileSync(new URL("../migrations/0007_seeded_verdict_seq.sql", import.meta.url), "utf8"));
  await s.query("update findings set seq = 0");
  await migrate();
  const afterMigrate = (await s.query("select finding_id, seq::text as seq from findings order by finding_id")).rows;
  expect(afterMigrate[1]).toEqual({ finding_id: "none", seq: "0" });
  expect(Number(afterMigrate[0]?.seq)).toBeGreaterThan(500);
  await migrate();
  expect((await s.query("select seq::text as seq from findings where finding_id = 'kept'")).rows).toEqual([{ seq: afterMigrate[0]?.seq }]);
  s.release();
});

test("a verdict row with no legacy times keeps the verdict's time, so the mirror carries it as history", async () => {
  h = await fresh();
  const s = await store(h);
  const decided = "2026-11-20T03:00:00.000Z";
  await seedRows(s.query, [{ finding_id: "inline", target: "image:a", package: "openssl", version: "1", vuln_id: "CVE-inline", severity: "high", kev: true, kev_added: "2026-12-01", verdict: "confirmed", verdict_at: decided }]);
  // The listing was added after the verdict: it cannot claim to have judged it, so at_kev stays null and the sweep re-judges it.
  expect((await s.query("select changed_at, seq::text as seq, at_kev, to_char(at_kev_added, 'YYYY-MM-DD') as at_kev_added from findings where finding_id = 'inline'")).rows).toEqual([{ changed_at: decided, seq: "1", at_kev: null, at_kev_added: null }]);
  s.release();
});

test("a legacy verdict the seed applies to a KEV row carries no proven listing, so the next scan re-judges it", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("insert into legacy_verdicts (finding_id, verdict, reason, by_agent, decided_at, at_severity, at_present) values ('kev', 'confirmed', 'reachable', 'security-watch', now(), 'high', true)");
  await seedRows(s.query, [{ finding_id: "kev", target: "image:a", package: "openssl", version: "1", vuln_id: "CVE-kev", target_kind: "repo", severity: "high", fixed_version: null, fix_state: null, present: true, kev: true, kev_added: "2026-12-01" }]);
  // Legacy's verdict store never recorded the listing it judged, so the carried verdict does not claim one.
  expect((await s.query("select verdict, at_kev, to_char(at_kev_added, 'YYYY-MM-DD') as at_kev_added from findings where finding_id = 'kev'")).rows).toEqual([{ verdict: "confirmed", at_kev: null, at_kev_added: null }]);
  const { record } = await import("../src/record.ts");
  const { parseResult } = await import("../src/result.ts");
  const pass = parseResult({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a", findings: [finding("image:a", { finding_id: "kev", version: "1", vuln_id: "CVE-kev", fixed_version: null, fix_state: null, kev: true, kev_added: "2026-12-01" })] }], zerowire: [] });
  expect((await record(s.query, pass, new Date())).written).toBe(0);
  expect((await s.query("select verdict, verdict_at from findings where finding_id = 'kev'")).rows).toEqual([{ verdict: null, verdict_at: null }]);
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

test("an install that never had src_security.verdict carries nothing, and a staged one imports its rows", async () => {
  h = await fresh();
  const s = await store(h);
  expect(await legacyInvoke(h, "security", "/nonexistent", [])).toMatchObject({ ok: true, value: { counts: {} } });
  const verdict = { finding_id: "f1", verdict: "confirmed", reason: "reachable", by_agent: "security-watch", decided_at: "2026-12-01T00:00:00.000Z", at_severity: "high", at_fixed_version: null, at_fix_state: null, at_present: true };
  const attempt = { target: "host", attempted_at: "2026-12-01T00:00:00.000Z" };
  expect(await legacyInvoke(h, "security", "/nonexistent", [], {}, { "src_security.verdict": [verdict], "src_security.scan_attempt": [attempt] })).toMatchObject({
    ok: true,
    value: { counts: { verdict: { read: 1, carried: 1 }, scan_attempt: { read: 1, carried: 0, skipped: { "legacy's per-target retry clock: the new scanner keeps its own rounds": 1 } } } },
  });
  expect((await s.query("select finding_id, verdict from legacy_verdicts")).rows).toEqual([{ finding_id: "f1", verdict: "confirmed" }]);
  s.release();
});

test("an import run after the seed applies the verdicts that still stand to the findings carried, and moves only those rows", async () => {
  h = await fresh();
  const s = await store(h);
  const old = "2026-12-01T03:00:00.000Z";
  const row = (id: string, over: Row = {}) => ({ finding_id: id, target: "host", package: id, version: "1", vuln_id: `CVE-${id}`, severity: "high", fixed_version: null, fix_state: null, present: true, ingested_at: old, ...over });
  await seedRows(s.query, [row("r-kept"), row("r-changed"), row("r-newer", { verdict: "not-affected", verdict_reason: "judged since", verdict_by: "security-watch", verdict_at: "2026-12-09T07:00:00.000Z" })]);
  await s.query("select setval('seq', 900)");
  // The seed is done: what the import applies now, it says.
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
  const newerSeq = (await s.query("select seq::text as seq from findings where finding_id = 'r-newer'")).rows[0]?.seq;
  const changedSeq = (await s.query("select seq::text as seq from findings where finding_id = 'r-changed'")).rows[0]?.seq;
  const v = (id: string, over: Row = {}) => ({ finding_id: id, verdict: "confirmed", reason: "reachable", by_agent: "security-watch", decided_at: "2026-12-07T00:00:00.000Z", at_severity: "high", at_fixed_version: null, at_fix_state: null, at_present: true, ...over });
  const out = await legacyInvoke(h, "security", "/nonexistent", [], {}, { "src_security.verdict": [v("r-kept"), v("r-changed", { at_severity: "low" }), v("r-newer"), v("r-gone")] });
  expect(out).toMatchObject({ ok: true, value: { counts: { verdict: { read: 4, carried: 4 } }, notes: [expect.stringContaining("1 of the 4 verdicts applied")] } });
  // The verdict keeps legacy's author and time; the row moves for the mirror, its change time stays legacy's.
  expect((await s.query("select finding_id, verdict, verdict_reason, verdict_by, verdict_at, seq::text as seq, changed_at from findings where finding_id like 'r-%' order by finding_id")).rows).toEqual([
    { finding_id: "r-changed", verdict: null, verdict_reason: null, verdict_by: null, verdict_at: null, seq: changedSeq, changed_at: old },
    { finding_id: "r-kept", verdict: "confirmed", verdict_reason: "reachable", verdict_by: "security-watch", verdict_at: "2026-12-07T00:00:00.000Z", seq: "901", changed_at: old },
    { finding_id: "r-newer", verdict: "not-affected", verdict_reason: "judged since", verdict_by: "security-watch", verdict_at: "2026-12-09T07:00:00.000Z", seq: newerSeq, changed_at: old },
  ]);
  // Again: nothing left to apply, nothing moves.
  expect(await legacyInvoke(h, "security", "/nonexistent", [], {}, { "src_security.verdict": [v("r-kept")] })).toMatchObject({ ok: true, value: { counts: { verdict: { read: 1, carried: 1 } }, notes: [expect.stringContaining("0 of the 1 verdicts applied")] } });
  expect((await s.query("select seq::text as seq from findings where finding_id = 'r-kept'")).rows).toEqual([{ seq: "901" }]);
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

// The kernel refuses an event handler every host function but the database; a handler that calls one fails here too.
const dbOnly = (x: { db: HostApi["db"] }): HostApi => ({ db: x.db, host: async (fn: string) => { throw new Error(`event handler called ${fn}`); }, events: { append: async () => { throw new Error("event handler appended"); } } }) as unknown as HostApi;

test("check.finished is database only: a finished check of the open round asks for the work pass, any other asks nothing", async () => {
  h = await fresh();
  const s = await store(h);
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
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
  await s.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
  const script: Script = { started: [], events: [], failing: new Set() };
  const finding = { position: "100", kind: "security.finding", body: { resource: "host", data: { finding_id: "x1", target: "host", severity: "low", present: true } } };
  expect(await onSecurity({ events: [finding] }, dbOnly(s))).toEqual([]);
  expect((await s.query("select count(*)::int as n from rounds")).rows).toEqual([{ n: 0 }]);
  const effects = await onSecurity({ events: [{ position: "101", kind: "security.due", body: null }] }, hostFor(s, script));
  expect(script.started.length).toBeGreaterThan(0);
  expect(effects).toMatchObject([{ kind: "call", tool: "security_record_scan" }]);
  s.release();
});
