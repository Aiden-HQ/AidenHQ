import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { validateDecl } from "../../../src/sources/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { securityWorld } from "./world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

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
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
const events = async (x: HostWorld) => (await rows(x, "select kind from events.log where kind = 'security.scan_done'")).length;

let pos = 900;
const announced = (row: Record<string, unknown>) => ({ position: String(pos++), source: "security", kind: "security.finding", actor: { kind: "connector", connection: "security" }, body: { resource: String(row.target), kind: "security.finding", data: row } });
const mirrored = async (x: HostWorld) => {
  const got = (await op(x, "source:security.fetch", { account: "default", scope: "findings", from: { token: "0" }, mode: "live" })) as { page: { items: { table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
  return got.page;
};

test("a scan files one fix task per new finding", async () => {
  h = await securityWorld();
  const scan = result([finding(), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2", severity: "critical" }), finding({ package: "tzdata", vuln_id: "CVE-2026-0003", finding_id: "f3", severity: "medium" })]);
  expect(await tool(h, "security_record_scan", { result: scan })).toEqual({ ok: { written: 3, failure: null, notes: 0 } });
  expect(await events(h)).toBe(1);
  const page = await mirrored(h);
  expect(page.done).toBe(true);
  expect(page.items.map((i) => i.row.finding_id).sort()).toEqual(["f1", "f2", "f3"]);
  const batch = page.items.map((i) => announced(i.row));
  const effects = (await op(h, "subscriber:security.on_finding", { events: batch })) as Record<string, unknown>[];
  // The medium finding waits for the weekly summary; each of the others gets one task, marked by its finding.
  expect(effects.map((e) => e.markers)).toEqual([["finding:f1"], ["finding:f2"]]);
  expect(effects[0]).toMatchObject({ kind: "create_task", agent: "security-watch", title: expect.stringContaining("CVE-2026-0001") });
  // A batch delivered again returns the same effects; a changed row or a repeat scan under new positions asks again, `once`,
  // and the kernel files nothing twice for the same marker.
  expect(effects.every((e) => e.once === true)).toBe(true);
  expect(await op(h, "subscriber:security.on_finding", { events: batch })).toEqual(effects);
  const again = (await op(h, "subscriber:security.on_finding", { events: page.items.map((i) => announced(i.row)) })) as Record<string, unknown>[];
  expect(again.map((e) => [e.markers, e.once])).toEqual([[["finding:f1"], true], [["finding:f2"], true]]);
  // A resolved finding and a reviewed false positive are no work.
  const gone = announced({ ...finding({ finding_id: "f9" }), present: false });
  const cleared = announced({ ...finding({ finding_id: "f8" }), present: true, verdict: "not-affected" });
  expect(await op(h, "subscriber:security.on_finding", { events: [gone, cleared] })).toEqual([]);
});

test("security replay twice changes nothing", async () => {
  h = await securityWorld();
  const scan = result([finding({ kev: true, kev_added: "2026-11-02" }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]);
  await tool(h, "security_record_scan", { result: scan });
  const before = await rows(h, "select finding_id, seq from mod_security.findings order by finding_id");
  expect(await tool(h, "security_record_scan", { result: scan })).toEqual({ ok: { written: 0, failure: null, notes: 0 } });
  expect(await rows(h, "select finding_id, seq from mod_security.findings order by finding_id")).toEqual(before);
  // Nothing was written, so nothing wakes Security Watch a second time.
  expect(await events(h)).toBe(1);
  // A new EPSS score and a later sighting move no row's place in the feed.
  await tool(h, "security_record_scan", { result: result([finding({ kev: true, kev_added: "2026-11-02", epss: 0.05, epss_percentile: 0.5 }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]) });
  expect(await rows(h, "select finding_id, seq, epss from mod_security.findings order by finding_id")).toEqual([{ finding_id: "f1", seq: before[0]?.seq, epss: 0.05 }, { finding_id: "f2", seq: before[1]?.seq, epss: null }]);
  // Crossing 0.1 is news for the mirror (the handbook's "high"): the row moves, with nothing else changed.
  await tool(h, "security_record_scan", { result: result([finding({ kev: true, kev_added: "2026-11-02", epss: 0.2, epss_percentile: 0.9 }), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]) });
  const [after] = await rows(h, "select seq > $$" + String(before[0]?.seq) + "$$::bigint as moved from mod_security.findings where finding_id = 'f1'");
  expect(after).toEqual({ moved: true });
});

test("a finding that clears is resolved, one that comes back is present again, and a verdict lapses when the finding changes", async () => {
  h = await securityWorld();
  await tool(h, "security_record_scan", { result: result([finding()]) });
  expect(await tool(h, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason: "reachable: the board terminates TLS with it" }, "security-watch")).toEqual({ ok: { finding_ids: ["f1"], count: 1, verdict: "confirmed" } });
  expect(await rows(h, "select verdict, verdict_by from mod_security.findings")).toEqual([{ verdict: "confirmed", verdict_by: AGENT }]);
  // The same finding, a worse severity: the verdict no longer holds.
  await tool(h, "security_record_scan", { result: result([finding({ severity: "critical" })]) });
  expect(await rows(h, "select severity, verdict from mod_security.findings")).toEqual([{ severity: "critical", verdict: null }]);
  // A clean scan of the target resolves it.
  await tool(h, "security_record_scan", { result: result([]) });
  expect(await rows(h, "select present, resolved_reason, out_of_scope_reason from mod_security.findings")).toEqual([{ present: false, resolved_reason: null, out_of_scope_reason: null }]);
  await tool(h, "security_record_scan", { result: result([finding()]) });
  expect(await rows(h, "select present, resolved_at from mod_security.findings")).toEqual([{ present: true, resolved_at: null }]);
  expect(await tool(h, "finding_verdict", { finding_id: "nope", verdict: "confirmed", reason: "x" }, "security-watch")).toEqual({ error: expect.stringContaining("no finding nope") });
  expect(await tool(h, "finding_verdict", { finding_id: "f1", verdict: "maybe", reason: "x" }, "security-watch")).toEqual({ error: expect.stringContaining("confirmed or not-affected") });
});

test("finding_verdict records one verdict over a verified group, each row keeping its own snapshot, and refuses a loose or empty scope without writing", async () => {
  h = await securityWorld();
  const two = (id: string, target: string, severity: string) => finding({ finding_id: id, target, severity, package: "ffmpeg", version: "7.1", vuln_id: "CVE-2026-0100" });
  const batch = { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:a:1", findings: [two("g1", "image:a:1", "critical")] }, { target: "image:b:2", findings: [two("g2", "image:b:2", "high")] }, { target: "host", findings: [two("g3", "host", "low")] }], zerowire: [] };
  await tool(h, "security_record_scan", { result: batch });
  const verdict = (a: Record<string, unknown>) => tool(h as HostWorld, "finding_verdict", { verdict: "not-affected", reason: "the build never links it", ...a }, "security-watch");
  expect(await verdict({ finding_ids: ["g1", "g2", "g1"] })).toEqual({ ok: { finding_ids: ["g1", "g2"], count: 2, verdict: "not-affected" } });
  expect(await rows(h, "select finding_id, verdict, at_severity, verdict_by from mod_security.findings order by finding_id")).toEqual([
    { finding_id: "g1", verdict: "not-affected", at_severity: "critical", verdict_by: AGENT },
    { finding_id: "g2", verdict: "not-affected", at_severity: "high", verdict_by: AGENT },
    { finding_id: "g3", verdict: null, at_severity: null, verdict_by: null },
  ]);
  // The exact package + version + vuln_id scope, narrowed by targets.
  expect(await verdict({ verdict: "confirmed", package: "ffmpeg", version: "7.1", vuln_id: "CVE-2026-0100", targets: ["host", "image:b:2"] })).toEqual({ ok: { finding_ids: ["g2", "g3"], count: 2, verdict: "confirmed" } });
  expect(await rows(h, "select finding_id, verdict, at_severity from mod_security.findings order by finding_id")).toEqual([
    { finding_id: "g1", verdict: "not-affected", at_severity: "critical" },
    { finding_id: "g2", verdict: "confirmed", at_severity: "high" },
    { finding_id: "g3", verdict: "confirmed", at_severity: "low" },
  ]);
  const refused = (a: Record<string, unknown>, why: string) => verdict(a).then((r) => expect(r).toEqual({ error: expect.stringContaining(why) }));
  await refused({ package: "ffmpeg", version: "7.1", vuln_id: "CVE-0" }, "no finding matches ffmpeg 7.1 CVE-0");
  await refused({ package: "ffmpeg", version: "7.1" }, "needs package, version and vuln_id together");
  await refused({ finding_ids: ["g1"], package: "ffmpeg" }, "not both");
  await refused({ targets: ["host"] }, "targets narrows");
  await refused({}, "give finding_id");
  // One unknown id refuses the whole set: the known row is not written either.
  await tool(h, "security_record_scan", { result: result([finding({ finding_id: "g9", package: "zlib" })]) });
  await refused({ finding_ids: ["g9", "nope"], verdict: "confirmed" }, "no finding nope");
  expect(await rows(h, "select verdict from mod_security.findings where finding_id = 'g9'")).toEqual([{ verdict: null }]);
  await refused({ finding_ids: Array.from({ length: 201 }, (_, i) => `x${i}`) }, "1 to 200");
});

test("an identical finding_verdict rewrites nothing, while a changed finding records it again", async () => {
  h = await securityWorld();
  await tool(h, "security_record_scan", { result: result([finding()]) });
  const verdict = () => tool(h as HostWorld, "finding_verdict", { finding_id: "f1", verdict: "confirmed", reason: "reachable: the board terminates TLS with it" }, "security-watch");
  const snapshot = async () => (await rows(h as HostWorld, "select verdict_at, seq, changed_at from mod_security.findings where finding_id = 'f1'"))[0];
  const first = await verdict();
  const before = await snapshot();
  // The same call again moves no verdict_at, seq or changed_at, so the feed does not re-deliver the finding.
  expect(await verdict()).toEqual(first);
  expect(await snapshot()).toEqual(before);
  // A worse severity lapses the verdict; recording it again is a real change and moves the row.
  await tool(h, "security_record_scan", { result: result([finding({ severity: "critical" })]) });
  expect(await rows(h, "select verdict, verdict_at from mod_security.findings")).toEqual([{ verdict: null, verdict_at: null }]);
  expect(await verdict()).toEqual(first);
  const after = await snapshot();
  expect(after?.verdict_at).not.toBeNull();
  expect(BigInt(String(after?.seq)) > BigInt(String(before?.seq))).toBe(true);
  expect(await rows(h, "select verdict, at_severity from mod_security.findings")).toEqual([{ verdict: "confirmed", at_severity: "critical" }]);
  // A newer KEV listing is a change too: Security Watch's exploited query returns `kev_added > verdict_at`, so re-verifying must refresh it.
  const today = String((await rows(h as HostWorld, "select current_date::text as day"))[0]?.day);
  await rows(h, "update mod_security.findings set verdict_at = now() - interval '2 days' where finding_id = 'f1'");
  await tool(h, "security_record_scan", { result: result([finding({ severity: "critical", kev: true, kev_added: today })]) });
  const kevBefore = await snapshot();
  expect(await rows(h, "select kev_added > verdict_at as unreviewed from mod_security.findings")).toEqual([{ unreviewed: true }]);
  expect(await verdict()).toEqual(first);
  expect(BigInt(String((await snapshot())?.seq)) > BigInt(String(kevBefore?.seq))).toBe(true);
  expect(await rows(h, "select kev_added > verdict_at as unreviewed from mod_security.findings")).toEqual([{ unreviewed: false }]);
  // A matching Zero Wire briefing newer than the verdict is a change too.
  await rows(h, "update mod_security.findings set verdict_at = now() - interval '2 days' where finding_id = 'f1'");
  const briefing = { guid: "zw1", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed.", published: new Date(Date.now() - 3_600_000).toISOString() };
  await tool(h, "security_record_scan", { result: result([finding({ severity: "critical" })], { zerowire: [briefing] }) });
  const unreviewed = "select exists (select 1 from mod_security.zerowire z where z.published > f.verdict_at and z.published >= now() - interval '30 days' and z.exploitation is not null and (f.vuln_id = any(z.cves) or f.aliases && z.cves)) as unreviewed from mod_security.findings f";
  const briefingBefore = await snapshot();
  expect(await rows(h, unreviewed)).toEqual([{ unreviewed: true }]);
  expect(await verdict()).toEqual(first);
  expect(BigInt(String((await snapshot())?.seq)) > BigInt(String(briefingBefore?.seq))).toBe(true);
  expect(await rows(h, unreviewed)).toEqual([{ unreviewed: false }]);
});

test("a pass that scanned no target is recorded failed and keeps the findings it could not verify", async () => {
  h = await securityWorld();
  await tool(h, "security_record_scan", { result: result([finding()]) });
  const failing = { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", error: "grype timed out" }], zerowire: [] };
  expect(await tool(h, "security_record_scan", { result: failing })).toEqual({ ok: { written: 0, failure: expect.stringContaining("no target scanned"), notes: 1 } });
  expect(await rows(h, "select present from mod_security.findings")).toEqual([{ present: true }]);
  expect(await rows(h, "select failure is not null as failed, cardinality(notes) as n from mod_security.passes order by id desc limit 1")).toEqual([{ failed: true, n: 1 }]);
  const status = (await tool(h, "scan_status", {})) as { ok: { last_pass: { failure: string }; open: Record<string, number> } };
  expect(status.ok.last_pass.failure).toContain("no target scanned");
  expect(status.ok.open).toEqual({ high: 1 });
});

test("an image absent from a complete batch retires, against its replacement when one was scanned", async () => {
  h = await securityWorld();
  const old = "image:aidenhq/github-mcp:local";
  const live = "image:aidenhq/github-github:local";
  await tool(h, "security_record_scan", { result: { finishedAt: FRESH, imagesComplete: true, targets: [{ target: old, findings: [finding({ target: old, finding_id: "o1" }), finding({ target: old, package: "zlib", finding_id: "o2", vuln_id: "CVE-2026-0002" })] }], zerowire: [] } });
  await tool(h, "security_record_scan", { result: { finishedAt: FRESH, imagesComplete: true, targets: [{ target: live, findings: [finding({ target: live, finding_id: "n1" })] }], zerowire: [] } });
  const got = await rows(h, "select finding_id, present, out_of_scope_reason from mod_security.findings where target = 'image:aidenhq/github-mcp:local' order by finding_id");
  expect(got.map((r) => r.present)).toEqual([false, false]);
  expect(String(got[0]?.out_of_scope_reason)).toContain("covered by replacement image:aidenhq/github-github:local");
  expect(String(got[1]?.out_of_scope_reason)).toContain("gone: replacement image:aidenhq/github-github:local");
  // A short batch (not every image listed) proves nothing: the finding stays present and unverified.
  await tool(h, "security_record_scan", { result: { finishedAt: FRESH, imagesComplete: false, targets: [{ target: live, findings: [] }], zerowire: [] } });
  expect((await rows(h, "select present from mod_security.findings where finding_id = 'n1'"))[0]).toEqual({ present: false });
});

test("red teamer reports and never patches", async () => {
  h = await securityWorld();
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
  h = await securityWorld();
  const decl = (await op(h, "source:security.decl", {})) as { decl: unknown };
  expect(validateDecl(decl.decl)).toMatchObject({ name: "security", cursor: "token", tables: [{ name: "finding", requiredBy: ["security"] }, { name: "zerowire_entry" }] });
  await tool(h, "security_record_scan", { result: result([finding()], { zerowire: [{ guid: "zw1", title: "CVE-2026-0001 exploited", cves: ["CVE-2026-0001"], exploitation: "Exploitation observed." }] }) });
  const first = await mirrored(h);
  expect(first.items.map((i) => i.table).sort()).toEqual(["finding", "zerowire_entry"]);
  expect(first.items.find((i) => i.table === "finding")?.row).toMatchObject({ finding_id: "f1", severity: "high", present: true, verdict: null });
  // From the cursor it returned, nothing new; a changed finding comes again.
  const none = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.next.token }, mode: "live" })) as { page: { items: unknown[] } };
  expect(none.page.items).toEqual([]);
  await tool(h, "security_record_scan", { result: result([finding({ severity: "critical" })]) });
  const again = (await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: first.next.token }, mode: "live" })) as { page: { items: { row: Record<string, unknown> }[] } };
  expect(again.page.items.map((i) => i.row.severity)).toEqual(["critical"]);
  expect(await op(h, "source:security.fetch", { account: "default", scope: "findings", from: { token: "999999" }, mode: "live" })).toEqual({ cursorInvalid: true });
  expect(await op(h, "source:security.start", { account: "default", scope: "findings", since: "now" })).toEqual({ kind: "token", token: "0" });
});

test("a malformed result is refused whole", async () => {
  h = await securityWorld();
  expect(await tool(h, "security_record_scan", { result: { targets: [{ target: "t", findings: [{ package: "p" }] }] } })).toEqual({ error: expect.stringContaining("lacks its package") });
  expect(await tool(h, "security_record_scan", { result: { targets: [{ target: "t" }, { target: "t" }] } })).toEqual({ error: expect.stringContaining("listed twice") });
  expect(await rows(h, "select count(*)::int as n from mod_security.passes")).toEqual([{ n: 0 }]);
});

test("the App Auditor step collects finished audits, names one repo to start, and audits only the fleet org's repos", async () => {
  h = await securityWorld();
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
  h = await securityWorld();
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
  h = await securityWorld();
  const STALE = new Date(Date.now() - 5 * 86_400_000).toISOString();
  await tool(h, "security_record_scan", { result: result([finding(), finding({ package: "zlib", vuln_id: "CVE-2026-0002", finding_id: "f2" })]) });
  // An out-of-scope settlement (the target was left out on purpose), then a stale clean scan of it that reports nothing.
  await tool(h, "security_record_scan", { result: { finishedAt: FRESH, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", outOfScope: "product: fixes arrive by upgrading" }], zerowire: [] } });
  await tool(h, "security_record_scan", { result: { finishedAt: STALE, imagesComplete: true, targets: [{ target: "image:aidenhq/board:local", findings: [] }], zerowire: [] } });
  const got = await rows(h, "select present, out_of_scope_reason is not null as scoped from mod_security.findings order by finding_id");
  expect(got).toEqual([{ present: false, scoped: true }, { present: false, scoped: true }]);
  // A fresh clean scan of the same target is proof, and resolves them.
  await tool(h, "security_record_scan", { result: result([]) });
  expect((await rows(h, "select out_of_scope_reason is null as resolved from mod_security.findings")).every((r) => r.resolved === true)).toBe(true);
});
