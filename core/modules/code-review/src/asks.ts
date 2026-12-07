// The summary a one-off ask owes its asker once every run that answers it has settled: one comment on the asker's task, in fixed
// words (counts only: a run's reasons can carry pull request text, and stay in code_review_runs).
import { text, type HostApi } from "@aidenhq/core-sdk";

export type Comment = { position: string; kind: "comment"; task: string; body: string };

const settled = (r: Record<string, unknown>) => r.status === "failed" || r.status === "skipped" || (r.status === "done" && (r.posted === "posted" || r.posted === "refused"));

/**
 * The summaries owed now, each claimed once by the batch's last position. A summary already claimed by a position in this batch is
 * said again (a redelivered batch), so a restart between the claim and the kernel's comment never loses it.
 */
export async function toldAsks(ctx: HostApi, positions: string[]): Promise<Comment[]> {
  const last = positions.at(-1);
  if (!last) return [];
  const out: Comment[] = [];
  const asks = (await ctx.db.query("select id, task, runs, told_position from asks where task is not null and (told_position is null or told_position = any($1))", [positions])).rows;
  for (const a of asks) {
    const ids = Array.isArray(a.runs) ? a.runs.filter((x): x is string => typeof x === "string") : [];
    const runs = (await ctx.db.query("select repo, number, head, status, posted from runs where id = any($1) order by created_at", [ids])).rows;
    if (!runs.length || !runs.every(settled)) continue;
    const claim: unknown = (await ctx.db.query("update asks set told_position = coalesce(told_position, $2) where id = $1 returning told_position", [a.id, last])).rows[0]?.told_position;
    if (typeof claim !== "string" || !positions.includes(claim)) continue;
    const count = (n: number, what: string) => (n ? `${n} ${what}` : "");
    const parts = [
      count(runs.filter((r) => r.status === "done" && r.posted === "posted").length, "posted"),
      count(runs.filter((r) => r.status === "done" && r.posted === "refused").length, "not posted"),
      count(runs.filter((r) => r.status === "failed").length, "failed"),
      count(runs.filter((r) => r.status === "skipped").length, "skipped"),
    ].filter(Boolean);
    const first = runs[0]!;
    const fix = runs.some((r) => r.status === "failed" || r.posted === "refused") ? " code_review_runs says why; code_review_run runs it again." : "";
    out.push({ position: claim, kind: "comment", task: text(a.task), body: `**One-off review settled:** ${text(first.repo)}#${Number(first.number)} at ${text(first.head).slice(0, 7)}: ${runs.length} ${runs.length === 1 ? "run" : "runs"}, ${parts.join(", ")}.${fix}` });
  }
  return out;
}
