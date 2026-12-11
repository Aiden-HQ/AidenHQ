// Applies one scan pass to mod_security.findings in the caller's transaction, and expires stale verdicts. `seq` moves
// only for a change an agent should see (a new or changed finding, a resolution, a retirement); a daily re-sighting
// (`last_seen`) and a moving EPSS score are written beside it, so they never re-deliver a row.
import type { HostApi } from "@aidenhq/core-sdk";
import type { Finding, ScanResult } from "./result.ts";
import { keyOf, settle, type Known, type Plan } from "./settle.ts";

type Query = HostApi["db"]["query"];
const VERDICT_DAYS = 30;
// A finding that is no longer present (resolved, or its target out of scope) is kept this long; each pass removes at most PURGE_BATCH of the older ones.
const RESOLVED_DAYS = 90;
const PURGE_BATCH = 5_000;
// Every column whose change makes a finding news. The three exploitation columns are the same kind of change (a KEV listing), but the score is not.
const MATERIAL = ["severity", "cvss", "fixed_version", "fix_state", "title", "description", "url", "kev", "kev_added", "purl", "pkg_type", "target_kind"] as const;

// The module's database answers at most 10,000 rows to one statement, so a table is read a page at a time, by key.
const PAGE = 2_000;
async function* grypeRows(q: Query, columns: string, where: string, params: unknown[] = []): AsyncGenerator<Record<string, unknown>> {
  const n = params.length;
  let after: unknown[] | undefined;
  for (;;) {
    const keyed = after ? ` and (target, package, version, vuln_id) > ($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4})` : "";
    const { rows } = await q(`select ${columns} from findings where tool = 'grype' and ${where}${keyed} order by target, package, version, vuln_id limit ${PAGE}`, after ? [...params, ...after] : params);
    for (const r of rows) yield r;
    const last = rows[rows.length - 1];
    if (!last || rows.length < PAGE) return;
    after = [last.target, last.package, last.version, last.vuln_id];
  }
}

async function knownRows(q: Query): Promise<Known[]> {
  const known: Known[] = [];
  for await (const r of grypeRows(q, "target, package, version, vuln_id, present, out_of_scope_reason is not null as out_of_scope", "(present or out_of_scope_reason is not null)"))
    known.push({ target: String(r.target), package: String(r.package), version: String(r.version), vuln_id: String(r.vuln_id), present: r.present === true, outOfScope: r.out_of_scope === true });
  return known;
}

// A date column reaches the worker as an ISO timestamp, and a Date object in tests: both compare as the calendar day.
const norm = (v: unknown): unknown => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

const INSERT = `insert into findings (target, package, version, vuln_id, tool, finding_id, target_kind, pkg_type, purl, locations, severity, cvss, fixed_version, fix_state, aliases, title, description, url, kev, kev_added, epss, epss_percentile, last_seen, first_seen_at)
  values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23)`;

/** One finding of `tool`: new, changed, or back from resolved moves its `seq`; a daily re-sighting and a moving EPSS score do not. Returns 1 when it wrote news. */
export async function upsertFinding(q: Query, f: Finding, o: { tool: string; cur: Record<string, unknown> | undefined; now: Date }): Promise<number> {
  const { tool, cur, now } = o;
  if (!cur) {
    await q(INSERT, [f.target, f.package, f.version, f.vuln_id, tool, f.finding_id, f.target_kind, f.pkg_type, f.purl, f.locations, f.severity, f.cvss, f.fixed_version, f.fix_state, f.aliases, f.title, f.description, f.url, f.kev, f.kev_added, f.epss, f.epss_percentile, now]);
    return 1;
  }
  const material = [f.severity, f.cvss, f.fixed_version, f.fix_state, f.title, f.description, f.url, f.kev, f.kev_added, f.purl, f.pkg_type, f.target_kind, f.aliases, f.locations];
  const before = [...MATERIAL.map((c) => cur[c]), cur.aliases, cur.locations];
  let wrote = 0;
  if (cur.present !== true || before.some((v, i) => !same(v, material[i]))) {
    await q(
      `update findings set target_kind=$5, pkg_type=$6, purl=$7, locations=$8, severity=$9, cvss=$10, fixed_version=$11, fix_state=$12, aliases=$13, title=$14, description=$15, url=$16, kev=$17, kev_added=$18,
         present=true, resolved_at=null, resolved_reason=null, out_of_scope_reason=null, evidence_only=false, seq=nextval('seq'), changed_at=now()
       where target=$1 and package=$2 and version=$3 and vuln_id=$4`,
      [f.target, f.package, f.version, f.vuln_id, f.target_kind, f.pkg_type, f.purl, f.locations, f.severity, f.cvss, f.fixed_version, f.fix_state, f.aliases, f.title, f.description, f.url, f.kev, f.kev_added],
    );
    wrote = 1;
  }
  // EPSS moves daily: written outside the change check, like last_seen, so a drift is no news. Crossing 0.1 (the handbook's "high") is: it moves the row's place in the mirror, with no announcement of its own.
  await q(
    `update findings set epss=$5, epss_percentile=$6, last_seen=$7,
       seq = case when (coalesce(epss, 0) >= 0.1) <> (coalesce($5::real, 0) >= 0.1) then nextval('seq') else seq end,
       changed_at = case when (coalesce(epss, 0) >= 0.1) <> (coalesce($5::real, 0) >= 0.1) then now() else changed_at end
     where target=$1 and package=$2 and version=$3 and vuln_id=$4 and (epss is distinct from $5 or epss_percentile is distinct from $6 or last_seen is distinct from $7)`,
    [f.target, f.package, f.version, f.vuln_id, f.epss, f.epss_percentile, now],
  );
  return wrote;
}

async function syncTarget(q: Query, t: { target: string; findings: Finding[]; fresh: boolean }, now: Date): Promise<number> {
  let written = 0;
  const reported = new Map(t.findings.map((f) => [keyOf(f), f]));
  // The held rows are read a page at a time (keys never change while paging): each is updated or settled, and what is left of the report is new.
  for await (const r of grypeRows(q, "*", "target = $1", [t.target])) {
    const f = reported.get(keyOf({ package: String(r.package), version: String(r.version), vuln_id: String(r.vuln_id) }));
    if (f) {
      reported.delete(keyOf(f));
      written += await upsertFinding(q, f, { tool: "grype", cur: r, now });
      continue;
    }
    // A stale inventory settles only present rows: a row settled out of scope is revived only by a fresh clean scan.
    if (r.present !== true && (!t.fresh || r.out_of_scope_reason === null)) continue;
    await q("update findings set present=false, resolved_at=$5, resolved_reason=null, out_of_scope_reason=null, evidence_only=false, seq=nextval('seq'), changed_at=now() where target=$1 and package=$2 and version=$3 and vuln_id=$4", [r.target, r.package, r.version, r.vuln_id, now]);
    written++;
  }
  for (const f of reported.values()) written += await upsertFinding(q, f, { tool: "grype", cur: undefined, now });
  return written;
}

async function retire(q: Query, r: { target: string; replacement: string | null; reason: string; carried: string[] }, now: Date): Promise<number> {
  const carried = new Set(r.carried);
  const { rows } = await q("select package, version, vuln_id from findings where target = $1 and tool = 'grype' and present", [r.target]);
  for (const f of rows) {
    const key = keyOf({ package: String(f.package), version: String(f.version), vuln_id: String(f.vuln_id) });
    const reason = r.replacement === null ? r.reason : carried.has(key) ? `covered by replacement ${r.replacement}: it was scanned in this pass and reports the same package, version and vulnerability` : `gone: replacement ${r.replacement} was scanned in this pass and does not report it`;
    await q("update findings set present=false, resolved_at=$5, resolved_reason=$6, out_of_scope_reason=$6, seq=nextval('seq'), changed_at=now() where target=$1 and package=$2 and version=$3 and vuln_id=$4", [r.target, f.package, f.version, f.vuln_id, now, reason]);
  }
  return rows.length;
}

/** A verdict holds only while the finding it judged is unchanged, and a not-affected one for 30 days. */
async function expireVerdicts(q: Query, now: Date): Promise<void> {
  await q(
    `update findings set verdict=null, verdict_reason=null, verdict_by=null, verdict_at=null, at_severity=null, at_fixed_version=null, at_fix_state=null, at_present=null, at_kev=null, at_kev_added=null, seq=nextval('seq'), changed_at=now()
     where verdict is not null and (severity is distinct from at_severity or fixed_version is distinct from at_fixed_version or fix_state is distinct from at_fix_state or present is distinct from at_present
       or kev is distinct from at_kev or kev_added is distinct from at_kev_added
       or (verdict = 'not-affected' and verdict_at < $1::timestamptz - make_interval(days => ${VERDICT_DAYS})))`,
    [now],
  );
}

/** Resolved findings past RESOLVED_DAYS are deleted (the mirror told by `purged`); an out-of-scope one is kept as evidence for its fix task, payload dropped. */
async function purgeResolved(q: Query, now: Date): Promise<void> {
  await q(
    `with gone as (
       delete from findings where ctid = any(array(select ctid from findings where not present and out_of_scope_reason is null and resolved_at < $1::timestamptz - make_interval(days => ${RESOLVED_DAYS}) order by resolved_at limit ${PURGE_BATCH}))
       returning target, package, version, vuln_id)
     insert into purged (target, package, version, vuln_id) select target, package, version, vuln_id from gone`,
    [now],
  );
  await q(
    `update findings set description=null, locations='{}', aliases='{}', url=null, evidence_only=true, seq=nextval('seq'), changed_at=now()
     where ctid = any(array(select ctid from findings where not present and out_of_scope_reason is not null and not evidence_only and resolved_at < $1::timestamptz - make_interval(days => ${RESOLVED_DAYS}) order by resolved_at limit ${PURGE_BATCH}))`,
    [now],
  );
}

async function zerowire(q: Query, rows: ScanResult["zerowire"]): Promise<number> {
  let written = 0;
  for (const b of rows) {
    const r = await q(
      `insert into zerowire (guid, title, url, published, summary, cves, exploitation, ingested_at) values ($1,$2,$3,$4,$5,$6,$7,now())
       on conflict (guid) do update set title=excluded.title, url=excluded.url, published=excluded.published, summary=excluded.summary, cves=excluded.cves, exploitation=excluded.exploitation, ingested_at=now(), seq=nextval('seq')
       where (zerowire.title, zerowire.url, zerowire.published, zerowire.summary, zerowire.cves, zerowire.exploitation) is distinct from (excluded.title, excluded.url, excluded.published, excluded.summary, excluded.cves, excluded.exploitation)`,
      [b.guid, b.title, b.url, b.published, b.summary, b.cves, b.exploitation],
    );
    written += r.rowCount;
  }
  return written;
}

/** Writes a pass; the one before it is then replaced (`superseded_at`, which retention reads), so the latest always stays. */
export async function writePass(q: Query, p: { finishedAt: string | Date | null; written: number; failure: string | null; notes: string[] }): Promise<void> {
  const id = (await q("insert into passes (finished_at, written, failure, notes) values ($1, $2, $3, $4) returning id", [p.finishedAt, p.written, p.failure, p.notes.slice(0, 100)])).rows[0]?.id;
  await q("update passes set superseded_at = now() where id < $1 and superseded_at is null", [id]);
}

export type Recorded = { written: number; failure: string | null; plan: Plan };

/** Settles a pass against what is held, writes it and records the pass; one transaction, so a failed write changes nothing. */
export async function record(q: Query, result: ScanResult, now: Date): Promise<Recorded> {
  // One writer at a time, so sequence numbers commit in order and a cursor never skips a row.
  await q("select pg_advisory_xact_lock(hashtext('security.seq'))");
  const plan = settle(result, await knownRows(q), now.getTime());
  let written = 0;
  for (const t of plan.sync) written += await syncTarget(q, t, now);
  for (const r of plan.retire) written += await retire(q, r, now);
  written += await zerowire(q, result.zerowire);
  await expireVerdicts(q, now);
  await purgeResolved(q, now);
  const notes = [...(plan.stale ? [plan.stale] : []), ...plan.skipped.map((s) => s.why), ...plan.unverified.map((u) => `${u.target}: ${u.why}`)];
  await writePass(q, { finishedAt: result.finishedAt, written, failure: plan.failure, notes });
  return { written, failure: plan.failure, plan };
}
