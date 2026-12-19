import { createHash } from "node:crypto";
import { str, isMap } from "@aidenhq/core-sdk";
// What the scan recipe hands the module: one pass's result, parsed here and never trusted (a worker holds no schema
// library, so every field is checked by hand). A malformed target is refused whole, with the reason, never half-read.
export type Finding = {
  target: string;
  package: string;
  version: string;
  vuln_id: string;
  finding_id: string;
  target_kind: string;
  pkg_type: string | null;
  purl: string | null;
  locations: string[];
  severity: string;
  cvss: number | null;
  fixed_version: string | null;
  fix_state: string | null;
  aliases: string[];
  title: string | null;
  description: string | null;
  url: string | null;
  kev: boolean | null;
  kev_added: string | null;
  epss: number | null;
  epss_percentile: number | null;
};
/** The columns a scan reports for a finding beyond its key and id: the one list the store's writes (record.ts) read and compare. */
export const REPORTED = ["target_kind", "pkg_type", "purl", "locations", "severity", "cvss", "fixed_version", "fix_state", "aliases", "title", "description", "url", "kev", "kev_added", "epss", "epss_percentile"] as const satisfies readonly (keyof Finding)[];
type TargetScan = { target: string; error?: string; outOfScope?: string; commit?: string; findings?: Finding[] };
export type Briefing = { guid: string; title: string; url: string | null; published: string | null; summary: string | null; cves: string[]; exploitation: string | null };
export type ScanResult = { finishedAt: string | null; imagesComplete: boolean; targets: TargetScan[]; zerowire: Briefing[]; anchorError?: string };

// The scan recipe's own identity of a finding and kind of target (recipe/grype.ts; a test holds the two equal): a finding re-homed to another
// name of the same tree (`renameTarget`) takes the id and kind its own target would have given it.
export const findingId = (target: string, pkg: string, version: string, vuln: string): string => createHash("sha256").update(`${target}|${pkg}|${version}|${vuln}`).digest("hex").slice(0, 16);
export const kindOf = (target: string): string => (target === "host" ? "host" : (target.split(":")[0] ?? "other"));

export const SEVERITIES: readonly string[] = ["critical", "high", "medium", "low", "negligible", "unknown"];
const MAX_TARGETS = 2_000;
/** One check's pass carries at most this many findings; a round's merged pass may carry that many per check (`parseResult`'s `max`). */
export const MAX_FINDINGS = 200_000;

const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const optNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function finding(v: unknown, target: string): Finding {
  if (!isMap(v)) throw new Error(`a finding of ${target} is not an object`);
  const pkg = str(v.package);
  const vuln = str(v.vuln_id);
  const finding_id = str(v.finding_id);
  if (!pkg || !vuln || !finding_id || typeof v.version !== "string") throw new Error(`a finding of ${target} lacks its package, version, vulnerability or id`);
  const severity = typeof v.severity === "string" && SEVERITIES.includes(v.severity) ? v.severity : "unknown";
  return {
    target, package: pkg, version: v.version, vuln_id: vuln, finding_id, target_kind: str(v.target_kind) ?? "other", pkg_type: optStr(v.pkg_type), purl: optStr(v.purl), locations: strs(v.locations).slice(0, 20),
    severity, cvss: optNum(v.cvss), fixed_version: optStr(v.fixed_version), fix_state: optStr(v.fix_state), aliases: strs(v.aliases), title: optStr(v.title), description: optStr(v.description)?.slice(0, 1000) ?? null,
    url: optStr(v.url), kev: v.kev === true ? true : null, kev_added: optStr(v.kev_added), epss: optNum(v.epss), epss_percentile: optNum(v.epss_percentile),
  };
}

function briefing(v: unknown): Briefing | undefined {
  if (!isMap(v)) return undefined;
  const guid = str(v.guid);
  return guid ? { guid, title: optStr(v.title) ?? "", url: optStr(v.url), published: optStr(v.published), summary: optStr(v.summary), cves: strs(v.cves), exploitation: optStr(v.exploitation) } : undefined;
}

export function parseResult(raw: unknown, max = MAX_FINDINGS): ScanResult {
  if (!isMap(raw) || !Array.isArray(raw.targets)) throw new Error("a scan result is { finishedAt, imagesComplete, targets: [...], zerowire?: [...] }");
  if (raw.targets.length > MAX_TARGETS) throw new Error(`a scan result lists at most ${MAX_TARGETS} targets`);
  let total = 0;
  const seen = new Set<string>();
  const targets = raw.targets.map((t): TargetScan => {
    if (!isMap(t) || !str(t.target)) throw new Error("a scan result target needs its name");
    const target = String(t.target);
    if (seen.has(target)) throw new Error(`target ${target} is listed twice: the recipe merges one target's SBOMs into one entry`);
    seen.add(target);
    const out: TargetScan = { target };
    if (str(t.error)) out.error = String(t.error);
    if (str(t.outOfScope)) out.outOfScope = String(t.outOfScope);
    if (str(t.commit)) out.commit = String(t.commit);
    if (Array.isArray(t.findings)) {
      out.findings = t.findings.map((f) => finding(f, target));
      total += out.findings.length;
      if (total > max) throw new Error(`a scan result carries at most ${max} findings`);
      const keys = new Set<string>();
      for (const f of out.findings) {
        const k = `${f.package}|${f.version}|${f.vuln_id}`;
        if (keys.has(k)) throw new Error(`target ${target} reports ${k} twice: the recipe merges duplicates`);
        keys.add(k);
      }
    }
    return out;
  });
  const finished = str(raw.finishedAt);
  if (finished !== undefined && !Number.isFinite(Date.parse(finished))) throw new Error("finishedAt is not a date");
  const anchorError = str(raw.anchorError)?.trim();
  return { finishedAt: finished ?? null, imagesComplete: raw.imagesComplete === true, targets, zerowire: (Array.isArray(raw.zerowire) ? raw.zerowire : []).flatMap((b) => briefing(b) ?? []), ...(anchorError ? { anchorError } : {}) };
}
