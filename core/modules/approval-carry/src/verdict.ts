// The shell around decide.ts: judge one PR from live facts, store the verdict under its binding and owe the check run (and each
// merge group's) as call effects.
import { text, z, type HostApi } from "@aidenhq/core-sdk";
import { checkRun, compare, type CallEffect, type PrFacts, type ReviewFacts } from "./checker.ts";
import * as gh from "./checker.ts";
import { bindingKey, fromBox, fromPre, groupVerdict, opinions, pre, verdict, type BoxResult, type Cover, type Verdict } from "./decide.ts";
import { rate, recordBaselines, sha256 } from "./judge.ts";
import { readSetting, repoSetting, type RepoSetting } from "./settings.ts";

/** The binding a verdict is stored and verified under: everything its answer depends on. */
export async function bindingOf(ctx: HostApi, pr: PrFacts, repo: string, number: number, reviews: ReviewFacts, settingsRev: number): Promise<{ binding: string; baseMerged: string }> {
  const baseMerged = (await compare(ctx, repo, pr.base_ref, pr.head)).merge_base;
  return { baseMerged, binding: sha256(bindingKey({ repo, number, head: pr.head, baseRef: pr.base_ref, baseMerged, settingsRev, reviews: reviews.map((r) => ({ id: r.id, state: r.writer ? r.state : `${r.state}:no-write-access` })) })) };
}

const short = (s: string) => s.slice(0, 12);
function decisionRecord(pr: PrFacts, baseMerged: string, set: RepoSetting, covers: Cover[], boxes: Map<number, BoxResult>): string {
  const lines = covers.map((c) => {
    const box = boxes.get(c.reviewId);
    const rating = box?.kind === "rated" ? ` (${box.rating}: ${box.reason}; model ${box.model})` : c.detail ? ` (${c.detail})` : "";
    return `- ${c.reviewer}'s approval at ${short(c.commit)}: ${c.why}${rating}`;
  });
  return `\n\nDecision record\nhead ${short(pr.head)}, base commit ${short(baseMerged)}, mode ${set.mode}, model ${set.model}, cost not recorded\n${lines.join("\n") || "- no approval"}`;
}

/**
 * Judges one PR now from live facts and owes the checks that follows: its own check run when its stored verdict changed, and each
 * active merge group's it belongs to. `rerun` claims the next attempt for a judge run that failed at this same binding.
 */
export async function evaluate(ctx: HostApi, repo: string, number: number, position: string, rerun = true): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, repo);
  if (!set?.enabled) return [];
  const pr = await gh.pr(ctx, repo, number);
  if (pr.state !== "OPEN") return [];
  const reviews = await gh.reviews(ctx, repo, number);
  const { baselines } = await recordBaselines(ctx, repo, number, reviews);
  const { approvals, blocking } = opinions(reviews, set.mode, baselines);
  const { binding, baseMerged } = await bindingOf(ctx, pr, repo, number, reviews, setting.rev);
  const covers: Cover[] = [];
  const boxes = new Map<number, BoxResult>();
  for (const a of approvals) {
    // History is read only when the cheap checks need it: another base or the same head decide without it.
    const needsHistory = a.baseRef === pr.base_ref && a.commit !== pr.head;
    const ancestor = needsHistory ? ["ahead", "identical"].includes((await compare(ctx, repo, a.commit, pr.head)).status) : true;
    const p = pre(a, { head: pr.head, baseRef: pr.base_ref }, ancestor);
    if (p !== "needs_box") {
      covers.push(fromPre(a, p));
      continue;
    }
    const approvedBase = baselines.find((x) => x.reviewId === a.reviewId)?.approvedBase ?? "";
    const box = await rate(ctx, pr, { repo, number, head: pr.head, approved: a.commit, baseMerged, approvedBase, model: set.model }, rerun);
    boxes.set(a.reviewId, box);
    covers.push(fromBox(a, box));
  }
  const v = verdict(set.mode, covers, blocking);
  const summary = v.summary + decisionRecord(pr, baseMerged, set, covers, boxes);
  const effects = await store(ctx, repo, number, pr.head, binding, set, { ...v, summary }, covers, position);
  return effects;
}

/** Stores the verdict under its binding. A changed verdict owes its check run; a change from the PR's last verdict also re-checks the merge groups it is in. */
async function store(ctx: HostApi, repo: string, number: number, head: string, binding: string, set: RepoSetting, v: Verdict, covers: Cover[], position: string): Promise<CallEffect[]> {
  // What GitHub shows on this head is the last verdict posted for it, whatever binding it had: a PR that returns to an earlier binding posts again.
  const latest = (await ctx.db.query("select head, conclusion, reason, title, summary from verdicts where repo = $1 and number = $2 order by at desc limit 1", [repo, number])).rows[0];
  const shown = latest?.head === head ? latest : undefined;
  const effects: CallEffect[] = [];
  const posted = shown && shown.conclusion === v.conclusion && shown.title === v.title && shown.summary === v.summary;
  if (!posted) effects.push(checkRun(position, set.mode, repo, head, v));
  if (!posted || !latest || latest.conclusion !== v.conclusion || latest.reason !== v.reason) effects.push(...(await groupChecks(ctx, repo, number, position, { binding, reason: v.reason })));
  // Stored last: a failure above leaves no row, so a retry still owes the check run (a stored verdict reads as already posted).
  await ctx.db.query(
    `insert into verdicts (repo, number, head, binding, mode, conclusion, reason, title, uncovered, covers, summary) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (repo, number, binding) do update set mode = excluded.mode, conclusion = excluded.conclusion, reason = excluded.reason, title = excluded.title, uncovered = excluded.uncovered, covers = excluded.covers, summary = excluded.summary, at = now(), superseded_at = null`,
    [repo, number, head, binding, set.mode, v.conclusion, v.reason, v.title, `{${v.uncovered.join(",")}}`, JSON.stringify(covers), v.summary],
  );
  // The PR's other verdicts are replaced by this one: retention drops them after a while.
  await ctx.db.query("update verdicts set superseded_at = now() where repo = $1 and number = $2 and binding <> $3 and superseded_at is null", [repo, number, binding]);
  return effects;
}

type Own = { number: number; binding: string; reason: string };
/** The check run on one merge group's commit: each member PR must hold a current pass at its queued head. */
export async function groupCheck(ctx: HostApi, g: { group_sha: string; repo: string; prs: unknown }, position: string, own?: Own): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, g.repo);
  if (!set?.enabled) return [];
  const members = z.array(z.object({ number: z.number(), head: z.string() })).parse(g.prs);
  const states = [];
  for (const m of members) {
    // A member counts only while it still stands as the verdict says: live head, reviews, target and settings.
    const pr = await gh.pr(ctx, g.repo, m.number);
    const live = pr.state === "OPEN" && pr.head === m.head;
    const { binding } = live ? await bindingOf(ctx, pr, g.repo, m.number, await gh.reviews(ctx, g.repo, m.number), setting.rev) : { binding: "" };
    // The verdict being stored now is not yet a row: it stands in for its own binding.
    const row = !live ? undefined : own && own.number === m.number && own.binding === binding ? { reason: own.reason } : (await ctx.db.query("select reason from verdicts where repo = $1 and number = $2 and binding = $3", [g.repo, m.number, binding])).rows[0];
    states.push({ number: m.number, head: m.head, pass: row?.reason === "ok", pending: row?.reason === "pending" });
  }
  return [checkRun(position, set.mode, g.repo, g.group_sha, groupVerdict(set.mode, states))];
}

/** Every active merge group that holds this PR, checked again. */
async function groupChecks(ctx: HostApi, repo: string, number: number, position: string, verdictNow: { binding: string; reason: string }): Promise<CallEffect[]> {
  const groups = (await ctx.db.query("select group_sha, repo, prs from groups where active and repo = $1 and prs @> $2::jsonb", [repo, JSON.stringify([{ number }])])).rows;
  const out: CallEffect[] = [];
  for (const g of groups) out.push(...(await groupCheck(ctx, { group_sha: text(g.group_sha), repo: text(g.repo), prs: g.prs }, position, { number, ...verdictNow })));
  return out;
}

export async function groupClosed(ctx: HostApi, head: string): Promise<void> {
  await ctx.db.query("update groups set active = false where group_sha = $1", [head]);
}


const DISMISS_MESSAGE = "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed";

/** The dismissal made from live facts: only approvals the current failing verdict at that head still lists. */
export async function dismissNow(ctx: HostApi, repo: string, number: number, head: string, requested: number[], position: string): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, repo);
  if (set?.enabled !== true || set.mode !== "enforce") return [];
  // The failure must still be the PR's current verdict: bound to its live head, reviews, target and settings.
  const pr = await gh.pr(ctx, repo, number);
  if (pr.state !== "OPEN" || pr.head !== head) return [];
  const { binding } = await bindingOf(ctx, pr, repo, number, await gh.reviews(ctx, repo, number), setting.rev);
  const v = (await ctx.db.query("select conclusion, uncovered from verdicts where repo = $1 and number = $2 and binding = $3 and mode = 'enforce'", [repo, number, binding])).rows[0];
  if (v?.conclusion !== "failure") return [];
  const uncovered = new Set(z.array(z.coerce.number()).parse(v.uncovered));
  const ids = requested.filter((id) => uncovered.has(id));
  if (!ids.length) return [];
  const reviewers = [...new Set((await ctx.db.query("select reviewer from baseline where review_id = any($1)", [ids])).rows.map((r) => text(r.reviewer)))];
  return [...ids.map((id) => gh.call(position, "checker_dismiss_review", { repo, number, review_id: id, head, message: DISMISS_MESSAGE })), gh.call(position, "checker_request_reviewers", { repo, number, reviewers })];
}
