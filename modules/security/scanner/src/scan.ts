// src_security writer (shared sources): CVE findings for everything we run. No LLM.
// The inventory (SBOMs) is made on the host by ops/security-sbom.sh, which needs the Docker socket and root filesystem this service never gets. This service only
// matches those SBOMs against grype's database and keeps one row per (target, package, version, vuln_id). How a pass settles findings and retires images: modules/security/README.md.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ZEROWIRE_DDL } from "./zerowire.js";
import { capText, tableDdl, type Row, type SourceStore, type Table } from "@aidenhq/sdk/source-store";

export const FINDING: Table = {
  name: "finding",
  key: ["target", "package", "version", "vuln_id"],
  cols: {
    target: "text", package: "text", version: "text", vuln_id: "text", finding_id: "text", target_kind: "text", tool: "text",
    pkg_type: "text", purl: "text", locations: "text[]", severity: "text", cvss: "real", fixed_version: "text", fix_state: "text",
    aliases: "text[]", title: "text", description: "text", url: "text", present: "boolean", resolved_at: "timestamptz", resolved_reason: "text", last_seen: "timestamptz",
    kev: "boolean", kev_added: "date", epss: "real", epss_percentile: "real", out_of_scope_reason: "text", resolved_excluded_roots: "text[]",
  },
  tracked: ["severity", "fixed_version", "fix_state", "present", "kev", "out_of_scope_reason"],
  scope: "target",
  url: "url",
  search: ["package", "vuln_id", "title", "description"],
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const DDL = `${tableDdl("src_security", FINDING)}
CREATE TABLE IF NOT EXISTS src_security.scan_attempt (
  target text PRIMARY KEY,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS resolved_reason text;
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS kev boolean;
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS kev_added date;
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS epss real;
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS epss_percentile real;
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS out_of_scope_reason text;
-- The syft --exclude patterns the pass that settled this row as absent was given, so a repair can tell "resolved by a scan that
-- covered the root" (a verified fix, left alone) from "resolved by a scan that never looked there" (scope loss, re-settled).
-- An empty array means that scan excluded nothing; null predates the column, and those rows the excluded-root repair re-settles once.
ALTER TABLE src_security.finding ADD COLUMN IF NOT EXISTS resolved_excluded_roots text[];
-- Historical retired rows: only retireTarget writes these three resolved_reason shapes, so they are safely backfilled once.
-- The backfill re-delivers each row as a real change (new seq, one change row) so Security Watch's cursor-based triage reaches
-- tasks it closed under the old rule; a plain UPDATE would leave seq unchanged and the correction invisible.
WITH backfilled AS (
  UPDATE src_security.finding SET out_of_scope_reason = resolved_reason, baseline = false, ingested_at = now(), seq = nextval('src_meta.seq')
   WHERE out_of_scope_reason IS NULL AND present = false AND resolved_reason IS NOT NULL
     AND (resolved_reason LIKE 'retired:%' OR resolved_reason LIKE 'covered by replacement %' OR resolved_reason LIKE 'gone: replacement %')
  RETURNING target, package, version, vuln_id, out_of_scope_reason, url
)
INSERT INTO src_security.change (entity, entity_id, scope, field, old_value, new_value, url)
SELECT 'finding', target || '/' || package || '/' || version || '/' || vuln_id, target, 'out_of_scope_reason', NULL, out_of_scope_reason, url FROM backfilled;
CREATE INDEX IF NOT EXISTS finding_present ON src_security.finding (target, tool) WHERE present;
-- Security Watch's verdicts (apps-mcp finding_verdict writes them as the warehouse superuser). at_* is the finding as the
-- verdict saw it: the view shows the verdict only while severity, fix and presence still match, so a changed finding is open again.
CREATE TABLE IF NOT EXISTS src_security.verdict (
  finding_id text PRIMARY KEY, verdict text NOT NULL, reason text NOT NULL, by_agent text NOT NULL, decided_at timestamptz NOT NULL DEFAULT now(),
  at_severity text, at_fixed_version text, at_fix_state text, at_present boolean
);
CREATE OR REPLACE VIEW src_security.findings AS
  SELECT f.finding_id, target, target_kind, tool, package, version, pkg_type, purl, locations, vuln_id, aliases, severity, cvss, fixed_version, fix_state,
    title, description, url, present, resolved_at, last_seen, first_seen_at AS first_seen, ${common}, tsv,
    d.verdict, d.reason AS verdict_reason, d.by_agent AS verdict_by, d.decided_at AS verdict_at, f.resolved_reason, f.kev, f.kev_added, f.epss, f.epss_percentile, f.out_of_scope_reason
  FROM src_security.finding f LEFT JOIN src_security.verdict d ON d.finding_id = f.finding_id
    AND d.at_severity IS NOT DISTINCT FROM f.severity AND d.at_fixed_version IS NOT DISTINCT FROM f.fixed_version
    AND d.at_fix_state IS NOT DISTINCT FROM f.fix_state AND d.at_present IS NOT DISTINCT FROM f.present
    AND (d.verdict <> 'not-affected' OR d.decided_at > now() - interval '30 days');
COMMENT ON VIEW src_security.findings IS 'Vulnerabilities in what we run, one row per (target, package, version, vuln_id). target: host (the VM''s OS packages, kernel, Docker, Node), image:<ref> (a running container image), repo:product, repo:instance, app:<name> (an app''s deployed source). tool grype = a known CVE/GHSA matched against the inventory (severity critical|high|medium|low|negligible|unknown; fixed_version and fix_state fixed|not-fixed|wont-fix|unknown); tool app-auditor = AppSec''s App Auditor vibe audit of an app repo (no fixed_version). finding_id = stable short id (use it in task markers). present false = no longer found by a scan of that same target or settled when the target was retired; out_of_scope_reason names why the target left the scan batch (retired with no replacement, covered by a replacement, gone from a replacement, or product: a product target this install does not scan, since its fixes arrive by upgrading) and such a row is NOT resolved even though present false; present false with out_of_scope_reason null is resolved (resolved_at set, resolved_reason null for a clean scan, or the replacement when retired); a target absent from a pass keeps present = true with an ingest_run row saying its findings are unverified, unless it is a retired image target in a batch that listed every running and configured image (then its ingest_run row says retired: settled against the replacement scanned this pass, or, when nothing runs it and no configured image names it, with no replacement). first_seen / last_seen = when our scans first and last saw it. verdict (confirmed|not-affected, with verdict_reason, verdict_by, verdict_at) = Security Watch''s review of this finding as it stands now; null = not reviewed, or the finding changed since, or a not-affected verdict is over 30 days old. kev = CISA lists it as exploited in the wild (true, else null; kev_added = the date CISA added it); epss = FIRST''s probability (0 to 1) it is exploited in the next 30 days and epss_percentile its rank among all CVEs (both refresh daily; an epss of 0.1 or more is high). Both come from grype''s database; null on app-auditor rows. Changes (severity, fix, present, kev, out_of_scope_reason): src_security.changes.';
CREATE OR REPLACE VIEW src_security.changes AS
  SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_security.change;
COMMENT ON VIEW src_security.changes IS 'Finding changes after first sight: field severity, fixed_version, fix_state, kev, present (false = no longer present, true = back) or out_of_scope_reason (set = the target left the scan batch; consult present: a row with out_of_scope_reason is not resolved). scope = the target; entity_id = target/package/version/vuln_id.';
GRANT SELECT ON src_security.findings, src_security.changes TO agents_open;\n${ZEROWIRE_DDL}`;

export const findingId = (target: string, pkg: string, version: string, vuln: string) =>
  createHash("sha256").update(`${target}|${pkg}|${version}|${vuln}`).digest("hex").slice(0, 16);

const kindOf = (target: string) => (target === "host" ? "host" : target.split(":")[0] ?? "other");
const SEVERITIES = ["critical", "high", "medium", "low", "negligible", "unknown"];
const severity = (s: unknown) => (SEVERITIES.includes(String(s ?? "").toLowerCase()) ? String(s).toLowerCase() : "unknown");

type Exploitation = { kev: true | null; kev_added: string | null; epss: number | null; epss_percentile: number | null };

/** KEV and EPSS from a match's vulnerability and its related ones (a GHSA match carries them on the CVE): earliest KEV date, highest EPSS with its percentile. */
function exploitation(vulns: any[]): Exploitation {
  const kevs = vulns.flatMap((x) => (Array.isArray(x?.knownExploited) ? x.knownExploited : []));
  const dates = kevs.map((k) => String(k?.dateAdded ?? "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const epss = vulns.flatMap((x) => (Array.isArray(x?.epss) ? x.epss : [])).filter((e) => Number.isFinite(Number(e?.epss ?? NaN)));
  const top = epss.sort((a, b) => Number(b.epss) - Number(a.epss))[0];
  return { kev: kevs.length ? true : null, kev_added: dates[0] ?? null, epss: top ? Number(top.epss) : null, epss_percentile: top && Number.isFinite(Number(top.percentile)) ? Number(top.percentile) : null };
}

function mergeExploitation(a: Exploitation, b: Exploitation): Exploitation {
  const dates = [a.kev_added, b.kev_added].filter(Boolean).sort() as string[];
  const hi = (b.epss ?? -1) > (a.epss ?? -1) ? b : a;
  return { kev: a.kev || b.kev, kev_added: dates[0] ?? null, epss: hi.epss, epss_percentile: hi.epss_percentile };
}

function parseGrype(target: string, out: any): Row[] {
  if (!Array.isArray(out?.matches)) throw new Error("grype output has no matches array");
  const rows = new Map<string, Row>();
  for (const m of out.matches) {
    const v = m?.vulnerability ?? {};
    const a = m?.artifact ?? {};
    if (!v.id || !a.name) continue;
    const pkg = String(a.name);
    const version = String(a.version ?? "");
    const key = `${pkg}|${version}|${v.id}`;
    const paths: string[] = (a.locations ?? []).map((l: any) => String(l?.path ?? "")).filter(Boolean);
    const related: any[] = Array.isArray(m.relatedVulnerabilities) ? m.relatedVulnerabilities : [];
    const x = exploitation([v, ...related]);
    const prev = rows.get(key);
    if (prev) {
      Object.assign(prev, mergeExploitation(prev as unknown as Exploitation, x));
      prev.locations = [...new Set([...(prev.locations as string[]), ...paths])].sort().slice(0, 20);
      continue;
    }
    const scores = [v, ...related].flatMap((x) => (x?.cvss ?? []).map((c: any) => Number(c?.metrics?.baseScore))).filter(Number.isFinite);
    rows.set(key, {
      target, package: pkg, version, vuln_id: String(v.id), finding_id: findingId(target, pkg, version, String(v.id)), target_kind: kindOf(target), tool: "grype",
      pkg_type: a.type ?? null, purl: a.purl ?? null, locations: [...new Set(paths)].sort().slice(0, 20), severity: severity(v.severity),
      cvss: scores.length ? Math.max(...scores) : null, fixed_version: (v.fix?.versions ?? []).join(", ") || null, fix_state: v.fix?.state ?? null,
      aliases: [...new Set(related.map((r) => String(r?.id ?? "")).filter((id) => id && id !== v.id))].sort(), title: null,
      description: capText(v.description || related.find((r) => r?.description)?.description || null, 1000).text,
      url: v.dataSource || v.urls?.[0] || related[0]?.dataSource || null, present: true, resolved_at: null, resolved_reason: null, out_of_scope_reason: null, resolved_excluded_roots: null, ...x,
    });
  }
  return [...rows.values()];
}

/** Writes one clean scan of a target for one tool: its rows present, earlier present rows now gone marked present = false, and last_seen bumped outside upsert (a daily re-sighting must not re-deliver the row to source_new). */
async function syncTarget(store: SourceStore, target: string, tool: string, rows: Row[], now = new Date(), fresh = true, excludedRoots: string[] = []): Promise<number> {
  let written = 0;
  const seen = new Set<string>();
  for (const { epss: _e, epss_percentile: _p, ...r } of rows) {
    seen.add(`${r.package}|${r.version}|${r.vuln_id}`);
    if ((await store.upsert(FINDING, r, { baseline: false })) !== "same") written++;
  }
  // EPSS moves daily: written outside upsert (like last_seen) so it doesn't re-deliver every row to source_new.
  const scored = rows; // null clears a score grype no longer supplies
  if (scored.length)
    await store.pool.query(
      `UPDATE src_security.finding f SET epss = n.epss, epss_percentile = n.pct
       FROM unnest($3::text[], $4::text[], $5::text[], $6::real[], $7::real[]) AS n(package, version, vuln_id, epss, pct)
       WHERE f.target = $1 AND f.tool = $2 AND f.package = n.package AND f.version = n.version AND f.vuln_id = n.vuln_id
         AND (f.epss IS DISTINCT FROM n.epss OR f.epss_percentile IS DISTINCT FROM n.pct)`,
      [target, tool, scored.map((r) => r.package), scored.map((r) => r.version), scored.map((r) => r.vuln_id), scored.map((r) => r.epss), scored.map((r) => r.epss_percentile)],
    );
  written += await resolveGone(store, target, tool, seen, now, fresh, excludedRoots);
  await store.pool.query(`UPDATE src_security.finding SET last_seen = $3 WHERE target = $1 AND tool = $2 AND present`, [target, tool, now]);
  return written;
}

async function resolveGone(store: SourceStore, target: string, tool: string, keep: Set<string>, now: Date, fresh: boolean, excludedRoots: string[]): Promise<number> {
  // A fresh clean scan of this target is proof for every row it does not report, including a row a previous pass settled out of scope: the target came back and no longer carries it. A stale batch settles only present rows, as before.
  // A resolved row is re-selected for repair (bound $4) when it is a clean-scan resolution (`resolved_reason`, `out_of_scope_reason` null) with a known
  // location: a disappearance under a root this pass excludes is scope loss, and one whose settling scan never carried the covering root
  // (`resolved_excluded_roots` lacks it, or predates that record) was settled while the root was uncovered, so it is repaired to scope loss too.
  const cur = await store.pool.query(
    `SELECT package, version, vuln_id, locations, present, out_of_scope_reason, resolved_excluded_roots, url FROM src_security.finding
      WHERE target = $1 AND tool = $2
        AND (present OR ($3 AND out_of_scope_reason IS NOT NULL)
          OR ($3 AND $4 AND out_of_scope_reason IS NULL AND resolved_reason IS NULL AND cardinality(locations) > 0))`,
    [target, tool, fresh, fresh && excludedRoots.length > 0],
  );
  let n = 0;
  for (const r of cur.rows) {
    if (keep.has(`${r.package}|${r.version}|${r.vuln_id}`)) continue;
    const locations = rowLocations(r);
    const roots = [...excludedRoots].sort();
    // A clean-scan resolution this pass would rewrite, unless its settling scan did not exclude the root covering the row: then
    // the absence was observed and the fix verified, so it is left as it was (null predates the record and is repaired once).
    const excluded = excludedReason(target, locations, excludedRoots);
    const verifiedUnderCoverage = !r.present && r.resolved_excluded_roots != null && excludedReason(target, locations, r.resolved_excluded_roots) == null;
    if (excluded && !verifiedUnderCoverage) {
      // Scope loss, not remediation: the same settled shape and tracked transitions retireTarget writes. A row being repaired keeps its original resolved_at.
      if (!r.present && r.out_of_scope_reason === excluded) continue;
      const settled = await store.upsert(
        FINDING,
        { target, package: r.package, version: r.version, vuln_id: r.vuln_id, present: false, ...(r.present ? { resolved_at: now } : {}), resolved_reason: excluded, out_of_scope_reason: excluded, resolved_excluded_roots: roots, url: r.url },
        { baseline: false },
      );
      if (settled !== "same") n++;
      continue;
    }
    // A row re-selected for repair that stays resolved (outside the roots, or a fix verified under coverage): leave that resolution alone.
    if (!r.present && r.out_of_scope_reason == null) continue;
    if ((await store.upsert(FINDING, { target, package: r.package, version: r.version, vuln_id: r.vuln_id, present: false, resolved_at: now, resolved_reason: null, out_of_scope_reason: null, resolved_excluded_roots: roots }, { baseline: false })) !== "same") n++;
  }
  return n;
}

/** syft's `--exclude` patterns are relative to the scan root (`./home/**`), so compare them with a finding's path made root-relative too. */
const excludedBy = (path: string, pattern: string): boolean => {
  const glob = pattern.replace(/^\.\//, "");
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*")}$`);
  return re.test(path.replace(/^\.?\//, ""));
};

/**
 * Why a finding a clean scan no longer reports may simply have been under a root the writer excluded (syft never looked there), or null when the row names no
 * locations or any location sits outside every excluded root: that disappearance is a real absence.
 */
function excludedReason(target: string, locations: string[], excludedRoots: string[]): string | null {
  if (!excludedRoots.length || !locations.length) return null;
  if (!locations.every((p) => excludedRoots.some((root) => excludedBy(p, root)))) return null;
  const covering = excludedRoots.filter((root) => locations.some((p) => excludedBy(p, root)));
  const shown = covering.map((root) => (root.startsWith("./") ? `/${root.slice(2)}` : root));
  return `out of scope: ${shown.join(", ")} ${covering.length === 1 ? "is" : "are"} excluded from the ${target} scan`;
}

/** Retired image targets and the live target that replaced them: cross-repository renames (Slack, codehost, MCP) only, since nothing in a batch shows which repository took over another. A tag renamed in the same repository needs no entry. */
const RETIRED_TARGETS: Readonly<Record<string, string>> = {
  "image:aidenhq/channel-slack-slack:local": "image:aidenhq/slack-live:local",
  "image:aidenhq/codehost-github-codehost-github:local": "image:aidenhq/github-github:local",
  "image:aidenhq/github-codehost-github:local": "image:aidenhq/github-github:local",
  "image:aidenhq/github-mcp:local": "image:aidenhq/github-github:local",
  "image:aidenhq/computer-engineer:793c5d759a52": "image:aidenhq/computer-engineer:4e7b73eb627d",
  "image:aidenhq/computer-agent-base:e22cc951334c": "image:aidenhq/computer-agent-base:cb94c7b36572",
  "image:app-roadmap-keeper-app": "image:app-roadmap-keeper/app",
  "image:sha256:1beb013da1202abe6cf6e05c8083c28b9dfbc6018db2013b2f5e8f480467c843": "image:aidenhq/github-github:local",
  "image:sha256:c0639aab7ed2094796afcfc54dbc44112078e713391a75bd4df0c4be19d2cdee": "image:aidenhq/github-github:local",
};

export interface Batch {
  finishedAt: Date | null; // null: no batch yet
  targets: {
    target: string; file?: string; error?: string; commit?: string; outOfScope?: string; excludedRoots?: string[];
  }[]; // commit: the checkout's git HEAD; outOfScope: why the writer deliberately left it unscanned; excludedRoots: the syft --exclude patterns its scan was given
  // True only for a batch whose writer listed every configured image as well as every running one: absence proves an image retired only then.
  imagesComplete?: boolean;
  // Its SBOM files' paths are valid only while this is open (readSbomBatch pins one generation); the pass closes it.
  close?: () => void;
}

export function parseTargets(text: string, dir: string, path = (f: string) => join(dir, f)): Batch["targets"] {
  return text.split("\n").filter(Boolean).map((line) => {
    const [target = "", f = "", error = "", commit = "", outOfScope = "", excluded = ""] = line.split("\t");
    const excludedRoots = parseExcludedRoots(excluded);
    return {
      target,
      ...(f && f !== "-" ? { file: path(f) } : {}),
      ...(error ? { error } : {}),
      ...(commit ? { commit } : {}),
      ...(outOfScope ? { outOfScope } : {}),
      ...(excludedRoots.length ? { excludedRoots } : {}),
    };
  }).filter((t) => t.target);
}

/** The sixth column's JSON array, as the writer emits it: a line written before that column, or a malformed one, names no excluded roots. */
function parseExcludedRoots(text: string): string[] {
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
  } catch {
    return [];
  }
}

/**
 * One batch generation, read through a single handle on its directory: the index, the completeness marker and every SBOM file come from the generation
 * current/ named when this opened it. The writer swaps current/ between passes (old one to prev/) and then deletes prev/, so re-opening per file could read
 * one generation's target list beside another's SBOMs, and a rename alone would still lose the files to the unlink. Each SBOM file is opened here too and
 * handed out as its own /proc/<pid>/fd/<n> path, so the pass reads the generation it opened even after the writer removes it; all handles close with the batch.
 * With no batch at all, targets are empty (the caller reports the missing batch).
 */
export function readSbomBatch(dir: string): Batch {
  let fd: number;
  try {
    fd = openSync(dir, "r");
  } catch {
    return { finishedAt: null, targets: [] };
  }
  const pinned = new Map<string, number>();
  const close = () => {
    for (const f of pinned.values()) {
      try {
        closeSync(f);
      } catch {
        // ignore: a handle closed by a failed open is not an error
      }
    }
    closeSync(fd);
  };
  // Each SBOM file gets its own handle while the directory handle still names this generation: the writer's swap only renames, but its reclaim and the
  // end-of-pass swap unlink the tree, and a path through the directory would then hit ENOENT for every later target of the pass.
  const pinFile = (name: string): string => {
    const have = pinned.get(name);
    if (have !== undefined) return fdPath(have);
    let f: number;
    try {
      f = openSync(viaDir(fd, name), "r");
    } catch {
      return viaDir(fd, name); // already removed: the read fails the way it did before, as a missing SBOM
    }
    pinned.set(name, f);
    return fdPath(f);
  };
  let index: string | null;
  let finishedAt: Date | null;
  let imagesComplete: boolean;
  try {
    index = readAt(fd, "targets.tsv");
    finishedAt = statAt(fd, "targets.tsv")?.mtime ?? null;
    imagesComplete = existsAt(fd, "images.complete");
  } catch (err) {
    close();
    throw err;
  }
  if (index == null) {
    close();
    return { finishedAt: null, targets: [] };
  }
  // Opened while the handles are open, so these name the generation the index came from; scanPass closes them once the pass is done.
  return { finishedAt, targets: parseTargets(index, dir, pinFile), imagesComplete, close };
}

function closeBatch(batch: Batch): void {
  try {
    batch.close?.();
  } catch {
    // ignore: a handle already closed by a failed generation read is not an error
  }
}

const viaDir = (fd: number, name: string) => `/proc/${process.pid}/fd/${fd}/${name}`;
const fdPath = (fd: number) => `/proc/${process.pid}/fd/${fd}`;
function readAt(fd: number, name: string): string | null {
  try {
    return readFileSync(viaDir(fd, name), "utf8");
  } catch {
    return null;
  }
}
function statAt(fd: number, name: string): { mtime: Date } | null {
  let f: number;
  try {
    f = openSync(viaDir(fd, name), "r");
  } catch {
    return null;
  }
  try {
    return { mtime: fstatSync(f).mtime };
  } finally {
    closeSync(f);
  }
}
function existsAt(fd: number, name: string): boolean {
  try {
    const f = openSync(viaDir(fd, name), "r");
    closeSync(f);
    return true;
  } catch {
    return false;
  }
}

export interface PassDeps {
  dbUpdate: () => Promise<void>;
  readBatch: () => Promise<Batch>;
  grype: (file: string, timeoutMs?: number) => Promise<unknown>;
  now?: () => number;
  deadlineMs?: number; // the pass stops starting targets after this long (the rest go first next time)
  staleMs?: number; // a batch older than this is reported and resolves nothing
  log?: (msg: string, extra: Record<string, unknown>) => void;
}

export class Skip extends Error {}

/** A total failure with the writes it committed before it: run() records the error, the caller keeps the count. */
export class PassFailure extends Error {
  readonly written: number;
  constructor(message: string, written: number) {
    super(message);
    this.written = written;
  }
}

const ABSENT = "absent from this pass's SBOM inventory: findings unverified";

/** One skip's reason with its target stripped, so the same reason at other targets groups into one count. */
function failureReason(msg: string): string {
  const floor = /under the (\d+) GB floor/.exec(msg);
  if (floor) return `under the ${floor[1]!} GB floor`;
  if (msg.includes(ABSENT)) return ABSENT;
  // "host could not inventory <target>: <why>" and "grype on <target>: <why>" repeat the target the count already names.
  const why = /^(?:host could not inventory|grype on) \S+: (.+)$/s.exec(msg)?.[1] ?? msg;
  // A grype failure leads with the attempt, exit status and SBOM size, which differ per target; the cause after them is what groups.
  // With no stderr there is no cause after them, so the exit status itself is the group.
  const parts = why.split(" · ");
  const grypeFacts = /^attempt \d+\/2$/.test(parts[0] ?? "") && /^SBOM /.test(parts[2] ?? "");
  const cause = grypeFacts
    ? parts.slice(3).filter((p) => !/^retry skipped: /.test(p)).join(" · ").replace(/^stderr: /, "") || parts[1]!
    : why;
  // Node puts "Command failed: <argv>" first and the tool's own diagnostic after it; group on that, not the per-target argv.
  const lines = cause.split("\n").map((l) => l.trim()).filter(Boolean);
  // A quiet failure (a timeout with no stderr) leaves only the argv line: group on the cause, never the SBOM path.
  const diagnostic = lines.find((l) => !/^Command failed:/.test(l)) ?? "the command failed";
  // A grype stderr tail is trimmed from the front to fit its facts, so the same cause at two SBOM sizes starts at a different
  // offset: group on its end, which is the part every tail keeps whole, before the 100-byte display cap.
  if (!grypeFacts) return capText(diagnostic, 100).text ?? "";
  const clean = diagnostic.replace(/\u0000/g, "");
  return clean.length > 100 ? clean.slice(-100) : clean;
}

/** The pass row's failure text: how many targets failed and why, the distinct reasons grouped and truncated. */
function failureSummary(failures: string[]): string {
  const counts = new Map<string, number>();
  for (const f of failures) {
    const why = failureReason(f);
    counts.set(why, (counts.get(why) ?? 0) + 1);
  }
  const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`);
  return `${failures.length} targets: ${capText(parts.join(", "), 300).text ?? ""}`;
}

/** When each target was last attempted, success or failure: the retry order's own clock, so a target that keeps failing does not sort ahead of one the budget never reached. */
async function attemptedAt(store: SourceStore): Promise<Map<string, number>> {
  const r = await store.pool.query<{ target: string; attempted_at: string | Date }>(`SELECT target, attempted_at FROM src_security.scan_attempt`);
  return new Map(r.rows.map((x) => [x.target, new Date(x.attempted_at).getTime()]));
}

async function recordAttempt(store: SourceStore, target: string, now: Date): Promise<void> {
  await store.pool.query(
    `INSERT INTO src_security.scan_attempt (target, attempted_at) VALUES ($1, $2) ON CONFLICT (target) DO UPDATE SET attempted_at = EXCLUDED.attempted_at`,
    [target, now],
  );
}

const NO_REPLACEMENT_REASON = "retired: no container runs this image and no configured image names it";

/** The security pass's own deadline, measured from its start: the 20-minute DB update, the 50-minute start cutoff, and a grouped
 * SBOM's members scanned back to back (a group is reconciled as one inventory, so it must finish whole). It sits above the
 * store's 100-minute default, which assumes one grype call per target; without it a valid grouped scan could be recorded failed
 * before it reconciles. `deadlineMs` reaches this writer only once its `@aidenhq/sdk` pin carries the store's per-pass deadline,
 * so on an older pinned SDK the store ignores it and the pass is unbounded, as it was before. */
export const PASS_DEADLINE_MS = 180 * 60_000;

/** The `run` meta with a deadline. The pinned SDK may predate `deadlineMs` (a newer one honours it and an older one ignores it):
 * typing it through the installed signature keeps this module compiling against either pin. */
type RunMeta = Parameters<SourceStore["run"]>[3];
const runMeta = (base: { commit?: string | null }, deadlineMs: number): RunMeta => ({ ...base, deadlineMs }) as RunMeta;

/** The outer security pass's `run` meta: its own deadline, above the store's default, so a grouped scan is not cut off. */
export const passMeta = (): RunMeta => runMeta({}, PASS_DEADLINE_MS);

/** The repository an `image:` target names: the reference with its platform suffix (`@linux/arm64/v8`), digest and tag removed. Null for a bare image id, which names no repository and can never be a replacement. */
function imageRepository(target: string): string | null {
  const m = /^image:(.+)$/.exec(target);
  if (!m) return null;
  let ref = m[1]!;
  ref = ref.replace(/@.*$/, ""); // the batch's platform suffix, then a digest
  if (/^sha256:[0-9a-f]+$/.test(ref)) return null; // a bare image id names no repository
  const colon = ref.lastIndexOf(":");
  if (colon > ref.lastIndexOf("/")) ref = ref.slice(0, colon);
  return ref || null;
}

/** Whether the batch tried and failed to inventory an image that could be the absent target under another name (the writer picks a container's key from the names its image carries): absence is proof only when every image row in the complete batch scanned cleanly. */
function failedAt(batch: Batch, clean: Map<string, Row[]>): boolean {
  return batch.targets.some((t) => t.target.startsWith("image:") && !t.outOfScope && !clean.has(t.target));
}

const rowLocations = (r: Row): string[] => (Array.isArray(r.locations) ? (r.locations as string[]) : []);

/** One finding seen by two SBOMs of the same target: the union of their locations and the highest exploitation data, so neither scan's evidence is dropped. */
function mergeRow(a: Row, b: Row): Row {
  return {
    ...a,
    locations: [...new Set([...rowLocations(a), ...rowLocations(b)])].sort().slice(0, 20),
    ...mergeExploitation(a as unknown as Exploitation, b as unknown as Exploitation),
  };
}

/**
 * A retired target's present findings, settled against its replacement's rows from the same pass (the replacement's rows stay present; the retired target's become
 * present = false). With no replacement (null), every row is settled with NO_REPLACEMENT_REASON. The settlements and the retired ingest_run row are one transaction,
 * the row written after them, so a target never reads as retired with findings still present; a failure rolls both back and the next pass retries.
 * The change log gets the present -> false entry the shared upsert would have written.
 */
async function retireTarget(store: SourceStore, target: string, replacement: string | null, rows: Row[], now: Date, retiredBecause = NO_REPLACEMENT_REASON): Promise<number> {
  const carried = new Set(rows.map((r) => `${r.package}|${r.version}|${r.vuln_id}`));
  const c = await store.pool.connect();
  try {
    await c.query("BEGIN");
    const cur = await c.query(`SELECT package, version, vuln_id, url FROM src_security.finding WHERE target = $1 AND tool = 'grype' AND present`, [target]);
    const found = cur.rows as { package: string; version: string; vuln_id: string; url: string | null }[];
    for (const r of found) {
      const reason = replacement == null
        ? retiredBecause
        : carried.has(`${r.package}|${r.version}|${r.vuln_id}`)
          ? `covered by replacement ${replacement}: it was scanned in this pass and reports the same package, version and vulnerability`
          : `gone: replacement ${replacement} was scanned in this pass and does not report it`;
      await c.query(
        `UPDATE src_security.finding SET present = false, resolved_at = $4, resolved_reason = $5, out_of_scope_reason = $5, baseline = false, ingested_at = now(), seq = nextval('src_meta.seq')
         WHERE target = $1 AND package = $2 AND version = $3 AND vuln_id = $6`,
        [target, r.package, r.version, now, reason, r.vuln_id],
      );
      await c.query(
        `INSERT INTO src_security.change (entity, entity_id, scope, field, old_value, new_value, url) VALUES ('finding', $1, $2, 'present', 'true', 'false', $3)`,
        [[target, r.package, r.version, r.vuln_id].join("/"), target, r.url],
      );
      // The row left the scan batch: its own tracked transition, so a consumer sees scope loss and not only present -> false.
      await c.query(
        `INSERT INTO src_security.change (entity, entity_id, scope, field, old_value, new_value, url) VALUES ('finding', $1, $2, 'out_of_scope_reason', NULL, $3, $4)`,
        [[target, r.package, r.version, r.vuln_id].join("/"), target, reason, r.url],
      );
    }
    await c.query(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status) VALUES ($1, $2, $3, $4, $5, $6)`, ["security", target, now, found.length, null, "retired"]);
    await c.query("COMMIT");
    return found.length;
  } catch (err) {
    // ignore: the rollback of a failed write; the write's own error is handled around it
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

export async function scanPass(store: SourceStore, d: PassDeps): Promise<number> {
  const now = d.now ?? Date.now;
  const start = now(); // the pass's clock: the store deadline and the scan's budgets are measured from here, DB update included
  await store.migrate(DDL);
  await d.dbUpdate(); // offline or a broken DB download: transient, the whole pass fails and runs again later
  const batch = await d.readBatch();
  try {
    return await scanBatch(store, d, batch, now, start);
  } finally {
    closeBatch(batch);
  }
}

async function scanBatch(store: SourceStore, d: PassDeps, batch: Batch, now: () => number, start: number): Promise<number> {
  d.log?.("sbom batch", { finishedAt: batch.finishedAt?.toISOString() ?? null, targets: batch.targets.map((t) => ({ target: t.target, commit: t.commit ?? null })) });
  const staleMs = d.staleMs ?? 3 * 86_400_000;
  const fresh = !!batch.finishedAt && start - batch.finishedAt.getTime() < staleMs;
  if (!fresh) {
    const why = batch.finishedAt ? `SBOM batch is from ${batch.finishedAt.toISOString()}: is the host timer (aidenhq-security-sbom.timer) running?` : "no SBOM batch yet: run ops/security-sbom.sh on the host (operator step)";
    // ignore: run() records the failure it is given; its rethrow is the expected signal
    await store.run("security", "sbom-batch", async () => { throw new Error(why); }).catch(() => undefined);
  }
  const clean = new Map<string, Row[]>(); // targets scanned cleanly this pass, with the rows that scan wrote
  const synced = await store.scopesByPrefix("");
  const attempted = await attemptedAt(store);
  // Least recently touched first, an attempt counting like a sync: a target that failed keeps its old syncedAt, so sorting on syncs alone would keep retrying it first and starve the targets the budget never reached.
  const touched = (t: string) => Math.max(attempted.get(t) ?? 0, synced.get(t)?.syncedAt ?? 0);
  const order = [...batch.targets].sort((a, b) => touched(a.target) - touched(b.target));
  // A batch can list several SBOMs for one target (two containers on one image index, or a configured tag naming what a container runs): reconciled as one inventory, since syncing each as a full scan would resolve the other's findings as gone; a failed member leaves the target unverified.
  const groups = new Map<string, Batch["targets"]>();
  for (const t of order) groups.set(t.target, [...(groups.get(t.target) ?? []), t]);
  let written = 0;
  // A listed target this pass skipped or failed, and a present target the batch did not list: both carry their reason here.
  const skipped: string[] = [];
  const absent: string[] = [];
  // The budget bounds starting work; a group starts as one unit and must run to completion, because a partial inventory would
  // resolve findings the missing member still reports. Every grype call gets only the time left to the pass deadline, so a
  // grouped scan cannot be carried past it, and a member that cannot fit ends the group (recorded failed, retried whole).
  const cutoff = Math.min(d.deadlineMs ?? 50 * 60_000, 50 * 60_000);
  for (const [target, members] of groups) {
    if (now() - start > cutoff) break;
    // A target the writer left out of scope on purpose: its present findings retire with that reason, and nothing is scanned.
    const outOfScope = members.find((t) => t.outOfScope)?.outOfScope;
    if (outOfScope) {
      written += await retireTarget(store, target, null, [], new Date(now()), outOfScope);
      continue;
    }
    // Recorded before the scan, so an attempt that fails (or hangs to the deadline) still moves behind unattempted targets on the next pass.
    await recordAttempt(store, target, new Date(now()));
    try {
      written += await store.run("security", target, async () => {
        const byKey = new Map<string, Row>();
        for (const t of members) {
          if (t.error || !t.file) throw new Skip(`host could not inventory ${target}: ${t.error ?? "no SBOM"}`);
          // The whole group must fit: a call started with too little left would be cut off and its members discarded.
          const left = PASS_DEADLINE_MS - (now() - start);
          if (left < 1_000) throw new Skip(`SBOM group for ${target} ran past the pass's ${Math.round(PASS_DEADLINE_MS / 60_000)}-minute deadline; not reconciled, so it is retried whole next pass`);
          let rows: Row[];
          try {
            rows = parseGrype(target, await d.grype(t.file, Math.min(45 * 60_000, left)));
          } catch (err) {
            throw new Skip(`grype on ${target}: ${String((err as Error).message ?? err).slice(0, 300)}`);
          }
          for (const r of rows) {
            const k = `${r.package}|${r.version}|${r.vuln_id}`;
            const prev = byKey.get(k);
            byKey.set(k, prev ? mergeRow(prev, r) : r);
          }
        }
        const rows = [...byKey.values()];
        const n = await syncTarget(store, target, "grype", rows, new Date(now()), fresh, [...new Set(members.flatMap((t) => t.excludedRoots ?? []))]);
        clean.set(target, rows);
        return n;
      }, runMeta({ commit: members.find((t) => t.commit)?.commit }, Math.max(1_000, PASS_DEADLINE_MS - (now() - start))));
      await store.saveScope(target, new Date(now()).toISOString(), true);
    } catch (err) {
      if (!(err instanceof Skip)) throw err;
      skipped.push(err.message);
    }
  }
  // A present target this batch did not enumerate was not scanned clean. Settled by kind (README "How a scan pass settles findings"): `image:` retires only in a batch that listed every configured image (imagesComplete) and with no failed image row that could be it; `host`, `repo:*` and `app:*` stay present and unverified with an ingest_run error row.
  if (fresh) {
    const listed = new Set(batch.targets.map((t) => t.target));
    const r = await store.pool.query(`SELECT DISTINCT target FROM src_security.finding WHERE tool = 'grype' AND present`);
    for (const { target } of r.rows as { target: string }[]) {
      if (listed.has(target)) continue;
      const mapped = RETIRED_TARGETS[target];
      // An image renamed (or mapped) into a deliberately unscanned target retires with that target's reason, under the same guards as any image retirement.
      const scoped = target.startsWith("image:") ? batch.targets.find((t) => t.outOfScope && (t.target === mapped || (imageRepository(t.target) != null && imageRepository(t.target) === imageRepository(target))))?.outOfScope : undefined;
      // A mapped cross-repository rename this batch lists but did not scan cleanly is not a replacement yet: retiring against it would close findings nothing verified.
      if (mapped && !clean.has(mapped) && !scoped) {
        const attempted = batch.targets.some((t) => t.target === mapped);
        if (attempted || !target.startsWith("image:")) {
          // ignore: run() records the failure it is given; its rethrow is the expected signal
          await store.run("security", target, async () => { throw new Skip(ABSENT); }).catch(() => undefined);
          absent.push(ABSENT);
          continue;
        }
      }
      let replacement: string | null = mapped && clean.has(mapped) ? mapped : null;
      // Every image retirement, mapped renames included, needs a batch that proved it listed every image: a short batch can't be trusted to have listed the replacement.
      if (target.startsWith("image:") && batch.imagesComplete !== true) {
        // ignore: run() records the failure it is given; its rethrow is the expected signal
        await store.run("security", target, async () => { throw new Skip(ABSENT); }).catch(() => undefined);
        absent.push(ABSENT);
        continue;
      }
      if (!replacement && target.startsWith("image:")) {
        const repo = imageRepository(target);
        const same = repo ? [...clean.keys()].filter((t) => t.startsWith("image:") && imageRepository(t) === repo) : [];
        // An image row the batch attempted but did not scan clean may be this image under another name: keep the absent row until a pass inventories every image it listed.
        if (failedAt(batch, clean)) {
          // ignore: run() records the failure it is given; its rethrow is the expected signal
          await store.run("security", target, async () => { throw new Skip(ABSENT); }).catch(() => undefined);
          absent.push(ABSENT);
          continue;
        }
        if (scoped) {
          // ignore: a failed retirement rolls back and the next pass retries it
          written += await retireTarget(store, target, null, [], new Date(now()), scoped).catch(() => 0);
          continue;
        }
        // One cleanly-scanned target of the repository is the replacement; with none (or several), the target retires claiming no replacement. Proof only because the batch listed every planned image (marker above) and no row that could be this image failed (`failedAt`).
        if (same.length === 1) replacement = same[0]!;
      }
      // A failed retirement rolls back as a whole and is recorded as absent, so it stays visible and the next pass retries.
      const retired = target.startsWith("image:") || replacement
        // ignore: a failed retirement is recorded as absent below and retried next pass
        ? await retireTarget(store, target, replacement, replacement ? clean.get(replacement)! : [], new Date(now())).catch(() => undefined)
        : undefined;
      if (retired == null) {
        // ignore: run() records the failure it is given; its rethrow is the expected signal
        await store.run("security", target, async () => { throw new Skip(ABSENT); }).catch(() => undefined);
        absent.push(ABSENT);
      } else {
        written += retired;
      }
    }
  }
  // A fresh batch that listed targets and scanned none cleanly is a total failure, not a clean pass with nothing to report:
  // the pass row is what watchers read, so it carries the failure. A partial pass keeps error NULL.
  if (fresh && clean.size === 0 && skipped.length > 0) {
    // A pass whose entire scan failed still retires targets it settled: their writes count for the scan_done event, while the
    // pass row stays failed so the next tick retries.
    throw new PassFailure(`failed: no target scanned (${failureSummary([...skipped, ...absent])})`, written);
  }
  return written;
}
