// The fix task each new high or critical finding owes; medium and low findings go to the weekly summary.
// One per source package version, ever: what a claimed group or the day cap leaves is Security Watch's triage to cover.
import { createHash } from "node:crypto";
import { deliverOnce, isMap, text, type HostApi } from "@aidenhq/core-sdk";
import { imageFix, imageNote } from "./image-source.ts";
import { advance, type CallEffect } from "./rounds.ts";

const AGENT = "security-watch";
const URGENT = new Set(["critical", "high"]);
const DAY_CAP = 25;
// The source a package is built from: a distro purl's `upstream=name[@version]`, else the package itself at its version.
function sourceOf(d: Record<string, unknown>): { name: string; version: string } {
  const raw = /[?&]upstream=([^&]+)/.exec(text(d.purl))?.[1];
  let up = "";
  try {
    up = raw ? decodeURIComponent(raw) : "";
  } catch {
    up = "";
  }
  const [name, version] = up.split("@");
  return { name: name || text(d.package), version: version || text(d.version) };
}
// Keyed by ecosystem, since two can share a name and version; a versionless row (an App Auditor finding) names no upgrade.
const groupOf = (d: Record<string, unknown>, s: { name: string; version: string }): string =>
  createHash("sha256").update(s.version ? `${text(d.pkg_type)}|${s.name}|${s.version}` : `finding|${text(d.finding_id)}`).digest("hex").slice(0, 16);
// What triage searches to find the task a later CVE in the same source version shares: the source, not the CVE, is the upgrade.
const sourceMarker = (d: Record<string, unknown>, s: { name: string; version: string }): string =>
  `security:source:${text(d.pkg_type)}:${s.name}@${s.version}`;

type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";

// Its filing key is the finding group: filed once ever (a closed task included), whatever the group's later findings.
export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[]; key: string; dedupe_closed: true };
const groupKey = (markers: string[]): string | undefined => markers.find((m) => m.startsWith("finding-group:"));

function taskFor(d: Record<string, unknown>, src: { name: string; version: string }): { title: string; body: string } {
  const where = `${text(d.package)} ${text(d.version)} in ${text(d.target)}`;
  const fix = text(d.fixed_version) ? `Fixed in ${text(d.fixed_version)} for ${text(d.package)} ${text(d.version)}.` : `No fix is published for ${text(d.package)} ${text(d.version)} (${text(d.fix_state) || "unknown"}).`;
  const purls = src.version ? [src.name, `${src.name}@${src.version}`].map((s) => `upstream=${encodeURIComponent(s)}`).join(" or ") : "";
  return {
    title: src.version ? `Security: critical or high findings in ${src.name} ${src.version} (${text(d.target)})`.slice(0, 200) : `Security: ${text(d.severity)} ${text(d.vuln_id)} in ${where}`.slice(0, 200),
    body: [
      `${text(d.severity)} finding ${text(d.vuln_id)} (finding ${text(d.finding_id)}): ${where}. ${fix}`,
      text(d.url) ? `Advisory: ${text(d.url)}` : "",
      text(d.target).startsWith("image:") ? imageNote(text(d.target), true) : "",
      src.version
        ? `This task stands for every critical or high finding of ${src.name} ${src.version}${text(d.pkg_type) ? ` (${text(d.pkg_type)})` : ""}, on any package built from it and any target; the subscriber files no other, and Security Watch's triage covers later rows. Query src_security.findings for the present ones (${text(d.pkg_type) ? `pkg_type ${text(d.pkg_type)}: ` : ""}package ${src.name} version ${src.version}, or a purl naming its source (${purls})) and file the remediation task(s) that clear them.`
        : "",
      "Verify it as your handbook's \"Each run\" says. Record one verdict per vulnerability over every target that carries it (finding_verdict takes the package, version and vuln_id), and file the remediation task(s). Close this task with the outcome.",
    ].filter(Boolean).join("\n\n"),
  };
}

function asEffect(x: Record<string, unknown>): Effect[] {
  return x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? (() => {
        // A stored effect from before filing keys named its group among its markers.
        const markers = x.markers.filter((m): m is string => typeof m === "string");
        const key = typeof x.key === "string" ? x.key : groupKey(markers);
        return key ? [{ position: String(x.position), kind: "create_task" as const, agent: String(x.agent), title: String(x.title), body: String(x.body), markers, key, dedupe_closed: true as const }] : [];
      })()
    : [];
}

async function onFinding(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  return ctx.db.tx(async ({ query }) => {
    const out: Effect[] = [];
    for (const e of events) {
      const stored = (effects: unknown) => (Array.isArray(effects) ? effects.filter(isMap).flatMap((x) => asEffect(x)) : []);
      const mine = await deliverOnce(query, e.position, stored, async (): Promise<Effect[]> => {
        const d = isMap(e.body) && isMap(e.body.data) ? e.body.data : {};
        const id = text(d.finding_id);
        // A resolved finding needs no task, and a reviewed false positive is not new work.
        if (!id || d.present !== true || !URGENT.has(text(d.severity)) || d.verdict === "not-affected") return [];
        // An image this release does not deploy, in a store no core scan has verified yet (every row is carried from before the cutover),
        // owes no work: the finding says so (a reviewed verdict, so nothing files a task for it) and no task is filed. Once a pass has
        // run, a present row was listed running, so it is triaged like any other.
        const fix = text(d.target).startsWith("image:") ? imageFix(text(d.target)) : null;
        if (fix?.kind === "retired" && !(await query("select 1 from passes limit 1")).rowCount) {
          await query("select pg_advisory_xact_lock(hashtext('security.seq'))");
          await query(
            "update findings set verdict='not-affected', verdict_reason=$2, verdict_by='security', verdict_at=now(), at_severity=severity, at_fixed_version=fixed_version, at_fix_state=fix_state, at_present=present, at_kev=kev, at_kev_added=kev_added, seq=nextval('seq'), changed_at=now() where finding_id=$1 and verdict is null",
            [id, `not deployed: ${fix.why}`],
          );
          return [];
        }
        const src = sourceOf(d);
        // A claim under the old per-vulnerability key cannot say whether the old code filed a task: it recorded one
        // before the day cap too. The kernel's filing key decides, returning an existing task or filing this one.
        const legacy = createHash("sha256").update(`${text(d.package)}|${text(d.version)}|${text(d.vuln_id)}`).digest("hex").slice(0, 16);
        const legacyClaim = !!(await query("select 1 from task_groups where grp = $1", [legacy])).rowCount;
        const group = groupOf(d, src);
        // A group is claimed once, ever; only a new group counts against the day.
        if (!(await query("insert into task_groups (grp) values ($1) on conflict do nothing", [group])).rowCount) return [];
        // A legacy claim may be a no-op the kernel dedupes, so it cannot safely spend a slot; one source version files
        // at most one task, so those uncounted tasks stay bounded.
        if (!legacyClaim) {
          const day = await query("insert into task_days (day, n) values (current_date, 1) on conflict (day) do update set n = task_days.n + 1 where task_days.n < $1 returning n", [DAY_CAP]);
          if (!day.rowCount) {
            // A capped day releases the claim, so a later event for this group files it.
            await query("delete from task_groups where grp = $1", [group]);
            return [];
          }
        }
        const t = taskFor(d, src);
        return [{ position: e.position, kind: "create_task", agent: AGENT, title: t.title, body: t.body, markers: [`finding-group:${group}`, `finding:${id}`, ...(src.version ? [sourceMarker(d, src)] : [])], key: `finding-group:${group}`, dedupe_closed: true }];
      });
      out.push(...mine);
    }
    return out;
  });
}

/** A finding batch is an event: database only. The work pass (`advance`, which calls out) runs only on the module's own `security.tick` or `security.due`. */
export async function onSecurity(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const findings = await onFinding({ ...(isMap(input) ? input : {}), events: events.filter((e) => e.kind === "security.finding") }, ctx);
  const position = String(events[events.length - 1]?.position ?? "");
  const work = position && events.some((e) => e.kind === "security.tick" || e.kind === "security.due");
  return [...findings, ...(work ? await advance(ctx, position) : [])];
}
