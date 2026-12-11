// The `code-review` check's spec for a queued run: the base it reviews against, where an incremental review starts from and the earlier findings handed over.
import { createHash } from "node:crypto";
import { isMap, text, type HostApi } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { entryOf } from "./config.ts";
import { loadConfig } from "./settings.ts";
import type { Tx } from "./state.ts";
import { CATALOG } from "./catalog.ts";
import { pendingFiles } from "./setup.ts";
import { deepsecInput } from "./deepsec.ts";
import { NoRoom, hasRoom, readWithin, resumable } from "./room.ts";

export type RunRow = { id: string; created_at: string; repo: string; number: number; head: string; kind: string; engine: string; model: string; effort: string; mandatory: boolean; why: string | null; base_sha: string | null; base_ref: string; intent: string; focus: string };

/** The check's spec (every declared field, each a string of its kind): a PR's change against its base, or a whole tree for an audit. */
export async function specOf(tx: Tx, ctx: HostApi, r: RunRow): Promise<Record<string, string>> {
  const tree = r.number === 0;
  // A PR's base is its base branch, read fresh from the code host when the check is laid: a base merged into since the
  // PR's last event (Ship merging main) still gives the PR's current merge base. The recorded sha serves a PR without one,
  // or one whose name the feed clipped at 200 characters. A merged PR's one-off carries the commit it merged onto (the merge
  // commit's first parent), whose merge base with the head is what the PR changed.
  const base = tree ? r.head : r.base_ref && r.base_ref.length < 200 ? r.base_ref : r.base_sha;
  if (!base) throw new Error("the pull request's base is not known yet: its next event records it");
  const entry = entryOf(await resumable(ctx, `spec:${r.id}:config`, () => readWithin(ctx, "reading its settings", () => loadConfig(ctx))), r.repo);
  const target = tree && r.why?.startsWith("audit:") ? r.why.slice("audit:".length) : "";
  const lens = LENSES.find((l) => l === target) ?? "";
  // deepsec's own spend cap (its catalog option's) and, while a setup PR it opened waits for its merge, that branch's small files.
  const cap = r.engine === "deepsec" ? CATALOG.find((o) => o.id === target)?.run.max_cost_usd : undefined;
  const setup = r.engine === "deepsec" ? await resumable(ctx, `spec:${r.id}:setup`, () => pendingFiles(ctx, r.repo)) : "{}";
  const previous = tree ? "" : await resumable(ctx, `spec:${r.id}:previous`, () => previousInput(tx, ctx, r));
  const since = tree || r.kind === "oneoff" ? undefined : await baseline(tx, r);
  return {
    base, run: r.id, incremental_from: since?.head ?? base, since: since?.head ?? "", since_base: since?.base ?? "", pr: tree ? "" : String(r.number), target: tree ? "tree" : "pr", option: lens ? "" : target, lens,
    combo: JSON.stringify({ engine: r.engine, model: r.model, effort: r.effort, ignore: entry?.ignore ?? [], max_nits: entry?.max_nits ?? 5, mandatory: r.mandatory, ...(cap ? { max_cost_usd: cap } : {}) }), setup_files: setup,
    deepsec_data: r.engine === "deepsec" ? await resumable(ctx, `spec:${r.id}:deepsec`, () => deepsecInput(ctx, tx, r.repo)) : "",
    focus: tree ? "" : r.focus.slice(0, 300), intent: tree ? "" : r.intent.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, 2000), threads: "", area: "{}", area_map: "{}", unseen: "{}", previous,
  };
}

/**
 * Where a review may start from instead of the merge base, only from proof (legacy `baseline`): for a mandatory review the
 * newest head the PR has covered under its current base branch (`covered`), for an advisory one the newest head a review was
 * posted at. The recipe still reviews whole unless that head is an ancestor of this one and the merge base is the same. A
 * retry after a failed attempt at this head reviews whole (a head GitHub dropped can't be laid).
 */
async function baseline(tx: Tx, r: RunRow): Promise<{ head: string; base: string } | undefined> {
  const failed = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and engine = $4 and model = $5 and effort = $6 and status = 'failed' and kind <> 'oneoff' limit 1", [r.repo, r.number, r.head, r.engine, r.model, r.effort])).rowCount > 0;
  if (failed) return undefined;
  const row = r.mandatory
    ? (await tx.query("select c.head, c.base from covered c join prs p on p.repo = c.repo and p.number = c.number where c.repo = $1 and c.number = $2 and c.head <> $3 and c.base_ref = p.base_ref order by c.at desc limit 1", [r.repo, r.number, r.head])).rows[0]
    : (await tx.query("select head, review->>'base' as base from runs where repo = $1 and number = $2 and head <> $3 and kind <> 'oneoff' and status = 'done' and posted = 'posted' and review->>'base' is not null order by ended_at desc limit 1", [r.repo, r.number, r.head])).rows[0];
  return typeof row?.head === "string" && typeof row.base === "string" && row.base ? { head: row.head, base: row.base } : undefined;
}

/** Under the 2 MiB a check input holds, with room for the wrapper. */
const PREVIOUS_MAX = 1_900_000;

const WORDS = new Set(["fixed", "disputed", "by design", "won't fix"]);

/**
 * The PR's earlier findings as the check's `previous` input file: the open ones (rechecked; a gating one is an important one a
 * mandatory review posted), and the ones a person or an agent answered (sent as answered with their anchor, so a finder's
 * restatement at the same place is dropped and the answer stands). One the review itself saw fixed is not sent: if it comes back
 * it is a regression. Nothing is cut: the file holds them all (a check input holds 2 MiB).
 */
async function previousInput(tx: Tx, ctx: HostApi, r: RunRow): Promise<string> {
  const rows = (await tx.query(
    `select f.id, f.severity, f.path, f.line, f.title, f.why, f.evidence, f.anchor, f.outcome, f.outcome_reason,
       exists (select 1 from run_findings rf join runs x on x.id = rf.run where rf.id = f.id and x.repo = f.repo and x.number = f.number and rf.severity = 'important' and x.mandatory and x.posted = 'posted') as gating,
       exists (select 1 from run_findings rf join runs x on x.id = rf.run where rf.id = f.id and x.repo = f.repo and x.number = f.number and x.posted is distinct from 'refused') as shown
     from findings f where f.repo = $1 and f.number = $2 and (f.outcome is null or f.outcome_by is distinct from 'review') order by f.id`,
    [r.repo, r.number],
  )).rows;
  const findings = rows.flatMap((f): Record<string, unknown>[] => {
    const base = { id: text(f.id), severity: text(f.severity), path: text(f.path), line: Number(f.line), title: text(f.title).slice(0, 120), ...(typeof f.anchor === "string" ? { anchor: f.anchor } : {}) };
    if (f.outcome !== null) {
      const word = text(f.outcome_reason).split(":")[0]?.trim().toLowerCase() ?? "";
      return [{ ...base, answered: WORDS.has(word) ? word : "dismissed" }];
    }
    // A finding no post ever showed can't be answered on GitHub: it isn't sent, so the review reports it again.
    if (f.shown !== true) return [];
    return [{ ...base, why: text(f.why).slice(0, 1000), evidence: text(f.evidence).slice(0, 1000), ...(f.gating === true ? { gating: true } : {}) }];
  });
  if (!findings.length) return "";
  // A check input holds 2 MiB: gating findings first, then the other open ones, then the answered ones; what doesn't fit is
  // counted (the review says so as a gap), never a refused start.
  const order = [...findings.filter((f) => f.gating === true), ...findings.filter((f) => f.gating !== true && f.answered === undefined), ...findings.filter((f) => f.answered !== undefined)];
  const kept: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const f of order) {
    const n = Buffer.byteLength(JSON.stringify(f)) + 1;
    if (bytes + n > PREVIOUS_MAX) break;
    kept.push(f);
    bytes += n;
  }
  const content = JSON.stringify({ findings: kept, cut: order.length - kept.length });
  if (!hasRoom(ctx)) throw new NoRoom("the work pass ran out of its call's room handing over the earlier findings");
  const up = await readWithin(ctx, "handing over the earlier findings", () => ctx.host("checks.input", { content }));
  const sha = isMap(up) ? up.sha256 : undefined;
  if (typeof sha !== "string" || sha !== createHash("sha256").update(content, "utf8").digest("hex")) throw new Error("the earlier findings could not be handed to the review");
  return sha;
}
