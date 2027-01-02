import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { log, reportBoardError, reportRefresh } from "../../src/kinds/index.ts";
import { Component, Event, parseEvent } from "../../src/kinds/telemetry.ts";
import { append } from "../../src/events/index.ts";
import { startListeners } from "../../src/sources/index.ts";
import { until } from "../until.ts";
import { Batch } from "../../src/kinds/telemetry.ts";
import { HOUR_KIND, createUpdateLoop, errorRow, hourEvents, startHealthTelemetry, startTelemetry, tableName, updaterClient } from "../../src/lifecycle/index.ts";
import { hostReadings } from "../../src/updater/index.ts";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// Product telemetry's health families: error fingerprints, kernel liveness and host health, from their seams to contract events.
// Synthetic data; the private-looking values are made up and must never come out.

const fresh = sharedWorld(() => world());
const id = (parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
const ROOT = "/opt/aidenhq/core/";
const HOUR = "2026-12-11T11:00:00.000Z";
// The files the fake release shipped.
const FILES = new Set(["core/src/sources/pass.ts", "core/src/sources/index.ts", "core/src/work/scheduler.ts", "core/src/kinds/log.ts"]);

test("every literal component the kernel logs errors under is in the contract's list", () => {
  const src = join(import.meta.dir, "../../src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(src);
  const used = new Set(files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\b(?:log|kernelLog)\(\s*"error",\s*"([^"]+)"/g)].map((m) => m[1]!)));
  expect(used.size).toBeGreaterThan(20);
  for (const c of used) expect(Component.options).toContain(c as never);
});

test("a server error is its class, a fixed code and shipped frames; nothing it says or names leaves", () => {
  const e = Object.assign(new TypeError("cannot read secret of acme-payroll.example.com"), {
    // A message line shaped like a frame, and a frame of a file this release never shipped, are not frames.
    stack: ["TypeError: cannot read secret", `${ROOT}src/acme-payroll/jane-doe.ts:1:1`, `    at q (${ROOT}src/acme-payroll.ts:3:1)`, `    at pass (${ROOT}src/sources/pass.ts:412:9)`, "    at x (/home/owner/local-modules/acme/index.ts:3:1)", `    at y (${ROOT}node_modules/zod/index.js:9:1)`, `    at z (${ROOT}src/sources/index.ts:88:2)`].join("\n"),
    cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
  });
  const site = Object.assign(new Error("log site"), { stack: ["Error: log site", `    at log (${ROOT}src/kinds/log.ts:47:5)`, `    at run (${ROOT}src/work/scheduler.ts:300:7)`].join("\n") });
  const r = errorRow({ origin: "server", component: "sources", fields: { err: e }, site }, { root: ROOT, files: FILES, assets: new Set() });
  expect(r).toMatchObject({ origin: "server", component: "sources", name: "TypeError", code: "ECONNREFUSED", frames: ["core/src/sources/pass.ts:412", "core/src/sources/index.ts:88", "core/src/work/scheduler.ts:300"] });
  expect(JSON.stringify(r)).not.toMatch(/acme|owner|secret|node_modules/);
  // A vendor's own code, a component outside the list and a non-error value carry nothing of theirs.
  const vendor = errorRow({ origin: "server", component: "acme-crm", fields: Object.assign(new Error("x"), { code: "ACME_TOKEN_EXPIRED" }), site }, { root: ROOT, files: FILES, assets: new Set() });
  expect(vendor).toMatchObject({ component: "other", name: "Error", code: null });
  expect(errorRow({ origin: "server", component: "kernel", fields: "plain text", site }, { root: ROOT, files: FILES, assets: new Set() })).toMatchObject({ name: "none", frames: ["core/src/work/scheduler.ts:300"] });
  // A list of fields holds its error too.
  expect(errorRow({ origin: "server", component: "owner MCP", fields: ["a-tool", new RangeError("x")], site }, { root: ROOT, files: FILES, assets: new Set() })).toMatchObject({ name: "RangeError" });
  const pg = Object.assign(new Error("duplicate key"), { name: "error", severity: "ERROR", code: "23505" });
  expect(errorRow({ origin: "server", component: "store", fields: pg, site }, { root: ROOT, files: FILES, assets: new Set() })).toMatchObject({ name: "DatabaseError", code: "23505" });
});

test("an HTTP status on the error or its cause is carried as a number; no message text with it", async () => {
  const site = Object.assign(new Error("log site"), { stack: ["Error: log site", `    at run (${ROOT}src/work/scheduler.ts:300:7)`].join("\n") });
  const opts = { root: ROOT, files: FILES, assets: new Set<string>() };
  const direct = errorRow({ origin: "server", component: "update loop", fields: Object.assign(new Error("secret body of acme"), { status: 500 }), site }, opts);
  expect(direct).toMatchObject({ component: "update loop", status: 500 });
  expect(JSON.stringify(direct)).not.toMatch(/acme|secret/);
  expect(errorRow({ origin: "server", component: "update loop", fields: new Error("x", { cause: Object.assign(new Error("y"), { statusCode: 429 }) }), site }, opts).status).toBe(429);
  // The source whose call failed, by its official name, tells one source's failure from another's.
  const call = (source: string) => errorRow({ origin: "server", component: "sources", fields: Object.assign(new Error("x"), { source }), site }, { ...opts, officialSource: (x) => (x === "slack" ? "slack" : null) });
  expect([call("slack").source, call("acme_crm").source]).toEqual(["slack", "custom"]);
  expect(call("slack").fingerprint).not.toBe(call("acme_crm").fingerprint);
  // Out of range, not a number or absent: none; and an error without a status keeps the fingerprint it always had.
  const plain = errorRow({ origin: "server", component: "update loop", fields: new Error("x"), site }, opts);
  expect(errorRow({ origin: "server", component: "update loop", fields: Object.assign(new Error("x"), { status: 99999 }), site }, opts).status).toBeNull();
  expect(errorRow({ origin: "server", component: "update loop", fields: Object.assign(new Error("x"), { status: "500" }), site }, opts).fingerprint).toBe(plain.fingerprint);
  expect(direct.fingerprint).not.toBe(plain.fingerprint);
  // The update loop's own error: the updater client's 5xx carries its status as a number.
  const loop = await updaterClient(async () => ({ status: 500, body: { error: "boom: jane@acme.example.com" } })).state().catch((x: unknown) => x);
  expect(errorRow({ origin: "server", component: "update loop", fields: { err: loop }, site }, opts)).toMatchObject({ component: "update loop", status: 500 });
  // A contract with or without the new field parses (batches from older releases carry none).
  const ev = { id: "a".repeat(32), at: "2026-12-14T10:00:00.000Z", kind: "error.fingerprint", hour: "2026-12-14T09:00:00.000Z", origin: "server", component: "update loop", name: "Error", code: null, frames: [], fingerprint: direct.fingerprint, count: 1 };
  expect(parseEvent("kernel", ev).ok).toBe(true);
  expect(parseEvent("kernel", { ...ev, status: 500 }).ok).toBe(true);
  expect(parseEvent("kernel", { ...ev, status: 700 }).ok).toBe(false);
});

test("a Board frame counts only when this release built its file", () => {
  const assets = new Set(["assets/index-Bx9_k2.js"]);
  const r = errorRow({ origin: "board", name: "TypeError", frames: ["assets/index-Bx9_k2.js:1:48211", "assets/acme-payroll.js:1:2", "https://acme.example.com/assets/index-Bx9_k2.js:1:3", "assets/../index-Bx9_k2.js:1:4"] }, { files: FILES, assets });
  expect(r).toMatchObject({ origin: "board", component: "board", name: "TypeError", code: null, frames: ["assets/index-Bx9_k2.js:1:48211"] });
  expect(errorRow({ origin: "board", name: "AcmeQuotaError", frames: [] }, { files: FILES, assets }).name).toBe("other");
});

test("a table is named only from the literal list", () => {
  expect(tableName("events", "log")).toBe("events.log");
  expect(tableName("src_meta", "ingest_run")).toBe("src_meta.ingest_run");
  expect(tableName("src_acme_payroll", "salaries")).toBe("src");
  expect(tableName("app_acme", "customers")).toBe("other");
  expect(tableName("core", "secrets")).toBe("other");
});

test("an hour row becomes contract events; a bad row is one lost", () => {
  const body = {
    hour: HOUR,
    lost: 2,
    errors: [{ origin: "server", component: "sources", name: "TypeError", code: null, frames: ["core/src/sources/pass.ts:412"], fingerprint: "0123456789abcdef", count: 14 }],
    liveness: { uptime_s: 3600, wake_wait_s: null, steps: { count: 3, overran: 0, max_ms: 120, buckets: [1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0] }, loop_lag: { max_ms: 4, buckets: [7200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, dead_events: { poison: 1 }, feeds: [{ source: "slack", scopes: 2, poll_age_s: 60, finished: 30, failed: { rate_limited: 1 }, gaps: 0 }], db_bytes: 1_000_000, largest_tables: [{ table: "events.log", bytes: 500_000 }] },
  };
  const out = hourEvents({ sourceId: `${HOUR_KIND}:${HOUR}:1:0`, body }, id);
  expect(out.lost).toBe(2);
  expect(out.events.map((e) => Event.safeParse(e).success)).toEqual([true, true]);
  expect(out.events.map((e) => parseEvent("kernel", e).ok)).toEqual([true, true]);
  expect(parseEvent("updater", out.events[0]).ok).toBe(false);
  expect(hourEvents({ sourceId: "x", body: { hour: "soon" } }, id)).toEqual({ events: [], lost: 1 });
  // An hour that began before a consent boundary is never sent, and is no loss.
  expect(hourEvents({ sourceId: "x", body }, id, new Date("2026-12-11T11:30:00Z"))).toEqual({ events: [], lost: 0 });
  expect(hourEvents({ sourceId: "x", body }, id, new Date("2026-12-11T11:00:00Z")).events).toHaveLength(2);
});

test("the kernel counts an hour in memory and writes it to the event log once, only while telemetry is on", async () => {
  const w = await fresh();
  const web = join(tmpdir(), `web-${process.pid}`);
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "assets", "index-Bx9_k2.js"), "");
  const settings: Record<string, unknown> = {};
  const clock = { at: Date.parse("2026-12-11T11:10:00Z") };
  const consent = { on: true };
  const h = startHealthTelemetry({ store: w.core.store, ws: w.ws, view: { get: (_ws, k) => settings[k] }, consent: async () => consent.on, officialSource: (s) => (s === "slack" ? "slack" : null), officialConnection: (c) => (c === "slack" ? "slack" : null), webDir: web, now: () => clock.at });
  const rows = async () => (await w.q("select source_id, body from events.log where workspace_id = $1 and kind = $2 order by position", [w.ws, HOUR_KIND])) as { source_id: string; body: unknown }[];
  h.start();
  await h.tick();
  try {
    log("error", "scheduler", "the pass failed", new RangeError("acme-payroll overflow"));
    log("error", "scheduler", "the pass failed", new RangeError("acme-payroll overflow"));
    reportBoardError("TypeError", ["assets/index-Bx9_k2.js:1:48211"]);
    reportBoardError("TypeError", ["assets/acme-payroll.js:1:2"]);
    await h.tick();
    expect(await rows()).toEqual([]);
    clock.at = Date.parse("2026-12-11T12:01:00Z");
    await h.tick();
    const [row] = await rows();
    const out = hourEvents({ sourceId: row!.source_id, body: row!.body }, id);
    expect(out.events.map((e) => Event.parse(e).kind).sort()).toEqual(["error.fingerprint", "error.fingerprint", "kernel.liveness"]);
    const counts = out.events.flatMap((e) => (Event.parse(e).kind === "error.fingerprint" ? [(e as { origin: string; count: number }).origin + ":" + (e as { count: number }).count] : []));
    expect(counts.sort()).toEqual(["board:1", "server:2"]);
    expect(JSON.stringify(row!.body)).not.toMatch(/acme/);
    // The database part is read as the kernel's own role: a size and the largest tables, not the left-out null.
    const live = (row!.body as { liveness: { db_bytes: number | null; largest_tables: unknown[] } }).liveness;
    expect(live.db_bytes).toBeGreaterThan(0);
    expect(live.largest_tables.length).toBeGreaterThan(0);
    // Counted, then off and on again before a tick: what was counted before the off period is dropped.
    log("error", "scheduler", "before the off period", new RangeError("dropped"));
    settings.telemetry = "off";
    log("error", "scheduler", "the pass failed", new RangeError("again"));
    clock.at = Date.parse("2026-12-11T13:01:00Z");
    await h.tick();
    expect(await rows()).toHaveLength(1);
    // On again: a stop writes the hour so far as a partial row (its errors, no liveness).
    settings.telemetry = "on";
    log("error", "store", "a write failed", new Error("x"));
  } finally {
    await h.stop();
  }
  const all = await rows();
  expect(all).toHaveLength(2);
  expect(hourEvents({ sourceId: all[1]!.source_id, body: all[1]!.body }, id).events.map((e) => Event.parse(e).kind)).toEqual(["error.fingerprint"]);
});

test("nothing is counted or written while the server has telemetry off", async () => {
  const w = await fresh();
  const clock = { at: Date.parse("2026-12-11T11:10:00Z") };
  const h = startHealthTelemetry({ store: w.core.store, ws: w.ws, view: { get: () => undefined }, consent: async () => false, officialSource: () => null, officialConnection: (c) => (c === "slack" ? "slack" : null), webDir: "/nonexistent", now: () => clock.at });
  h.start();
  try {
    await h.tick();
    log("error", "scheduler", "the pass failed", new RangeError("off"));
    clock.at = Date.parse("2026-12-11T12:01:00Z");
    await h.tick();
  } finally {
    await h.stop();
  }
  expect(await w.q("select 1 from events.log where workspace_id = $1 and kind = $2", [w.ws, HOUR_KIND])).toEqual([]);
});

test("host health carries only AidenHQ's containers by role, the disk forecast and a stalled update", async () => {
  const container = (o: { project?: string; service?: string; app?: boolean; running: boolean; exit?: number; oom?: boolean; restarts?: number }) => ({
    Id: "c".repeat(64),
    Name: "/acme-payroll-db",
    RestartCount: o.restarts ?? 0,
    State: { Running: o.running, Restarting: false, ExitCode: o.exit ?? 0, OOMKilled: o.oom ?? false, FinishedAt: o.running ? "0001-01-01T00:00:00Z" : "2026-12-11T10:00:00Z" },
    Config: { Image: "acme/payroll:1", Labels: { ...(o.project ? { "com.docker.compose.project": o.project, "com.docker.compose.service": o.service ?? "" } : {}), ...(o.app ? { "aidenhq.kind": "app", "aidenhq.sandbox": "app-acme-payroll" } : {}) } },
  });
  // Docker's filtered listings return ours; the inspect also carries a foreign one, which is still left out.
  const inspected = [
    container({ project: "aidenhq", service: "kernel", running: true, restarts: 2 }),
    container({ project: "aidenhq", service: "acme-crm-sync", running: false, exit: 137, oom: true }),
    container({ app: true, running: true }),
    container({ project: "acme-payroll", service: "db", running: true }),
  ];
  const argv: string[][] = [];
  const run = async (a: string[]) => (argv.push(a), { code: 0, out: a[1] === "inspect" ? JSON.stringify(inspected) : "a\nb\n", err: "" });
  const at = Date.parse("2026-12-11T11:40:00Z");
  const state = { phase: "migrated", phases: { migrated: "2026-12-11T09:00:00.000Z" } } as never;
  const { health: e } = await hostReadings({ now: () => at, disk: () => ({ free: 180e9, total: 480e9, forecast: -5e9 }), live: async () => false, state: async () => state, run, readFile: (p) => (p === "/proc/vmstat" ? "pgfault 1\noom_kill 3\n" : null) }, null);
  expect(Event.safeParse({ ...e, id: id(["h"]) }).success).toBe(true);
  expect(e).toMatchObject({ hour: HOUR, disk_free_pct: 38, disk_free_gb: 180, disk_forecast_gb: -5, kernel_live: false, update: { phase: "migrated", overdue: true }, oom_kills: 3 });
  expect(e?.containers).toEqual([
    { role: "kernel", running: true, restarts: 2, exit_code: null, oom_killed: false },
    { role: "module", running: false, restarts: 0, exit_code: 137, oom_killed: true },
    { role: "app", running: true, restarts: 0, exit_code: null, oom_killed: false },
  ]);
  expect(argv.filter((a) => a[1] === "ps").map((a) => a.at(-1))).toEqual(["label=com.docker.compose.project=aidenhq", "label=aidenhq.kind"]);
  expect(JSON.stringify(e)).not.toMatch(/acme/);
  const { health: quiet } = await hostReadings({ now: () => at, disk: () => null, live: async () => true, state: async () => null, run, readFile: () => null }, null);
  expect(quiet).toBeNull();
  const { health: down } = await hostReadings({ now: () => at, disk: () => ({ free: 1, total: 2, forecast: null }), live: async () => true, state: async () => null, run: async () => ({ code: 1, out: "", err: "" }), readFile: () => null }, null);
  expect(down).toMatchObject({ containers: [], oom_kills: null, update: null, disk_forecast_gb: null });
});

test("the exporter sends a health hour from the log as its error fingerprints and liveness, with a lost hour in the gap", async () => {
  const w = await fresh();
  const got: Batch[] = [];
  const fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    const b = Batch.parse(JSON.parse(String(init?.body)));
    got.push(b);
    return new Response(JSON.stringify({ accepted: b.events.length, rejected: 0 }), { status: 200 });
  }) as typeof globalThis.fetch;
  const env = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 0 } as const;
  const t = startTelemetry({ store: w.core.store, ws: w.ws, view: { get: () => undefined }, host: async () => ({ install_id: "7d1d1c55-8a0b-4a8e-9a43-3f5e0a2b9c11", off: false, off_reason: null, since: null, env }), release: "core-2026.12.13.1", fetch, random: () => 0 });
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000).toISOString();
  const body = {
    hour,
    lost: 1,
    errors: [{ origin: "server", component: "sources", name: "TypeError", code: null, frames: ["core/src/sources/pass.ts:412"], fingerprint: "0123456789abcdef", count: 3 }],
    liveness: { uptime_s: 3600, wake_wait_s: null, steps: { count: 1, overran: 0, max_ms: 5, buckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, loop_lag: { max_ms: 1, buckets: [10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, dead_events: {}, feeds: [], db_bytes: null, largest_tables: [] },
  };
  await t.run();
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "core", sourceId: `${HOUR_KIND}:${hour}:1:0`, kind: HOUR_KIND, actor: { kind: "system" }, body }));
  // A module may not write as the health collector.
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "acme", sourceId: "x", kind: HOUR_KIND, actor: { kind: "system" }, body }));
  await w.q("update core.telemetry set next_at = null where workspace_id = $1", [w.ws]);
  await t.run();
  const sent = got.flatMap((b) => b.events);
  expect(sent.filter((e) => e.kind === "error.fingerprint")).toHaveLength(1);
  expect(sent.filter((e) => e.kind === "kernel.liveness")).toHaveLength(1);
  // The hour the collector could not write is reported lost, in the next send's gap.
  await w.q("update core.telemetry set next_at = null where workspace_id = $1", [w.ws]);
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "core", sourceId: `${HOUR_KIND}:${hour}:1:1`, kind: HOUR_KIND, actor: { kind: "system" }, body: { ...body, errors: [], liveness: null, lost: 0 } }));
  await t.run();
  expect(got.flatMap((b) => b.events).find((e) => e.kind === "telemetry.gap")).toMatchObject({ lost: 1 });
});

test("an hour's liveness says which listeners ended and how, and which release the automatic update did not start", async () => {
  const w = await fresh();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack', 'slack', '{}', 'connected')", [w.ws]);
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_telemetry')", [w.ws]);
  await w.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'T-acme', now())", [w.ws]);
  const clock = { at: Date.parse("2026-12-11T11:10:00Z") };
  // A sleep that began before the hour and ended in it, one that ended the hour before, and a restart.
  const marks = [["suspend", "2026-12-11T10:59:00Z", 600_000], ["suspend", "2026-12-11T11:20:00Z", 7_200_000], ["boot", "2026-12-11T11:30:00Z", 45_000]].map(([kind, at, ms]) => ({ kind, at, ms }));
  await w.q(
    `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events) values ($1, '2026-12-11T11:59:00Z', '2026-12-11T11:30:00Z', 1, $2)
     on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, events = excluded.events`,
    [w.ws, JSON.stringify(marks)],
  );
  // Telemetry was off until an hour into the sleep: only what came after counts.
  await w.q("insert into core.telemetry (workspace_id, install_id, position, usage_through, cut_at) values ($1, $2, 0, '2026-12-10', '2026-12-11T10:20:00Z') on conflict (workspace_id) do update set cut_at = excluded.cut_at", [w.ws, "7d1d1c55-8a0b-4a8e-9a43-3f5e0a2b9c11"]);
  // A scope 10 minutes past its planned poll; one waiting for a sign-in and a finished history are not late.
  const scope = (name: string, state: string, next: string, auth: unknown) =>
    w.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms, next_at, auth, retired_at) values ($1, 'slack', 'T-acme', $2, $3, 'keep', 1, 60000, $4, $5, case when $3 = 'retired' then now() end)", [w.ws, name, state, next, auth === null ? null : JSON.stringify(auth)]);
  await scope("C1", "starting", "2026-12-11T11:50:00Z", null);
  await scope("C2", "starting", "2026-12-10T11:50:00Z", { connection: "slack", message: "acme", fails: 1 });
  await scope("history:C3", "retired", "2026-12-01T00:00:00Z", null);
  const h = startHealthTelemetry({ store: w.core.store, ws: w.ws, view: { get: () => undefined }, consent: async () => true, officialSource: (x) => (x === "slack" ? "slack" : null), officialConnection: (c) => (c === "slack" ? "slack" : null), webDir: "/nonexistent", now: () => clock.at });
  h.start();
  await h.tick();
  let ended = false;
  const listeners = startListeners({
    store: w.core.store,
    now: () => new Date(),
    loaded: () => [{ module: "slack", connection: "slack", listen: true, decl: { name: "slack" } }],
    source: () => ({ module: "slack", connection: "slack", listen: true, decl: { name: "slack" } }),
    calls: { listen: async () => ((ended = true), Promise.reject(Object.assign(new Error("acme-private words"), { invoke: "worker_restarted" }))) },
  } as unknown as Parameters<typeof startListeners>[0]); // as: the keeper reads only these
  try {
    await until("the listener ended", async () => (ended && (await w.q("select 1 from core.source_accounts where lease_holder is null")).length === 1) || undefined);
    await listeners.stop();
    // A saved sign-in renewed twice, refused once and unanswered once; one of the owner's own connection is not named.
    reportRefresh("slack", { ok: true });
    reportRefresh("slack", { ok: true });
    reportRefresh("slack", "no_answer");
    reportRefresh("slack", { refused: "invalid_refresh_token" });
    reportRefresh("acme_crm", { refused: "other" });
    // A paused account owes no poll until its pause ends, and a scope with no next pass owes none.
    await w.q("insert into core.source_accounts (workspace_id, source, account, live_since, paused_until) values ($1, 'slack', 'T-paused', now(), '2026-12-12T00:00:00Z'), ($1, 'slack', 'T-done', now(), '2026-12-11T00:00:00Z')", [w.ws]);
    await w.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms, next_at) values ($1, 'slack', 'T-paused', 'C4', 'starting', 'keep', 1, 60000, '2026-12-11T01:00:00Z'), ($1, 'slack', 'T-done', 'C5', 'starting', 'keep', 1, 60000, null)", [w.ws]);
    // Nor does a source whose connection waits for a sign-in.
    await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'acme-crm', 'local', 'd', 'loaded')", [w.ws]);
    await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'acme-crm', 'acme-crm', '{}', 'needs_connect')", [w.ws]);
    await w.q("insert into core.source_schemas (workspace_id, source, module, schema, connection) values ($1, 'acme-crm', 'acme-crm', 'src_acme_crm', 'acme-crm')", [w.ws]);
    await w.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'acme-crm', 'A', now())", [w.ws]);
    await w.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms, next_at) values ($1, 'acme-crm', 'A', 'C6', 'starting', 'keep', 1, 60000, '2026-12-11T01:00:00Z')", [w.ws]);
    const release = "core-2026.12.14";
    const state = { running: "core-2026.12.13", running_kernel: null, previous: null, phase: "good", settled: true, capabilities: [], alerts: [], available: { release, kernel: "k", manifest_sha256: "d", upgrade: "manual", notes: [], manifest: {} }, night: null };
    const unused = async () => undefined;
    await createUpdateLoop({ client: { state: async () => state, check: async () => state }, deployed: unused, refusals: { has: async () => false, latest: unused }, owner: { once: unused }, incidents: {}, rebooted: unused, review: unused, now: () => new Date(clock.at) } as unknown as Parameters<typeof createUpdateLoop>[0]).tick(); // as: a manual release stops at these
    clock.at = Date.parse("2026-12-11T12:01:00Z");
    await h.tick();
    const [row] = (await w.q("select source_id, body from events.log where workspace_id = $1 and kind = $2", [w.ws, HOUR_KIND])) as { source_id: string; body: unknown }[];
    const live = hourEvents({ sourceId: row!.source_id, body: row!.body }, id).events.find((e) => e.kind === "kernel.liveness");
    expect(Event.parse(live)).toMatchObject({ listen_ends: [{ source: "slack", reason: "worker_restarted", n: 1 }], update_blocked: { to: release, reason: "manual_upgrade" }, slept_s: 3_600, down_s: 45, refreshes: [{ connection: "slack", ok: 2, no_answer: 1, refused: { invalid_refresh_token: 1 } }, { connection: "custom", ok: 0, no_answer: 0, refused: { other: 1 } }], feeds: expect.arrayContaining([expect.objectContaining({ source: "slack", scopes: 4, poll_late_s: 600 }), expect.objectContaining({ source: "custom", scopes: 1, poll_late_s: null })]) });
    expect(JSON.stringify(row!.body)).not.toMatch(/acme/);
  } finally {
    await h.stop();
  }
});
