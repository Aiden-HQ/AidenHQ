// Carries legacy's findings into mod_security.findings, so the first scan settles against what was already known: rows it
// re-sees are unchanged (no news, no second fix task), rows it no longer sees resolve, and a verdict stands. The cutover's
// warehouse copy carries legacy's src_security.finding into the mirror itself (the new core has a table of that name, so the
// copy is not handed to an import); the source's fetch reads those rows a page at a time (the declared read `seed`) and writes
// them here, once, for every install that was cut over (a fresh install's mirror is empty, so it is done at its first fetch).
import { isMap, type HostApi } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export const PAGE = 2_000;

const COLS: [string, string][] = [
  ["target", "text"], ["package", "text"], ["version", "text"], ["vuln_id", "text"], ["tool", "text"], ["finding_id", "text"], ["target_kind", "text"], ["pkg_type", "text"], ["purl", "text"],
  ["locations", "text[]"], ["severity", "text"], ["cvss", "real"], ["fixed_version", "text"], ["fix_state", "text"], ["aliases", "text[]"], ["title", "text"], ["description", "text"], ["url", "text"],
  ["present", "boolean"], ["resolved_at", "timestamptz"], ["resolved_reason", "text"], ["out_of_scope_reason", "text"], ["last_seen", "timestamptz"], ["kev", "boolean"], ["kev_added", "date"],
  ["epss", "real"], ["epss_percentile", "real"], ["verdict", "text"], ["verdict_reason", "text"], ["verdict_by", "text"], ["verdict_at", "timestamptz"], ["first_seen_at", "timestamptz"], ["ingested_at", "timestamptz"],
];
const DECLARE = COLS.map(([c, t]) => `${c} ${t}`).join(", ");

/** The columns a legacy finding row is read with: the mirror's `finding` table, from `after` (a finding id), one page. */
export const SEED_READ = `select ${COLS.map(([c]) => c).join(", ")} from src_security.finding where workspace_id = $1 and finding_id > $2 order by finding_id limit ${PAGE}`;
export const SEED_ZEROWIRE_READ = "select guid, title, url, published, summary, cves, exploitation, ingested_at from src_security.zerowire_entry where workspace_id = $1 order by guid";

/**
 * Writes legacy finding rows beside whatever the store holds (a row it already has is left). The rows keep their ids, first sight
 * and the time legacy last changed them (an old change reads as history, never news); a verdict keeps the snapshot it judged, the
 * row as it stands. The mirror already holds the rows, so each gets a sequence and the source republishes it as history, filling
 * finding_seq without announcing a finding that did not change.
 */
export async function seedRows(q: Query, rows: Record<string, unknown>[]): Promise<number> {
  const usable = rows.filter((r) => isMap(r) && typeof r.finding_id === "string" && typeof r.target === "string" && typeof r.package === "string" && typeof r.version === "string" && typeof r.vuln_id === "string");
  if (!usable.length) return 0;
  await q("select pg_advisory_xact_lock(hashtext('security.seq'))");
  const names = COLS.map(([c]) => c).filter((c) => c !== "ingested_at" && c !== "first_seen_at" && c !== "last_seen");
  const r = await q(
     `insert into findings (${names.join(", ")}, last_seen, first_seen_at, changed_at, at_severity, at_fixed_version, at_fix_state, at_present, at_kev, at_kev_added, republish_seq, seq)
     select ${names.map((c) => (c === "tool" ? "coalesce(tool, 'grype')" : c === "locations" || c === "aliases" ? `coalesce(${c}, '{}')` : c === "present" ? "coalesce(present, true)" : c === "severity" ? "coalesce(severity, 'unknown')" : c === "target_kind" ? "coalesce(target_kind, 'other')" : c)).join(", ")},
       coalesce(last_seen, ingested_at, now()), coalesce(first_seen_at, ingested_at, now()), coalesce(ingested_at, last_seen, verdict_at, now()),
       case when verdict is not null then severity end, case when verdict is not null then fixed_version end, case when verdict is not null then fix_state end, case when verdict is not null then coalesce(present, true) end,
       case when verdict is not null and kev is not true then kev end, case when verdict is not null and kev is not true then kev_added end,
       0,
       nextval('seq')
     from jsonb_to_recordset($1::jsonb) as x(${DECLARE})
     on conflict do nothing`,
    [JSON.stringify(usable)],
  );
  await applyLegacyVerdicts(q, usable.map((x) => String(x.finding_id)));
  // The rows are sent again so the mirror fills finding_seq; a mark makes the source treat them as history, and later live
  // changes (a higher sequence) go out as news.
  await q("insert into republish (id, high) select 1, max(seq) from findings where finding_id = any($1::text[]) having max(seq) > 0 on conflict (id) do update set high = greatest(republish.high, excluded.high)", [usable.map((x) => x.finding_id)]);
  return r.rowCount;
}

/**
 * Applies legacy's verdicts (imported at the cutover, `legacy_verdicts`) as its `findings` view showed them: while the finding still
 * matches what the verdict saw, and a not-affected one for 30 days. Only rows without a verdict of their own, so a later verdict is
 * never overwritten; `ids` limits it to those findings (a seed page), else every finding the store holds (an import run after the
 * seed). An applied verdict is news to the source mirror (it fetches `seq > cursor`), so the row moves; its change time stays
 * legacy's, so the mirror carries it as history rather than announcing a finding already judged. Answers how many it applied.
 */
export async function applyLegacyVerdicts(q: Query, ids?: string[]): Promise<number> {
  await q("select pg_advisory_xact_lock(hashtext('security.seq'))");
  const r = await q(
    `update findings f set verdict = d.verdict, verdict_reason = d.reason, verdict_by = d.by_agent, verdict_at = d.decided_at,
       at_severity = f.severity, at_fixed_version = f.fixed_version, at_fix_state = f.fix_state, at_present = f.present,
       at_kev = case when f.kev is not true then f.kev end, at_kev_added = case when f.kev is not true then f.kev_added end,
       -- The verdict is news to the source mirror: a row whose sequence it already passed must move so it fetches it.
       seq = nextval('seq')
     from legacy_verdicts d
     where d.finding_id = f.finding_id and f.verdict is null and ($1::text[] is null or f.finding_id = any($1::text[]))
       and d.at_severity is not distinct from f.severity and d.at_fixed_version is not distinct from f.fixed_version
       and d.at_fix_state is not distinct from f.fix_state and d.at_present is not distinct from f.present
       and (d.verdict <> 'not-affected' or d.decided_at > now() - interval '30 days')`,
    [ids ?? null],
  );
  return r.rowCount;
}

/** Zero Wire briefings, carried the same way. */
async function seedZerowire(q: Query, rows: Record<string, unknown>[]): Promise<number> {
  const usable = rows.filter((r) => isMap(r) && typeof r.guid === "string");
  if (!usable.length) return 0;
  await q("select pg_advisory_xact_lock(hashtext('security.seq'))");
  const r = await q(
    `insert into zerowire (guid, title, url, published, summary, cves, exploitation, ingested_at, republish_seq, seq)
     select guid, title, url, published, summary, coalesce(cves, '{}'), exploitation, coalesce(ingested_at, now()), 0, nextval('seq')
     from jsonb_to_recordset($1::jsonb) as x(guid text, title text, url text, published timestamptz, summary text, cves text[], exploitation text, ingested_at timestamptz) on conflict do nothing`,
    [JSON.stringify(usable)],
  );
  // The rows are sent again so the mirror fills zerowire_seq; a mark makes the source treat them as history.
  await q("insert into republish (id, high) select 1, max(seq) from zerowire where guid = any($1::text[]) having max(seq) > 0 on conflict (id) do update set high = greatest(republish.high, excluded.high)", [usable.map((x) => x.guid)]);
  return r.rowCount;
}

export async function seedState(q: Query): Promise<{ after: string; rows: number; done: boolean }> {
  await q("insert into seeded (id) values (1) on conflict do nothing");
  const r = (await q("select after, rows, done from seeded where id = 1")).rows[0];
  return { after: String(r?.after ?? ""), rows: Number(r?.rows ?? 0), done: r?.done === true };
}

/** One step of the mirror's copy (a source fetch's): up to `pages` pages from where the last stopped, stopping early when the rows run out. Returns whether it is done. */
export async function seedStep(ctx: HostApi, read: (name: string, params: unknown[]) => Promise<Record<string, unknown>[]>, pages = 10): Promise<boolean> {
  const st = await seedState(ctx.db.query);
  if (st.done) return true;
  let after = st.after, total = st.rows;
  for (let i = 0; i < pages; i++) {
    const rows = await read("seed", [after]);
    const wires = after === "" ? await read("seed_zerowire", []) : [];
    const last = rows[rows.length - 1];
    const done = rows.length < PAGE;
    const next = typeof last?.finding_id === "string" ? last.finding_id : after;
    const n = await ctx.db.tx(async ({ query }) => {
      const added = (await seedRows(query, rows)) + (await seedZerowire(query, wires));
      await query("update seeded set after = $1, rows = rows + $2, done = $3 where id = 1", [next, added, done]);
      return added;
    });
    after = next;
    total += n;
    if (done) return true;
  }
  return false;
}
