// Applies one scan pass to mod_security.findings in the caller's transaction, and expires stale verdicts. `seq` moves
// only for a change an agent should see (a new or changed finding, a resolution, a retirement); a daily re-sighting
// (`last_seen`) and a moving EPSS score are written beside it, so they never re-deliver a row.
import type { HostApi } from "@aidenhq/core-sdk";
import { REPORTED, type Briefing, type Finding, type ScanResult } from "./result.ts";
import { keyOf, settle, type Plan } from "./settle.ts";

type Query = HostApi["db"]["query"];
const VERDICT_DAYS = 30;
// A finding that is no longer present (resolved, or its target out of scope) is kept this long; each pass removes at most PURGE_BATCH of the older ones.
const RESOLVED_DAYS = 90;
const PURGE_BATCH = 5_000;
// Every reported column whose change makes a finding news. A KEV listing is news; the two scores move daily and are not.
const MATERIAL = REPORTED.filter((c) => c !== "epss" && c !== "epss_percentile");

// The module's database answers at most 10,000 rows to one statement, so reads are paged and writes are batched well under that.
const BATCH = 2_000;
// One worker host call is limited to 16 MiB: keep each encoded parameter well below it.
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_RECORD_BYTES = 12 * 1024 * 1024;
const jsonOf = (value: unknown): string => JSON.stringify(value);
// A parameter's size in the JSON-RPC frame, not just its raw bytes: quotes and control characters are escaped there.
const encodedBytes = (part: string): number => Buffer.byteLength(jsonOf(part), "utf8") + 1;
const checkRecordBytes = (bytes: number): void => {
  if (bytes > MAX_RECORD_BYTES) throw new Error("a record's encoded payload exceeds the 12 MiB limit for the worker frame");
};

function* jsonBatches<T>(items: Iterable<T>, encode: (item: T) => string = jsonOf): Generator<string> {
  let parts: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const part = encode(item);
    const size = encodedBytes(part);
    checkRecordBytes(size);
    if (parts.length && (parts.length >= BATCH || bytes + size > MAX_BATCH_BYTES)) {
      yield `[${parts.join(",")}]`;
      parts = [];
      bytes = 0;
    }
    parts.push(part);
    bytes += size;
  }
  if (parts.length) yield `[${parts.join(",")}]`;
}

function jsonBatcher<T>(flush: (json: string) => Promise<void>) {
  let parts: string[] = [];
  let bytes = 0;
  const seal = async () => {
    if (!parts.length) return;
    const json = `[${parts.join(",")}]`;
    parts = [];
    bytes = 0;
    await flush(json);
  };
  return {
    async add(value: T) {
      const part = jsonOf(value);
      const size = encodedBytes(part);
      checkRecordBytes(size);
      if (parts.length && (parts.length >= BATCH || bytes + size > MAX_BATCH_BYTES)) await seal();
      parts.push(part);
      bytes += size;
    },
    seal,
  };
}

function* sizedChunks<T>(items: readonly T[], sizeOf: (item: T) => number): Generator<T[]> {
  let chunk: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    checkRecordBytes(size);
    if (chunk.length && (chunk.length >= BATCH || bytes + size > MAX_BATCH_BYTES)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(item);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

const COLUMN_TYPES = {
  target: "text",
  package: "text",
  version: "text",
  vuln_id: "text",
  finding_id: "text",
  target_kind: "text",
  pkg_type: "text",
  purl: "text",
  locations: "text[]",
  severity: "text",
  cvss: "real",
  fixed_version: "text",
  fix_state: "text",
  aliases: "text[]",
  title: "text",
  description: "text",
  url: "text",
  kev: "boolean",
  kev_added: "date",
  epss: "real",
  epss_percentile: "real",
} as const satisfies Record<keyof Finding, string>;
const RECORD = Object.entries(COLUMN_TYPES).map(([c, t]) => `${c} ${t}`).join(", ");
const KEY_RECORD = (["target", "package", "version", "vuln_id"] as const).map((c) => `${c} ${COLUMN_TYPES[c]}`).join(", ");
const MATERIAL_RECORD = `${KEY_RECORD}, ${MATERIAL.map((c) => `${c} ${COLUMN_TYPES[c]}`).join(", ")}`;
const MATERIAL_SET = MATERIAL.map((c) => `${c} = r.${c}`).join(", ");
const MATERIAL_DIFF = MATERIAL.map((c) => `f.${c} is distinct from r.${c}`).join(" or ");

const UPDATE_MATERIAL = `update findings f
  set ${MATERIAL_SET}, present=true, resolved_at=null, resolved_reason=null, out_of_scope_reason=null, evidence_only=false, seq=nextval('seq'), changed_at=now()
  from jsonb_to_recordset($1::jsonb) as r(${MATERIAL_RECORD})
  where f.tool = 'grype' and f.target = r.target and f.package = r.package and f.version = r.version and f.vuln_id = r.vuln_id
    and (f.present is not true or ${MATERIAL_DIFF})`;
const UPDATE_EPSS = `update findings f
  set epss = r.epss, epss_percentile = r.epss_percentile, last_seen = $2::timestamptz,
      seq = case when (coalesce(f.epss, 0) >= 0.1) <> (coalesce(r.epss, 0) >= 0.1) then nextval('seq') else f.seq end,
      changed_at = case when (coalesce(f.epss, 0) >= 0.1) <> (coalesce(r.epss, 0) >= 0.1) then now() else f.changed_at end
  from jsonb_to_recordset($1::jsonb) as r(target text, package text, version text, vuln_id text, epss real, epss_percentile real)
  where f.tool = 'grype' and f.target = r.target and f.package = r.package and f.version = r.version and f.vuln_id = r.vuln_id
    and (f.epss is distinct from r.epss or f.epss_percentile is distinct from r.epss_percentile or f.last_seen is distinct from $2::timestamptz)`;
const INSERT_NEW = `insert into findings (target, package, version, vuln_id, tool, finding_id, target_kind, pkg_type, purl, locations, severity, cvss, fixed_version, fix_state, aliases, title, description, url, kev, kev_added, epss, epss_percentile, last_seen, first_seen_at)
  select r.target, r.package, r.version, r.vuln_id, 'grype', r.finding_id, r.target_kind, r.pkg_type, r.purl, r.locations, r.severity, r.cvss, r.fixed_version, r.fix_state, r.aliases, r.title, r.description, r.url, r.kev, r.kev_added, r.epss, r.epss_percentile, $2::timestamptz, $2::timestamptz
  from jsonb_to_recordset($1::jsonb) as r(${RECORD})`;
const RESOLVE = `update findings f
  set present=false, resolved_at=$2::timestamptz, resolved_reason=null, out_of_scope_reason=null, evidence_only=false, seq=nextval('seq'), changed_at=now()
  from jsonb_to_recordset($1::jsonb) as r(package text, version text, vuln_id text)
  where f.tool = 'grype' and f.target = $3 and f.package = r.package and f.version = r.version and f.vuln_id = r.vuln_id
    and (f.present or ($4::boolean and f.out_of_scope_reason is not null))`;
const RETIRE_PLAIN = `update findings set present=false, resolved_at=$2::timestamptz, resolved_reason=$3, out_of_scope_reason=$3, seq=nextval('seq'), changed_at=now()
  where target=$1 and tool = 'grype' and present`;
const RETIRE_CARRIED = `update findings f
  set present=false, resolved_at=$3::timestamptz, resolved_reason=$4, out_of_scope_reason=$4, seq=nextval('seq'), changed_at=now()
  from unnest($2::text[]) as k(key)
  where f.target=$1 and f.tool = 'grype' and f.present and f.package || '|' || f.version || '|' || f.vuln_id = k.key`;
const INSERT_ZEROWIRE = `insert into zerowire (guid, title, url, published, summary, cves, exploitation, ingested_at)
  select z.guid, z.title, z.url, z.published, z.summary, z.cves, z.exploitation, now()
  from jsonb_to_recordset($1::jsonb) as z(guid text, title text, url text, published timestamptz, summary text, cves text[], exploitation text)
  on conflict (guid) do update set title=excluded.title, url=excluded.url, published=excluded.published, summary=excluded.summary, cves=excluded.cves, exploitation=excluded.exploitation, ingested_at=now(), seq=nextval('seq')
  where (zerowire.title, zerowire.url, zerowire.published, zerowire.summary, zerowire.cves, zerowire.exploitation) is distinct from (excluded.title, excluded.url, excluded.published, excluded.summary, excluded.cves, excluded.exploitation)`;

async function presentTargets(q: Query): Promise<string[]> {
  const targets: string[] = [];
  let after: string | undefined;
  for (;;) {
    const { rows } = await q(
      `select distinct target from findings where tool = 'grype' and present${after ? " and target > $1" : ""} order by target limit ${BATCH}`,
      after ? [after] : [],
    );
    for (const r of rows) targets.push(String(r.target));
    const last = rows[rows.length - 1];
    if (!last || rows.length < BATCH) return targets;
    after = String(last.target);
  }
}

type HeldRow = { package: string; version: string; vuln_id: string; present: boolean; out_of_scope: boolean };
async function* heldRows(q: Query, target: string): AsyncGenerator<HeldRow> {
  let after: [string, string, string] | undefined;
  for (;;) {
    const { rows } = await q(
      `select package, version, vuln_id, present, out_of_scope_reason is not null as out_of_scope from findings
       where tool = 'grype' and target = $1${after ? " and (package, version, vuln_id) > ($2, $3, $4)" : ""}
       order by package, version, vuln_id limit ${BATCH}`,
      after ? [target, ...after] : [target],
    );
    for (const r of rows) yield { package: String(r.package), version: String(r.version), vuln_id: String(r.vuln_id), present: r.present === true, out_of_scope: r.out_of_scope === true };
    const last = rows[rows.length - 1];
    if (!last || rows.length < BATCH) return;
    after = [String(last.package), String(last.version), String(last.vuln_id)];
  }
}

// A date column reaches the worker as an ISO timestamp, and a Date object in tests: both compare as the calendar day.
const norm = (v: unknown): unknown => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

const INSERT_COLS = ["target", "package", "version", "vuln_id", "tool", "finding_id", ...REPORTED, "last_seen", "first_seen_at"];
// `first_seen_at` takes the time `last_seen` does: the last placeholder is used twice.
const INSERT = `insert into findings (${INSERT_COLS.join(", ")}) values (${INSERT_COLS.map((_, i) => `$${Math.min(i + 1, INSERT_COLS.length - 1)}`).join(",")})`;
const UPDATE = `update findings set ${MATERIAL.map((c, i) => `${c}=$${i + 5}`).join(", ")},
         present=true, resolved_at=null, resolved_reason=null, out_of_scope_reason=null, evidence_only=false, seq=nextval('seq'), changed_at=now()
       where target=$1 and package=$2 and version=$3 and vuln_id=$4`;

/** One finding of `tool`: new, changed, or back from resolved moves its `seq`; a daily re-sighting and a moving EPSS score do not. Returns 1 when it wrote news. */
export async function upsertFinding(q: Query, f: Finding, o: { tool: string; cur: Record<string, unknown> | undefined; now: Date }): Promise<number> {
  const { tool, cur, now } = o;
  if (!cur) {
    await q(INSERT, [f.target, f.package, f.version, f.vuln_id, tool, f.finding_id, ...REPORTED.map((c) => f[c]), now]);
    return 1;
  }
  let wrote = 0;
  if (cur.present !== true || MATERIAL.some((c) => !same(cur[c], f[c]))) {
    await q(UPDATE, [f.target, f.package, f.version, f.vuln_id, ...MATERIAL.map((c) => f[c])]);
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

async function upsertBatch(q: Query, rows: string, now: Date): Promise<number> {
  const material = (await q(UPDATE_MATERIAL, [rows])).rowCount;
  await q(UPDATE_EPSS, [rows, now]);
  return material;
}

async function insertBatch(q: Query, rows: string, now: Date): Promise<number> {
  return (await q(INSERT_NEW, [rows, now])).rowCount;
}

async function syncTarget(q: Query, t: { target: string; findings: Finding[]; fresh: boolean }, now: Date): Promise<number> {
  let written = 0;
  const reported = new Map(t.findings.map((f) => [keyOf(f), f]));
  const upserts = jsonBatcher<Finding>(async (rows) => { written += await upsertBatch(q, rows, now); });
  const resolves = jsonBatcher<{ package: string; version: string; vuln_id: string }>(async (rows) => {
    written += (await q(RESOLVE, [rows, now, t.target, t.fresh])).rowCount;
  });
  // The held rows are read page by page (their key never changes while paging): each is updated or settled, and what is left of the report is new.
  for await (const r of heldRows(q, t.target)) {
    const key = keyOf(r);
    const f = reported.get(key);
    if (f) {
      reported.delete(key);
      await upserts.add(f);
      continue;
    }
    // A stale inventory settles only present rows: a row settled out of scope is revived only by a fresh clean scan.
    if (!r.present && (!t.fresh || !r.out_of_scope)) continue;
    await resolves.add({ package: r.package, version: r.version, vuln_id: r.vuln_id });
  }
  await upserts.seal();
  await resolves.seal();
  for (const rows of jsonBatches(reported.values())) written += await insertBatch(q, rows, now);
  return written;
}

async function retire(q: Query, r: { target: string; replacement: string | null; reason: string; carried: string[] }, now: Date): Promise<number> {
  if (r.replacement === null) return (await q(RETIRE_PLAIN, [r.target, now, r.reason])).rowCount;
  const covered = `covered by replacement ${r.replacement}: it was scanned in this pass and reports the same package, version and vulnerability`;
  const gone = `gone: replacement ${r.replacement} was scanned in this pass and does not report it`;
  let written = 0;
  for (const chunk of sizedChunks(r.carried, encodedBytes)) {
    written += (await q(RETIRE_CARRIED, [r.target, chunk, now, covered])).rowCount;
  }
  return written + (await q(RETIRE_PLAIN, [r.target, now, gone])).rowCount;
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
  const seen = new Set<string>();
  const batch = jsonBatcher<Briefing>(async (json) => {
    written += (await q(INSERT_ZEROWIRE, [json])).rowCount;
    seen.clear();
  });
  for (const b of rows) {
    if (seen.has(b.guid)) await batch.seal();
    await batch.add(b);
    seen.add(b.guid);
  }
  await batch.seal();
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
  const plan = settle(result, await presentTargets(q), now.getTime());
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
