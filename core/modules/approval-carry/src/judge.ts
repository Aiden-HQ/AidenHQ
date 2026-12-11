// The judge: record each approval's baseline once, start the judge check where an approval needs it, and settle a finished check
// from the kernel's verified record. A judge outage, a refused receipt or a missing result is "not covered": it never passes.
import { createHash } from "node:crypto";
import { text, z, type HostApi } from "@aidenhq/core-sdk";
import { compare, type PrFacts, type ReviewFacts } from "./checker.ts";
import * as gh from "./checker.ts";
import type { Baseline, BoxResult } from "./decide.ts";
import { NoRoom, readWithin } from "./room.ts";

const CHECK = "approval-carry-judge";
// A run claimed but never given its check (the worker stopped between the two) is failed after this long, and the next pass claims again.
const STRANDED = "15 minutes";
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const Judged = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("clean") }),
  z.object({ kind: z.literal("protected"), paths: z.array(z.string()) }),
  z.object({ kind: z.literal("rated"), rating: z.enum(["trivial", "same_intent", "different"]), reason: z.string(), change: z.string().optional(), model: z.string() }),
  z.object({ kind: z.literal("error"), why: z.string() }),
]);
const parseJudged = (v: unknown): BoxResult => {
  const r = Judged.safeParse(v);
  return r.success ? r.data : { kind: "error", why: "the judge's result is not one this module knows" };
};

type Stored = { baselines: (Baseline & { approvedBase: string })[] };

/** Each new approval's baseline, fixed when it is first seen: the base branch at the review's own time and the base commit it was reviewed against (M). */
export async function recordBaselines(ctx: HostApi, repo: string, number: number, reviews: ReviewFacts): Promise<Stored> {
  const rows = (await ctx.db.query("select review_id, reviewer, commit, base_ref, approved_base from baseline where repo = $1 and number = $2", [repo, number])).rows;
  const known = new Map(rows.map((r) => [Number(r.review_id), r]));
  for (const r of reviews) {
    if (r.state !== "APPROVED" || !r.writer) continue;
    const had = known.get(r.id);
    // A base commit that could not be found yet (an empty M) is looked up again; nothing else is ever rewritten.
    if (had && text(had.approved_base)) continue;
    const baseRef = had ? text(had.base_ref) : await gh.baseAt(ctx, repo, number, r.at);
    const m = (await compare(ctx, repo, baseRef, r.commit)).merge_base;
    await ctx.db.query(
      `insert into baseline (repo, number, review_id, reviewer, commit, base_ref, approved_base) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (review_id) do update set approved_base = excluded.approved_base where baseline.approved_base = ''`,
      [repo, number, r.id, r.reviewer, r.commit, baseRef, m],
    );
    known.set(r.id, { review_id: r.id, reviewer: r.reviewer, commit: r.commit, base_ref: baseRef, approved_base: m });
  }
  return { baselines: [...known.values()].map((r) => ({ reviewId: Number(r.review_id), reviewer: text(r.reviewer), commit: text(r.commit), baseRef: text(r.base_ref), approvedBase: text(r.approved_base) })) };
}

type Bind = { repo: string; number: number; head: string; approved: string; baseMerged: string; approvedBase: string; model: string };

/** The judge's answer for one approval at one binding: a done run's stored result, a run still going, or a run started now (the next attempt after a failed one when `rerun`). */
export async function rate(ctx: HostApi, pr: PrFacts, b: Bind, rerun: boolean): Promise<BoxResult> {
  const key = [b.repo, b.number, b.head, b.approved, b.baseMerged, b.model];
  const last = (await ctx.db.query("select id, state, result, attempt from ratings where repo = $1 and number = $2 and head = $3 and approved = $4 and base_merged = $5 and model = $6 order by attempt desc limit 1", key)).rows[0];
  if (last?.state === "done") return parseJudged(last.result);
  if (last?.state === "running") return { kind: "running" };
  if (last && !rerun) return parseJudged(last.result);
  if (!b.approvedBase) return { kind: "error", why: "the base commit the approval was reviewed against is not known" };
  const attempt = last ? Number(last.attempt) + 1 : 1;
  const claimed = (
    await ctx.db.query(
      `insert into ratings (repo, number, head, approved, base_merged, model, attempt, state, approved_base) values ($1, $2, $3, $4, $5, $6, $7, 'running', $8)
       on conflict do nothing returning id`,
      [...key, attempt, b.approvedBase],
    )
  ).rows[0];
  // Another pass claimed it first: it is running.
  if (!claimed) return { kind: "running" };
  const id = Number(claimed.id);
  try {
    // The PR's words and threads ride in one uploaded file, whole: the judge reads them through its tools.
    const context = contextFile({ number: b.number, title: pr.title, body: pr.body, commits: await gh.commits(ctx, b.repo, b.number), threads: await gh.threads(ctx, b.repo, b.number) });
    const uploaded = z.object({ sha256: z.string() }).parse(await readWithin(ctx, "uploading the judge's inputs", () => ctx.host("checks.input", { content: context })));
    // Keyed by the binding and attempt: a claim rolled back after the launch (a due pass that did not commit) finds the same check.
    const started = z.object({ id: z.string(), hash: z.string() }).parse(await readWithin(ctx, "starting the judge", () => ctx.host("checks.run", { check: CHECK, repo: b.repo, sha: b.head, spec: { approved: b.approved, base_merged: b.baseMerged, approved_base: b.approvedBase, model: b.model, context: uploaded.sha256 }, key: `approval-carry:${sha256(`${key.join("|")}|${attempt}`).slice(0, 48)}` })));
    await ctx.db.query("update ratings set check_id = $2, check_hash = $3, context = $4 where id = $1", [id, started.id, started.hash, uploaded.sha256]);
    // The check may have ended before it was linked (its `check.finished` found no row): settled here.
    const view = z.object({ state: z.string() }).safeParse(await ctx.host("checks.result", { id: started.id }));
    if (view.success && view.data.state === "exited") return finished(ctx, id, started.id, started.hash, b);
    return { kind: "running" };
  } catch (e) {
    // The pass ran out of room: its transaction rolls back, so the item stays owed for the continuation.
    if (e instanceof NoRoom) throw e;
    const why = `the judge could not start: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    await ctx.db.query("update ratings set state = 'failed', result = $2 where id = $1", [id, JSON.stringify({ kind: "error", why })]);
    // The checker App went away under the read: the caller records that set-up state, not a failed judge attempt.
    if (e instanceof gh.AppRequired) throw e;
    return { kind: "error", why };
  }
}

// The kernel keeps an uploaded input to 2 MiB (as JSON text, which escapes), so the PR's words are cut to fit, loudest first: the

// description and each thread comment to a share of the room, never the commit list or the first lines of anything.
const CONTEXT_MAX = 1_900_000;
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
type Context = { number: number; title: string; body: string; commits: { sha: string; message: string }[]; threads: unknown[] };
export function contextFile(c: Context): string {
  let out = JSON.stringify(c);
  for (let keep = 200_000; bytes(out) > CONTEXT_MAX && keep >= 500; keep = Math.floor(keep / 2)) {
    const cut = (t: string) => (t.length > keep ? `${t.slice(0, keep)}\n[cut: ${t.length - keep} more characters]` : t);
    out = JSON.stringify({ ...c, body: cut(c.body), commits: c.commits.map((x) => ({ ...x, message: cut(x.message) })), threads: c.threads.map((t) => (typeof t === "object" && t !== null && "body" in t && typeof t.body === "string" ? { ...t, body: cut(t.body) } : t)) });
  }
  return out;
}

const Bound = z.object({ bound: z.object({ head: z.string(), approved: z.string(), base_merged: z.string(), approved_base: z.string(), model: z.string(), context: z.string() }) });

/** A run's result from the kernel's record of its check, after the receipt verifies against this module's recipe, that head and those exact bytes. */
export async function finished(ctx: HostApi, id: number, check: string, hash: string, b: { repo: string; head: string }): Promise<BoxResult> {
  const fail = async (why: string): Promise<BoxResult> => {
    await ctx.db.query("update ratings set state = 'failed', result = $2 where id = $1 and state = 'running'", [id, JSON.stringify({ kind: "error", why: why.slice(0, 500) })]);
    return { kind: "error", why };
  };
  const view = z.object({ receipt: z.record(z.string(), z.unknown()).nullable().optional(), result: z.object({ result: z.string().optional() }).nullable().optional() }).parse(await ctx.host("checks.result", { id: check }));
  const receipt = view.receipt;
  const result = view.result?.result;
  if (!receipt) return fail("the judge ended with no receipt");
  if (receipt.verdict !== "pass" || result === undefined) return fail(`the judge failed: ${text(receipt.summary).slice(0, 300)}`);
  const ok = z.object({ ok: z.boolean(), why: z.string().optional() }).parse(await ctx.host("checks.verify", { receipt, binding: { repo: b.repo, head: b.head, run: CHECK, hash, result: sha256(result) }, id: check }));
  if (!ok.ok) return fail(`the judge's receipt is refused: ${ok.why ?? "no reason"}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    // ignore: a result that is not JSON is the failure recorded below
    return fail("the judge's result is not JSON");
  }
  // The receipt binds the result's bytes and not the spec: the result repeats the inputs the run was started with.
  const row = (await ctx.db.query("select head, approved, base_merged, approved_base, model, context from ratings where id = $1", [id])).rows[0];
  const bound = Bound.safeParse(parsed);
  if (!row || !bound.success || Object.entries(bound.data.bound).some(([k, v]) => v !== text(row[k]))) return fail("the judge's result is bound to other inputs than the run was started with");
  const r = parseJudged(parsed);
  // A modelled error is a failed run (rerun later); anything else is the rating.
  await ctx.db.query("update ratings set state = $2, result = $3 where id = $1 and state = 'running'", [id, r.kind === "error" ? "failed" : "done", JSON.stringify(r)]);
  return r;
}

