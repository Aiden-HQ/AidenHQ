// The fix task each new high or critical finding owes. Medium and low findings go to the weekly summary, as before.
// One task per vulnerability in one package version, ever, however many targets carry it (the same flaw in four images is one
// remediation): the task carries the markers `finding:<id>` (what the tasks carried over from legacy are keyed by) and
// `finding-group:<hash>`, and is filed `once`, so a changed row, another target's copy, a repeat scan or a re-delivered batch files
// nothing twice. A day files at most `DAY_CAP` tasks: a scan that finds more leaves the rest to Security Watch's triage of the
// source (it reads every new row), never a flood of tasks.
import { createHash } from "node:crypto";
import { deliverOnce, isMap, text, type HostApi } from "@aidenhq/core-sdk";
import { imageFix, imageNote } from "./image-source.ts";

const AGENT = "security-watch";
const URGENT = new Set(["critical", "high"]);
const DAY_CAP = 25;
const groupOf = (d: Record<string, unknown>): string => createHash("sha256").update(`${text(d.package)}|${text(d.version)}|${text(d.vuln_id)}`).digest("hex").slice(0, 16);

type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";

export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[]; once: true };

function taskFor(d: Record<string, unknown>): { title: string; body: string } {
  const where = `${text(d.package)} ${text(d.version)} in ${text(d.target)}`;
  const fix = text(d.fixed_version) ? `Fixed in ${text(d.fixed_version)}.` : `No fix is published (${text(d.fix_state) || "unknown"}).`;
  return {
    title: `Security: ${text(d.severity)} ${text(d.vuln_id)} in ${where}`.slice(0, 200),
    body: [
      `${text(d.severity)} finding ${text(d.vuln_id)} (finding ${text(d.finding_id)}): ${where}. ${fix}`,
      text(d.url) ? `Advisory: ${text(d.url)}` : "",
      text(d.target).startsWith("image:") ? imageNote(text(d.target), true) : "",
      `The same flaw may be in other targets: query src_security.findings for package ${text(d.package)}, version ${text(d.version)}, vuln_id ${text(d.vuln_id)}, and give them one verdict (finding_verdict takes that exact scope) and one fix task.`,
      "Verify it as your handbook's \"Each run\" says, record the verdict with finding_verdict, and file one fix task for the remediation. Close this task with the outcome.",
    ].filter(Boolean).join("\n\n"),
  };
}

function asEffect(x: Record<string, unknown>): Effect[] {
  return x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? [{ position: x.position, kind: "create_task", agent: x.agent, title: x.title, body: x.body, markers: x.markers.filter((m): m is string => typeof m === "string"), once: true }]
    : [];
}

export async function onFinding(input: unknown, ctx: HostApi): Promise<Effect[]> {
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
        const group = groupOf(d);
        // A group is claimed once, ever (another target's copy of it is the same remediation), and only a new group counts against the
        // day; both are decided here and kept with the effect, so a re-delivered batch repeats the same answer.
        if (!(await query("insert into task_groups (grp) values ($1) on conflict do nothing", [group])).rowCount) return [];
        const day = await query("insert into task_days (day, n) values (current_date, 1) on conflict (day) do update set n = task_days.n + 1 where task_days.n < $1 returning n", [DAY_CAP]);
        if (!day.rowCount) return [];
        const t = taskFor(d);
        return [{ position: e.position, kind: "create_task", agent: AGENT, title: t.title, body: t.body, markers: [`finding-group:${group}`, `finding:${id}`], once: true }];
      });
      out.push(...mine);
    }
    return out;
  });
}
