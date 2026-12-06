// The fix task each new high or critical finding owes. Medium and low findings go to the weekly summary, as before.
// One task per finding: `filed` and the task's own marker (`finding:<id>`) say the same thing, so a changed row, a repeat
// scan or a re-delivered batch files nothing twice.
import type { HostApi } from "@aidenhq/core-sdk";

const AGENT = "security-watch";
const URGENT = new Set(["critical", "high"]);

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";

export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };

function taskFor(d: Record<string, unknown>): { title: string; body: string } {
  const where = `${text(d.package)} ${text(d.version)} in ${text(d.target)}`;
  const fix = text(d.fixed_version) ? `Fixed in ${text(d.fixed_version)}.` : `No fix is published (${text(d.fix_state) || "unknown"}).`;
  return {
    title: `Security: ${text(d.severity)} ${text(d.vuln_id)} in ${where}`.slice(0, 200),
    body: [
      `${text(d.severity)} finding ${text(d.vuln_id)} (finding ${text(d.finding_id)}): ${where}. ${fix}`,
      text(d.url) ? `Advisory: ${text(d.url)}` : "",
      "Verify it as your handbook's \"Each run\" says, record the verdict with finding_verdict, and file one fix task for the remediation. Close this task with the outcome.",
    ].filter(Boolean).join("\n\n"),
  };
}

export async function onFinding(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  return ctx.db.tx(async ({ query }) => {
    const out: Effect[] = [];
    for (const e of events) {
      const d = isMap(e.body) && isMap(e.body.data) ? e.body.data : {};
      const id = text(d.finding_id);
      // A resolved finding needs no task, and a reviewed false positive is not new work.
      if (!id || d.present !== true || !URGENT.has(text(d.severity)) || d.verdict === "not-affected") continue;
      const claimed = await query("insert into filed (finding_id) values ($1) on conflict do nothing returning finding_id", [id]);
      if (!claimed.rowCount) continue;
      const t = taskFor(d);
      out.push({ position: e.position, kind: "create_task", agent: AGENT, title: t.title, body: t.body, markers: [`finding:${id}`] });
    }
    return out;
  });
}
