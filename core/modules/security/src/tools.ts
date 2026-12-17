import { z, type HostApi, isMap, Refused, repoArg } from "@aidenhq/core-sdk";
import { auditStep, type App, type Call, type Step } from "./auditor.ts";
import { recordRound } from "./rounds.ts";

const SEVERITIES: readonly string[] = ["critical", "high", "medium", "low"];
const VERDICTS: readonly string[] = ["confirmed", "not-affected"];
const SEQUENCE = z.union([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^\d+$/)]);

function only(input: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (!isMap(input)) throw new Refused(`${what} takes an object`);
  const extra = Object.keys(input).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Refused(`${what} takes only ${allowed.join(", ")}: not ${extra.join(", ")}`);
  return input;
}
function need(o: Record<string, unknown>, key: string, max: number): string {
  const v = o[key];
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Refused(`${key} is required text of at most ${max} characters`);
  return v;
}

function sequence(value: unknown, what: string): string {
  const parsed = SEQUENCE.safeParse(value);
  if (!parsed.success) throw new Refused(`${what} is a non-negative integer`);
  return String(BigInt(parsed.data));
}

/** The `seq` each row had when the caller read it: one version for the group, or a map from finding_id to its own. */
function evidenceVersion(a: Record<string, unknown>, ids: readonly string[]): Map<string, string> {
  const v = a.seq;
  if (v === undefined) throw new Refused("seq is required: give each finding's finding_seq, one value for the whole group or a map from finding_id");
  if (!isMap(v)) {
    const one = sequence(v, "seq");
    return new Map(ids.map((id) => [id, one]));
  }
  const named = new Set(Object.keys(v));
  const extra = [...named].filter((id) => !ids.includes(id));
  if (extra.length) throw new Refused(`seq names ${extra.join(", ")}, which this call does not name`);
  const missing = ids.filter((id) => !named.has(id));
  if (missing.length) throw new Refused(`seq is missing ${missing.join(", ")}: give each finding's seq, or one seq for the whole group`);
  return new Map(ids.map((id) => [id, sequence(v[id], `seq for ${id}`)]));
}

/**
 * The highest Zero Wire briefing version the caller read for each finding, as a map from finding_id to it: one value only
 * when the call names one finding, since a maximum taken across separate reads can hide a lower briefing another finding's
 * read passed.
 */
function zerowireVersion(a: Record<string, unknown>, ids: readonly string[]): Map<string, string> {
  const v = a.zerowire_seq;
  if (v === undefined) throw new Refused("zerowire_seq is required: give the highest matching briefing version read for each finding (0 when none)");
  if (!isMap(v)) {
    if (ids.length !== 1) throw new Refused(`zerowire_seq is a map from finding_id to the highest matching briefing version read for it when this call names ${ids.length} findings; a single value only names one finding`);
    const one = sequence(v, "zerowire_seq");
    return new Map(ids.map((id) => [id, one]));
  }
  const named = new Set(Object.keys(v));
  const extra = [...named].filter((id) => !ids.includes(id));
  if (extra.length) throw new Refused(`zerowire_seq names ${extra.join(", ")}, which this call does not name`);
  const missing = ids.filter((id) => !named.has(id));
  if (missing.length) throw new Refused(`zerowire_seq is missing ${missing.join(", ")}: give each finding's highest matching briefing version (0 when none)`);
  return new Map(ids.map((id) => [id, sequence(v[id], `zerowire_seq for ${id}`)]));
}

/** Records a finished round (its checks' passes, verified and merged) as one pass, once: a second call for the same round does nothing. */
export async function recordScan(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = only(input, ["round"], "security_record_scan");
  if (typeof a.round !== "number" || !Number.isInteger(a.round) || a.round < 1) throw new Refused("round is a round's number");
  return recordRound(ctx, a.round);
}

/** The scanner's state, always with why: a missing pass says what the scan is waiting on, never a bare null. */
export async function scanStatus(_input: unknown, ctx: HostApi): Promise<unknown> {
  const pass = (await ctx.db.query("select recorded_at, finished_at, written, failure, notes from passes order by id desc limit 1")).rows[0];
  const counts = (await ctx.db.query("select severity, count(*)::int as n from findings where present and out_of_scope_reason is null and (verdict is distinct from 'not-affected') group by severity order by severity")).rows;
  const round = (await ctx.db.query("select r.started_at, r.recorded_at, count(s.*)::int as total, count(s.*) filter (where s.status in ('done', 'failed'))::int as ended from rounds r left join scans s on s.round = r.id group by r.id order by r.id desc limit 1")).rows[0];
  const last = pass ? { recorded_at: pass.recorded_at, finished_at: pass.finished_at, written: pass.written, failure: pass.failure, notes: pass.notes } : null;
  const [state, why] = round && !round.recorded_at
    ? ["running", `a scan round started ${String(round.started_at)}: ${round.ended} of ${round.total} checks have ended`]
    : !pass
      ? ["not_started", "no scan has been recorded yet: a round starts at the next hourly tick, and its pass is recorded when its last check ends"]
      : pass.failure
        ? ["failed", String(pass.failure)]
        : ["idle", "the last round was recorded; the next starts about 20 hours after it began"];
  return { state, why, last_pass: last, open: Object.fromEntries(counts.map((c) => [String(c.severity), c.n])) };
}

/** One call may record at most this many rows. */
const VERDICT_MAX_IDS = 200;

/** The concrete finding ids a scope names: explicit ids checked to exist, or an exact package + version + vuln_id (optionally narrowed to targets) resolved in SQL. */
async function resolveFindings(a: Record<string, unknown>, ctx: HostApi): Promise<string[]> {
  const list = (key: string, max: number): string[] | undefined => {
    const v = a[key];
    if (v === undefined) return undefined;
    const parsed = z.array(z.string().min(1).max(300)).min(1).max(max).safeParse(v);
    if (!parsed.success) throw new Refused(`${key} is a list of 1 to ${max} texts`);
    return parsed.data;
  };
  const one = (key: string, max: number): string | undefined => (a[key] === undefined ? undefined : need(a, key, max));
  const id = one("finding_id", 64);
  const ids = list("finding_ids", VERDICT_MAX_IDS);
  const [pkg, version, vuln] = [one("package", 300), one("version", 300), one("vuln_id", 100)];
  const targets = list("targets", VERDICT_MAX_IDS);
  const scoped = pkg !== undefined || version !== undefined || vuln !== undefined;
  const explicit = id !== undefined ? [id] : ids;
  if (id !== undefined && ids) throw new Refused("give finding_id or finding_ids, not both");
  if (explicit && scoped) throw new Refused("give finding_id / finding_ids, or a package + version + vuln_id scope, not both");
  if (scoped && (pkg === undefined || version === undefined || vuln === undefined)) throw new Refused("an exact scope needs package, version and vuln_id together");
  if (targets && !scoped) throw new Refused("targets narrows the package + version + vuln_id scope; give that scope too");
  if (explicit) {
    const unique = [...new Set(explicit)];
    if (unique.length > VERDICT_MAX_IDS) throw new Refused(`${unique.length} finding ids is over the ${VERDICT_MAX_IDS} one call may record; split the group`);
    const have = new Set((await ctx.db.query("select finding_id from findings where finding_id = any($1::text[])", [unique])).rows.map((r) => String(r.finding_id)));
    const missing = unique.filter((x) => !have.has(x));
    if (missing.length) throw new Refused(`no finding ${missing.join(", ")}`);
    return unique;
  }
  if (!scoped) throw new Refused("give finding_id, finding_ids, or package + version + vuln_id");
  const text = `${pkg} ${version} ${vuln}${targets ? ` on ${targets.join(", ")}` : ""}`;
  // count(*) over () counts the whole match before the limit, so a refusal can say how many rows the scope reaches.
  const r = await ctx.db.query(`select finding_id, count(*) over () as total from findings where package = $1 and version = $2 and vuln_id = $3${targets ? " and target = any($4::text[])" : ""} order by finding_id limit ${VERDICT_MAX_IDS + 1}`, targets ? [pkg, version, vuln, targets] : [pkg, version, vuln]);
  const total = Number(r.rows[0]?.total ?? 0);
  if (!total) throw new Refused(`no finding matches ${text}`);
  if (total > VERDICT_MAX_IDS) throw new Refused(`${total} findings match ${text}, over the ${VERDICT_MAX_IDS} one call may record; narrow it with targets or finding_ids`);
  return r.rows.map((x) => String(x.finding_id));
}

/** Security Watch's verdict on a finding, or a verified group, as it stands now; each row keeps its own at_* snapshot and the verdict lapses when its finding changes. */
export async function findingVerdict(input: unknown, ctx: HostApi): Promise<{ finding_ids: string[]; count: number; verdict: string }> {
  const a = only(input, ["finding_id", "finding_ids", "package", "version", "vuln_id", "targets", "verdict", "reason", "seq", "zerowire_seq"], "finding_verdict");
  const verdict = need(a, "verdict", 20);
  if (!VERDICTS.includes(verdict)) throw new Refused(`verdict is ${VERDICTS.join(" or ")}`);
  const reason = need(a, "reason", 2000);
  const ids = await resolveFindings(a, ctx);
  const evidence = evidenceVersion(a, ids);
  const zerowire = zerowireVersion(a, ids);
  const by = ctx.call.ref?.agent ?? "unknown";
  await ctx.db.tx(({ query }) => writeVerdict(query, ids, { verdict, reason, by: String(by), findings: evidence, zerowire }));
  return { finding_ids: ids, count: ids.length, verdict };
}

/**
 * Writes one verdict over `ids` in the caller's transaction. The lock is its own statement, so the update sees a scan that
 * committed before it took the lock; an `evidence` version read by the caller is checked under that same lock, so a scan
 * that changed a row first refuses the whole call. `zerowire` is the highest briefing version the caller read for each
 * finding: a supplied nonzero version must be the seq of a briefing matching that finding, and a matching briefing
 * ingested in the 30-day window after that finding's read is new evidence, so the same lock refuses the whole call
 * rather than recording a verdict that never saw it. `verdict_at` is the transaction's start (`now()`), the moment the caller began the verdict; a scan that
 * committed after that start left a later `changed_at`, and `greatest` keeps it rather than dating the change back to the
 * verdict, so the row stays in the sweep and a later verdict judges it. Rows whose verdict, judged snapshot and evidence
 * are unchanged move nothing. A stale version whose row already carries the same verdict on unchanged evidence (and no
 * matching briefing since that verdict) is a no-op success instead: the caller is retrying against the lagging mirror,
 * and the row must not be rewritten.
 */
export async function writeVerdict(query: HostApi["db"]["query"], ids: string[], w: { verdict: string; reason: string; by: string; findings?: Map<string, string>; zerowire?: Map<string, string> }): Promise<void> {
  const { verdict, reason, by, findings, zerowire } = w;
  // Both tables take their `seq` under the one advisory lock, so a briefing above the finding's seq landed after the
  // verdict (covering a scan that waited for the lock, whose ingested_at predates verdict_at); ingested_at past verdict_at
  // still counts when a later scan has moved the finding's seq above the briefing.
  const briefingSinceVerdict = `exists (select 1 from zerowire z where (z.seq > findings.seq or z.ingested_at > findings.verdict_at) and z.ingested_at >= now() - interval '30 days'
    and (findings.vuln_id = any(z.cves) or findings.aliases && z.cves))`;
  await query("select pg_advisory_xact_lock(hashtext('security.seq'))");
  let writing = ids;
  if (findings) {
    // A stale version is satisfied when the row already carries this verdict on the same evidence: the caller read a
    // mirror that has not caught up yet (it refreshes every 5 minutes), and another run recorded the verdict meanwhile.
    // A verdict write dates verdict_at and changed_at from the same transaction start, so any finding change committed
    // after it leaves a different changed_at (later, or earlier when the scan's transaction began first).
    const rows = (await query(
      `select finding_id, seq, verdict,
         (verdict = $2) as verdict_matches,
         ((at_severity, at_fixed_version, at_fix_state, at_present, at_kev, at_kev_added)
             is not distinct from (severity, fixed_version, fix_state, present, kev, kev_added)) as snapshot_matches,
         (changed_at = verdict_at) as ordering_matches,
         (not ${briefingSinceVerdict}) as no_new_briefing
       from findings where finding_id = any($1::text[])`,
      [ids, verdict],
    )).rows;
    const stored = new Map(rows.map((r) => [String(r.finding_id), r]));
    const satisfied = (row: Record<string, unknown> | undefined): boolean =>
      row?.verdict_matches === true && row.snapshot_matches === true && row.ordering_matches === true && row.no_new_briefing === true;
    const stale = new Map(ids.flatMap((id) => {
      const row = stored.get(id);
      return !row || String(row.seq) !== findings.get(id) ? [[id, row] as const] : [];
    }));
    if ([...stale.values()].some((row) => !satisfied(row))) {
      const detail = [...stale].map(([id, row]) => {
        const why = !row
          ? ["the finding no longer exists"]
          : row.verdict !== verdict
            ? []
            : [
                ...(row.snapshot_matches === true ? [] : ["the finding's evidence changed since that verdict"]),
                ...(row.ordering_matches === true ? [] : ["the finding changed after that verdict"]),
                ...(row.no_new_briefing === true ? [] : ["a matching Zero Wire briefing arrived after that verdict"]),
              ];
        return `${id} (stored seq ${row ? String(row.seq) : "none"}, stored verdict ${row?.verdict ?? "none"}${why.length ? `; ${why.join("; ")}` : ""})`;
      }).join(", ");
      throw new Refused(`the verdict was not recorded for ${detail}; nothing was written: re-read it from src_security.findings and record the verdict again`);
    }
    // Stale rows are already recorded: leave them out of the update and the caller-version briefing check, so a retry
    // never rewrites their reason or refuses them for a briefing the stored verdict already covered.
    writing = ids.filter((id) => !stale.has(id));
  }
  if (zerowire && writing.length) {
    // Validate only rows being written: a satisfied stale row's briefing version may already have been replaced.
    const mismatched = (await query(
      `select v.finding_id, v.seen from unnest($1::text[], $2::text[]) as v(finding_id, seen)
         left join findings f on f.finding_id = v.finding_id
       where v.seen::bigint <> 0 and not exists (
         select 1 from zerowire z where z.seq = v.seen::bigint
           and (f.vuln_id = any(z.cves) or f.aliases && z.cves))
       order by v.finding_id`,
      [writing, writing.map((id) => zerowire.get(id) ?? "0")],
    )).rows;
    if (mismatched.length) {
      const bad = mismatched.map((r) => `${String(r.finding_id)} (zerowire_seq ${String(r.seen)})`).join(", ");
      throw new Refused(`the supplied zerowire_seq for ${bad} does not match a Zero Wire briefing for that finding; nothing was written: re-read src_security.zerowire and record the verdict again`);
    }
    const briefings = (await query(
      `select distinct v.finding_id, v.seen, z.guid from unnest($1::text[], $2::text[]) as v(finding_id, seen)
         join findings f on f.finding_id = v.finding_id
         join zerowire z on (f.vuln_id = any(z.cves) or f.aliases && z.cves)
       where z.seq > v.seen::bigint and z.ingested_at >= now() - interval '30 days'`,
      [writing, writing.map((id) => zerowire.get(id) ?? "0")],
    )).rows;
    if (briefings.length) throw new Refused(`a Zero Wire briefing ${briefings.map((r) => `${String(r.guid)} for ${String(r.finding_id)} (zerowire_seq ${String(r.seen)})`).join(", ")} is newer than the supplied zerowire_seq; nothing was written: re-read src_security.zerowire and record the verdict again`);
  }
  if (!writing.length) return;
  await query(
    `update findings set verdict=$2, verdict_reason=$3, verdict_by=$4, verdict_at=now(), at_severity=severity, at_fixed_version=fixed_version, at_fix_state=fix_state, at_present=present, at_kev=kev, at_kev_added=kev_added, seq=nextval('seq'), changed_at=greatest(changed_at, now()) where finding_id = any($1::text[])
       and ((verdict, verdict_reason, verdict_by, at_severity, at_fixed_version, at_fix_state, at_present, at_kev, at_kev_added) is distinct from ($2, $3, $4, severity, fixed_version, fix_state, present, kev, kev_added)
         or changed_at > verdict_at
         or ${briefingSinceVerdict})`,
    [writing, verdict, reason, by],
  );
}

/** One App Auditor step over the apps the caller names (from `app_list`): the agents org's repos only, the fleet org's repos only. */
export async function securityAppAudit(input: unknown, ctx: HostApi): Promise<Step> {
  const a = only(input, ["apps"], "security_app_audit");
  if (!Array.isArray(a.apps) || a.apps.length > 200) throw new Refused("apps is a list of at most 200 { name, repo }");
  const apps = a.apps.flatMap((x): App[] => (isMap(x) && typeof x.name === "string" && typeof x.repo === "string" ? [{ name: x.name, repo: x.repo }] : []));
  const set = z.record(z.string(), z.object({ value: z.unknown() }).optional()).parse(await ctx.host("settings.read", { keys: ["app_auditor_url", "github_fleet_org"] }));
  const url = set.app_auditor_url?.value;
  const org = set.github_fleet_org?.value;
  if (typeof url !== "string" || !url) return { written: 0, due: [], collected: [], notes: ["the App Auditor address is not set: the pass is off"] };
  const call: Call = (tool, args) => ctx.tools.call("app_auditor", tool, args);
  return ctx.db.tx(({ query }) => auditStep(query, call, { apps, org: typeof org === "string" ? org : "", now: new Date(), lock: async () => void (await query("select pg_advisory_xact_lock(hashtext('security.seq'))")) }));
}

/** The job an agent's `start_vibe_audit` returned for a repo, recorded so the next step collects it. */
export async function securityAuditStarted(input: unknown, ctx: HostApi): Promise<{ repo: string }> {
  const a = only(input, ["repo", "job_id"], "security_audit_started");
  const repo = repoArg(need(a, "repo", 500));
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Refused("repo is owner/name, for example acme/api");
  await ctx.db.query("insert into auditor (repo, job) values ($1, $2) on conflict (repo) do update set job = excluded.job", [repo, need(a, "job_id", 200)]);
  return { repo };
}
