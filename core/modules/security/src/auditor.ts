// App Auditor (the `app_auditor_url` setting): a vibe audit of each app repo when it is new to us and weekly after (the
// auditor diffs against its prior audit itself). Its findings are rows of tool `app-auditor` on target `app:<name>`. The
// connection is `app_auditor`: its address and Cloudflare Access client id are settings and the client secret is the
// connection's own credential, so this module never holds the token. At most one new job per step (the auditor's cap is 2
// jobs, shared with people's /audit runs); a write is the agent's own call (`start_vibe_audit`, then `security_audit_started`),
// never this module's. Only repos of the agents org go to it: its token can read every team's reports.
import { createHash } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { upsertFinding } from "./record.ts";
import type { Finding } from "./result.ts";

type Query = HostApi["db"]["query"];
export type Call = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
export type App = { name: string; repo: string };

const SEV: Record<string, string> = { P0: "critical", P1: "high", P2: "medium", P3: "low" };
const WEEK = 7 * 86_400_000;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const clip = (s: string, n: number): string | null => (s ? s.slice(0, n) : null);

/** A tool answer's body: structured content, JSON text, or the value itself. */
export function bodyOf(raw: unknown): Record<string, unknown> {
  // The host answers a tool call as { kind: "ok", result }; the vendor payload is the result, structured or as JSON text.
  const v = isMap(raw) && raw.kind === "ok" && "result" in raw ? raw.result : raw;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return isMap(parsed) ? parsed : { text: v };
    } catch {
      return { text: v };
    }
  }
  if (!isMap(v)) return {};
  if (isMap(v.structuredContent)) return isMap(v.structuredContent.result) ? v.structuredContent.result : v.structuredContent;
  const first = Array.isArray(v.content) ? v.content[0] : undefined;
  if (isMap(first) && typeof first.text === "string") {
    try {
      const parsed: unknown = JSON.parse(first.text);
      return isMap(parsed) ? parsed : { text: first.text };
    } catch {
      return { text: first.text };
    }
  }
  return v;
}

export const agentsOrgRepo = (repo: string, org: string): boolean => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) && org !== "" && repo.split("/")[0]?.toLowerCase() === org.toLowerCase();

/** One finished audit's findings as rows; the version is empty so a finding keeps its key across runs. */
export function auditorRows(app: string, findings: unknown[]): Finding[] {
  const target = `app:${app}`;
  return findings.flatMap((f) => {
    if (!isMap(f) || !text(f.id)) return [];
    const pkg = text(f.component) || "(app)";
    const vuln = `app-auditor:${text(f.id)}`;
    const description = [text(f.description), text(f.impact) && `Impact: ${text(f.impact)}`, text(f.remediation) && `Remediation: ${text(f.remediation)}`].filter(Boolean).join("\n\n");
    return [{
      target, package: pkg, version: "", vuln_id: vuln, finding_id: createHash("sha256").update(`${target}|${pkg}||${vuln}`).digest("hex").slice(0, 16), target_kind: "app", pkg_type: null, purl: null,
      locations: text(f.location) ? [text(f.location)] : [], severity: SEV[text(f.severity)] ?? "unknown", cvss: null, fixed_version: null, fix_state: null, aliases: [], title: clip(text(f.title), 300),
      description: clip(description, 2000), url: null, kev: null, kev_added: null, epss: null, epss_percentile: null,
    }];
  });
}

export type Step = { written: number; due: string[]; collected: string[]; notes: string[] };

/** One App Auditor step: collect each finished job, and name the one repo (at most) to start an audit for: never audited, or the last audit a week old. Apps sharing a repo are audited once, under the first app's name. */
/** Every remote read comes first, with no lock held; the writes follow after `lock` (the finding sequence's lock), so a slow auditor never stalls other Security writes. */
export async function auditStep(q: Query, call: Call, o: { apps: App[]; org: string; now: Date; lock?: () => Promise<void> }): Promise<Step> {
  const { apps, org, now } = o;
  const writes: (() => Promise<void>)[] = [];
  const out: Step = { written: 0, due: [], collected: [], notes: [] };
  const byRepo = new Map<string, App>();
  for (const a of apps) if (agentsOrgRepo(a.repo, org) && !byRepo.has(a.repo)) byRepo.set(a.repo, a);
  for (const app of byRepo.values()) {
    const st = (await q("select job, done_at, failed_at from auditor where repo = $1", [app.repo])).rows[0];
    const job = typeof st?.job === "string" ? st.job : null;
    if (job) {
      const s = bodyOf(await call("get_job_status", { job_id: job }));
      if (s.status === "completed") {
        const found = bodyOf(await call("get_findings", { job_id: job, min_severity: "P3" }));
        // A refusal or a malformed answer keeps the job pending: the report is not lost, and the next step asks again.
        if (!Array.isArray(found.findings)) {
          out.notes.push(`App Auditor job ${job} for ${app.repo} is completed but its findings could not be read: asking again next step`);
          continue;
        }
        const rows = auditorRows(app.name, found.findings);
        writes.push(async () => {
          // Upserts only: a delta audit may not list what it didn't re-check, so nothing is resolved from here.
          for (const f of rows) {
            const cur = (await q("select * from findings where target = $1 and package = $2 and version = $3 and vuln_id = $4", [f.target, f.package, f.version, f.vuln_id])).rows[0];
            out.written += await upsertFinding(q, f, { tool: "app-auditor", cur, now });
          }
          await q("update auditor set job = null, done_at = $2 where repo = $1 and job = $3", [app.repo, now, job]);
        });
        out.collected.push(app.repo);
      } else if (s.status === "failed" || s.status === "cancelled") {
        writes.push(async () => void (await q("update auditor set job = null, failed_at = $2 where repo = $1 and job = $3", [app.repo, now, job])));
        out.notes.push(`App Auditor job ${job} for ${app.repo} ${text(s.status)}: ${text(s.error).slice(0, 300)}`);
      }
      continue;
    }
    // A timestamp arrives over the worker RPC as an ISO string.
    const ms = (v: unknown): number => (typeof v === "string" || v instanceof Date ? (Number.isFinite(new Date(v).getTime()) ? new Date(v).getTime() : 0) : 0);
    const last = Math.max(ms(st?.done_at), ms(st?.failed_at));
    if (out.due.length || now.getTime() - last < WEEK) continue;
    out.due.push(app.repo);
  }
  if (writes.length) {
    await o.lock?.();
    for (const w of writes) await w();
  }
  return out;
}
