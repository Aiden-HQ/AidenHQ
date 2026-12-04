import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { findingVerdict, VERDICT_MAX_IDS, type WarehouseDeps } from "../src/sources.js";

// finding_verdict against real Postgres SQL (PGlite): one call records one verdict over a verified group, each row keeping
// its own at_* snapshot; an exact package/version/vuln_id scope resolves in SQL, and an empty, loose or over-cap scope writes
// nothing and says why.

async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_security;
    CREATE TABLE src_security.finding (
      finding_id text PRIMARY KEY, target text NOT NULL, package text NOT NULL, version text NOT NULL, vuln_id text NOT NULL,
      severity text, fixed_version text, fix_state text, present boolean);
    CREATE TABLE src_security.verdict (
      finding_id text PRIMARY KEY, verdict text NOT NULL, reason text NOT NULL, by_agent text NOT NULL,
      decided_at timestamptz NOT NULL DEFAULT now(), at_severity text, at_fixed_version text, at_fix_state text, at_present boolean);
    -- The readonly pool reads the curated view, never the base table; the test's pool plays that role.
    CREATE VIEW src_security.findings AS SELECT finding_id, target, package, version, vuln_id, severity, fixed_version, fix_state, present FROM src_security.finding;`);
  // d.sql is psql with :'name' variables; here the script runs on PGlite with the values as literals.
  const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const d: WarehouseDeps = {
    pool: { connect: async () => { throw new Error("unused"); }, query: ((t: string, v?: unknown[]) => pg.query(t, v as never[])) as never },
    sql: async (script: string, vars: Record<string, string>) => {
      await pg.exec(script.replace(/:'(\w+)'/g, (_m, k: string) => lit(vars[k] ?? "")));
      return "";
    },
  };
  const add = (id: string, target: string, o: { severity?: string; fixed?: string; fixState?: string; present?: boolean } = {}) =>
    pg.query(
      `INSERT INTO src_security.finding (finding_id, target, package, version, vuln_id, severity, fixed_version, fix_state, present)
       VALUES ($1, $2, 'ffmpeg', '7:9.1-3', 'CVE-2026-0001', $3, $4, $5, $6)`,
      [id, target, o.severity ?? "high", "fixed" in o ? o.fixed : "7:9.1-4", o.fixState ?? "fixed", o.present ?? true],
    );
  type V = { finding_id: string; verdict: string; reason: string; by_agent: string; at_severity: string | null; at_fixed_version: string | null; at_fix_state: string | null; at_present: boolean | null };
  const verdicts = async () =>
    (await pg.query<V>(`SELECT finding_id, verdict, reason, by_agent, at_severity, at_fixed_version, at_fix_state, at_present FROM src_security.verdict ORDER BY finding_id`)).rows;
  return { pg, d, add, verdicts };
}

const IDS: [string, string, string] = ["00000000000000a1", "00000000000000a2", "00000000000000a3"];

it("one call over explicit ids writes one verdict per row with each row's own at_* snapshot and the group's reason", async () => {
  const { d, add, verdicts } = await setup();
  await add(IDS[0]!, "image:app-one:1", { severity: "critical", fixed: "1.2.3", fixState: "fixed" });
  await add(IDS[1]!, "image:app-two:2", { severity: "high", fixed: null as unknown as string, fixState: "not-fixed", present: true });
  await add(IDS[2]!, "repo:product", { severity: "medium", fixed: "1.2.2", fixState: "fixed", present: false });

  const r = await findingVerdict(d, "security-watch", { finding_ids: IDS }, "not-affected", "scanner reads an internal workspace version; advisory fix is in the release we run");
  expect(r).toEqual({ finding_ids: IDS, count: 3, verdict: "not-affected" });
  const rows = await verdicts();
  expect(rows.map((v) => v.finding_id)).toEqual(IDS);
  expect(rows.every((v) => v.verdict === "not-affected" && v.reason === "scanner reads an internal workspace version; advisory fix is in the release we run" && v.by_agent === "security-watch")).toBe(true);
  expect(rows.map((v) => [v.at_severity, v.at_fixed_version, v.at_fix_state, v.at_present])).toEqual([
    ["critical", "1.2.3", "fixed", true],
    ["high", null, "not-fixed", true],
    ["medium", "1.2.2", "fixed", false],
  ]);
});

it("the exact package/version/vuln_id scope resolves to those rows and rewrites each with its current snapshot", async () => {
  const { pg, d, add, verdicts } = await setup();
  await add(IDS[0]!, "image:app-one:1");
  await add(IDS[1]!, "image:app-two:2");
  await add(IDS[2]!, "host", { severity: "low" });
  await pg.query(`INSERT INTO src_security.finding (finding_id, target, package, version, vuln_id, severity, present) VALUES ('00000000000000b9', 'image:other:9', 'ffmpeg', '7:9.1-3', 'CVE-2026-9999', 'high', true)`);
  // The scan moved the rows since the first verdict: severity, fix and presence must be re-copied, not kept stale.
  await pg.query(`UPDATE src_security.finding SET severity = 'critical', fix_state = 'not-fixed', present = true WHERE finding_id = $1`, [IDS[0]]);

  const r = await findingVerdict(d, "security-watch", { package: "ffmpeg", version: "7:9.1-3", vuln_id: "CVE-2026-0001", targets: ["image:app-one:1", "image:app-two:2"] }, "confirmed", "reachable through a crafted upload");
  expect(r).toEqual({ finding_ids: [IDS[0], IDS[1]], count: 2, verdict: "confirmed" });
  const rows = await verdicts();
  expect(rows.map((v) => [v.finding_id, v.at_severity, v.at_fix_state, v.at_present])).toEqual([
    [IDS[0], "critical", "not-fixed", true],
    [IDS[1], "high", "fixed", true],
  ]);
  expect(rows.every((v) => v.reason === "reachable through a crafted upload")).toBe(true);
});

it("an empty, loose, partial or over-cap scope writes no rows and says why", async () => {
  const { pg, d, add, verdicts } = await setup();
  await add(IDS[0]!, "image:app-one:1");

  await expect(findingVerdict(d, "security-watch", { package: "openssl", version: "3.0.0", vuln_id: "CVE-2026-0001" }, "confirmed", "x"))
    .rejects.toThrow(/no finding matches openssl 3\.0\.0 CVE-2026-0001/);
  await expect(findingVerdict(d, "security-watch", { package: "ffmpeg%", version: "7:9.1-3", vuln_id: "CVE-2026-0001" }, "confirmed", "x"))
    .rejects.toThrow(/no finding matches ffmpeg%/);
  await expect(findingVerdict(d, "security-watch", { package: "ffmpeg", version: "7:9.1-3" }, "confirmed", "x"))
    .rejects.toThrow(/needs package, version and vuln_id together/);
  await expect(findingVerdict(d, "security-watch", { finding_ids: [IDS[0]], package: "ffmpeg" }, "confirmed", "x"))
    .rejects.toThrow(/not both/);
  await expect(findingVerdict(d, "security-watch", { package: "ffmpeg", version: "7:9.1-3", vuln_id: "CVE-2026-0001", targets: [] }, "confirmed", "x"))
    .rejects.toThrow(/targets is empty/);
  await expect(findingVerdict(d, "security-watch", { finding_ids: ["00000000000000ff"] }, "confirmed", "x"))
    .rejects.toThrow(/no finding 00000000000000ff/);
  // One unknown id refuses the whole set: the known row is not written either.
  await expect(findingVerdict(d, "security-watch", { finding_ids: [IDS[0], "00000000000000ff"] }, "confirmed", "x"))
    .rejects.toThrow(/no finding 00000000000000ff/);

  // A scope over the cap is refused with its count instead of sweeping thousands in.
  const many = Array.from({ length: VERDICT_MAX_IDS + 1 }, (_, i) => `0000000000000${String(i).padStart(3, "0")}`);
  for (let i = 0; i < many.length; i += 100)
    await pg.query(`INSERT INTO src_security.finding (finding_id, target, package, version, vuln_id, severity, present)
      SELECT id, 'image:m' || id, 'bulk', '1', 'CVE-2026-0002', 'high', true FROM unnest($1::text[]) AS id`, [many.slice(i, i + 100)]);
  await expect(findingVerdict(d, "security-watch", { package: "bulk", version: "1", vuln_id: "CVE-2026-0002" }, "confirmed", "x"))
    .rejects.toThrow(new RegExp(`${VERDICT_MAX_IDS + 1} findings match bulk 1 CVE-2026-0002`));
  await expect(findingVerdict(d, "security-watch", { finding_ids: many }, "confirmed", "x"))
    .rejects.toThrow(new RegExp(`over the ${VERDICT_MAX_IDS} one call may record`));

  expect(await verdicts()).toEqual([]);
});
