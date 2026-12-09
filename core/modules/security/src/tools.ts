import { z, type HostApi, isMap } from "@aidenhq/core-sdk";
import { auditStep, type App, type Call, type Step } from "./auditor.ts";
import { record } from "./record.ts";
import { parseResult } from "./result.ts";

const SEVERITIES: readonly string[] = ["critical", "high", "medium", "low"];
const VERDICTS: readonly string[] = ["confirmed", "not-affected"];

function only(input: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (!isMap(input)) throw new Error(`${what} takes an object`);
  const extra = Object.keys(input).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${what} takes only ${allowed.join(", ")}: not ${extra.join(", ")}`);
  return input;
}
function need(o: Record<string, unknown>, key: string, max: number): string {
  const v = o[key];
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`${key} is required text of at most ${max} characters`);
  return v;
}

/** Records one pass of the scan recipe: settles it, writes it, and announces `security.scan_done` once when it wrote anything. */
export async function recordScan(input: unknown, ctx: HostApi): Promise<{ written: number; failure: string | null; notes: number }> {
  const result = parseResult(isMap(input) && "result" in input ? input.result : input);
  const now = new Date();
  const r = await ctx.db.tx(({ query }) => record(query, result, now));
  if (r.written > 0) await ctx.events.append({ kind: "security.scan_done", sourceId: `scan:${result.finishedAt ?? now.toISOString()}`, body: { resource: "scan", at: now.toISOString(), written: r.written } });
  return { written: r.written, failure: r.failure, notes: r.plan.unverified.length + r.plan.skipped.length };
}

export async function scanStatus(_input: unknown, ctx: HostApi): Promise<unknown> {
  const pass = (await ctx.db.query("select recorded_at, finished_at, written, failure, notes from passes order by id desc limit 1")).rows[0];
  const counts = (await ctx.db.query("select severity, count(*)::int as n from findings where present and out_of_scope_reason is null and (verdict is distinct from 'not-affected') group by severity order by severity")).rows;
  return { last_pass: pass ? { recorded_at: pass.recorded_at, finished_at: pass.finished_at, written: pass.written, failure: pass.failure, notes: pass.notes } : null, open: Object.fromEntries(counts.map((c) => [String(c.severity), c.n])) };
}

/** One call may record at most this many rows. */
export const VERDICT_MAX_IDS = 200;

/** The concrete finding ids a scope names: explicit ids checked to exist, or an exact package + version + vuln_id (optionally narrowed to targets) resolved in SQL. */
async function resolveFindings(a: Record<string, unknown>, ctx: HostApi): Promise<string[]> {
  const list = (key: string, max: number): string[] | undefined => {
    const v = a[key];
    if (v === undefined) return undefined;
    const parsed = z.array(z.string().min(1).max(300)).min(1).max(max).safeParse(v);
    if (!parsed.success) throw new Error(`${key} is a list of 1 to ${max} texts`);
    return parsed.data;
  };
  const one = (key: string, max: number): string | undefined => (a[key] === undefined ? undefined : need(a, key, max));
  const id = one("finding_id", 64);
  const ids = list("finding_ids", VERDICT_MAX_IDS);
  const [pkg, version, vuln] = [one("package", 300), one("version", 300), one("vuln_id", 100)];
  const targets = list("targets", VERDICT_MAX_IDS);
  const scoped = pkg !== undefined || version !== undefined || vuln !== undefined;
  const explicit = id !== undefined ? [id] : ids;
  if (id !== undefined && ids) throw new Error("give finding_id or finding_ids, not both");
  if (explicit && scoped) throw new Error("give finding_id / finding_ids, or a package + version + vuln_id scope, not both");
  if (scoped && (pkg === undefined || version === undefined || vuln === undefined)) throw new Error("an exact scope needs package, version and vuln_id together");
  if (targets && !scoped) throw new Error("targets narrows the package + version + vuln_id scope; give that scope too");
  if (explicit) {
    const unique = [...new Set(explicit)];
    if (unique.length > VERDICT_MAX_IDS) throw new Error(`${unique.length} finding ids is over the ${VERDICT_MAX_IDS} one call may record; split the group`);
    const have = new Set((await ctx.db.query("select finding_id from findings where finding_id = any($1::text[])", [unique])).rows.map((r) => String(r.finding_id)));
    const missing = unique.filter((x) => !have.has(x));
    if (missing.length) throw new Error(`no finding ${missing.join(", ")}`);
    return unique;
  }
  if (!scoped) throw new Error("give finding_id, finding_ids, or package + version + vuln_id");
  const text = `${pkg} ${version} ${vuln}${targets ? ` on ${targets.join(", ")}` : ""}`;
  // count(*) over () counts the whole match before the limit, so a refusal can say how many rows the scope reaches.
  const r = await ctx.db.query(`select finding_id, count(*) over () as total from findings where package = $1 and version = $2 and vuln_id = $3${targets ? " and target = any($4::text[])" : ""} order by finding_id limit ${VERDICT_MAX_IDS + 1}`, targets ? [pkg, version, vuln, targets] : [pkg, version, vuln]);
  const total = Number(r.rows[0]?.total ?? 0);
  if (!total) throw new Error(`no finding matches ${text}`);
  if (total > VERDICT_MAX_IDS) throw new Error(`${total} findings match ${text}, over the ${VERDICT_MAX_IDS} one call may record; narrow it with targets or finding_ids`);
  return r.rows.map((x) => String(x.finding_id));
}

/** Security Watch's verdict on a finding, or a verified group, as it stands now; each row keeps its own at_* snapshot and the verdict lapses when its finding changes. */
export async function findingVerdict(input: unknown, ctx: HostApi): Promise<{ finding_ids: string[]; count: number; verdict: string }> {
  const a = only(input, ["finding_id", "finding_ids", "package", "version", "vuln_id", "targets", "verdict", "reason"], "finding_verdict");
  const verdict = need(a, "verdict", 20);
  if (!VERDICTS.includes(verdict)) throw new Error(`verdict is ${VERDICTS.join(" or ")}`);
  const reason = need(a, "reason", 2000);
  const ids = await resolveFindings(a, ctx);
  const by = ctx.call.ref?.agent ?? "unknown";
  // Lock in its own statement so the update sees a committed scan; it moves only when the verdict, the finding it judged, or an exploitation signal is newer.
  await ctx.db.tx(async ({ query }) => {
    await query("select pg_advisory_xact_lock(hashtext('security.seq'))");
    await query(
      `update findings set verdict=$2, verdict_reason=$3, verdict_by=$4, verdict_at=now(), at_severity=severity, at_fixed_version=fixed_version, at_fix_state=fix_state, at_present=present, seq=nextval('seq'), changed_at=now() where finding_id = any($1::text[])
         and ((verdict, verdict_reason, verdict_by, at_severity, at_fixed_version, at_fix_state, at_present) is distinct from ($2, $3, $4, severity, fixed_version, fix_state, present)
           or (kev_added is not null and kev_added > verdict_at)
           or exists (select 1 from zerowire z where z.published > findings.verdict_at and z.published >= now() - interval '30 days' and z.exploitation is not null and (findings.vuln_id = any(z.cves) or findings.aliases && z.cves)))`,
      [ids, verdict, reason, String(by)],
    );
  });
  return { finding_ids: ids, count: ids.length, verdict };
}

/** The Red Teamer's report: the finding and its proof of concept. It takes no patch and writes to no code. */
export async function securityReport(input: unknown, ctx: HostApi): Promise<{ report: number }> {
  const a = only(input, ["target", "severity", "title", "proof", "impact", "suggested_fix"], "security_report");
  const severity = need(a, "severity", 10);
  if (!SEVERITIES.includes(severity)) throw new Error(`severity is ${SEVERITIES.join(", ")}`);
  const fix = typeof a.suggested_fix === "string" && a.suggested_fix.trim() ? a.suggested_fix.slice(0, 4000) : null;
  const r = await ctx.db.query("insert into reports (target, severity, title, proof, impact, suggested_fix) values ($1,$2,$3,$4,$5,$6) returning id", [need(a, "target", 200), severity, need(a, "title", 300), need(a, "proof", 20_000), need(a, "impact", 4000), fix]);
  return { report: Number(r.rows[0]?.id) };
}

/** One App Auditor step over the apps the caller names (from `app_list`): the agents org's repos only, the fleet org's repos only. */
export async function securityAppAudit(input: unknown, ctx: HostApi): Promise<Step> {
  const a = only(input, ["apps"], "security_app_audit");
  if (!Array.isArray(a.apps) || a.apps.length > 200) throw new Error("apps is a list of at most 200 { name, repo }");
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
  const repo = need(a, "repo", 200);
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error("repo is owner/name");
  await ctx.db.query("insert into auditor (repo, job) values ($1, $2) on conflict (repo) do update set job = excluded.job", [repo, need(a, "job_id", 200)]);
  return { repo };
}
