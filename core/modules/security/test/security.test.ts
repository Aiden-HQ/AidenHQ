import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { classify, validateDecl } from "../../../src/sources/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { record } from "../src/record.ts";
import { DECL } from "../src/source.ts";
import { writeVerdict } from "../src/tools.ts";
import { parseResult } from "../src/result.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { securityWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
const fresh = sharedWorld(() => securityWorld());
let h: HostWorld;

const FRESH = new Date().toISOString();
const finding = (over: Record<string, unknown> = {}) => ({ target: "image:aidenhq/board:local", package: "openssl", version: "3.0.1", vuln_id: "CVE-2026-0001", finding_id: "f1", target_kind: "image", severity: "high", fixed_version: "3.0.2", fix_state: "fixed", url: "https://nvd.test/CVE-2026-0001", ...over });
const result = (findings: unknown[], over: Record<string, unknown> = {}) => ({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", findings }], zerowire: [], ...over });

const ctx = { bound: { connection: "security", account: "default" } } as const;
const AGENT = randomUUID();
async function tool(x: HostWorld, name: string, args: unknown, agent?: string) {
  const ref = agent ? { ws: x.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("security", `tool:security.${name}`, args, 20_000, { ...ctx, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
async function op(x: HostWorld, name: string, input: unknown) {
  const r = await x.host.workers.invoke("security", name, input, 20_000, name.startsWith("source:") ? ctx : {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
}
// A pass recorded straight into the store: the scan's own settling, without a round (rounds have their own tests).
async function scanned(x: HostWorld, raw: unknown) {
  const c = await x.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    await c.query("insert into seeded (id, done) values (1, true) on conflict (id) do update set done = true");
    const q = (sql: string, params: unknown[] = []) => c.query(sql, params).then((r) => ({ rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]))), rowCount: r.rowCount ?? 0 }));
    const r = await record(q, parseResult(raw), new Date());
    return { ok: { written: r.written, failure: r.failure, notes: r.plan.unverified.length + r.plan.skipped.length } };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    c.release();
  }
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

let pos = 900;
const announced = (row: Record<string, unknown>) => ({ position: String(pos++), source: "security", kind: "security.finding", actor: { kind: "connector", connection: "security" }, body: { resource: String(row.target), kind: "security.finding", data: row } });
const mirrored = async (x: HostWorld) => {
  const got = (await op(x, "source:security.fetch", { account: "default", scope: "findings", from: { token: "0" }, mode: "live" })) as { page: { items: { table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
  return got.page;
};

test("a scan files one fix task per new finding", async () => {
  h = await fresh();
  const scan = result([finding(), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2", severity: "critical" }), finding({ package: "tzdata", vuln_id: "CVE-2026-0003", finding_id: "f3", severity: "medium" })]);
  expect(await scanned(h, scan)).toEqual({ ok: { written: 3, failure: null, notes: 0 } });
  const page = await mirrored(h);
  expect(page.done).toBe(true);
  expect(page.items.map((i) => i.row.finding_id).sort()).toEqual(["f1", "f2", "f3"]);
  const batch = page.items.map((i) => announced(i.row));
  const effects = (await op(h, "subscriber:security.on_security", { events: batch })) as Record<string, unknown>[];
  // The medium finding waits for the weekly summary; each of the others gets one task, marked by its finding.
  expect(effects.map((e) => e.markers)).toEqual([
    [expect.stringMatching(/^finding-group:/), "finding:f1", "security:source::openssl@3.0.1"],
    [expect.stringMatching(/^finding-group:/), "finding:f2", "security:source::zlib@3.0.1"],
  ]);
  expect(effects[0]).toMatchObject({ kind: "create_task", agent: "security-watch", title: expect.stringContaining("openssl 3.0.1") });
  expect(String(effects[0]?.body)).toContain("Fixed in 3.0.2 for openssl 3.0.1");
  // A batch delivered again returns the same effects; a changed row or a repeat scan under new positions asks for nothing more:
  // the vulnerability's task was decided (and the kernel files nothing twice under the same group's filing key, a closed task included).
  expect(effects.every((e) => typeof e.key === "string" && e.key.startsWith("finding-group:") && e.dedupe_closed === true)).toBe(true);
  expect(await op(h, "subscriber:security.on_security", { events: batch })).toEqual(effects);
  const again = (await op(h, "subscriber:security.on_security", { events: page.items.map((i) => announced(i.row)) })) as Record<string, unknown>[];
  expect(again).toEqual([]);
  // A resolved finding and a reviewed false positive are no work.
  const gone = announced({ ...finding({ finding_id: "f9" }), present: false });
  const cleared = announced({ ...finding({ finding_id: "f8" }), present: true, verdict: "not-affected" });
  expect(await op(h, "subscriber:security.on_security", { events: [gone, cleared] })).toEqual([]);
});

// What `onSecurity` files for a batch of present findings: one task per source package version, found again by its source marker.
const kernel = (id: string, pkg: string, version: string, purl: string, vuln: string) => finding({ finding_id: id, target: "host", package: pkg, version, purl, vuln_id: vuln });
const FILING: { name: string; findings: Record<string, unknown>[]; filed: string[]; source: string; title: string; body: string[] }[] = [
  {
    name: "one source package version files one fix task, whatever its vulnerabilities, packages and targets",
    findings: [
      // A kernel's modules and bpftool (purls naming `upstream=linux`, one at its own version) on the host, plus a second CVE.
      kernel("k1", "linux-modules-7.0.0-48-generic", "7.0.0-48.48", "pkg:deb/ubuntu/linux-modules-7.0.0-48-generic@7.0.0-48.48?arch=amd64&upstream=linux", "CVE-2026-0201"),
      kernel("k2", "bpftool", "7.7.0+7.0.0-48.48", "pkg:deb/ubuntu/bpftool@7.7.0%2B7.0.0-48.48?arch=amd64&upstream=linux%407.0.0-48.48", "CVE-2026-0201"),
      kernel("k3", "linux-modules-7.0.0-48-generic", "7.0.0-48.48", "pkg:deb/ubuntu/linux-modules-7.0.0-48-generic@7.0.0-48.48?arch=amd64&upstream=linux", "CVE-2026-0202"),
      // Another kernel version is another upgrade, and a package with no upstream is its own source.
      kernel("k4", "linux-modules-7.0.0-44-generic", "7.0.0-44.44", "pkg:deb/ubuntu/linux-modules-7.0.0-44-generic@7.0.0-44.44?upstream=linux", "CVE-2026-0201"),
      finding({ finding_id: "n1", package: "stdlib", version: "go1.25.0", vuln_id: "GO-2026-0001" }),
      // The same name and version in another ecosystem, and an undecodable qualifier, are their own upgrades.
      finding({ finding_id: "n2", package: "stdlib", version: "go1.25.0", vuln_id: "GO-2026-0001", pkg_type: "binary" }),
      finding({ finding_id: "n3", package: "zlib", version: "1.3", vuln_id: "CVE-2026-0300", purl: "pkg:deb/x/zlib@1.3?upstream=%E0%A4%A" }),
      // A finding with no version (an App Auditor row) names no upgrade: each vulnerability is its own task.
      finding({ finding_id: "a1", target: "app:notes", package: "(app)", version: "", vuln_id: "AUD-1" }),
      finding({ finding_id: "a2", target: "app:notes", package: "(app)", version: "", vuln_id: "AUD-2" }),
    ],
    filed: ["finding:k1", "finding:k4", "finding:n1", "finding:n2", "finding:n3", "finding:a1", "finding:a2"],
    source: "security:source::linux@7.0.0-48.48",
    title: "linux 7.0.0-48.48",
    body: ["package linux version 7.0.0-48.48", "upstream=linux or upstream=linux%407.0.0-48.48"],
  },
  {
    // libcurl4 names its source `upstream=curl`; the curl package itself carries no qualifier but shares the group.
    name: "a source package named only by another package's purl is in the task's query scope",
    findings: [
      finding({ finding_id: "u1", package: "libcurl4", version: "7.88.1-10", vuln_id: "CVE-2026-0401", purl: "pkg:deb/ubuntu/libcurl4@7.88.1-10?arch=amd64&upstream=curl" }),
      finding({ finding_id: "u2", package: "curl", version: "7.88.1-10", vuln_id: "CVE-2026-0402" }),
    ],
    filed: ["finding:u1"],
    source: "security:source::curl@7.88.1-10",
    title: "curl 7.88.1-10",
    body: ["package curl version 7.88.1-10", "upstream=curl or upstream=curl%407.88.1-10"],
  },
];
for (const c of FILING) {
  test(c.name, async () => {
    h = await fresh();
    const effects = (await op(h, "subscriber:security.on_security", { events: c.findings.map((f) => announced({ ...f, present: true })) })) as Record<string, unknown>[];
    expect(effects.map((e) => (e.markers as string[])[1])).toEqual(c.filed);
    // A later CVE in the opening source version finds this task by its source marker.
    expect(effects[0]?.markers).toContain(c.source);
    expect(effects[0]).toMatchObject({ title: expect.stringContaining(c.title) });
    for (const part of c.body) expect(String(effects[0]?.body)).toContain(part);
  });
}

test("a per-vulnerability claim from before the source key no longer blocks its source-version task", async () => {
  h = await fresh();
  // The pre-upgrade code recorded this claim even when the day cap meant the finding never got a task.
  const legacy = createHash("sha256").update("libcurl4|7.88.1-10|CVE-2026-0501").digest("hex").slice(0, 16);
  await h.db.owner.pool.query("insert into mod_security.task_groups (grp) values ($1)", [legacy]);
  const again = announced({ ...finding({ finding_id: "v1", package: "libcurl4", version: "7.88.1-10", vuln_id: "CVE-2026-0501", purl: "pkg:deb/ubuntu/libcurl4@7.88.1-10?arch=amd64&upstream=curl" }), present: true });
  const effects = (await op(h, "subscriber:security.on_security", { events: [again] })) as Record<string, unknown>[];
  expect(effects).toHaveLength(1);
  expect(effects[0]?.markers).toEqual([expect.stringMatching(/^finding-group:/), "finding:v1", "security:source::curl@7.88.1-10"]);
  // The claim cannot prove a task exists, so this possible no-op spends no slot.
  expect((await h.db.owner.pool.query("select n from mod_security.task_days")).rows).toEqual([]);
  // The group's filing key is what the kernel dedupes by, so a legacy task that does exist still files nothing twice.
  // Another CVE in the same source version is covered by this one task.
  const next = announced({ ...finding({ finding_id: "v2", package: "libcurl4", version: "7.88.1-10", vuln_id: "CVE-2026-0502", purl: "pkg:deb/ubuntu/libcurl4@7.88.1-10?arch=amd64&upstream=curl" }), present: true });
  expect(await op(h, "subscriber:security.on_security", { events: [next] })).toEqual([]);
  // A group with no legacy claim still counts against the day.
  const other = announced({ ...finding({ finding_id: "v3", package: "zlib", version: "1.3", vuln_id: "CVE-2026-0503" }), present: true });
  expect(await op(h, "subscriber:security.on_security", { events: [other] })).toHaveLength(1);
  expect((await h.db.owner.pool.query("select n from mod_security.task_days")).rows).toEqual([{ n: 1 }]);
});

test("security replay twice changes nothing", async () => {
  h = await fresh();
  const scan = result([finding({ kev: true, kev_added: "2026-11-02" }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]);
  await scanned(h, scan);
  const before = await rows(h, "select finding_id, seq from mod_security.findings order by finding_id");
  expect(await scanned(h, scan)).toEqual({ ok: { written: 0, failure: null, notes: 0 } });
  expect(await rows(h, "select finding_id, seq from mod_security.findings order by finding_id")).toEqual(before);
  // A new EPSS score and a later sighting move no row's place in the feed.
  await scanned(h, result([finding({ kev: true, kev_added: "2026-11-02", epss: 0.05, epss_percentile: 0.5 }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]));
  expect(await rows(h, "select finding_id, seq, epss from mod_security.findings order by finding_id")).toEqual([{ finding_id: "f1", seq: before[0]?.seq, epss: 0.05 }, { finding_id: "f2", seq: before[1]?.seq, epss: null }]);
  // Crossing 0.1 is news for the mirror (the handbook's "high"): the row moves, with nothing else changed.
  await scanned(h, result([finding({ kev: true, kev_added: "2026-11-02", epss: 0.2, epss_percentile: 0.9 }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]));
  const [after] = await rows(h, "select seq > $$" + String(before[0]?.seq) + "$$::bigint as moved from mod_security.findings where finding_id = 'f1'");
  expect(after).toEqual({ moved: true });
});

test("finding_verdict while the seed of legacy's findings is running is refused up front, naming what it waits on", async () => {
  h = await securityWorld();
  const r = await h.host.workers.invoke("security", "tool:security.finding_verdict", { finding_id: "f1", verdict: "confirmed", reason: "x" }, 20_000, { ...ctx, ref: { ws: h.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } as never });
  expect(r).toMatchObject({ error: "refused", why: expect.stringContaining("module_not_ready") });
});

test("a finding that clears is resolved, one that comes back is present again, and a verdict lapses when the finding changes", async () => {
  h = await fresh();
  await scanned(h, result([finding()]));
  const seq = String((await rows(h, "select seq from mod_security.findings where finding_id = 'f1'"))[0]?.seq);
  expect(await tool(h, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason: "reachable: the board terminates TLS with it", seq, zerowire_seq: 0 }, "security-watch")).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await rows(h, "select verdict, verdict_by from mod_security.findings")).toEqual([{ verdict: "confirmed", verdict_by: AGENT }]);
  // The same finding, a worse severity: the verdict no longer holds.
  await scanned(h, result([finding({ severity: "critical" })]));
  expect(await rows(h, "select severity, verdict from mod_security.findings")).toEqual([{ severity: "critical", verdict: null }]);
  // A clean scan of the target resolves it.
  await scanned(h, result([]));
  expect(await rows(h, "select present, resolved_reason, out_of_scope_reason from mod_security.findings")).toEqual([{ present: false, resolved_reason: null, out_of_scope_reason: null }]);
  await scanned(h, result([finding()]));
  expect(await rows(h, "select present, resolved_at from mod_security.findings")).toEqual([{ present: true, resolved_at: null }]);
});

test("finding_verdict records one verdict over a verified group, each row keeping its own snapshot, and refuses a loose or empty scope without writing", async () => {
  h = await fresh();
  const two = (id: string, target: string, severity: string) => finding({ finding_id: id, target, severity, package: "ffmpeg", version: "7.1", vuln_id: "CVE-2026-0100" });
  const batch = { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a:1", findings: [two("g1", "image:a:1", "critical")] }, { target: "image:b:2", findings: [two("g2", "image:b:2", "high")] }, { target: "host", findings: [two("g3", "host", "low")] }], zerowire: [] };
  await scanned(h, batch);
  const verdict = (a: Record<string, unknown>) => tool(h as HostWorld, "finding_verdict", { verdict: "not-affected", reason: "the build never links it", ...a }, "security-watch");
  const read = async (ids: string[]) => Object.fromEntries((await rows(h, `select finding_id, seq::text as seq from mod_security.findings where finding_id = any('{${ids.join(",")}}')`)).map((r) => [String(r.finding_id), String(r.seq)]));
  const none = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "0"]));
  const firstRead = await read(["g1", "g2"]);
  expect(await verdict({ finding_ids: ["g1", "g2", "g1"], seq: firstRead, zerowire_seq: none(["g1", "g2"]) })).toEqual({ ok: { finding_ids: ["g1", "g2"], count: 2, verdict: "not-affected" } });
  expect(await rows(h, "select finding_id, verdict, at_severity, verdict_by from mod_security.findings order by finding_id")).toEqual([
    { finding_id: "g1", verdict: "not-affected", at_severity: "critical", verdict_by: AGENT },
    { finding_id: "g2", verdict: "not-affected", at_severity: "high", verdict_by: AGENT },
    { finding_id: "g3", verdict: null, at_severity: null, verdict_by: null },
  ]);
  // The exact package + version + vuln_id scope, narrowed by targets.
  const scoped = await read(["g2", "g3"]);
  expect(await verdict({ verdict: "confirmed", package: "ffmpeg", version: "7.1", vuln_id: "CVE-2026-0100", targets: ["host", "image:b:2"], seq: scoped, zerowire_seq: none(["g2", "g3"]) })).toEqual({ ok: { finding_ids: ["g2", "g3"], count: 2, verdict: "confirmed" } });
  expect(await rows(h, "select finding_id, verdict, at_severity from mod_security.findings order by finding_id")).toEqual([
    { finding_id: "g1", verdict: "not-affected", at_severity: "critical" },
    { finding_id: "g2", verdict: "confirmed", at_severity: "high" },
    { finding_id: "g3", verdict: "confirmed", at_severity: "low" },
  ]);
});

// Every refusal writes nothing: the table runs against two findings that have no verdict, then checks that they still have none.
test("finding_verdict refuses a loose, empty, unknown, unevidenced or oversize request, and writes nothing", async () => {
  h = await fresh();
  const two = (id: string, target: string) => finding({ finding_id: id, target, package: "ffmpeg", version: "7.1", vuln_id: "CVE-2026-0100" });
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a:1", findings: [two("g1", "image:a:1")] }, { target: "image:b:2", findings: [two("g2", "image:b:2")] }], zerowire: [] });
  const seqs = Object.fromEntries((await rows(h, "select finding_id, seq::text as seq from mod_security.findings")).map((r) => [String(r.finding_id), String(r.seq)]));
  const refusals: [Record<string, unknown>, string][] = [
    [{ package: "ffmpeg", version: "7.1", vuln_id: "CVE-0" }, "no finding matches ffmpeg 7.1 CVE-0"],
    [{ package: "ffmpeg", version: "7.1" }, "needs package, version and vuln_id together"],
    [{ finding_ids: ["g1"], package: "ffmpeg" }, "not both"],
    [{ targets: ["host"] }, "targets narrows"],
    [{}, "give finding_id"],
    // Both evidence versions are required at the boundary, and a group names each finding's own briefing version.
    [{ finding_ids: ["g1"] }, "seq is required"],
    [{ finding_ids: ["g1"], seq: { g1: seqs.g1 } }, "zerowire_seq is required"],
    [{ finding_ids: ["g1", "g2"], seq: seqs, zerowire_seq: "0" }, "zerowire_seq is a map"],
    // One unknown id refuses the whole set, the known row included.
    [{ finding_ids: ["g1", "nope"] }, "no finding nope"],
    [{ finding_id: "nope" }, "no finding nope"],
    [{ finding_id: "g1", verdict: "maybe" }, "confirmed or not-affected"],
    [{ finding_ids: Array.from({ length: 201 }, (_, i) => `x${i}`) }, "1 to 200"],
  ];
  for (const [args, why] of refusals) {
    expect(await tool(h, "finding_verdict", { verdict: "not-affected", reason: "the build never links it", ...args }, "security-watch")).toEqual({ error: expect.stringContaining(why) });
  }
  expect(await rows(h, "select finding_id, verdict from mod_security.findings order by finding_id")).toEqual([{ finding_id: "g1", verdict: null }, { finding_id: "g2", verdict: null }]);
});

test("finding_verdict refuses stale evidence, skips an identical resubmission, and records a new KEV listing", async () => {
  h = await fresh();
  await scanned(h, result([finding(), finding({ finding_id: "f2", package: "zlib", vuln_id: "CVE-2026-0002" })]));
  const state = () => rows(h, "select finding_id, severity, verdict, verdict_at, seq, changed_at from mod_security.findings order by finding_id");
  // The evidence version an agent reads is the finding row's own seq, not the view's warehouse cursor.
  const seqs = async () => Object.fromEntries((await mirrored(h)).items.filter((i) => i.table === "finding").map((i) => [String(i.row.finding_id), String(i.row.finding_seq)]));
  const verdict = (a: Record<string, unknown>) => tool(h as HostWorld, "finding_verdict", { verdict: "confirmed", reason: "reachable: the board terminates TLS with it", ...a }, "security-watch");

  // One seq names one reading; the verdict records, and the row's seq moves.
  const first = await seqs();
  expect(first.f1).toBe(String((await state())[0]?.seq));
  expect(await verdict({ finding_id: "f1", seq: first.f1, zerowire_seq: 0 })).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  const recorded = await state();
  const second = await seqs();
  expect(second.f1).not.toBe(first.f1);
  // The identical submission, at the seq it now has, writes nothing.
  expect(await verdict({ finding_id: "f1", seq: second.f1, zerowire_seq: 0 })).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await state()).toEqual(recorded);

  // A group names each row's seq.
  expect(await verdict({ finding_ids: ["f1", "f2"], seq: { f1: second.f1, f2: second.f2 }, zerowire_seq: { f1: 0, f2: 0 } })).toEqual({ ok: { finding_ids: ["f1", "f2"], count: 2, verdict: "confirmed" } });

  // A scan changes f2's severity: its verdict lapses and its seq moves.
  await scanned(h, result([finding(), finding({ finding_id: "f2", package: "zlib", vuln_id: "CVE-2026-0002", severity: "critical" })]));
  const beforeStale = await state();
  const current = await seqs();
  expect(current.f2).not.toBe(second.f2);
  expect(await verdict({ finding_ids: ["f1", "f2"], seq: { f1: second.f1, f2: second.f2 }, zerowire_seq: { f1: 0, f2: 0 } })).toEqual({ error: expect.stringContaining("re-read") });
  expect(await state()).toEqual(beforeStale);
  // The current seq records the group normally.
  expect(await verdict({ finding_ids: ["f1", "f2"], seq: current, zerowire_seq: { f1: 0, f2: 0 } })).toEqual({ ok: { finding_ids: ["f1", "f2"], count: 2, verdict: "confirmed" } });
  expect(await rows(h, "select finding_id, verdict, at_severity from mod_security.findings order by finding_id")).toEqual([
    { finding_id: "f1", verdict: "confirmed", at_severity: "high" },
    { finding_id: "f2", verdict: "confirmed", at_severity: "critical" },
  ]);

  // A KEV listing the verdict did not see is new evidence: the same verdict writes once when it is reviewed.
  await scanned(h, result([finding(), finding({ finding_id: "f2", package: "zlib", vuln_id: "CVE-2026-0002", severity: "critical", kev: true, kev_added: "2026-12-09" })]));
  const withKev = await seqs();
  expect(withKev.f2).not.toBe(current.f2);
  expect(await verdict({ finding_id: "f2", seq: withKev.f2, zerowire_seq: 0 })).toEqual({ ok: { finding_ids: ["f2"], count: 1, verdict: "confirmed" } });
  expect(await rows(h, "select verdict, at_kev, to_char(at_kev_added, 'YYYY-MM-DD') as at_kev_added from mod_security.findings where finding_id = 'f2'")).toEqual([{ verdict: "confirmed", at_kev: true, at_kev_added: "2026-12-09" }]);
  // The identical resubmission at the listing it judged moves nothing.
  const reviewed = await state();
  const reviewedSeq = await seqs();
  expect(await verdict({ finding_id: "f2", seq: reviewedSeq.f2, zerowire_seq: 0 })).toEqual({ ok: { finding_ids: ["f2"], count: 1, verdict: "confirmed" } });
  expect(await state()).toEqual(reviewed);
});

test("finding_verdict refuses a matching briefing ingested after the evidence was read, writing nothing", async () => {
  h = await fresh();
  await scanned(h, result([finding()]));
  const findingSeq = async () => {
    const item = (await mirrored(h)).items.find((i) => i.table === "finding" && i.row.finding_id === "f1");
    return String(item?.row.finding_seq);
  };
  const wireSeq = async () => String((await rows(h, "select coalesce(max(seq), 0) as seq from mod_security.zerowire"))[0]?.seq ?? 0);
  const verdict = (a: Record<string, unknown>) => tool(h as HostWorld, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason: "reachable: the board terminates TLS with it", ...a }, "security-watch");
  const read = { seq: await findingSeq(), zerowire_seq: await wireSeq() };
  // A matching briefing is ingested between the read and the verdict; the finding's own evidence version does not move.
  expect(await scanned(h, result([finding()], { zerowire: [{ guid: "zw-race", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed." }] }))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  expect(await findingSeq()).toBe(read.seq);
  expect(await wireSeq()).not.toBe(read.zerowire_seq);
  expect(await verdict(read)).toEqual({ error: expect.stringContaining("Zero Wire briefing") });
  expect(await rows(h, "select verdict, verdict_at from mod_security.findings where finding_id = 'f1'")).toEqual([{ verdict: null, verdict_at: null }]);
  // Re-reading the briefing's version binds the verdict to it.
  expect(await verdict({ seq: read.seq, zerowire_seq: await wireSeq() })).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await rows(h, "select verdict from mod_security.findings where finding_id = 'f1'")).toEqual([{ verdict: "confirmed" }]);
});

test("a group names each finding's own briefing read, so a lower briefing another finding's read passed is still refused", async () => {
  h = await fresh();
  const one = finding({ finding_id: "a1", package: "openssl", vuln_id: "CVE-2026-0001" });
  const two = finding({ finding_id: "b1", package: "zlib", vuln_id: "CVE-2026-0002" });
  const brief = (guid: string, cve: string) => ({ guid, title: `${cve} briefing`, cves: [cve], exploitation: "Exploitation observed." });
  const seq = async (id: string) => String((await rows(h, `select seq from mod_security.findings where finding_id = '${id}'`))[0]?.seq);
  const wire = async (guid: string) => String((await rows(h, `select seq from mod_security.zerowire where guid = '${guid}'`))[0]?.seq);
  // The caller reads a1's briefings, an a1 briefing lands, then it reads b1's and takes that higher version as one maximum.
  await scanned(h, result([one, two], { zerowire: [brief("zw-a", "CVE-2026-0001")] }));
  const readA = await wire("zw-a");
  await scanned(h, result([one, two], { zerowire: [brief("zw-a2", "CVE-2026-0001")] }));
  const unseen = await wire("zw-a2");
  await scanned(h, result([one, two], { zerowire: [brief("zw-b", "CVE-2026-0002")] }));
  const readB = await wire("zw-b");
  expect(Number(unseen) > Number(readA)).toBe(true);
  expect(Number(readB) > Number(unseen)).toBe(true);
  const verdict = (a: Record<string, unknown>) => tool(h as HostWorld, "finding_verdict", { finding_ids: ["a1", "b1"], verdict: "confirmed", reason: "reachable", ...a }, "security-watch");
  const seqs = { a1: await seq("a1"), b1: await seq("b1") };
  expect(await verdict({ seq: seqs, zerowire_seq: { a1: readA, b1: readB } })).toEqual({ error: expect.stringContaining("zw-a2 for a1") });
  expect(await rows(h, "select finding_id, verdict from mod_security.findings order by finding_id")).toEqual([{ finding_id: "a1", verdict: null }, { finding_id: "b1", verdict: null }]);
  // Reading the briefing that landed in between binds the verdict to it.
  expect(await verdict({ seq: seqs, zerowire_seq: { a1: unseen, b1: readB } })).toEqual({ ok: { finding_ids: ["a1", "b1"], count: 2, verdict: "confirmed" } });
});

test("an identical finding_verdict rewrites nothing, while a changed finding records it again", async () => {
  h = await fresh();
  expect(await scanned(h, result([finding()]))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  const read = async () => ({
    seq: String((await rows(h, "select seq from mod_security.findings where finding_id = 'f1'"))[0]?.seq),
    zerowire_seq: String((await rows(h, "select coalesce(max(seq), 0) as seq from mod_security.zerowire"))[0]?.seq ?? 0),
  });
  const verdict = async (reason = "reachable: the board terminates TLS with it") => tool(h, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason, ...(await read()) }, "security-watch");
  const snapshot = async () => (await rows(h, "select verdict_reason, verdict_at, seq, changed_at from mod_security.findings where finding_id = 'f1'"))[0];
  const first = await verdict();
  expect(first).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  const before = await snapshot();
  // The same call over the same finding moves no verdict_at, seq or changed_at, so the feed does not re-deliver it.
  expect(await verdict()).toEqual(first);
  expect(await snapshot()).toEqual(before);
  // A new reason is evidence the row keeps, so it is a real change and moves the row.
  expect(await verdict("reachable: the board terminates TLS with it and ships the vulnerable build")).toEqual(first);
  const reasonChanged = await snapshot();
  expect(reasonChanged?.verdict_reason).toBe("reachable: the board terminates TLS with it and ships the vulnerable build");
  expect(BigInt(String(reasonChanged?.seq)) > BigInt(String(before?.seq))).toBe(true);
  // A worse severity lapses the verdict; recording the same verdict again judges the new evidence, so it moves the row.
  expect(await scanned(h, result([finding({ severity: "critical" })]))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  expect(await rows(h, "select verdict, verdict_at from mod_security.findings")).toEqual([{ verdict: null, verdict_at: null }]);
  expect(await verdict()).toEqual(first);
  const after = await snapshot();
  expect(after?.verdict_at).not.toBeNull();
  expect(BigInt(String(after?.seq)) > BigInt(String(reasonChanged?.seq))).toBe(true);
  expect(await rows(h, "select verdict, at_severity from mod_security.findings")).toEqual([{ verdict: "confirmed", at_severity: "critical" }]);
  // A KEV listing that lands after the verdict is new evidence: the sweep would return the row, so the re-verdict refreshes it once.
  expect(await scanned(h, result([finding({ severity: "critical", kev: true, kev_added: "2026-12-01" })]))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  const kevBefore = await snapshot();
  expect(await verdict()).toEqual(first);
  const kevAfter = await snapshot();
  expect(kevAfter?.verdict_at).not.toBeNull();
  expect(BigInt(String(kevAfter?.seq)) > BigInt(String(kevBefore?.seq))).toBe(true);
  expect(await verdict()).toEqual(first);
  expect(await snapshot()).toEqual(kevAfter);
  // A matching briefing ingested after the verdict is new evidence to review: it refreshes the row once, then stops.
  const briefing = (guid: string, exploitation: string) => ({ guid, title: "CVE-2026-0001 briefing", cves: ["CVE-2026-0001"], exploitation, published: new Date().toISOString() });
  expect(await scanned(h, result([finding({ severity: "critical", kev: true, kev_added: "2026-12-01" })], { zerowire: [briefing("zw-briefing", "No exploitation has been observed.")] }))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  const briefingBefore = await snapshot();
  expect(await verdict()).toEqual(first);
  const briefingAfter = await snapshot();
  expect(BigInt(String(briefingAfter?.seq)) > BigInt(String(briefingBefore?.seq))).toBe(true);
  expect(await verdict()).toEqual(first);
  expect(await snapshot()).toEqual(briefingAfter);
});

test("a briefing published before the verdict but ingested after it is new evidence, and a scan that commits under the verdict keeps its later change_at", async () => {
  h = await fresh();
  expect(await scanned(h, result([finding()]))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  const read = async () => ({
    seq: String((await rows(h, "select seq from mod_security.findings where finding_id = 'f1'"))[0]?.seq),
    zerowire_seq: String((await rows(h, "select coalesce(max(seq), 0) as seq from mod_security.zerowire"))[0]?.seq ?? 0),
  });
  const verdict = async (reason = "reachable: the board terminates TLS with it") => tool(h, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason, ...(await read()) }, "security-watch");
  const snapshot = async () => (await rows(h, "select verdict_at, changed_at, seq from mod_security.findings where finding_id = 'f1'"))[0];
  expect(await verdict()).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  const before = await snapshot();
  // A briefing whose published date is before the verdict, ingested after it: the refresh compares ingest time, so it re-judges.
  const published = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  expect(await scanned(h, result([finding()], { zerowire: [{ guid: "zw-late", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed.", published }] }))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  expect(await verdict()).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  const afterBriefing = await snapshot();
  expect(BigInt(String(afterBriefing?.seq)) > BigInt(String(before?.seq))).toBe(true);
  // Once judged again, the same call is a no-op.
  expect(await verdict()).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await snapshot()).toEqual(afterBriefing);

  // A scan that commits while a verdict transaction is open leaves a changed_at later than the verdict's own now(): the
  // verdict keeps the later change_at (greatest), so the row stays in the sweep instead of the change being judged unseen.
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    await c.query("begin");
    // now() is the transaction's start; sleep so the scan's statement_timestamp() lands later.
    await c.query("select now()");
    await c.query("select pg_sleep(0.05)");
    await c.query("update findings set severity='critical', seq=nextval('seq'), changed_at=statement_timestamp() where finding_id='f1'");
    await writeVerdict((sql, params = []) => c.query(sql, params as unknown[]).then((r) => ({ rows: r.rows, rowCount: r.rowCount ?? 0 })), ["f1"], { verdict: "confirmed", reason: "reachable: the board terminates TLS with it", by: "security-watch" });
    await c.query("commit");
  } finally {
    c.release();
  }
  const raced = await snapshot();
  expect(raced?.verdict_at).not.toBeNull();
  // The scan's later change_at survives: the verdict did not date it back, so the sweep still returns the row to judge.
  const ms = (v: unknown) => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());
  expect(ms(raced?.changed_at) > ms(raced?.verdict_at)).toBe(true);
  expect(await rows(h, "select severity, verdict from mod_security.findings where finding_id = 'f1' and changed_at > verdict_at")).toEqual([{ severity: "critical", verdict: "confirmed" }]);
  // A resubmission now that the agent has read critical judges it: the row leaves the sweep.
  expect(await verdict()).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await rows(h, "select finding_id from mod_security.findings where finding_id = 'f1' and changed_at > verdict_at")).toEqual([]);
});

test("a pass that scanned no target is recorded failed and keeps the findings it could not verify", async () => {
  h = await fresh();
  await scanned(h, result([finding()]));
  const failing = { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", error: "grype timed out" }], zerowire: [] };
  expect(await scanned(h, failing)).toEqual({ ok: { written: 0, failure: expect.stringContaining("no target scanned"), notes: 1 } });
  expect(await rows(h, "select present from mod_security.findings")).toEqual([{ present: true }]);
  expect(await rows(h, "select failure is not null as failed, cardinality(notes) as n from mod_security.passes order by id desc limit 1")).toEqual([{ failed: true, n: 1 }]);
  const status = (await tool(h, "scan_status", {})) as { ok: { last_pass: { failure: string }; open: Record<string, number> } };
  expect(status.ok.last_pass.failure).toContain("no target scanned");
  expect(status.ok.open).toEqual({ high: 1 });
});

test("an image absent from a complete batch retires, against its replacement when one was scanned", async () => {
  h = await fresh();
  const old = "image:aidenhq/github-mcp:local";
  const live = "image:aidenhq/github-github:local";
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: old, findings: [finding({ target: old, finding_id: "o1" }), finding({ target: old, package: "zlib", finding_id: "o2", vuln_id: "CVE-2026-0002" })] }], zerowire: [] });
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: live, findings: [finding({ target: live, finding_id: "n1" })] }], zerowire: [] });
  const got = await rows(h, "select finding_id, present, out_of_scope_reason from mod_security.findings where target = 'image:aidenhq/github-mcp:local' order by finding_id");
  expect(got.map((r) => r.present)).toEqual([false, false]);
  expect(String(got[0]?.out_of_scope_reason)).toContain("covered by replacement image:aidenhq/github-github:local");
  expect(String(got[1]?.out_of_scope_reason)).toContain("gone: replacement image:aidenhq/github-github:local");
  // A short batch (not every image listed) proves nothing: the finding stays present and unverified.
  await scanned(h, { finishedAt: FRESH, imagesComplete: false, targets: [{ target: live, findings: [] }], zerowire: [] });
  expect((await rows(h, "select present from mod_security.findings where finding_id = 'n1'"))[0]).toEqual({ present: false });
});

test("an app absent from a fresh pass retires as no longer enabled, and a later pass revives it", async () => {
  h = await fresh();
  const app = { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "app:warehouse", findings: [finding({ target: "app:warehouse", target_kind: "app", finding_id: "a1" })] }], zerowire: [] };
  await scanned(h, app);
  // A fresh pass that no longer lays the target proves the app is gone: its finding retires with no unverified note.
  expect(await scanned(h, result([]))).toEqual({ ok: { written: 1, failure: null, notes: 0 } });
  const got = await rows(h, "select present, out_of_scope_reason from mod_security.findings where target = 'app:warehouse'");
  expect(got).toEqual([{ present: false, out_of_scope_reason: expect.stringContaining("app is no longer enabled") }]);
  // The app scanned again: a fresh clean pass revives the row and clears the reason.
  await scanned(h, app);
  expect(await rows(h, "select present, out_of_scope_reason from mod_security.findings where target = 'app:warehouse'")).toEqual([{ present: true, out_of_scope_reason: null }]);
});

test("red teamer reports and never patches", async () => {
  h = await fresh();
  const m = h.host.registry.modules.get("security")?.manifest;
  const grants = m?.agents?.["red-teamer"]?.connections ?? {};
  // Reads of the apps and the one report tool: no write tool of any connection, so no code, PR or config change.
  const writes = new Set(Object.values(m?.connections ?? {}).flatMap((c) => [...c.tools.write, ...c.tools.destructive]));
  const granted = Object.entries(grants).flatMap(([conn, g]) => (Array.isArray(g) ? g.map((t) => `${conn}.${t}`) : [`${conn}.*`]));
  expect(granted).not.toContain("security.security_record_scan");
  expect(granted.filter((g) => writes.has(g.split(".")[1] ?? ""))).toEqual(["security.security_report"]);
  expect(granted.some((g) => g.endsWith(".*"))).toBe(false);
  expect(JSON.stringify(m?.calls)).not.toContain("red-teamer");
  const ok = await tool(h, "security_report", { target: "app:notes", severity: "high", title: "stored XSS", proof: "POST /api/notes {body:'<script>'} then GET /", impact: "any member runs script as another" }, "red-teamer");
  expect(ok).toEqual({ ok: { report: 1 } });
  // A report carries a finding and its proof, nothing that changes code.
  expect(await tool(h, "security_report", { target: "app:notes", severity: "high", title: "x", proof: "x", impact: "x", patch: "diff --git a b" }, "red-teamer")).toEqual({ error: expect.stringContaining("takes only") });
  expect(await tool(h, "security_report", { target: "app:notes", severity: "urgent", title: "x", proof: "x", impact: "x" }, "red-teamer")).toEqual({ error: expect.stringContaining("severity is") });
  expect(await rows(h, "select target, severity from mod_security.reports")).toEqual([{ target: "app:notes", severity: "high" }]);
});

test("the security source declares valid tables and mirrors findings by sequence", async () => {
  h = await fresh();
  const decl = (await op(h, "source:security.decl", {})) as { decl: unknown };
  expect(validateDecl(decl.decl)).toMatchObject({ name: "security", cursor: "token", tables: [{ name: "finding", requiredBy: ["security"] }, { name: "zerowire_entry" }] });
  await scanned(h, result([finding()], { zerowire: [{ guid: "zw1", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed." }] }));
  const first = await mirrored(h);
  expect(first.items.map((i) => i.table).sort()).toEqual(["finding", "zerowire_entry"]);
  expect(first.items.find((i) => i.table === "finding")?.row).toMatchObject({ finding_id: "f1", severity: "high", present: true, verdict: null });
  // A briefing's evidence version is its own sequence, so a verdict can bind to the briefing it read.
  const wire = first.items.find((i) => i.table === "zerowire_entry")?.row;
  expect(String(wire?.zerowire_seq)).toBe(String((await rows(h, "select seq from mod_security.zerowire where guid = 'zw1'"))[0]?.seq));
  // From the cursor it returned, nothing new; a changed finding comes again.
  const none = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.next.token }, mode: "live" })) as { page: { items: unknown[] } };
  expect(none.page.items).toEqual([]);
  await scanned(h, result([finding({ severity: "critical" })]));
  const again = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.next.token }, mode: "live" })) as { page: { items: { row: Record<string, unknown> }[] } };
  expect(again.page.items.map((i) => i.row.severity)).toEqual(["critical"]);
  expect(await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: "999999" }, mode: "live" })).toEqual({ cursorInvalid: true });
  expect(await op(h, "source:security.start", { account: "default", scope: "findings", since: "now" })).toEqual({ kind: "token", token: "0" });
});

test("the findings view keeps its tsv column, now always null, so an app's view over it survives the release", () => {
  expect(DECL.views.find((v) => v.name === "findings")?.select).toContain("seq, null::tsvector as tsv,");
  expect(DECL.tables.find((t) => t.name === "finding")?.search).toBeUndefined();
});

test("a resolved finding over 90 days old is purged; an out-of-scope one keeps its row as evidence, payload dropped, for its grouped fix task", async () => {
  h = await fresh();
  const BOARD = "image:aidenhq/board:local";
  const GATE = "image:aidenhq/gate:local";
  const old = (n: string, target = BOARD) => finding({ target, package: n, vuln_id: `CVE-2026-${n}`, finding_id: n, title: `CVE title ${n}`, description: `long description for ${n}`, locations: ["/usr/lib/a", "/usr/lib/b"], aliases: [`GHSA-${n}`], url: `https://nvd.test/CVE-2026-${n}` });
  const scan = (targets: unknown[]) => ({ finishedAt: FRESH, imagesComplete: true, targets, zerowire: [] });
  await scanned(h, scan([{ target: BOARD, findings: [old("a"), old("b"), old("c"), old("d")] }, { target: GATE, findings: [old("e", GATE)] }]));
  const first = await mirrored(h);
  // Each finding later leaves the live set: "a" and "b" resolve; "c" and "d" go out of scope with their target; "e" stays present.
  await scanned(h, scan([{ target: BOARD, findings: [] }, { target: GATE, findings: [old("e", GATE)] }]));
  await rows(h, "update mod_security.findings set resolved_at = now() - interval '91 days' where finding_id = 'a'");
  await rows(h, "update mod_security.findings set resolved_at = now() - interval '91 days', out_of_scope_reason = 'retired' where finding_id = 'c'");
  await rows(h, "update mod_security.findings set out_of_scope_reason = 'retired' where finding_id = 'd'");
  // The pass does not scan the board target, so it neither revives the out-of-scope row nor resets its age before the purge.
  await scanned(h, scan([{ target: GATE, findings: [old("e", GATE)] }]));
  // "a" aged out and is gone; out-of-scope "c" stays as evidence; recent "b" and "d", and present "e", stay.
  expect((await rows(h, "select finding_id from mod_security.findings order by finding_id")).map((r) => r.finding_id)).toEqual(["b", "c", "d", "e"]);
  expect((await rows(h, "select package from mod_security.purged order by package")).map((r) => r.package)).toEqual(["a"]);
  // "c" keeps what its fix task needs and drops the payload, so the row still reaches the mirror as evidence.
  expect(await rows(h, "select present, out_of_scope_reason, evidence_only, title, description, locations, aliases, url from mod_security.findings where finding_id = 'c'")).toEqual([
    { present: false, out_of_scope_reason: "retired", evidence_only: true, title: "CVE title c", description: null, locations: [], aliases: [], url: null },
  ]);
  const page = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.next.token }, mode: "live" })) as { page: { items: { table?: string; row?: Record<string, unknown>; replace?: unknown }[]; next: { token: string } } };
  expect(page.page.items.filter((i) => i.replace)).toEqual([
    expect.objectContaining({ replace: { table: "finding", where: { target: BOARD, package: "a", version: "3.0.1", vuln_id: "CVE-2026-a" }, keys: [] } }),
  ]);
  expect(page.page.items.find((i) => i.table === "finding" && i.row?.finding_id === "c")?.row).toMatchObject({ present: false, out_of_scope_reason: "retired", title: "CVE title c", description: null, locations: [], url: null });
  // A later pass neither purges nor re-compacts the evidence row.
  const evidence = (await rows(h, "select seq::text as seq from mod_security.findings where finding_id = 'c'"))[0];
  await scanned(h, scan([{ target: GATE, findings: [old("e", GATE)] }]));
  expect(await rows(h, "select seq::text as seq from mod_security.findings where finding_id = 'c'")).toEqual([evidence]);
  // The cursor that passed the deletion clears it, and stays valid though the newest row is gone.
  const done = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: page.page.next.token }, mode: "live" })) as { page: { items: unknown[] } };
  expect(done.page.items).toEqual([]);
  expect(await rows(h, "select 1 from mod_security.purged")).toEqual([]);
});

test("a store upgraded before finding_seq existed republishes its findings as history, once", async () => {
  h = await fresh();
  await scanned(h, result([finding(), finding({ finding_id: "f2", package: "zlib", vuln_id: "CVE-2026-0002" })]));
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    // The source's cursor is where the mirror stands; a finding recorded after it was never delivered.
    const cursor = String(Math.max(...(await c.query("select seq from findings")).rows.map((r) => Number(r.seq))));
    await scanned(h, result([finding(), finding({ finding_id: "f2", package: "zlib", vuln_id: "CVE-2026-0002" }), finding({ finding_id: "f3", package: "tzdata", vuln_id: "CVE-2026-0003" })]));
    const before = (await c.query("select finding_id, seq::text as seq from findings order by finding_id")).rows;
    await c.query(readFileSync(new URL("../migrations/0009_republish_finding_seq.sql", import.meta.url), "utf8"));
    const moved = (await c.query("select finding_id, seq::text as seq from findings order by finding_id")).rows;
    expect(moved.map((r) => [r.finding_id, Number(r.seq) > Number(before.find((b) => b.finding_id === r.finding_id)?.seq)])).toEqual([["f1", true], ["f2", true], ["f3", true]]);
    const page = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: cursor }, mode: "live" })) as { page: { items: { at: string; table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
    const findings = page.page.items.filter((i) => i.table === "finding");
    const byId = new Map(findings.map((i) => [String(i.row.finding_id), i]));
    expect([...byId.keys()].sort()).toEqual(["f1", "f2", "f3"]);
    // The rows the mirror held go out as history; the one it never received keeps its own time and is news.
    expect(byId.get("f1")?.at).toBe("1970-01-01T00:00:00.000Z");
    expect(byId.get("f2")?.at).toBe("1970-01-01T00:00:00.000Z");
    expect(byId.get("f3")?.at).not.toBe("1970-01-01T00:00:00.000Z");
    // Each row carries the new sequence the source gave it, so a verdict can bind to it.
    expect([...byId.values()].every((i) => String(i.row.finding_seq) === moved.find((r) => r.finding_id === i.row.finding_id)?.seq)).toBe(true);
    // Writing a republished row is history: it fills finding_seq without announcing the finding as new.
    const liveSince = new Date("2000-01-01T00:00:00Z");
    expect(classify({ at: String(byId.get("f2")?.at) }, "changed", liveSince, { silent: false })).toEqual({ baseline: true, announce: false, recovered: false });
    expect(classify({ at: String(byId.get("f3")?.at) }, "new", liveSince, { silent: false })).toEqual({ baseline: false, announce: true, recovered: false });
    // The mark clears only once the cursor proves the last page committed, so a retried page is still history.
    expect((await c.query("select count(*)::int as n from republish")).rows).toEqual([{ n: 1 }]);
    await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: page.page.next.token }, mode: "live" });
    expect((await c.query("select count(*)::int as n from republish")).rows).toEqual([{ n: 0 }]);
    expect((await c.query("select count(*)::int as n from findings where republish_seq is not null")).rows).toEqual([{ n: 0 }]);
  } finally {
    c.release();
  }
});

test("a store upgraded before zerowire_seq existed republishes its briefings as history, once", async () => {
  h = await fresh();
  await scanned(h, result([finding()], { zerowire: [{ guid: "zw1", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed." }] }));
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    // The source's cursor is where the mirror stands; a briefing recorded after it was never delivered.
    const cursor = String(Math.max(...(await c.query("select seq from zerowire")).rows.map((r) => Number(r.seq))));
    await scanned(h, result([finding()], { zerowire: [
      { guid: "zw1", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed." },
      { guid: "zw2", title: "CVE-2026-0002 exploited", cves: ["CVE-2026-0002"], exploitation: "Exploitation observed." },
    ] }));
    const before = (await c.query("select guid, seq::text as seq from zerowire order by guid")).rows;
    await c.query(readFileSync(new URL("../migrations/0010_republish_zerowire_seq.sql", import.meta.url), "utf8"));
    const moved = (await c.query("select guid, seq::text as seq from zerowire order by guid")).rows;
    expect(moved.map((r) => [r.guid, Number(r.seq) > Number(before.find((b) => b.guid === r.guid)?.seq)])).toEqual([["zw1", true], ["zw2", true]]);
    const page = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: cursor }, mode: "live" })) as { page: { items: { at: string; table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
    const briefings = page.page.items.filter((i) => i.table === "zerowire_entry");
    const byId = new Map(briefings.map((i) => [String(i.row.guid), i]));
    expect([...byId.keys()].sort()).toEqual(["zw1", "zw2"]);
    // The briefing the mirror held goes out as history; the one it never received keeps its own time and is news.
    expect(byId.get("zw1")?.at).toBe("1970-01-01T00:00:00.000Z");
    expect(byId.get("zw2")?.at).not.toBe("1970-01-01T00:00:00.000Z");
    // Each row carries the new sequence the source gave it, so a verdict can bind to the briefing.
    expect([...byId.values()].every((i) => String(i.row.zerowire_seq) === moved.find((r) => r.guid === i.row.guid)?.seq)).toBe(true);
    // The mark clears only once the cursor proves the last page committed.
    expect((await c.query("select count(*)::int as n from republish")).rows).toEqual([{ n: 1 }]);
    await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: page.page.next.token }, mode: "live" });
    expect((await c.query("select count(*)::int as n from republish")).rows).toEqual([{ n: 0 }]);
    expect((await c.query("select count(*)::int as n from zerowire where republish_seq is not null")).rows).toEqual([{ n: 0 }]);
  } finally {
    c.release();
  }
});

test("a republish past its first page sends an unmirrored row as news", async () => {
  h = await fresh();
  const many = Array.from({ length: 600 }, (_, i) => finding({ finding_id: `r${String(i).padStart(3, "0")}`, package: `pkg${String(i).padStart(3, "0")}`, vuln_id: `CVE-2026-${1000 + i}` }));
  expect(await scanned(h, result(many))).toEqual({ ok: { written: 600, failure: null, notes: 0 } });
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    // The mirror's cursor stands one row short: the finding recorded last was never delivered.
    const cursor = String((await c.query("select max(seq)::int - 1 as n from findings")).rows[0]?.n);
    await c.query(readFileSync(new URL("../migrations/0009_republish_finding_seq.sql", import.meta.url), "utf8"));
    const unmirrored = (await c.query("select finding_id from findings order by republish_seq desc limit 1")).rows[0]?.finding_id as string;
    const first = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: cursor }, mode: "live" })) as { page: { items: { at: string; table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
    expect(first.page.done).toBe(false);
    const second = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.page.next.token }, mode: "live" })) as typeof first;
    const items = [...first.page.items, ...second.page.items].filter((i) => i.table === "finding");
    const byId = new Map(items.map((i) => [String(i.row.finding_id), i]));
    // The row the mirror never held keeps its own time and is news, on the page after the first; the rows it held are history.
    expect(byId.get(unmirrored)?.at).not.toBe("1970-01-01T00:00:00.000Z");
    expect(items.filter((i) => i.at === "1970-01-01T00:00:00.000Z").length).toBe(599);
  } finally {
    c.release();
  }
});

test("a malformed result is refused whole", async () => {
  h = await fresh();
  expect(await scanned(h, { targets: [{ target: "t", findings: [{ package: "p" }] }] })).toEqual({ error: expect.stringContaining("lacks its package") });
  expect(await scanned(h, { targets: [{ target: "t" }, { target: "t" }] })).toEqual({ error: expect.stringContaining("listed twice") });
  expect(await rows(h, "select count(*)::int as n from mod_security.passes")).toEqual([{ n: 0 }]);
});

test("the App Auditor step collects finished audits, names one repo to start, and audits only the fleet org's repos", async () => {
  h = await fresh();
  const pool = h.db.owner.pool;
  await pool.query("set search_path to mod_security");
  // Rows cross the worker RPC as JSON: a timestamp is an ISO string there.
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => ({ rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]))), rowCount: r.rowCount ?? 0 }));
  const { auditStep, auditorRows } = await import("../src/auditor.ts");
  const calls: string[] = [];
  let status = "running";
  let readable = true;
  const call = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    calls.push(`${tool}:${String(args.job_id)}`);
    // The host answers { kind: "ok", result }, with the vendor's payload as structured content or JSON text.
    if (tool === "get_job_status") return { kind: "ok", result: JSON.stringify({ status }) };
    if (!readable) return { kind: "ok", result: "try later" };
    return { kind: "ok", result: { findings: [{ id: "A1", severity: "P1", title: "Open redirect", component: "login", description: "d", impact: "i", remediation: "r", location: "src/login.ts:4" }, { severity: "P0" }] } };
  };
  const apps = [{ name: "notes", repo: "fleet/notes" }, { name: "notes-copy", repo: "fleet/notes" }, { name: "crm", repo: "fleet/crm" }, { name: "theirs", repo: "other/app" }];
  const t0 = new Date("2026-12-06T10:00:00Z");
  const step = () => auditStep(q, call, { apps, org: "fleet", now: t0 });
  // Never audited: one repo is due (the cap), the first; another org's repo is never named, and the module starts nothing itself.
  expect(await step()).toMatchObject({ due: ["fleet/notes"], collected: [] });
  expect(calls).toEqual([]);
  // The agent started it and recorded the job. While it runs, the next repo is due.
  await q("insert into auditor (repo, job) values ('fleet/notes', 'job-1')");
  expect(await step()).toMatchObject({ due: ["fleet/crm"], collected: [] });
  await q("insert into auditor (repo, job) values ('fleet/crm', 'job-2')");
  // Completed, but the findings cannot be read: the job stays pending and nothing is lost.
  status = "completed";
  readable = false;
  const held = await step();
  expect(held.collected).toEqual([]);
  expect(held.notes.length).toBe(2);
  expect(await rows(h, "select repo, job from mod_security.auditor order by repo")).toEqual([{ repo: "fleet/crm", job: "job-2" }, { repo: "fleet/notes", job: "job-1" }]);
  // Readable: both are collected as app-auditor rows, and neither is due again within the week.
  readable = true;
  expect(await step()).toMatchObject({ collected: ["fleet/notes", "fleet/crm"], written: 2, due: [] });
  expect(await rows(h, "select target, tool, severity, vuln_id, version from mod_security.findings order by target")).toEqual([
    { target: "app:crm", tool: "app-auditor", severity: "high", vuln_id: "app-auditor:A1", version: "" },
    { target: "app:notes", tool: "app-auditor", severity: "high", vuln_id: "app-auditor:A1", version: "" },
  ]);
  expect(auditorRows("x", [{ id: "Z", severity: "P9" }])[0]?.severity).toBe("unknown");
  // The agent's own record of a started job.
  expect(await tool(h, "security_audit_started", { repo: "fleet/new", job_id: "j9" }, "security-watch")).toEqual({ ok: { repo: "fleet/new" } });
  expect(await tool(h, "security_audit_started", { repo: "not a repo", job_id: "j9" }, "security-watch")).toEqual({ error: expect.stringContaining("owner/name") });
});

test("security_app_audit reads its settings through the host: off while the address is empty, then audits the fleet org's repos", async () => {
  h = await fresh();
  const save = async (key: string, value: unknown) => {
    const subject = { kind: "setting" as const, key };
    const rev = (await h!.core.settings.read(h!.ws, [subject]))[0]?.rev ?? 0;
    const r = await h!.core.settings.ownerSave(h!.ws, h!.ownerId, [{ subject, value, base: rev }], "board");
    if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
  };
  const apps = [{ name: "notes", repo: "fleet/notes" }, { name: "theirs", repo: "other/app" }];
  expect(await tool(h, "security_app_audit", { apps })).toEqual({ ok: expect.objectContaining({ due: [], notes: [expect.stringContaining("not set")] }) });
  await save("app_auditor_url", "https://auditor.example.com");
  await save("github_fleet_org", "fleet");
  expect(await tool(h, "security_app_audit", { apps })).toEqual({ ok: expect.objectContaining({ due: ["fleet/notes"] }) });
});

test("a stale inventory resolves only present rows, and never revives a row settled out of scope", async () => {
  h = await fresh();
  const STALE = new Date(Date.now() - 5 * 86_400_000).toISOString();
  await scanned(h, result([finding(), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]));
  // An out-of-scope settlement (the target was left out on purpose), then a stale clean scan of it that reports nothing.
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", outOfScope: "product: fixes arrive by upgrading" }], zerowire: [] });
  await scanned(h, { finishedAt: STALE, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", findings: [] }], zerowire: [] });
  const got = await rows(h, "select present, out_of_scope_reason is not null as scoped from mod_security.findings order by finding_id");
  expect(got).toEqual([{ present: false, scoped: true }, { present: false, scoped: true }]);
  // A fresh clean scan of the same target is proof, and resolves them.
  await scanned(h, result([]));
  expect((await rows(h, "select out_of_scope_reason is null as resolved from mod_security.findings")).every((r) => r.resolved === true)).toBe(true);
});

test("an image fix task names its build source; an image this release does not deploy files no task and carries a verdict saying so", async () => {
  h = await fresh();
  const live = "image:ghcr.io/aiden-hq/monitoring-node-exporter@sha256:" + "a".repeat(64);
  const retired = "image:aidenhq/paperclip:local";
  const scan = result([], { targets: [
    { target: live, findings: [finding({ target: live, finding_id: "w1", package: "libc6", vuln_id: "CVE-2026-1001" })] },
    { target: retired, findings: [finding({ target: retired, finding_id: "p1", package: "libc6", vuln_id: "CVE-2026-1002" })] },
  ] });
  expect(await scanned(h, scan)).toMatchObject({ ok: { failure: null } });
  // The rows stand in for ones carried from before the cutover: no core scan has verified the inventory yet.
  await rows(h, "delete from mod_security.passes");
  const batch = (await mirrored(h)).items.map((i) => announced(i.row));
  const effects = (await op(h, "subscriber:security.on_security", { events: batch })) as Record<string, unknown>[];
  expect(effects).toHaveLength(1);
  const body = String(effects[0]?.body);
  expect(body).toContain("core/modules/monitoring/node-exporter/Dockerfile");
  expect(body).toContain("a Dockerfile edit alone changes nothing the host runs");
  expect(effects[0]?.markers).toEqual([expect.any(String), "finding:w1", "security:source::libc6@3.0.1"]);
  expect(await rows(h, "select finding_id, verdict, verdict_reason from mod_security.findings where finding_id in ('p1','w1') order by finding_id")).toEqual([
    { finding_id: "p1", verdict: "not-affected", verdict_reason: expect.stringContaining("Paperclip is retired") },
    { finding_id: "w1", verdict: null, verdict_reason: null },
  ]);
});

test("once a scan has listed an image as running, a Paperclip-named image is triaged like any other, never suppressed by its name", async () => {
  h = await fresh();
  const target = "image:aidenhq/paperclip:local";
  expect(await scanned(h, result([], { targets: [{ target, findings: [finding({ target, finding_id: "p2", vuln_id: "CVE-2026-1003" })] }] }))).toMatchObject({ ok: { failure: null } });
  const effects = (await op(h, "subscriber:security.on_security", { events: (await mirrored(h)).items.map((i) => announced(i.row)) })) as Record<string, unknown>[];
  expect(effects).toHaveLength(1);
  expect(String(effects[0]?.body)).toContain("docker ps");
  expect(await rows(h, "select verdict from mod_security.findings where finding_id = 'p2'")).toEqual([{ verdict: null }]);
});

test("a history walk resumes from its page, reads only its window and ends", async () => {
  h = await fresh();
  const many = Array.from({ length: 600 }, (_, i) => finding({ finding_id: `h${String(i).padStart(3, "0")}`, package: `pkg${String(i).padStart(3, "0")}`, vuln_id: `CVE-2026-${2000 + i}` }));
  expect(await scanned(h, result(many))).toEqual({ ok: { written: 600, failure: null, notes: 0 } });
  type Page = { page: { items: { table: string; row: Record<string, unknown> }[]; done: boolean; next: { page?: string } } };
  const walk = async (window: { since: string; until: string }) => {
    const found: string[] = [];
    let page: string | undefined;
    for (let n = 0; n < 10; n++) {
      const r = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { ...window, ...(page ? { page } : {}) }, mode: "history" })) as Page;
      found.push(...r.page.items.filter((i) => i.table === "finding").map((i) => String(i.row.finding_id)));
      if (r.page.done) return { found, pages: n + 1 };
      expect(r.page.next.page).toBeDefined();
      expect(r.page.next.page).not.toBe(page);
      page = r.page.next.page;
    }
    throw new Error("the walk never ended");
  };
  const now = Date.now();
  const inside = await walk({ since: new Date(now - 3_600_000).toISOString(), until: new Date(now + 3_600_000).toISOString() });
  expect(inside.pages).toBeGreaterThan(1);
  expect(new Set(inside.found).size).toBe(600);
  // A window that holds none of the rows reads them all and returns none.
  expect((await walk({ since: "2020-01-01T00:00:00.000Z", until: "2020-01-02T00:00:00.000Z" })).found).toEqual([]);
});
