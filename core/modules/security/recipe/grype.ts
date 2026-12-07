// grype's JSON as Finding rows (the legacy scanner's parse, narrowed by hand): one row per (package, version, vulnerability),
// with the highest CVSS, the earliest KEV date and the highest EPSS of the match and its related vulnerabilities.
import { createHash } from "node:crypto";

export type Finding = {
  target: string; package: string; version: string; vuln_id: string; finding_id: string; target_kind: string; pkg_type: string | null; purl: string | null; locations: string[];
  severity: string; cvss: number | null; fixed_version: string | null; fix_state: string | null; aliases: string[]; title: string | null; description: string | null; url: string | null;
  kev: boolean | null; kev_added: string | null; epss: number | null; epss_percentile: number | null;
};
type Exploitation = Pick<Finding, "kev" | "kev_added" | "epss" | "epss_percentile">;

const SEVERITIES = ["critical", "high", "medium", "low", "negligible", "unknown"];
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

export const findingId = (target: string, pkg: string, version: string, vuln: string): string => createHash("sha256").update(`${target}|${pkg}|${version}|${vuln}`).digest("hex").slice(0, 16);
export const kindOf = (target: string): string => (target === "host" ? "host" : (target.split(":")[0] ?? "other"));
const severity = (s: unknown): string => (SEVERITIES.includes(text(s).toLowerCase()) ? text(s).toLowerCase() : "unknown");

/** KEV and EPSS from a match's vulnerability and its related ones (a GHSA match carries them on the CVE): earliest KEV date, highest EPSS with its percentile. */
export function exploitation(vulns: unknown[]): Exploitation {
  const kevs = vulns.flatMap((x) => (isMap(x) ? list(x.knownExploited) : []));
  const dates = kevs.map((k) => text(isMap(k) ? k.dateAdded : "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const epss = vulns.flatMap((x) => (isMap(x) ? list(x.epss) : [])).filter(isMap).filter((e) => Number.isFinite(num(e.epss)));
  const top = [...epss].sort((a, b) => num(b.epss) - num(a.epss))[0];
  return { kev: kevs.length ? true : null, kev_added: dates[0] ?? null, epss: top ? num(top.epss) : null, epss_percentile: top && Number.isFinite(num(top.percentile)) ? num(top.percentile) : null };
}

export function mergeExploitation(a: Exploitation, b: Exploitation): Exploitation {
  const dates = [a.kev_added, b.kev_added].flatMap((d) => (d ? [d] : [])).sort();
  const hi = (b.epss ?? -1) > (a.epss ?? -1) ? b : a;
  return { kev: a.kev || b.kev ? true : null, kev_added: dates[0] ?? null, epss: hi.epss, epss_percentile: hi.epss_percentile };
}

export function parseGrype(target: string, out: unknown): Finding[] {
  if (!isMap(out) || !Array.isArray(out.matches)) throw new Error("grype output has no matches array");
  const rows = new Map<string, Finding>();
  for (const m of out.matches) {
    if (!isMap(m)) continue;
    const v = isMap(m.vulnerability) ? m.vulnerability : {};
    const a = isMap(m.artifact) ? m.artifact : {};
    if (!text(v.id) || !text(a.name)) continue;
    const pkg = text(a.name);
    const version = text(a.version);
    const key = `${pkg}|${version}|${text(v.id)}`;
    const paths = list(a.locations).map((l) => text(isMap(l) ? l.path : "")).filter(Boolean);
    const related = list(m.relatedVulnerabilities).filter(isMap);
    const x = exploitation([v, ...related]);
    const prev = rows.get(key);
    if (prev) {
      Object.assign(prev, mergeExploitation(prev, x));
      prev.locations = [...new Set([...prev.locations, ...paths])].sort().slice(0, 20);
      continue;
    }
    const scores = [v, ...related].flatMap((r) => list(r.cvss).map((c) => num(isMap(c) && isMap(c.metrics) ? c.metrics.baseScore : undefined))).filter(Number.isFinite);
    const fix = isMap(v.fix) ? v.fix : {};
    const description = text(v.description) || text(related.find((r) => text(r.description))?.description);
    rows.set(key, {
      target, package: pkg, version, vuln_id: text(v.id), finding_id: findingId(target, pkg, version, text(v.id)), target_kind: kindOf(target), pkg_type: text(a.type) || null, purl: text(a.purl) || null,
      locations: [...new Set(paths)].sort().slice(0, 20), severity: severity(v.severity), cvss: scores.length ? Math.max(...scores) : null,
      fixed_version: list(fix.versions).map(text).filter(Boolean).join(", ") || null, fix_state: text(fix.state) || null,
      aliases: [...new Set(related.map((r) => text(r.id)).filter((id) => id && id !== text(v.id)))].sort(), title: null, description: description ? description.slice(0, 1000) : null,
      url: text(v.dataSource) || text(list(v.urls)[0]) || text(related[0]?.dataSource) || null, ...x,
    });
  }
  return [...rows.values()];
}

/** One finding seen by two SBOMs of the same target: the union of their locations and the highest exploitation data, so neither scan's evidence is dropped. */
export function mergeRow(a: Finding, b: Finding): Finding {
  return { ...a, locations: [...new Set([...a.locations, ...b.locations])].sort().slice(0, 20), ...mergeExploitation(a, b) };
}
