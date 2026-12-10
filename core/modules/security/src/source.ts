// The `security` source: a read model of mod_security.findings and zerowire in src_security, which agents query with
// source_new and warehouse_query. The view's `seq` is the warehouse cursor; `finding_seq` and `zerowire_seq` are the rows'
// evidence versions, which a verdict binds to.
import type { HostApi } from "@aidenhq/core-sdk";
import { isMap, z } from "@aidenhq/core-sdk";
import { SEED_READ, SEED_ZEROWIRE_READ, seedStep } from "./seed.ts";

type Row = Record<string, unknown>;
const PAGE = 500;
// A republished row carries a time before any source went live, so the kernel writes it as history and announces nothing.
const REPUBLISH_AT = "1970-01-01T00:00:00.000Z";

const FINDING_COLS = {
  target: "text", package: "text", version: "text", vuln_id: "text", finding_id: "text", finding_seq: "bigint", target_kind: "text", tool: "text", pkg_type: "text", purl: "text", locations: "text[]", severity: "text", cvss: "real",
  fixed_version: "text", fix_state: "text", aliases: "text[]", title: "text", description: "text", url: "text", present: "boolean", resolved_at: "timestamptz", resolved_reason: "text", last_seen: "timestamptz",
  kev: "boolean", kev_added: "date", epss: "real", epss_percentile: "real", out_of_scope_reason: "text", verdict: "text", verdict_reason: "text", verdict_by: "text", verdict_at: "timestamptz", at_kev: "boolean", at_kev_added: "date", changed_at: "timestamptz",
};

const FINDINGS_VIEW = `select finding_id, target, target_kind, tool, package, version, pkg_type, purl, locations, vuln_id, aliases, severity, cvss, fixed_version, fix_state, title, description, url, present, resolved_at, last_seen,
  first_seen_at as first_seen, baseline, ingested_at, changed_at, seq, null::tsvector as tsv, verdict, verdict_reason, verdict_by, verdict_at, resolved_reason, kev, kev_added, epss, epss_percentile, out_of_scope_reason, finding_seq, at_kev, at_kev_added from finding`;

export const DECL = {
  name: "security",
  tables: [
    {
      name: "finding",
      key: ["target", "package", "version", "vuln_id"],
      cols: FINDING_COLS,
      tracked: ["severity", "fixed_version", "fix_state", "present", "kev", "out_of_scope_reason", "verdict"],
      scope: "target",
      url: "url",
      // One event per new or changed finding: the module's subscriber files its fix task from it.
      announce: { kind: "security.finding", resource: "target" },
      requiredBy: ["security"],
    },
    {
      name: "zerowire_entry",
      key: ["guid"],
      cols: { guid: "text", title: "text", url: "text", published: "timestamptz", summary: "text", cves: "text[]", exploitation: "text", zerowire_seq: "bigint" },
      tracked: [],
      url: "url",
      search: ["title", "summary", "exploitation"],
      requiredBy: ["security"],
    },
  ],
  views: [
    {
      name: "findings",
      select: FINDINGS_VIEW,
      comment:
        "Vulnerabilities in what we run, one row per (target, package, version, vuln_id). target: host (the VM's OS packages), image:<ref> (a running container image), repo:product, repo:instance, app:<name>. tool grype = a known CVE or GHSA matched against the inventory (severity critical|high|medium|low|negligible|unknown; fixed_version and fix_state fixed|not-fixed|wont-fix|unknown); tool app-auditor = AppSec's App Auditor audit of an app repo. finding_id = the stable short id (use it in task markers). finding_seq = the finding row's evidence version (pass it as seq to finding_verdict); the view's seq is the cursor source_ack uses. present false = no longer found by a scan of that target, or settled when the target was retired; out_of_scope_reason names why a target left the scan batch (retired with no replacement, covered by a replacement, gone from a replacement, or a product target this install does not scan) and such a row is NOT resolved even though present is false; present false with out_of_scope_reason null is resolved. verdict (confirmed|not-affected, with verdict_reason, verdict_by, verdict_at) = Security Watch's review of this finding as it stands now; null = not reviewed, or the finding changed since, or a not-affected verdict is over 30 days old. at_kev and at_kev_added = the KEV listing the verdict judged. changed_at = when the finding last changed in a way an agent should see (not every scan: last_seen moves daily). kev = CISA lists it as exploited in the wild; epss = FIRST's probability (0 to 1) it is exploited in the next 30 days, an epss of 0.1 or more is high. Changes: src_security.changes. No full-text search: tsv is always null (kept only so views over this one keep working); filter by package, vuln_id or target.",
    },
    { name: "changes", select: "select seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false as baseline from change", comment: "Finding changes after first sight: field severity, fixed_version, fix_state, kev, present, out_of_scope_reason or verdict. scope = the target; entity_id = target/package/version/vuln_id." },
    { name: "zerowire", select: "select guid, title, url, published, summary, cves, exploitation, baseline, first_seen_at, ingested_at, seq, tsv, zerowire_seq from zerowire_entry", comment: "Cloudflare Zero Wire briefings on critical CVEs, one row per briefing. cves = the CVE ids it names; exploitation = its sentences about exploitation or CISA KEV; zerowire_seq = the briefing's evidence version (pass the highest matching one you read as zerowire_seq to finding_verdict); ingested_at = when this store first held the briefing's current content (the verdict refresh compares this, not published). Join cves to src_security.findings (vuln_id, aliases)." },
  ],
  // The mirror's own rows, read once to carry legacy's findings into the module's store (src/seed.ts).
  reads: { seed: SEED_READ, seed_zerowire: SEED_ZEROWIRE_READ },
  cursor: "token",
  historyDays: 0,
  everyMs: 300_000,
};

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "string" ? v.slice(0, 10) : null);

function findingRow(r: Row): Row {
  const out: Row = {};
  for (const [c, type] of Object.entries(FINDING_COLS)) {
    const v = c === "finding_seq" ? r.seq : r[c];
    out[c] = v === null || v === undefined ? null : type === "timestamptz" ? iso(v) : type === "date" ? day(v) : v;
  }
  return out;
}
const zerowireRow = (r: Row): Row => ({ guid: r.guid, title: r.title ?? null, url: r.url ?? null, published: r.published ? iso(r.published) : null, summary: r.summary ?? null, cves: r.cves ?? [], exploitation: r.exploitation ?? null, zerowire_seq: r.seq });

// The newest sequence ever handed out: a purged row's seq outlives the row, so the rows' own maximum can fall behind a cursor that is good.
async function latest(q: HostApi["db"]["query"]): Promise<number> {
  const { rows } = await q("select last_value as top from seq");
  return Number(rows[0]?.top ?? 0);
}

/** A one-time republish: rows at or below `high` were moved by the migration, and a row whose old sequence is at or
 * below `cursor` (the mirror's cursor when the republish began) is history; a row it never held is news. */
async function republishMark(q: HostApi["db"]["query"]): Promise<{ high: number; cursor: number | null } | null> {
  const { rows } = await q("select high, cursor from republish where id = 1");
  if (!rows.length) return null;
  const cursor = rows[0]?.cursor;
  return { high: Number(rows[0]?.high), cursor: cursor === null || cursor === undefined ? null : Number(cursor) };
}

/** Rows past `after`, oldest first, from both tables (one sequence orders them). */
async function since(q: HostApi["db"]["query"], after: number) {
  // One statement, so one snapshot: a pass that commits between two reads can never split a page.
  const { rows } = await q(
    `select * from (
       select 'finding' as _t, seq, to_jsonb(f) as j from findings f where seq > $1
       union all
       select 'zerowire' as _t, seq, to_jsonb(z) as j from zerowire z where seq > $1
       union all
       select 'purged' as _t, seq, to_jsonb(p) from purged p where seq > $1
     ) u order by seq limit ${PAGE + 1}`,
    [after],
  );
  const all = rows.slice(0, PAGE).map((r): Row => ({ ...(isMap(r.j) ? r.j : {}), _t: r._t, seq: r.seq }));
  return { all, more: rows.length > PAGE };
}


export async function sourceOp(rest: string, input: unknown, ctx: HostApi): Promise<unknown> {
  const op = rest.slice(rest.indexOf(".") + 1);
  if (op === "decl") return { decl: DECL, listen: false };
  if (op === "scopes") return [{ scope: "findings", retire: "keep", requiredBy: ["security"] }];
  if (op === "start") {
    const since = isMap(input) && typeof input.since === "string" && input.since !== "now" ? input.since : undefined;
    // From now: today's rows are the baseline the first pass reads once, so nothing already known reads as news.
    return since ? { kind: "token", token: "0", repair: { since } } : { kind: "token", token: "0" };
  }
  if (op === "fetch") {
    // First, carry what legacy knew into the store: no scan starts until that is done (src/rounds.ts).
    const rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });
    await seedStep(ctx, async (name, params) => rows.parse(await ctx.host("sources.read", { name, params })).rows);
    const from = isMap(input) && isMap(input.from) ? input.from : {};
    const repair = isMap(from.repair) ? from.repair : undefined;
    const token = typeof from.token === "string" ? from.token : "0";
    // A history walk names its window and resumes from its page (a row sequence). It reads rows by their own time and leaves the
    // live cursor's bookkeeping (republish marks, purge markers) to the live walk.
    if (isMap(input) && input.mode === "history" && typeof from.since === "string" && typeof from.until === "string") {
      const [lo, hi] = [Date.parse(from.since), Date.parse(from.until)];
      const start = Number(typeof from.page === "string" ? from.page : "0");
      if (!Number.isFinite(start)) return { cursorInvalid: true };
      const { all, more } = await since(ctx.db.query, start);
      const items = all.flatMap((r) => {
        if (r._t === "purged") return [];
        const at = iso(r._t === "zerowire" ? (r.published ?? new Date()) : r.changed_at);
        if (!(Date.parse(at) >= lo && Date.parse(at) < hi)) return [];
        return [r._t === "zerowire" ? { at, table: "zerowire_entry", row: zerowireRow(r) } : { at, table: "finding", row: findingRow(r) }];
      });
      const last = String(Number(all[all.length - 1]?.seq ?? start));
      return { page: { items, done: !more, next: { kind: "token" as const, token: "history", ...(more ? { page: last } : {}) } } };
    }
    const after = Number(repair ? (typeof repair.page === "string" ? repair.page : "0") : token);
    if (!Number.isFinite(after) || !Number.isFinite(Number(token)) || Number(token) > (await latest(ctx.db.query))) return { cursorInvalid: true };
    let rep = await republishMark(ctx.db.query);
    // The incoming cursor proves the previous page committed, so a retried page still goes out as history.
    if (rep !== null && after >= rep.high) {
      await ctx.db.query("update findings set republish_seq = null where republish_seq is not null");
      await ctx.db.query("update zerowire set republish_seq = null where republish_seq is not null");
      await ctx.db.query("delete from republish where id = 1");
      rep = null;
    } else if (rep !== null && rep.cursor === null) {
      // Where the mirror stood when the republish began: a later page's cursor has moved past rows it never held.
      await ctx.db.query("update republish set cursor = $1 where id = 1 and cursor is null", [after]);
      rep.cursor = after;
    }
    // A deletion the cursor has passed was committed to the mirror.
    await ctx.db.query("delete from purged where seq <= $1", [after]);
    const { all, more } = await since(ctx.db.query, after);
    const items = all.map((r) => {
      // A purged finding is deleted from the mirror (no row is sent, and nothing is announced).
      if (r._t === "purged") return { at: REPUBLISH_AT, replace: { table: "finding", where: { target: String(r.target), package: String(r.package), version: String(r.version), vuln_id: String(r.vuln_id) }, keys: [] } };
      // Only a row the mirror already held (its old sequence is at or below the republish's starting cursor) and that
      // this migration moved is history.
      const held = rep !== null && rep.cursor !== null && r.republish_seq !== null && Number(r.republish_seq) <= rep.cursor && Number(r.seq) <= rep.high;
      if (r._t === "zerowire") return { at: held ? REPUBLISH_AT : iso(r.published ?? new Date()), table: "zerowire_entry", row: zerowireRow(r) };
      return { at: held ? REPUBLISH_AT : iso(r.changed_at), table: "finding", row: findingRow(r) };
    });
    const lastSeq = all.length ? String(Number(all[all.length - 1]?.seq)) : String(after);
    if (repair) {
      const since = typeof repair.since === "string" ? repair.since : "";
      return { page: { items, done: !more, next: more ? { kind: "token", token, repair: { since, page: lastSeq } } : { kind: "token", token } } };
    }
    return { page: { items, done: !more, next: { kind: "token", token: lastSeq } } };
  }
  throw new Error(`security has no source op ${op}`);
}
