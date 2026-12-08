import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFeed } from "../src/zerowire.js";
import { grypeScan } from "../src/grype.js";
import { DDL, parseTargets, readSbomBatch, scanPass, type Batch } from "../src/scan.js";
import { runSecurityPass } from "../src/pass.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

// The writer against an in-memory store that keys rows like Postgres would (the SQL itself follows the other writers).
function fakeStore(failIngestInsert = { value: false }) {
  const rows = new Map<string, Record<string, any>>();
  const runs: { scope: string; error: string | null; commit: string | null; status: string | null }[] = [];
  const changes: { entity_id: string; scope: string; field: string; old_value: string | null; new_value: string | null }[] = [];
  const scopes = new Map<string, { baselined: boolean; cursor: string | null; syncedAt: number }>();
  const attempts = new Map<string, number>();
  const key = (r: Record<string, any>) => [r.target, r.package, r.version, r.vuln_id].join("|");
  const store = {
    migrate: async () => undefined,
    run: async (_source: string, scope: string, fn: () => Promise<number>, meta: { commit?: string | null } = {}) => {
      try {
        const n = await fn();
        runs.push({ scope, error: null, commit: meta.commit ?? null, status: null });
        return n;
      } catch (err) {
        runs.push({ scope, error: String((err as Error).message), commit: meta.commit ?? null, status: null });
        throw err;
      }
    },
    scopesByPrefix: async () => scopes,
    saveScope: async (s: string, cursor: string | null) => void scopes.set(s, { baselined: true, cursor, syncedAt: Date.now() }),
    upsert: async (_t: unknown, row: Record<string, any>) => {
      const cur = rows.get(key(row));
      if (!cur) return (rows.set(key(row), { ...row }), "new");
      const changed = Object.keys(row).some((k) => JSON.stringify(cur[k]) !== JSON.stringify(row[k]));
      Object.assign(cur, row);
      return changed ? "changed" : "same";
    },
    pool: {
      query: async (sql: string, p: any[] = []) => query(sql, p),
      connect: async () => {
        let snapshot: { rows: [string, Record<string, any>][]; runs: number; changes: number } | null = null;
        return {
          query: async (sql: string, p: any[] = []) => {
            if (sql === "BEGIN") snapshot = { rows: [...rows].map(([k, v]) => [k, { ...v }]), runs: runs.length, changes: changes.length };
            if (sql === "ROLLBACK" && snapshot) {
              rows.clear();
              for (const [k, v] of snapshot.rows) rows.set(k, v);
              runs.length = snapshot.runs;
              changes.length = snapshot.changes;
              snapshot = null;
            }
            if (sql === "COMMIT") snapshot = null;
            return query(sql, p);
          },
          release: () => undefined,
        };
      },
    },
  };
  async function query(sql: string, p: any[] = []) {
    const all = [...rows.values()];
    if (sql.startsWith("SELECT target, attempted_at FROM src_security.scan_attempt"))
      return { rows: [...attempts].map(([target, at]) => ({ target, attempted_at: new Date(at) })) };
    if (sql.startsWith("INSERT INTO src_security.scan_attempt")) {
      attempts.set(String(p[0]), new Date(p[1] as string).getTime());
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO src_meta.ingest_run") && p[5] != null && failIngestInsert.value) throw new Error("column status does not exist");
    if (sql.startsWith("INSERT INTO src_meta.ingest_run") && p[5] != null) runs.push({ scope: p[1], error: p[4] ?? null, commit: null, status: p[5] });
    else if (sql.startsWith("INSERT INTO src_meta.ingest_run")) runs.push({ scope: p[1], error: p[4] ?? null, commit: null, status: null });
    if (sql.includes("SET present = false")) {
      const r = rows.get(`${p[0]}|${p[1]}|${p[2]}|${p[5]}`);
      if (r) Object.assign(r, { present: false, resolved_at: p[3], resolved_reason: p[4], out_of_scope_reason: sql.includes("out_of_scope_reason = $5") ? p[4] : null });
    }
    if (sql.startsWith("INSERT INTO src_security.change"))
      changes.push({ entity_id: p[0], scope: p[1], field: sql.includes("'out_of_scope_reason'") ? "out_of_scope_reason" : "present", old_value: sql.includes("'out_of_scope_reason'") ? null : "true", new_value: sql.includes("'out_of_scope_reason'") ? p[2] : "false" });
    if (sql.includes("SELECT package, version, vuln_id, url FROM src_security.finding")) return { rows: all.filter((r) => r.target === p[0] && r.tool === "grype" && r.present).map((r) => ({ package: r.package, version: r.version, vuln_id: r.vuln_id, url: r.url ?? null })) };
    if (sql.includes("out_of_scope_reason IS NOT NULL")) {
      const fresh = p[2] === true;
      const repair = fresh && p[3] === true;
      return {
        rows: all
          .filter((r) => r.target === p[0] && r.tool === p[1] && (r.present || (fresh && r.out_of_scope_reason != null) || (repair && r.out_of_scope_reason == null && r.resolved_reason == null && (r.locations ?? []).length > 0)))
          .map((r) => ({ package: r.package, version: r.version, vuln_id: r.vuln_id, locations: r.locations ?? [], present: r.present, out_of_scope_reason: r.out_of_scope_reason ?? null, resolved_excluded_roots: r.resolved_excluded_roots ?? null })),
      };
    }
    if (sql.includes("SET epss")) for (const r of all) {
      const i = r.target === p[0] && r.tool === p[1] ? (p[2] as string[]).findIndex((pkg, j) => pkg === r.package && p[3][j] === r.version && p[4][j] === r.vuln_id) : -1;
      if (i >= 0) Object.assign(r, { epss: p[5][i], epss_percentile: p[6][i] });
    }
    if (sql.includes("SET last_seen")) for (const r of all) if (r.target === p[0] && r.tool === p[1] && r.present) r.last_seen = p[2];
    if (sql.includes("DISTINCT target")) return { rows: [...new Set(all.filter((r) => r.present).map((r) => r.target))].map((target) => ({ target })) };
    return { rows: all.filter((r) => r.target === p[0] && r.tool === p[1] && r.present) };
  }
  return { store: store as unknown as SourceStore, rows, runs, changes, scopes, attempts, failIngestInsert };
}

const FINDING_SEED = { name: "finding", key: ["target", "package", "version", "vuln_id"], cols: { target: "text", package: "text", version: "text", vuln_id: "text", tool: "text", locations: "text[]", present: "boolean", resolved_at: "timestamptz", resolved_reason: "text", out_of_scope_reason: "text", resolved_excluded_roots: "text[]", url: "text" }, tracked: [] } as never;

const match = (pkg: string, version: string, id: string, path: string, fixed = "1.2.4") => ({
  vulnerability: { id, severity: "High", fix: { versions: [fixed], state: "fixed" }, dataSource: `https://nvd.nist.gov/vuln/detail/${id}`, cvss: [{ metrics: { baseScore: 7.5 } }] },
  relatedVulnerabilities: [{ id: "GHSA-xxxx-yyyy-zzzz" }],
  artifact: { name: pkg, version, type: "npm", purl: `pkg:npm/${pkg}@${version}`, locations: [{ path }] },
});

it("src_security: one row per finding key across passes and paths, gone findings resolved, a bad target never fails the pass", async () => {
  const { store, rows, runs } = fakeStore();
  const sboms: Record<string, unknown> = {
    "repo.json": { matches: [match("lodash", "4.17.20", "CVE-2021-23337", "/a/package-lock.json"), match("lodash", "4.17.20", "CVE-2021-23337", "/b/package-lock.json")] },
    "image.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] },
  };
  let now = Date.parse("2026-11-11T00:00:00Z");
  const head = "1".repeat(40);
  const inst = "2".repeat(40);
  const logs: Record<string, unknown>[] = [];
  // What ops/security-sbom.sh writes: (target, file, error, commit), commit for the repo checkouts.
  const index = (): string => [
    `repo:product\trepo.json\t\t${head}`,
    `repo:instance\trepo.json\t\t${inst}`,
    "image:aidenhq/board:local\timage.json\t\t",
    "app:broken\tbroken.json\t\t", // grype chokes on it
    "host\t-\tsyft exited 1\t", // the host couldn't inventory it
  ].join("\n");
  const batch = (): Batch => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index(), "/sbom"), imagesComplete: true });
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async () => batch(),
    grype: async (f: string) => { const name = f.split("/").pop()!; if (!(name in sboms)) throw new Error("unable to decode sbom"); return sboms[name]; },
    now: () => now,
    log: (msg: string, extra: Record<string, unknown>) => logs.push({ msg, ...extra }),
  };

  expect(await scanPass(store, deps)).toBe(3);
  expect(rows.size).toBe(3); // lodash at two paths is one finding, per repo target
  const lodash = rows.get("repo:product|lodash|4.17.20|CVE-2021-23337")!;
  expect(lodash).toMatchObject({ present: true, severity: "high", fixed_version: "1.2.4", fix_state: "fixed", cvss: 7.5, aliases: ["GHSA-xxxx-yyyy-zzzz"], locations: ["/a/package-lock.json", "/b/package-lock.json"], target_kind: "repo", tool: "grype" });
  expect(lodash.finding_id).toMatch(/^[0-9a-f]{16}$/);
  expect(lodash.last_seen).toEqual(new Date(now));
  expect(runs.filter((r) => r.error).map((r) => r.scope).sort()).toEqual(["app:broken", "host"]);
  // Every repo pass records the checkout's commit, in the target's ingest_run row and in the scanner's log.
  expect(runs.find((r) => r.scope === "repo:product")?.commit).toBe(head);
  expect(runs.find((r) => r.scope === "repo:instance")?.commit).toBe(inst);
  expect(logs.find((l) => l.msg === "sbom batch")?.targets).toEqual(expect.arrayContaining([{ target: "repo:product", commit: head }, { target: "repo:instance", commit: inst }]));

  // A day later: the same findings write nothing (no re-delivery), last_seen still moves; the openssl image is not in the batch.
  now += 86_400_000;
  sboms["repo.json"] = { matches: [match("lodash", "4.17.20", "CVE-2021-23337", "/a/package-lock.json")] };
  delete sboms["image.json"];
  const second = await scanPass(store, { ...deps, readBatch: async () => ({ ...batch(), targets: batch().targets.filter((t) => !t.target.startsWith("image:")) }) });
  expect(second).toBe(3); // lodash's locations changed on both repo targets, and the absent image's one finding is settled
  expect(rows.get("repo:product|lodash|4.17.20|CVE-2021-23337")!.last_seen).toEqual(new Date(now));
  // A complete batch with no row that could be this image settles it: no container runs it and no configured image names
  // it, so the target retires with no replacement instead of staying absent with an error. The last row is this pass's
  // (the first pass's clean scan is still in `runs`).
  expect(rows.get("image:aidenhq/board:local|openssl|3.0.1|CVE-2024-0001")).toMatchObject({ present: false, out_of_scope_reason: expect.stringMatching(/retired: no container runs this image and no configured image names it/) });
  expect(runs.filter((r) => r.scope === "image:aidenhq/board:local").at(-1)).toMatchObject({ status: "retired", error: null });

  // A stale batch (the host timer stopped) resolves nothing and is reported.
  now += 86_400_000;
  expect(await scanPass(store, { ...deps, readBatch: async () => ({ finishedAt: new Date(now - 5 * 86_400_000), targets: [] }) })).toBe(0);
  expect(rows.get("repo:product|lodash|4.17.20|CVE-2021-23337")!.present).toBe(true);
  expect(runs.find((r) => r.scope === "sbom-batch")?.error).toMatch(/host timer/);
});

it("src_security: a mapped target absent from a fresh batch is retired against its clean replacement and its findings settled", async () => {
  const { store, rows, runs } = fakeStore();
  const retired = "image:aidenhq/github-mcp:local";
  const replacement = "image:aidenhq/github-github:local";
  const unmapped = "image:aidenhq/board:local";
  const sboms: Record<string, unknown> = {
    // First pass: both targets exist; the retired one also has a finding the replacement does not carry.
    "retired.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status"), match("zlib", "1.2.11", "CVE-2022-37434", "/usr/lib/libz.so")] },
    "replacement.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/usr/bin/git")] },
    "unmapped.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] },
  };
  let now = Date.parse("2026-11-11T00:00:00Z");
  const index = (targets: string[]): string => targets.map((t) => `${t}\t${t === retired ? "retired" : t === replacement ? "replacement" : "unmapped"}.json\t\t`).join("\n");
  const deps = (targets: string[]) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index(targets), "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps([retired, replacement, unmapped]))).toBe(4);
  const retiredOnly = `${retired}|zlib|1.2.11|CVE-2022-37434`;
  const carried = `${retired}|openssl|3.0.1|CVE-2024-0001`;
  const replacementRow = `${replacement}|openssl|3.0.1|CVE-2024-0001`;
  const unmappedRow = `${unmapped}|curl|7.88.1|CVE-2023-0001`;
  expect(rows.get(retiredOnly)).toMatchObject({ present: true });
  expect(rows.get(replacementRow)).toMatchObject({ present: true });

  // Next pass: the retired and the unmapped target are gone from the inventory; only the replacement is scanned.
  now += 86_400_000;
  runs.length = 0;
  expect(await scanPass(store, deps([replacement]))).toBe(3); // the retired target's two findings and the unmapped target's one

  // Retired, not absent: a status marker with no error, so scan-health does not read it as a failing target.
  const run = runs.find((x) => x.scope === retired)!;
  expect(run).toMatchObject({ status: "retired", error: null });
  expect(runs.filter((x) => x.scope === retired)).toHaveLength(1);

  // The finding the replacement does not carry is gone, with the replacement named as the reason.
  expect(rows.get(retiredOnly)).toMatchObject({ present: false, out_of_scope_reason: expect.stringContaining(replacement) });
  expect(rows.get(retiredOnly)!.resolved_reason).toContain(replacement);
  expect(rows.get(retiredOnly)!.resolved_at).toEqual(new Date(now));
  expect(rows.get(retiredOnly)!.resolved_reason).toMatch(/does not report/);
  // The finding the replacement carries is settled on the retired target as covered, and stays present on the replacement.
  expect(rows.get(carried)).toMatchObject({ present: false });
  expect(rows.get(carried)!.resolved_reason).toContain(replacement);
  expect(rows.get(carried)!.resolved_reason).toMatch(/covered by replacement/);
  expect(rows.get(replacementRow)).toMatchObject({ present: true, resolved_at: null });

  // An image that is neither mapped nor a configured computer image retires too: the batch is complete and nothing in it
  // could be this image, so no container runs it and no configured image names it.
  expect(runs.find((x) => x.scope === unmapped)).toMatchObject({ status: "retired", error: null });
  expect(rows.get(unmappedRow)).toMatchObject({ present: false, out_of_scope_reason: expect.stringMatching(/retired: no container runs this image and no configured image names it/) });
});

it("src_security: an absent image target retires against the one clean target of its repository in this pass", async () => {
  const { store, rows, runs } = fakeStore();
  const oldTag = "image:aidenhq/computer-engineer:4a2fffc5559e";
  const newTag = "image:aidenhq/computer-engineer:7e675bb4ff85";
  const otherRepo = "image:aidenhq/computer-agent-base:8c5210bf54bb";
  const sboms: Record<string, unknown> = {
    "old.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status"), match("zlib", "1.2.11", "CVE-2022-37434", "/usr/lib/libz.so")] },
    "new.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/usr/bin/git")] },
    "other.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] },
  };
  let now = Date.parse("2026-11-25T00:00:00Z");
  const index = (targets: string[]): string => targets.map((t) => `${t}\t${t === oldTag ? "old" : t === newTag ? "new" : "other"}.json\t\t`).join("\n");
  const deps = (targets: string[]) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index(targets), "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps([oldTag, otherRepo]))).toBe(3);
  const retiredOnly = `${oldTag}|zlib|1.2.11|CVE-2022-37434`;
  const carried = `${oldTag}|openssl|3.0.1|CVE-2024-0001`;

  // Next pass: the tag is gone (the image was rebuilt by content hash and the old one pruned); its repository's new tag
  // was scanned, and the other repository's target is unrelated. Nothing in the shipped map names either tag.
  now += 86_400_000;
  runs.length = 0;
  expect(await scanPass(store, deps([newTag, otherRepo]))).toBe(3); // the new tag's finding, and the retired target's two

  // Exactly one same-repository target was scanned cleanly, so it is the replacement: retired, no error, findings settled
  // against it (one it carries is covered, one it does not is gone).
  const run = runs.find((x) => x.scope === oldTag)!;
  expect(run).toMatchObject({ status: "retired", error: null });
  expect(runs.filter((x) => x.scope === oldTag)).toHaveLength(1);
  expect(rows.get(retiredOnly)).toMatchObject({ present: false, out_of_scope_reason: expect.stringContaining(newTag) });
  expect(rows.get(retiredOnly)!.resolved_reason).toContain(newTag);
  expect(rows.get(retiredOnly)!.resolved_reason).toMatch(/does not report/);
  expect(rows.get(carried)).toMatchObject({ present: false });
  expect(rows.get(carried)!.resolved_reason).toContain(newTag);
  expect(rows.get(carried)!.resolved_reason).toMatch(/covered by replacement/);
  expect(rows.get(`${newTag}|openssl|3.0.1|CVE-2024-0001`)).toMatchObject({ present: true, resolved_at: null });
});

it("src_security: an image target absent from a batch that does not claim a complete inventory keeps the absent error", async () => {
  // A batch written before the writer listed configured images, or one whose writer could not list all of them, has a
  // freshness stamp like any other. Its absence is not proof: an image it would have listed must not settle its findings.
  const { store, rows, runs } = fakeStore();
  const target = "image:aidenhq/computer-engineer:4a2fffc5559e";
  const sboms: Record<string, unknown> = { "engineer.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] } };
  let now = Date.parse("2026-11-25T00:00:00Z");
  const index = (targets: string[]): string => targets.map((t) => `${t}\tengineer.json\t\t`).join("\n");
  const deps = (targets: string[], imagesComplete?: boolean) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index(targets), "/sbom"), ...(imagesComplete ? { imagesComplete } : {}) }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps([target], true))).toBe(1);
  now += 86_400_000;
  runs.length = 0;
  expect(await scanPass(store, deps([]))).toBe(0);
  expect(runs.find((x) => x.scope === target)).toMatchObject({ status: null, error: expect.stringMatching(/absent from this pass's SBOM inventory/) });
  expect(rows.get(`${target}|openssl|3.0.1|CVE-2024-0001`)).toMatchObject({ present: true, resolved_at: null });
});

it("src_security: a clean sibling does not retire an absent image while another target of its repository failed", async () => {
  // The absent hash tag may be the image running under the failed alias (an alias the survey scans in the alias's own
  // name); the clean new hash says nothing about that, so nothing may settle until the repository scans cleanly.
  const { store, rows, runs } = fakeStore();
  const oldHash = "image:aidenhq/computer-browser:b000";
  const alias = "image:aidenhq/computer-browser:current";
  const newHash = "image:aidenhq/computer-browser:h2";
  const sboms: Record<string, unknown> = {
    "old.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] },
    "new.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/usr/bin/openssl")] },
  };
  let now = Date.parse("2026-11-25T00:00:00Z");
  const deps = (index: string) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index, "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps(`${oldHash}\told.json\t\t`))).toBe(1);
  now += 86_400_000;
  runs.length = 0;
  expect(await scanPass(store, deps(`${newHash}\tnew.json\t\t\n${alias}\t-\tdocker save: no room\t`))).toBe(1);
  // The failed alias is itself a present target the batch listed, so it records why it could not scan, and the old hash's
  // finding stays present because the repository did not scan cleanly.
  expect(runs.find((x) => x.scope === alias)?.error).toMatch(/no room/);
  expect(runs.find((x) => x.scope === oldHash)).toMatchObject({ status: null, error: expect.stringMatching(/absent from this pass's SBOM inventory/) });
  expect(rows.get(`${oldHash}|openssl|3.0.1|CVE-2024-0001`)).toMatchObject({ present: true, resolved_at: null });
});

it("src_security: a mapped replacement that is listed but did not scan cleanly keeps the mapped target unverified", async () => {
  // A cross-repository rename's replacement is only a replacement once it scanned: a listed target whose export failed
  // verified nothing, so the retired name's findings stay present.
  const { store, rows, runs } = fakeStore();
  const retired = "image:aidenhq/github-mcp:local";
  const replacement = "image:aidenhq/github-github:local";
  const sboms: Record<string, unknown> = { "retired.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] } };
  let now = Date.parse("2026-11-25T00:00:00Z");
  const deps = (index: string) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index, "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps(`${retired}\tretired.json\t\t`))).toBe(1);
  now += 86_400_000;
  runs.length = 0;
  // Nothing listed scanned cleanly, so the outer pass row carries the failure; the target's own row keeps its reason.
  await expect(scanPass(store, deps(`${replacement}\t-\tdocker save: no room\t`))).rejects.toThrow(/no target scanned/);
  expect(runs.find((x) => x.scope === retired)).toMatchObject({ status: null, error: expect.stringMatching(/absent from this pass's SBOM inventory/) });
  expect(runs.find((x) => x.scope === replacement)?.error).toMatch(/no room/);
  expect(rows.get(`${retired}|curl|7.88.1|CVE-2023-0001`)).toMatchObject({ present: true, resolved_at: null });
});

it("src_security: two SBOMs that share one image key are reconciled as one inventory", async () => {
  // Two containers can run one image index on one platform (different manifests, one key), so the batch lists two SBOMs
  // under that one target. They are one inventory: a finding only the first SBOM reports is not resolved by the second,
  // and the two scans' locations are both kept. Syncing each SBOM as a full scan would resolve the other's findings.
  const { store, rows, runs } = fakeStore();
  const target = "image:sha256:index";
  const sboms: Record<string, unknown> = {
    "one.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status"), match("zlib", "1.2.11", "CVE-2024-0009", "/usr/lib/libz.so")] },
    "two.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/usr/bin/openssl")] },
  };
  const now = Date.parse("2026-11-25T00:00:00Z");
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(`${target}\tone.json\t\t\n${target}\ttwo.json\t\t`, "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  };

  expect(await scanPass(store, deps)).toBe(2);
  // One ingest_run row for the target, not one per SBOM: the two are one inventory.
  expect(runs.filter((x) => x.scope === target)).toHaveLength(1);
  expect(runs.find((x) => x.scope === target)).toMatchObject({ status: null, error: null });
  // Both SBOMs' findings are present, and the shared finding keeps both locations.
  expect(rows.get(`${target}|zlib|1.2.11|CVE-2024-0009`)).toMatchObject({ present: true });
  expect(rows.get(`${target}|openssl|3.0.1|CVE-2024-0001`)).toMatchObject({ present: true, locations: ["/usr/bin/openssl", "/var/lib/dpkg/status"] });
});

it("src_security: a mapped image retirement also needs a batch that claims a complete image inventory", async () => {
  // The map (a cross-repository rename) is evidence of what replaced what, never that the replacement ran: a batch short
  // of its own units may also be one whose writer listed no replacement at all. Only a complete batch may settle.
  const { store, rows, runs } = fakeStore();
  const retired = "image:aidenhq/github-mcp:local";
  const replacement = "image:aidenhq/github-github:local";
  const sboms: Record<string, unknown> = {
    "retired.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] },
    "replacement.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] },
  };
  let now = Date.parse("2026-11-25T00:00:00Z");
  const deps = (index: string, imagesComplete?: boolean) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index, "/sbom"), ...(imagesComplete ? { imagesComplete } : {}) }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps(`${retired}\tretired.json\t\t`, true))).toBe(1);
  now += 86_400_000;
  runs.length = 0;
  expect(await scanPass(store, deps(`${replacement}\treplacement.json\t\t`))).toBe(1); // the replacement's own scan
  expect(runs.find((x) => x.scope === retired)).toMatchObject({ status: null, error: expect.stringMatching(/absent from this pass's SBOM inventory/) });
  expect(rows.get(`${retired}|curl|7.88.1|CVE-2023-0001`)).toMatchObject({ present: true, resolved_at: null });
});

it("src_security: a batch is read from one generation, even after the writer swaps current/ mid-read", () => {
  // The writer replaces current/ wholesale (the old one moves to prev/, the new one in). A pass reading targets.tsv,
  // images.complete and the SBOMs through separate opens of the path could pair one generation's target list with
  // another's files, or read a removed file as a missing one. One handle on the directory pins the generation.
  const root = mkdtempSync(join(tmpdir(), "scanner-batch-"));
  const current = join(root, "current");
  const prev = join(root, "prev");
  mkdirSync(current, { recursive: true });
  writeFileSync(join(current, "targets.tsv"), "image:aidenhq/board:local\t001.json\t\t\n");
  writeFileSync(join(current, "001.json"), '{"matches":[{"generation":"old"}]}');
  writeFileSync(join(current, "images.complete"), "");
  const batch = readSbomBatch(current);
  // The writer's swap: current/ becomes the next generation, the generation this pass opened is moved away.
  rmSync(prev, { recursive: true, force: true });
  renameSync(current, prev);
  mkdirSync(current);
  writeFileSync(join(current, "targets.tsv"), "host\t-\tnew pass\t\n");
  writeFileSync(join(current, "images.complete"), "");
  expect(batch.imagesComplete).toBe(true);
  expect(batch.targets.map((t) => t.target)).toEqual(["image:aidenhq/board:local"]);
  // The SBOM path still reaches the generation the index came from, not the new generation's name for it.
  expect(JSON.parse(readFileSync(batch.targets[0]!.file!, "utf8")).matches[0].generation).toBe("old");
  expect(readSbomBatch(join(root, "missing"))).toEqual({ finishedAt: null, targets: [] });
  rmSync(root, { recursive: true, force: true });
});

it("src_security: a batch's SBOM files are readable after the writer unlinks them mid-pass", () => {
  // The writer swaps current/ to prev/ and then deletes prev/ (and reclaim_batch deletes current/ outright), so the directory handle alone would leave
  // every later grype open with ENOENT. Each file is pinned by its own handle, so the pass still reads the generation it opened.
  const root = mkdtempSync(join(tmpdir(), "scanner-unlink-"));
  const current = join(root, "current");
  mkdirSync(current, { recursive: true });
  writeFileSync(join(current, "targets.tsv"), "image:aidenhq/board:local\t001.json\t\t\nhost\t002.json\t\t\n");
  writeFileSync(join(current, "001.json"), '{"matches":[{"generation":"old"}]}');
  writeFileSync(join(current, "002.json"), '{"matches":[{"generation":"old","n":2}]}');
  const batch = readSbomBatch(current);
  // The writer's unlink sites: reclaim_batch removes current/, and the swap renames the old generation to prev/ and then deletes it.
  rmSync(join(current, "001.json"), { force: true });
  rmSync(join(current, "002.json"), { force: true });
  const prev = join(root, "prev");
  renameSync(current, prev);
  rmSync(prev, { recursive: true, force: true });
  expect(batch.targets.map((t) => t.target)).toEqual(["image:aidenhq/board:local", "host"]);
  expect(JSON.parse(readFileSync(batch.targets[0]!.file!, "utf8")).matches[0].generation).toBe("old");
  expect(JSON.parse(readFileSync(batch.targets[1]!.file!, "utf8")).matches[0].n).toBe(2);
  batch.close?.();
  rmSync(root, { recursive: true, force: true });
});

it("src_security: a grouped SBOM is scanned to completion as one inventory, and every member stays in the merge", async () => {
  const { store, runs } = fakeStore();
  // Three SBOMs under one image target: the grouped work every SBOM (each on its own generated file, swapped each pass) of
  // one target is. They must all be reconciled together: a member left out would let syncTarget resolve its findings as gone.
  const sboms: Record<string, unknown> = {
    "a.json": { matches: [match("a", "1", "CVE-2024-0001", "/a")] },
    "b.json": { matches: [match("b", "1", "CVE-2024-0002", "/b")] },
    "c.json": { matches: [match("c", "1", "CVE-2024-0003", "/c")] },
  };
  let now = 0;
  const seen: string[] = [];
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(-3_600_000),
      targets: parseTargets(["a", "b", "c"].map((f) => `image:x:local\t${f}.json\t\t`).join("\n"), "/sbom"),
      imagesComplete: true,
    }),
    // Each call takes an hour: past the old 70-minute budget, which must no longer cut a group short.
    grype: async (f: string) => { seen.push(f.split("/").pop()!); now += 60 * 60_000; return sboms[f.split("/").pop()!]; },
    now: () => now,
  };
  expect(await scanPass(store, deps)).toBe(3); // every member's finding was written in the one reconciliation
  expect(seen).toEqual(["a.json", "b.json", "c.json"]); // the whole group ran; no member is left unverified
  // The target's own run recorded one clean pass, not a Skip, so it is not repeated ahead of the rest.
  expect(runs.filter((r) => r.scope === "image:x:local").map((r) => r.error ?? "ok")).toEqual(["ok"]);
});

it("src_security: a retired target carries an out-of-scope reason (never resolved) while a clean scan's absence is resolved, and the change feed records the transition", async () => {
  const { store, rows, runs, changes } = fakeStore();
  const mapped = "image:aidenhq/github-mcp:local";
  const replacement = "image:aidenhq/github-github:local";
  const board = "image:aidenhq/board:local";
  const sboms: Record<string, unknown> = {
    "repo1.json": { matches: [match("lodash", "4.17.20", "CVE-2021-23337", "/package-lock.json"), match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] },
    "repo2.json": { matches: [match("lodash", "4.17.20", "CVE-2021-23337", "/package-lock.json")] },
    "mapped.json": { matches: [match("curl", "7.88.1", "CVE-2023-0001", "/usr/bin/curl")] },
    "replacement.json": { matches: [match("zlib", "1.2.11", "CVE-2022-37434", "/usr/lib/libz.so")] },
    "board.json": { matches: [match("bash", "5.2", "CVE-2024-0009", "/bin/bash")] },
  };
  let now = Date.parse("2026-11-20T00:00:00Z");
  const deps = (index: string) => ({
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(index, "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  });

  expect(await scanPass(store, deps(`repo:product\trepo1.json\t\t\n${mapped}\tmapped.json\t\t\n${board}\tboard.json\t\t`))).toBe(4);
  now += 86_400_000;
  changes.length = 0;
  runs.length = 0;
  // repo:product cleanly scans with one finding gone; the mapped image is replaced by a clean scan that does not report
  // its finding; the board image is absent with no replacement.
  expect(await scanPass(store, deps(`repo:product\trepo2.json\t\t\n${replacement}\treplacement.json\t\t`))).toBe(4);

  // A clean scan's absence is resolved: present false, no out-of-scope state.
  const gone = rows.get("repo:product|openssl|3.0.1|CVE-2024-0001")!;
  expect(gone).toMatchObject({ present: false, resolved_reason: null, out_of_scope_reason: null });
  expect(gone.resolved_at).toEqual(new Date(now));

  // Both retirement cases carry the reason and are kept apart from resolved.
  expect(rows.get(`${mapped}|curl|7.88.1|CVE-2023-0001`)).toMatchObject({ present: false, out_of_scope_reason: expect.stringMatching(/gone: replacement/) });
  expect(rows.get(`${board}|bash|5.2|CVE-2024-0009`)).toMatchObject({ present: false, out_of_scope_reason: expect.stringMatching(/retired: no container runs this image/) });

  // The change feed gets both the existing present -> false entry and its own out-of-scope transition for each retired row.
  const forRow = (entity: string) => changes.filter((c) => c.entity_id === entity);
  for (const [target, id] of [[mapped, `${mapped}/curl/7.88.1/CVE-2023-0001`], [board, `${board}/bash/5.2/CVE-2024-0009`]] as const) {
    const row = forRow(id);
    expect(row.find((c) => c.field === "present")).toMatchObject({ old_value: "true", new_value: "false" });
    expect(row.find((c) => c.field === "out_of_scope_reason")).toMatchObject({ scope: target, new_value: expect.stringMatching(/replacement|retired/) });
  }
  // The clean-scan resolution has no out-of-scope entry.
  expect(forRow("repo:product/openssl/3.0.1/CVE-2024-0001").filter((c) => c.field === "out_of_scope_reason")).toEqual([]);

  // The retired image returns under the same target and scans cleanly without the old finding: it is resolved, not left out of scope.
  now += 86_400_000;
  sboms["board-back.json"] = { matches: [match("coreutils", "9.1", "CVE-2024-0010", "/usr/bin/ls")] };
  await scanPass(store, deps(`repo:product\trepo2.json\t\t\n${mapped}\tmapped.json\t\t\n${board}\tboard-back.json\t\t`));
  expect(rows.get(`${board}|bash|5.2|CVE-2024-0009`)).toMatchObject({ present: false, resolved_reason: null, out_of_scope_reason: null });

  // A target the writer leaves out of scope on purpose (a reason in the fifth column) is not scanned: its findings retire with that reason.
  now += 86_400_000;
  await scanPass(store, deps(`repo:product\t-\t\t\tproduct: fixes arrive by upgrading\n${board}\tboard-back.json\t\t`));
  expect(rows.get("repo:product|lodash|4.17.20|CVE-2021-23337")).toMatchObject({ present: false, out_of_scope_reason: "product: fixes arrive by upgrading" });
});

it("src_security: a host finding whose only locations are under a root the pass excluded is settled out of scope, never resolved", async () => {
  // The writer excludes roots from the host scan (the homes, this instance's own checkouts, the product's kernel exports) but still
  // publishes host as a clean target. syft cannot report what it never looked at, so a finding under one of those roots is
  // coverage loss, not a fix: it must carry out_of_scope_reason, and a row an earlier pass wrongly resolved that way is repaired
  // on the next clean pass. A location outside every excluded root stays a real resolution.
  const { store, rows } = fakeStore();
  const root = mkdtempSync(join(tmpdir(), "scanner-host-"));
  writeFileSync(join(root, "host.json"), JSON.stringify({ matches: [] }));
  const now = Date.parse("2026-12-08T10:23:09Z");
  const excluded = "./opt/aidenhq/kernel/**";
  const seed = async (pkg: string, locations: string[], x: Record<string, unknown> = {}) =>
    void (await store.upsert(FINDING_SEED, { target: "host", package: pkg, version: "1.0.0", vuln_id: `CVE-2026-${pkg}`, tool: "grype", locations, present: true, resolved_at: null, resolved_reason: null, out_of_scope_reason: null, url: null, ...x }, { baseline: true }));
  // Only under an excluded root: gone means the pass did not look.
  await seed("tar", ["/opt/aidenhq/kernel/a/.deepsec/tar.lock"]);
  // Outside the excluded roots: gone means resolved.
  await seed("cross-spawn", ["/usr/lib/node_modules/cross-spawn/package-lock.json"]);
  // Any location outside: resolved, since the pass did look there.
  await seed("ws", ["/opt/aidenhq/kernel/b/.deepsec/ws.lock", "/srv/app/package-lock.json"]);
  // No locations at all: today's behaviour, resolved.
  await seed("npm", []);
  // Already mis-settled by the old rule (present=false, resolved_at set, no reason), locations under the excluded root: repaired.
  await seed("go-module", ["/opt/aidenhq/kernel/c/.deepsec/go.sum"], { present: false, resolved_at: new Date("2026-12-04T10:56:19Z") });
  // Already resolved with a location outside: left as it was.
  await seed("curl", ["/usr/bin/curl"], { present: false, resolved_at: new Date("2026-12-04T10:56:19Z") });
  // Resolved while the kernel root was still scanned (product scanning on then): a verified fix, not scope loss. Its settling
  // pass excluded nothing, so the repair must leave it alone rather than reopen it as "no longer inspected".
  await seed("lodash", ["/opt/aidenhq/kernel/d/.deepsec/lodash.lock"], { present: false, resolved_at: new Date("2026-12-04T10:56:19Z"), resolved_excluded_roots: [] });

  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(now - 3_600_000),
      targets: parseTargets(`host\thost.json\t\t\t\t${JSON.stringify([excluded, "./home/**"])}`, root),
      imagesComplete: true,
    }),
    grype: async () => ({ matches: [] }),
    now: () => now,
  };
  await scanPass(store, deps);

  const row = (pkg: string) => rows.get(`host|${pkg}|1.0.0|CVE-2026-${pkg}`)!;
  // Scope loss: out_of_scope_reason names the root (retireTarget's convention: resolved_reason carries the same text).
  const under = row("tar");
  expect(under).toMatchObject({ present: false, out_of_scope_reason: expect.stringMatching(/^out of scope: \/opt\/aidenhq\/kernel\/\*\* is excluded from the host scan$/) });
  expect(under).toMatchObject({ resolved_reason: under.out_of_scope_reason as string });
  expect(under.resolved_at).toEqual(new Date(now));
  // The mis-settled row is repaired to the same out-of-scope state, keeping the date it was first (wrongly) settled.
  const repaired = row("go-module");
  expect(repaired).toMatchObject({ present: false, out_of_scope_reason: expect.stringContaining("/opt/aidenhq/kernel/** is excluded from the host scan") });
  expect(repaired.resolved_at).toEqual(new Date("2026-12-04T10:56:19Z"));
  // A row with any location outside the roots (or none at all) is resolved: present false, no out-of-scope reason.
  for (const pkg of ["cross-spawn", "ws", "npm"]) expect(row(pkg)).toMatchObject({ present: false, resolved_at: new Date(now), resolved_reason: null, out_of_scope_reason: null });
  // A row already resolved outside the roots keeps its resolution and its date.
  expect(row("curl")).toMatchObject({ present: false, resolved_at: new Date("2026-12-04T10:56:19Z"), resolved_reason: null, out_of_scope_reason: null });
  // A fix verified by a scan that covered the root (its settling pass excluded nothing) is not scope loss: the repair leaves it resolved.
  expect(row("lodash")).toMatchObject({ present: false, resolved_at: new Date("2026-12-04T10:56:19Z"), resolved_reason: null, out_of_scope_reason: null });
  // The repaired row was stamped with the pass's excluded roots, so a later pass over the same exclusion leaves it (no rewrite each pass).
  expect(under.resolved_excluded_roots).toEqual(["./home/**", excluded]);
  rmSync(root, { recursive: true, force: true });
});

it("src_security: the targets index reads the host's excluded roots and tolerates a line written before the column", () => {
  const [host, legacy] = parseTargets(`host\thost.json\t\t\t\t["./home/**","**/node_modules/**"]\nrepo:product\trepo.json\t\tdeadbeef`, "/sbom");
  expect(host?.excludedRoots).toEqual(["./home/**", "**/node_modules/**"]);
  // A five-column line (an older batch) and a malformed sixth column carry no excluded roots: those rows settle as before.
  expect(legacy?.excludedRoots).toBeUndefined();
  expect(parseTargets('host\thost.json\t\t\t\tnot-json', "/sbom")[0]?.excludedRoots).toBeUndefined();
});

it("src_security: the upgrade backfill re-delivers historical retirements as a change (new seq and a change row)", () => {
  // A plain UPDATE would leave seq unchanged and its change row absent, so Security Watch's cursor-based triage would never
  // reach a task the old rule closed on a retirement.
  const backfill = DDL.slice(DDL.indexOf("WITH backfilled AS"), DDL.indexOf("CREATE INDEX IF NOT EXISTS finding_present"));
  expect(backfill).toContain("seq = nextval('src_meta.seq')");
  expect(backfill).toContain("INSERT INTO src_security.change");
  expect(backfill).toContain("RETURNING target, package, version, vuln_id, out_of_scope_reason, url");
  expect(backfill).toContain("resolved_reason LIKE 'retired:%'");
  expect(backfill).toContain("resolved_reason LIKE 'covered by replacement %'");
  expect(backfill).toContain("resolved_reason LIKE 'gone: replacement %'");
});

it("src_security: DDL single-quoted literals stay closed (a bare apostrophe in the findings COMMENT breaks migrate())", () => {
  // A static check: is the text balanced as SQL? It has to read -- comments (which contain apostrophes) and '' escapes, and
  // must not split on ';' because the findings COMMENT contains one. An unterminated literal is reported at its opening
  // quote, so a newly added bare apostrophe names a line and offset in DDL.
  function assertLiteralsClosed(ddl: string): void {
    let i = 0;
    let line = 1;
    let column = 1;
    let open: { line: number; column: number; offset: number } | null = null;
    while (i < ddl.length) {
      const c = ddl[i]!;
      if (open === null && c === "-" && ddl[i + 1] === "-") {
        const newline = ddl.indexOf("\n", i);
        if (newline === -1) break;
        i = newline + 1;
        line++;
        column = 1;
        continue;
      }
      if (c === "'") {
        if (open === null) open = { line, column, offset: i + 1 };
        else if (ddl[i + 1] === "'") {
          i++;
          column++;
        } else open = null;
      }
      if (c === "\n") {
        line++;
        column = 1;
      } else column++;
      i++;
    }
    if (open) throw new Error(`unterminated single-quoted literal at line ${open.line}, offset ${open.offset} (column ${open.column})`);
  }

  expect(() => assertLiteralsClosed(DDL)).not.toThrow();
  // The case that broke migrate(): a quote escaped inside a literal by doubling it (VM''s) with the second quote removed, so
  // the literal closes early. It is made from the DDL itself, so no wording is pinned. A doubled quote after nothing or a
  // space is left out: '' as a whole value opens and closes one empty literal.
  const escaped = [...DDL.matchAll(/([A-Za-z0-9])''/g)];
  expect(escaped.length).toBeGreaterThan(0);
  for (const m of escaped) {
    const bare = DDL.slice(0, m.index! + 2) + DDL.slice(m.index! + 3);
    expect(() => assertLiteralsClosed(bare)).toThrow(/unterminated single-quoted literal at line \d+, offset \d+/);
  }
});

it("src_security: KEV and EPSS from grype land on the finding (GHSA match: on the related CVE), EPSS moves without re-delivering the row", async () => {
  const { store, rows } = fakeStore();
  const kev = { cve: "CVE-2024-0002", dateAdded: "2026-10-26", knownRansomwareCampaignUse: "Unknown" };
  const grypeJson = (epss: number) => ({
    matches: [
      { ...match("openssl", "3.0.1", "CVE-2024-0002", "/a"), vulnerability: { ...match("x", "1", "CVE-2024-0002", "/a").vulnerability, knownExploited: [kev], epss: [{ cve: "CVE-2024-0002", epss, percentile: 0.97, date: "2026-11-22" }] } },
      { ...match("lodash", "4.17.20", "GHSA-aaaa-bbbb-cccc", "/b"), relatedVulnerabilities: [{ id: "CVE-2021-23337", knownExploited: [{ cve: "CVE-2021-23337", dateAdded: "2025-01-02" }, kev], epss: [{ epss: 0.2, percentile: 0.9 }, { epss: 0.5, percentile: 0.95 }] }] },
      { ...match("zlib", "1.2.11", "CVE-2022-37434", "/c"), vulnerability: { ...match("x", "1", "CVE-2022-37434", "/c").vulnerability, ...(epss === 0.4 ? { epss: [{ epss: 0.3, percentile: 0.8 }] } : {}) } },
    ],
  });
  let epss = 0.4;
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async () => ({ finishedAt: new Date(Date.now() - 1000), targets: parseTargets("image:x\tx.json\t\t", "/sbom"), imagesComplete: true }),
    grype: async () => grypeJson(epss),
  };
  expect(await scanPass(store, deps)).toBe(3);
  expect(rows.get("image:x|openssl|3.0.1|CVE-2024-0002")).toMatchObject({ kev: true, kev_added: "2026-10-26", epss: 0.4, epss_percentile: 0.97 });
  expect(rows.get("image:x|lodash|4.17.20|GHSA-aaaa-bbbb-cccc")).toMatchObject({ kev: true, kev_added: "2025-01-02", epss: 0.5, epss_percentile: 0.95 });
  expect(rows.get("image:x|zlib|1.2.11|CVE-2022-37434")).toMatchObject({ kev: null, kev_added: null, epss: 0.3, epss_percentile: 0.8 });
  epss = 0.45; // a daily EPSS move updates the score but is not a change worth re-delivering
  expect(await scanPass(store, deps)).toBe(0);
  expect(rows.get("image:x|openssl|3.0.1|CVE-2024-0002")?.epss).toBe(0.45);
  expect(rows.get("image:x|zlib|1.2.11|CVE-2022-37434")).toMatchObject({ epss: null, epss_percentile: null }); // grype dropped the score: cleared
});

it("zero wire: the feed's briefings become rows with their CVE ids and exploitation sentences", () => {
  const item = (guid: string, title: string, body: string) =>
    `<item><title>${title}</title><link>https://radar.cloudflare.com/zero-wire/${guid}</link><guid isPermaLink="false">${guid}</guid><pubDate>Thu, 19 Nov 2026 00:00:00 GMT</pubDate><description>Prioritize patching. It&apos;s bad.</description><content:encoded><![CDATA[${body}]]></content:encoded></item>`;
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>${item("a@2026-11-19", "phpAfterShell", "<p>CVE-2026-126714 and CVE-2026-129289 affect PHP. CISA added CVE-2026-126714 to its Known Exploited Vulnerabilities catalog. Upgrade.</p>")}${item("b@2026-11-18", "WordPress flaw", "<p>No CVE has been assigned. No source reports exploitation in the wild.</p>")}</channel></rss>`;
  const [a, b] = parseFeed(xml);
  expect(a).toMatchObject({ guid: "a@2026-11-19", title: "phpAfterShell", summary: "Prioritize patching. It's bad.", cves: ["CVE-2026-126714", "CVE-2026-129289"], published: new Date("2026-11-19T00:00:00Z") });
  expect(a!.exploitation).toContain("Known Exploited Vulnerabilities");
  expect(b).toMatchObject({ cves: [], exploitation: "No source reports exploitation in the wild." });
  expect(() => parseFeed("<html></html>")).toThrow("not RSS");
  expect(DDL).toContain("src_security.zerowire");
});

it("src_security: a shared image key whose second SBOM failed keeps the target unverified", async () => {
  // The two SBOMs are one inventory, so a member that could not be read means the inventory is partial: the target is
  // recorded as failed rather than reconciled from the half that read, which would resolve the failed half's findings.
  const { store, rows, runs } = fakeStore();
  const target = "image:sha256:index";
  const sboms: Record<string, unknown> = { "one.json": { matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] } };
  const now = Date.parse("2026-11-25T00:00:00Z");
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets(`${target}\tone.json\t\t\n${target}\t-\tdocker save: no room\t`, "/sbom"), imagesComplete: true }),
    grype: async (f: string) => sboms[f.split("/").pop()!],
    now: () => now,
  };

  const { failure } = await runSecurityPass(store, { scan: deps, auditor: async () => 0, zerowire: async () => 0 });
  expect(failure).toBeInstanceOf(Error);
  expect(runs.filter((x) => x.scope === target)).toHaveLength(1);
  expect(runs.find((x) => x.scope === target)?.error).toMatch(/no room/);
});

// Node's execFile rejection: the message names the argv, and stderr, code and signal sit beside it.
const execFailure = (stderr: string, extra: { code?: number | null; signal?: string | null } = {}) =>
  Object.assign(new Error("Command failed: grype sbom:/sbom/current/host.json -o json -q"), { stderr, code: 1, signal: null, ...extra });

it("src_security: a grype non-zero exit records the stderr tail, exit code and SBOM size on the target", async () => {
  const { store, runs } = fakeStore();
  const root = mkdtempSync(join(tmpdir(), "scanner-grype-"));
  const sbom = join(root, "host.json");
  writeFileSync(sbom, "x".repeat(2 * 1024 * 1024));
  writeFileSync(join(root, "other.json"), "x");
  const now = Date.parse("2026-12-07T10:37:00Z");
  let calls = 0;
  // A long stderr: only its tail fits beside the facts, and the tail is what names the cause.
  const noise = `STDERR HEAD ${"noise ".repeat(200)}`;
  const exec = async () => {
    calls++;
    throw execFailure(`${noise}failed to load vulnerability db: the database is corrupt\nsee grype's log for the full trace`);
  };
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets("host\thost.json\t\t\nimage:acme/other:local\tother.json\t\t", root), imagesComplete: true }),
    grype: (f: string, timeoutMs?: number) => grypeScan(f, timeoutMs ?? 45 * 60_000, exec),
    now: () => now,
  };

  // Every target failed, so the pass itself is a total failure; the target's own row still carries the detail.
  const failure = await scanPass(store, deps).catch((err: Error) => err.message);
  // Each target is retried once, and the second failure is the one recorded.
  expect(calls).toBe(4);
  const error = runs.find((r) => r.scope === "host")!.error!;
  expect(error).toMatch(/^grype on host: attempt 2\/2 · exit code 1 · SBOM 2\.0 MB · stderr: .*see grype's log for the full trace$/);
  expect(error).not.toContain("STDERR HEAD");
  expect(error).not.toMatch(/the command failed/);
  expect(error.length).toBeLessThanOrEqual(300 + "grype on host: ".length);
  expect(failure).toMatch(/^failed: no target scanned \(2 targets: /);
  rmSync(root, { recursive: true, force: true });
});

it("src_security: the same grype cause at two SBOM sizes groups as one, not one per tail offset", async () => {
  const { store } = fakeStore();
  const root = mkdtempSync(join(tmpdir(), "scanner-grype-"));
  // The sizes render with different widths, so each stored tail is trimmed to a different offset of the same stderr.
  writeFileSync(join(root, "host.json"), "x".repeat(2 * 1024 * 1024));
  writeFileSync(join(root, "other.json"), "x");
  const now = Date.parse("2026-12-07T10:37:00Z");
  const noise = `STDERR HEAD ${"noise ".repeat(200)}`;
  const exec = async () => { throw execFailure(`${noise}failed to load vulnerability db: the database is corrupt\nsee grype's log for the full trace`); };
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets("host\thost.json\t\t\nimage:acme/other:local\tother.json\t\t", root), imagesComplete: true }),
    grype: (f: string, timeoutMs?: number) => grypeScan(f, timeoutMs ?? 45 * 60_000, exec),
    now: () => now,
  };

  const failure = await scanPass(store, deps).catch((err: Error) => err.message);
  // One cause on two targets, even though the two SBOM sizes leave room for different parts of the tail.
  expect(failure).toMatch(/^failed: no target scanned \(2 targets: 2 /);
  expect(failure).toMatch(/see grype's log for the full trace/);
  rmSync(root, { recursive: true, force: true });
});

it("src_security: a grype failure with no stderr still names its exit status, never \"the command failed\"", async () => {
  const { store, runs } = fakeStore();
  const root = mkdtempSync(join(tmpdir(), "scanner-grype-"));
  writeFileSync(join(root, "host.json"), "x");
  writeFileSync(join(root, "other.json"), "x".repeat(4096));
  const now = Date.parse("2026-12-07T10:37:00Z");
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({ finishedAt: new Date(now - 3_600_000), targets: parseTargets("host\thost.json\t\t\nimage:acme/other:local\tother.json\t\t", root), imagesComplete: true }),
    grype: (f: string, timeoutMs?: number) => grypeScan(f, timeoutMs ?? 45 * 60_000, async () => { throw execFailure("", { code: 137 }); }),
    now: () => now,
  };

  const failure = await scanPass(store, deps).catch((err: Error) => err.message);
  const error = runs.find((r) => r.scope === "host")!.error!;
  expect(error).toMatch(/attempt 2\/2 · exit code 137 · SBOM 1 B/);
  expect(error).not.toMatch(/the command failed/);
  // The sizes differ but the cause is one, so the pass summary groups them rather than listing each size.
  expect(failure).toMatch(/2 targets: 2 exit code 137/);
  // A kill (the OOM case) has no exit code: the signal is what is recorded.
  const killed = await grypeScan(join(root, "host.json"), 60_000, async () => { throw execFailure("", { code: null, signal: "SIGKILL" }); }).catch((err: Error) => err.message);
  expect(killed).toMatch(/signal SIGKILL/);
  rmSync(root, { recursive: true, force: true });
});

it("src_security: grype is retried once only while the call budget can fit it", async () => {
  const root = mkdtempSync(join(tmpdir(), "scanner-grype-"));
  const sbom = join(root, "host.json");
  writeFileSync(sbom, "x");
  let calls = 0;
  const exec = async () => { calls++; throw execFailure("boom"); };
  // The first attempt used the whole budget: the retry is skipped and said so.
  let clock = 0;
  const slow = async () => { calls++; clock += 30_000; throw execFailure("boom"); };
  const skipped = await grypeScan(sbom, 30_000, slow, () => clock).catch((err: Error) => err.message);
  expect(calls).toBe(1);
  expect(skipped).toMatch(/attempt 1\/2 .*retry skipped: 0 ms/);
  // A retry that fits runs once more, and its own failure is the one recorded.
  calls = 0;
  clock = 0;
  const quick = async () => { calls++; clock += 5_000; throw execFailure("boom"); };
  const retried = await grypeScan(sbom, 30_000, quick, () => clock).catch((err: Error) => err.message);
  expect(calls).toBe(2);
  expect(retried).toMatch(/attempt 2\/2/);
  rmSync(root, { recursive: true, force: true });
});

it("src_security: a pass that scanned no target records the failure on its own pass row", async () => {
  // Every listed target was skipped, so nothing was verified: the outer pass row watchers read must carry the failure, with
  // the distinct reasons, instead of reading as a clean pass with nothing to report.
  const { store, runs } = fakeStore();
  const underFloor = "image:acme/board:local";
  const saveFailed = "image:acme/worker:local";
  const grypeOne = "image:acme/one:local";
  const grypeTwo = "image:acme/two:local";
  const now = Date.parse("2026-12-06T10:00:00Z");
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(now - 3_600_000),
      targets: parseTargets([
        `${underFloor}\t-\tskipped: 25 GB free on /out (counting the batch this pass replaces), under the 30 GB floor\t`,
        `${saveFailed}\t-\tdocker image save: no room above the 30 GB floor\t`,
        `${grypeOne}\tone.json\t\t`,
        `${grypeTwo}\ttwo.json\t\t`,
      ].join("\n"), "/sbom"),
      imagesComplete: true,
    }),
    // Node's execFile puts the command and SBOM path first and the tool's diagnostic after: the shared line groups both.
    grype: async () => { throw new Error("Command failed: grype sbom:/sbom/two.json\nDB is locked"); },
    now: () => now,
  };

  const { failure } = await runSecurityPass(store, { scan: deps, auditor: async () => 0, zerowire: async () => 0 });
  expect(String(failure)).toMatch(/no target scanned/);
  const pass = runs.find((r) => r.scope === "pass")!;
  expect(pass.error).toMatch(/^failed: no target scanned \(4 targets: 2 DB is locked, 1 under the 30 GB floor, 1 docker image save/);
  // Per-target rows are unchanged: one error row per listed target, never the pass's own text.
  expect(runs.filter((r) => r.scope !== "pass" && r.scope !== "sbom-batch").map((r) => r.scope).sort()).toEqual([underFloor, saveFailed, grypeOne, grypeTwo].sort());
  for (const target of [underFloor, saveFailed, grypeOne, grypeTwo]) {
    const rows = runs.filter((r) => r.scope === target);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.error).not.toMatch(/no target scanned/);
  }
});

it("src_security: a partial pass that scanned one target keeps the pass row's error NULL", async () => {
  // One clean scan is a real pass even when another target failed: only a total failure is the pass's own failure.
  const { store, runs } = fakeStore();
  const clean = "image:acme/board:local";
  const failed = "image:acme/worker:local";
  const now = Date.parse("2026-12-06T10:00:00Z");
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(now - 3_600_000),
      targets: parseTargets(`${clean}\tboard.json\t\t\n${failed}\t-\tdocker image save: no room\t`, "/sbom"),
      imagesComplete: true,
    }),
    grype: async () => ({ matches: [match("openssl", "3.0.1", "CVE-2024-0001", "/var/lib/dpkg/status")] }),
    now: () => now,
  };

  const { written } = await runSecurityPass(store, { scan: deps, auditor: async () => 0, zerowire: async () => 0 });
  expect(written).toBe(1);
  expect(runs.find((r) => r.scope === "pass")).toMatchObject({ error: null });
  expect(runs.find((r) => r.scope === failed)?.error).toMatch(/no room/);
});

it("src_security: a target that keeps failing moves behind one the budget never reached", async () => {
  // The failing target has the oldest syncedAt, so sorting on syncs alone retries it first every pass and can keep a target
  // behind the deadline from ever being scanned. An attempt has to count like a sync: the untouched target then goes first.
  const { store, scopes } = fakeStore();
  const now = Date.parse("2026-12-06T10:00:00Z");
  const day = 86_400_000;
  const failing = "image:acme/failing:local";
  const healthy = "image:acme/healthy:local";
  scopes.set(failing, { baselined: true, cursor: null, syncedAt: now - 5 * day });
  scopes.set(healthy, { baselined: true, cursor: null, syncedAt: now - 4 * day });
  const order: string[] = [];
  let listed = [`${failing}\tf.json\t\t`];
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(now - 3_600_000),
      targets: parseTargets(listed.join("\n"), "/sbom"),
      imagesComplete: true,
    }),
    grype: async (f: string) => {
      order.push(f.split("/").pop()!);
      if (f.endsWith("f.json")) throw new Error("Command failed: grype\nDB is locked");
      return { matches: [] };
    },
    now: () => now,
  };
  // Its failed attempt is recorded, though its syncedAt stays five days old.
  await scanPass(store, deps).catch(() => undefined);
  expect(order).toEqual(["f.json"]);
  // A fresh batch lists both; the healthy, never-attempted target now sorts ahead of the just-attempted failure.
  listed = [`${failing}\tf.json\t\t`, `${healthy}\th.json\t\t`];
  order.length = 0;
  await scanPass(store, deps).catch(() => undefined);
  expect(order).toEqual(["h.json", "f.json"]);
});

it("src_security: a total CVE failure still runs the App Auditor and Zero Wire passes and records no synced pass", async () => {
  // The CVE pass's failure is its own pass row's; the passes after it are independent and must still run and record their rows.
  const { store, runs, scopes } = fakeStore();
  const now = Date.parse("2026-12-06T10:00:00Z");
  const called: string[] = [];
  const { failure } = await runSecurityPass(store, {
    scan: {
      dbUpdate: async () => undefined,
      readBatch: async (): Promise<Batch> => ({
        finishedAt: new Date(now - 3_600_000),
        targets: parseTargets("host\t-\tsyft exited 1\t", "/sbom"),
        imagesComplete: true,
      }),
      grype: async () => ({ matches: [] }),
      now: () => now,
    },
    auditor: async () => { called.push("auditor"); return 1; },
    zerowire: async () => { called.push("zerowire"); return 2; },
  });

  expect(called).toEqual(["auditor", "zerowire"]);
  expect(String(failure)).toMatch(/no target scanned/);
  expect(runs.find((r) => r.scope === "pass")?.error).toMatch(/no target scanned/);
  expect(runs.find((r) => r.scope === "host")?.error).toMatch(/syft exited 1/);
  // A failed pass is not recorded as synced: the next tick retries it.
  expect(scopes.has("pass")).toBe(false);
});

it("src_security: a total CVE failure keeps the writes its out-of-scope retirements committed", async () => {
  // The pass row is failed, but an out-of-scope target it retired already committed: its writes still count for the
  // scan_done event, which is the only wake a consumer gets for them.
  const { store, rows, runs } = fakeStore();
  const scoped = "image:acme/product:local";
  const failed = "image:acme/bad:local";
  const now = Date.parse("2026-12-06T10:00:00Z");
  await store.upsert({ name: "finding", key: ["target", "package", "version", "vuln_id"], cols: { target: "text", package: "text", version: "text", vuln_id: "text", present: "boolean", resolved_at: "timestamptz", resolved_reason: "text", out_of_scope_reason: "text", tool: "text", url: "text" }, tracked: [] } as never, { target: scoped, package: "zlib", version: "1.2.11", vuln_id: "CVE-2022-37434", tool: "grype", present: true, resolved_at: null, resolved_reason: null, out_of_scope_reason: null, url: null }, { baseline: true });
  const deps = {
    dbUpdate: async () => undefined,
    readBatch: async (): Promise<Batch> => ({
      finishedAt: new Date(now - 3_600_000),
      targets: parseTargets(`${scoped}\t-\t\t\tproduct: shipped by the product\n${failed}\t-\tdocker save: no room\t`, "/sbom"),
      imagesComplete: true,
    }),
    grype: async () => ({ matches: [] }),
    now: () => now,
  };

  const { written, failure } = await runSecurityPass(store, { scan: deps, auditor: async () => 0, zerowire: async () => 0 });
  expect(String(failure)).toMatch(/no target scanned/);
  expect(written).toBe(1);
  expect(runs.find((r) => r.scope === "pass")?.error).toMatch(/no target scanned/);
  expect(rows.get(`${scoped}|zlib|1.2.11|CVE-2022-37434`)).toMatchObject({ present: false, out_of_scope_reason: "product: shipped by the product" });
});
