import { expect, test } from "bun:test";
import { validateDecl } from "../../../src/sources/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { record } from "../src/record.ts";
import { DECL } from "../src/source.ts";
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
async function tool(x: HostWorld, name: string, args: unknown) {
  const r = await x.host.workers.invoke("security", `tool:security.${name}`, args, 20_000, ctx);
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
    const q = (sql: string, params: unknown[] = []) => c.query(sql, params).then((r) => ({ rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]))), rowCount: r.rowCount ?? 0 }));
    await c.query("begin");
    const r = await record(q, parseResult(raw), new Date());
    await c.query("commit");
    return { ok: { written: r.written, failure: r.failure, notes: r.plan.unverified.length + r.plan.skipped.length } };
  } catch (e) {
    await c.query("rollback");
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    c.release();
  }
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

const mirrored = async (x: HostWorld) => {
  const got = (await op(x, "source:security.fetch", { account: "default", scope: "findings", from: { token: "0" }, mode: "live" })) as { page: { items: { table: string; row: Record<string, unknown> }[]; done: boolean; next: { token: string } } };
  return got.page;
};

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

test("a host inventory that failed beside a clean target fails the pass and keeps the host's findings; the clean target still settles", async () => {
  h = await fresh();
  const host = finding({ target: "host", target_kind: "host", finding_id: "h1" });
  const repo = finding({ target: "repo:instance", target_kind: "repo", finding_id: "r1" });
  const pass = (hostScan: Record<string, unknown>, repoFindings: unknown[]) => ({ finishedAt: FRESH, imagesComplete: true, targets: [{ target: "host", ...hostScan }, { target: "repo:instance", findings: repoFindings }], zerowire: [] });
  const present = () => rows(h, "select target, present from mod_security.findings order by target");
  expect(await scanned(h, pass({ findings: [host] }, [repo]))).toMatchObject({ ok: { failure: null } });
  expect(await scanned(h, pass({ error: "host could not inventory host: 502 Bad Gateway" }, []))).toMatchObject({ ok: { failure: "failed: the host was not scanned (502 Bad Gateway); its findings are unverified" } });
  expect(await present()).toEqual([{ target: "host", present: true }, { target: "repo:instance", present: false }]);
  expect(await scanned(h, pass({ findings: [] }, []))).toMatchObject({ ok: { failure: null } });
  expect(await present()).toEqual([{ target: "host", present: false }, { target: "repo:instance", present: false }]);
});

test("an image absent from a complete batch retires, against its replacement when one was scanned", async () => {
  h = await fresh();
  const old = "image:aidenhq/board:1";
  const live = "image:aidenhq/board:2";
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: old, findings: [finding({ target: old, finding_id: "o1" }), finding({ target: old, package: "zlib", finding_id: "o2", vuln_id: "CVE-2026-0002" })] }], zerowire: [] });
  await scanned(h, { finishedAt: FRESH, imagesComplete: true, targets: [{ target: live, findings: [finding({ target: live, finding_id: "n1" })] }], zerowire: [] });
  const got = await rows(h, "select finding_id, present, out_of_scope_reason from mod_security.findings where target = 'image:aidenhq/board:1' order by finding_id");
  expect(got.map((r) => r.present)).toEqual([false, false]);
  expect(String(got[0]?.out_of_scope_reason)).toContain("covered by replacement image:aidenhq/board:2");
  expect(String(got[1]?.out_of_scope_reason)).toContain("gone: replacement image:aidenhq/board:2");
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

test("the red teamer holds no write tool of any connection: no code, PR or config change", async () => {
  h = await fresh();
  const m = h.host.registry.modules.get("security")?.manifest;
  const grants = m?.agents?.["red-teamer"]?.connections ?? {};
  const writes = new Set(Object.values(m?.connections ?? {}).flatMap((c) => [...c.tools.write, ...c.tools.destructive]));
  const granted = Object.entries(grants).flatMap(([conn, g]) => (Array.isArray(g) ? g.map((t) => `${conn}.${t}`) : [`${conn}.*`]));
  expect(granted.filter((g) => writes.has(g.split(".")[1] ?? ""))).toEqual([]);
  expect(granted.some((g) => g.endsWith(".*"))).toBe(false);
  expect(JSON.stringify(m?.calls)).not.toContain("red-teamer");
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

test("a malformed result is refused whole", async () => {
  h = await fresh();
  expect(await scanned(h, { targets: [{ target: "t", findings: [{ package: "p" }] }] })).toEqual({ error: expect.stringContaining("lacks its package") });
  expect(await scanned(h, { targets: [{ target: "t" }, { target: "t" }] })).toEqual({ error: expect.stringContaining("listed twice") });
  expect(await rows(h, "select count(*)::int as n from mod_security.passes")).toEqual([{ n: 0 }]);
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
