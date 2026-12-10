// Review runs as checks: a queued run is started as the module's `code-review` check (the kernel's `checks.run`, in a
// credential-free box with a model token of its own), and a finished one is recorded only from the kernel's record of that
// check, after its receipt verifies against this module's recipe, that head and that result's exact bytes. Nothing an agent
// says becomes a review. Ported from the legacy state service's runner (`kernelRunner`, `checkSpec`).
import { createHash } from "node:crypto";
import { EVENT_BUDGET_MS, text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { entryOf } from "./config.ts";
import { loadConfig } from "./settings.ts";
import { LINE, postOf } from "./post.ts";
import { isCall, statusCall, type CallEffect } from "./status.ts";
import { reportHealth } from "./health.ts";
import { failRun, recordReview, type Tx } from "./state.ts";
import { toldAsks, type Comment } from "./asks.ts";
import { CATALOG } from "./catalog.ts";
import { pendingFiles, setupCall } from "./setup.ts";
import { absorbDeepsec, deepsecInput } from "./deepsec.ts";

const CHECK = "code-review";
// A run claimed but never given its check (the worker stopped between the two) is claimed again after this long.
const STRANDED = "15 minutes";

/** The previous findings ride in six json spec fields of at most ~15 KB each (legacy `shards`); one that fits none stays open, counted in `cut`. */
function shards(findings: unknown[]): Record<string, string> {
  const out: unknown[][] = Array.from({ length: 6 }, () => []);
  let at = 0, size = 0, cut = 0;
  for (const f of findings) {
    const n = JSON.stringify(f).length + 1;
    if (size + n > 15_000 && out[at]?.length) {
      if (at === 5) {
        cut++;
        continue;
      }
      at++;
      size = 0;
    }
    out[at]?.push(f);
    size += n;
  }
  return Object.fromEntries(out.map((l, i) => [i ? `previous_${"bcdef"[i - 1] ?? ""}` : "previous", JSON.stringify(i ? { findings: l } : { findings: l, cut })]));
}

type RunRow = { id: string; created_at: string; repo: string; number: number; head: string; kind: string; engine: string; model: string; effort: string; mandatory: boolean; why: string | null; base_sha: string | null; base_ref: string; intent: string; focus: string };

/** The check's spec (every declared field, each a string of its kind): a PR's change against its base, or a whole tree for an audit. */
async function specOf(tx: Tx, ctx: HostApi, r: RunRow): Promise<Record<string, string>> {
  const tree = r.number === 0;
  // A PR's base is its base branch, read fresh from the code host when the check is laid: a base merged into since the
  // PR's last event (Ship merging main) still gives the PR's current merge base. The recorded sha serves a PR without one,
  // or one whose name the feed clipped at 200 characters. A merged PR's one-off carries the commit it merged onto (the merge
  // commit's first parent), whose merge base with the head is what the PR changed.
  const base = tree ? r.head : r.base_ref && r.base_ref.length < 200 ? r.base_ref : r.base_sha;
  if (!base) throw new Error("the pull request's base is not known yet: its next event records it");
  const entry = entryOf(await loadConfig(ctx), r.repo);
  const target = tree && r.why?.startsWith("audit:") ? r.why.slice("audit:".length) : "";
  const lens = LENSES.find((l) => l === target) ?? "";
  // deepsec's own spend cap (its catalog option's) and, while a setup PR it opened waits for its merge, that branch's small files.
  const cap = r.engine === "deepsec" ? CATALOG.find((o) => o.id === target)?.run.max_cost_usd : undefined;
  const setup = r.engine === "deepsec" ? await pendingFiles(ctx, r.repo) : "{}";
  // The still-open findings of the PR, rechecked by this review.
  // A gating one (important, from a mandatory review that was posted) is always rechecked.
  const open = tree
    ? []
    : (
        await tx.query(
          `select f.id, f.severity, f.path, f.line, f.title, f.why, f.evidence, (f.severity = 'important' and x.mandatory and x.posted = 'posted') as gating
           from findings f join runs x on x.id = f.run where f.repo = $1 and f.number = $2 and f.outcome is null and x.posted is distinct from 'refused' order by f.id`,
          [r.repo, r.number],
        )
      ).rows;
  return {
    base, run: r.id, incremental_from: base, pr: tree ? "" : String(r.number), target: tree ? "tree" : "pr", option: lens ? "" : target, lens,
    combo: JSON.stringify({ engine: r.engine, model: r.model, effort: r.effort, ignore: entry?.ignore ?? [], max_nits: entry?.max_nits ?? 5, mandatory: r.mandatory, ...(cap ? { max_cost_usd: cap } : {}) }), setup_files: setup,
    deepsec_data: r.engine === "deepsec" ? await deepsecInput(ctx, tx, r.repo) : "",
    focus: tree ? "" : r.focus.slice(0, 300), intent: tree ? "" : r.intent.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, 2000), threads: "", area: "{}", area_map: "{}", unseen: "{}", ...shards(open),
  };
}

type Head = { repo: string; number: number; head: string };

/** The status calls the heads owe now (a subscriber's own effects). A caller that stores them in the event's deliveries row passes its own `tx`, so a claimed cause comment and that row commit together. */
export async function statusFor(ctx: HostApi, heads: Head[], position: string | undefined, tx?: Tx): Promise<CallEffect[]> {
  const prs = heads.filter((x) => x.number > 0);
  if (!position || !prs.length) return [];
  const cfg = await loadConfig(ctx);
  const calls = async (t: Tx) => (await Promise.all(prs.map((x) => statusCall(t, entryOf(cfg, x.repo), x, position)))).flat();
  return tx ? calls(tx) : ctx.db.tx(calls);
}

/** Appends a batch's tail effects to the row they are returned at, in the same transaction that claims any cause comment:
 *  the row then holds exactly what the handler returns, so a replay re-files every call under its first ordinal and key. */
export async function storeTail(tx: Tx, position: string | undefined, effects: readonly object[]): Promise<void> {
  if (!position || !effects.length) return;
  await tx.query("insert into deliveries (position, effects) values ($1, $2::jsonb) on conflict (position) do update set effects = deliveries.effects || $2::jsonb", [position, JSON.stringify(effects)]);
}

export const DUE = "code-review.due";
export type Emit = { position: string; kind: "emit"; event: string; body: Record<string, never> };
/** The module's own `code-review.due` event when the work pass has something to do now: the pass runs on its own subscription (`onPostOutcome`), never in the event path. */
export async function wake(ctx: HostApi, position: string | undefined): Promise<Emit[]> {
  if (!position) return [];
  const owed = await ctx.db.query(
    `select exists (select 1 from due where ready_at <= now()) or exists (select 1 from inbox where ready_at <= now()) or exists (select 1 from stops)
       or exists (select 1 from runs where check_id is null and status = 'queued') as owed`,
  );
  return owed.rows[0]?.owed === true ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}

/** A handler's or tool's room to start reviews: the event budget from when its call began (the minute tick starts what is left). */
export const eventRoom = (begun: number) => () => Date.now() - begun < EVENT_BUDGET_MS;
/** The tick's room: it starts reviews while this much of its call is left. */
export const tickRoom = (ctx: HostApi) => () => ctx.call.deadline() - Date.now() > TICK_RESERVE_MS;
const TICK_RESERVE_MS = 15_000;

/** Claims the oldest queued run (or one stranded mid-start); none when nothing waits. */
async function claimOne(ctx: HostApi): Promise<RunRow | undefined> {
  return ctx.db.tx(async (tx) => (
      await tx.query(
        `update runs set status = 'running', started_at = now() where id in (
           select r.id from runs r where r.check_id is null and (r.status = 'queued' or (r.status = 'running' and r.started_at < now() - interval '${STRANDED}'))
             -- A PR still due is classified first: an automatic review of its old tier or head never starts before the pass decides.
             -- A one-off carries its own base and needs no tier.
             and (r.kind = 'oneoff' or not exists (select 1 from due d where d.repo = r.repo and d.number = r.number))
           order by r.created_at limit 1 for update skip locked)
         returning id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as created_at, repo, number, head, kind, engine, model, effort, mandatory, why, focus, (select base_sha from prs p where p.repo = runs.repo and p.number = runs.number) as base_sha,
           coalesce(runs.base_ref, (select base_ref from prs p where p.repo = runs.repo and p.number = runs.number)) as base_ref,
           (select intent from prs p where p.repo = runs.repo and p.number = runs.number) as intent`,
      )
    ).rows.map((x): RunRow => ({ id: text(x.id), created_at: text(x.created_at), repo: text(x.repo), number: Number(x.number), head: text(x.head), kind: text(x.kind), engine: text(x.engine), model: text(x.model), effort: text(x.effort), mandatory: x.mandatory === true, why: typeof x.why === "string" ? x.why : null, base_sha: typeof x.base_sha === "string" ? x.base_sha : null, base_ref: text(x.base_ref), intent: typeof x.intent === "string" ? x.intent : "", focus: typeof x.focus === "string" ? x.focus : "" }))[0]);
}

/** Starts queued runs as their checks while `room` says so, one claim at a time, so a run never waits claimed past the call: claimed
 *  first, so two workers never start one twice; a run the kernel refuses fails with why, and one whose check already ended (its
 *  `check.finished` came before the link, so it found no run) is settled here. What is left waits queued for the next call or the
 *  minute tick. Returns the heads whose status changed, and the review posts owed at `position` (an event's, when the caller has one). */
export async function startQueued(ctx: HostApi, position: string | undefined, room: () => boolean): Promise<{ heads: Head[]; posts: CallEffect[] }> {
  // A review of a PR closed or merged since it was queued never starts (a one-off may name a merged PR, so it is left).
  await ctx.db.query("update runs set status = 'skipped', why = 'the PR was closed', ended_at = now() where check_id is null and status in ('queued', 'running') and kind <> 'oneoff' and exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open)");
  const heads: Head[] = [], posts: CallEffect[] = [];
  for (let r = room() ? await claimOne(ctx) : undefined; r; r = room() ? await claimOne(ctx) : undefined) {
    let check: { id: string; hash: string };
    try {
      const spec = await ctx.db.tx((tx) => specOf(tx, ctx, r));
      const started = await ctx.host("checks.run", { check: CHECK, repo: r.repo, sha: r.head, spec, key: `${r.id}:${r.created_at}` });
      if (!isMap(started) || typeof started.id !== "string" || typeof started.hash !== "string") throw new Error("the kernel did not start the check");
      check = { id: started.id, hash: started.hash };
      // The link names the attempt it claimed: a run skipped or re-queued while its box was being laid is not this one's any more.
      const linked = await ctx.db.tx((tx) => tx.query("update runs set check_id = $2, check_hash = $3 where id = $1 and status = 'running' and to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') = $4 returning status", [r.id, check.id, check.hash, r.created_at]));
      // A newer head superseded this run or a tier change re-queued it: its result belongs to no attempt here, so stop it and skip it.
      if (!linked.rowCount) {
        await ctx.host("checks.stop", { id: check.id });
        continue;
      }
    } catch (e) {
      // Only the attempt this starter claimed fails: a tier change may have skipped and re-queued the run while its box was being
      // laid, and if a newer starter already has that attempt, its own result is the one read.
      await ctx.db.tx((tx) => failRun(tx, r.id, `the review could not start: ${e instanceof Error ? e.message : String(e)}`, r.created_at));
      heads.push(r);
      continue;
    }
    const view = await ctx.host("checks.result", { id: check.id });
    if (isMap(view) && view.state === "exited") {
      posts.push(...(await settle(ctx, { ...r, check: check.id, hash: check.hash }, position)).filter(() => position !== undefined));
      heads.push(r);
    }
  }
  await reportHealth(ctx);
  return { heads, posts };
}

/** One finished check: the run's verified result is recorded (or the run fails with why), and a PR's review is posted by one call effect rendered from its findings. */
async function settle(ctx: HostApi, run: { id: string; repo: string; number: number; head: string; check: string; hash: string }, position = ""): Promise<CallEffect[]> {
  const view = await ctx.host("checks.result", { id: run.check });
  const receipt = isMap(view) ? view.receipt : undefined;
  const result = isMap(view) && isMap(view.result) && typeof view.result.result === "string" ? view.result.result : undefined;
  // Only a run still waiting on its check fails: one the other path (the event, or the start after a late link) settled stays.
  const fail = async (why: string) => {
    await ctx.db.tx((tx) => tx.query("update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running' and check_id = $3", [run.id, why, run.check]));
    return [];
  };
  if (!isMap(receipt)) return fail("the review check ended with no receipt");
  // deepsec's records are kept whatever the review came to (a failed or capped run still analysed files).
  const engine = (await ctx.db.tx((tx) => tx.query("select engine from runs where id = $1", [run.id]))).rows[0]?.engine;
  if (engine === "deepsec") await absorbDeepsec(ctx, run);
  if (receipt.verdict !== "pass" || result === undefined) return fail(`the review check failed: ${failureText(result) ?? text(receipt.summary)}`);
  const binding = { repo: run.repo, head: run.head, run: CHECK, hash: run.hash, result: createHash("sha256").update(result).digest("hex") };
  const v = await ctx.host("checks.verify", { receipt, binding, id: run.check });
  if (!isMap(v) || v.ok !== true) return fail(`the review's receipt is refused: ${isMap(v) ? text(v.why) : "no answer"}`);
  let review: unknown;
  try {
    review = JSON.parse(result);
  } catch {
    return fail("the review's result is not JSON");
  }
  if (!isMap(review) || !Array.isArray(review.findings)) return fail("the review's result has no findings list");
  const done = await ctx.db.tx(async (tx) => {
    // A result that finishes after the PR moved on files its findings but closes none: a newer head may have brought one back.
    const current = run.number === 0 || (await tx.query("select head from prs where repo = $1 and number = $2", [run.repo, run.number])).rows[0]?.head === run.head;
    await recordReview(tx, run.id, review, { closes: current, check: run.check });
    await tx.query("update runs set receipt = $2 where id = $1 and check_id = $3", [run.id, JSON.stringify(receipt), run.check]);
    // A review that withheld important findings did not finish (recordReview fails it): there is nothing to post.
    return (await tx.query("select status from runs where id = $1", [run.id])).rows[0]?.status === "done";
  });
  const owed = done ? await owedPost(ctx, run.id, position) : [];
  // deepsec set the repository up in this run: its set-up files go up as one setup PR.
  // Only a deepsec run's `setup` counts: another engine's result carries none.
  const deepsec = done && run.number === 0 && isMap(review) && review.setup !== undefined && (await ctx.db.tx(async (tx) => (await tx.query("select engine from runs where id = $1", [run.id])).rows[0]?.engine)) === "deepsec";
  const setup = deepsec && isMap(review) ? await setupCall(ctx, run.repo, review.setup, position) : [];
  return [...owed, ...setup];
}

/** A failed review's whole engine error: its result file carries it past the receipt's 12,000-character summary. */
function failureText(result: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  try {
    const j: unknown = JSON.parse(result);
    return isMap(j) && typeof j.failure === "string" && j.failure ? j.failure : undefined;
  } catch { return undefined; }
}

/** The run's one post, owed to the first event that settles it (the claim); a later event, or a start with no event, owes none. */
async function owedPost(ctx: HostApi, run: string, position: string): Promise<CallEffect[]> {
  if (!position) return [];
  const claim = await ctx.db.tx(async (tx) => (await tx.query("update runs set post_position = coalesce(post_position, $2), post_claimed_at = coalesce(post_claimed_at, now()) where id = $1 returning post_position", [run, position])).rows[0]?.post_position);
  return claim === position ? postOf(ctx, run, position) : [];
}

/** A post-like call a replay must not repeat once its outcome is known; a status or a cause comment is not one. */
function isPost(x: CallEffect): boolean {
  return x.tool === "github_pr_review" || x.tool === "github_pr_line_comment" || x.tool === "pr_setup";
}

/** Whether a post-like call already happened: a review or line comment whose run is no longer waiting to post, or an answered setup request. */
async function settledPost(ctx: HostApi, x: CallEffect): Promise<boolean> {
  const asked = x.tool === "pr_setup" && x.ref?.startsWith("setup:") ? x.ref.slice("setup:".length) : undefined;
  if (asked !== undefined) return (await ctx.db.tx(async (tx) => (await tx.query("select 1 from setups where repo = $1 and answer <> 'asking'", [asked])).rowCount > 0));
  const run = x.ref?.split(LINE)[0];
  return (x.tool === "github_pr_review" || x.tool === "github_pr_line_comment") && run !== undefined && (await ctx.db.tx(async (tx) => (await tx.query("select 1 from runs where id = $1 and posted = 'pending'", [run])).rowCount === 0));
}

/** `check.finished` (the kernel's, a trigger only): each of this module's runs whose check it names is settled from the kernel's record. */
export async function onCheckFinished(input: unknown, ctx: HostApi): Promise<(CallEffect | Comment | Emit)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  // Each position's statuses and causes come before its posts, so a replay that drops a settled post cannot shift a cause's ordinal.
  type Bucket = { statuses: CallEffect[]; posts: CallEffect[]; stored: boolean; kept: CallEffect[] };
  const buckets = new Map<string, Bucket>();
  const order: string[] = [];
  const bucket = (position: string): Bucket => {
    let b = buckets.get(position);
    if (!b) { b = { statuses: [], posts: [], stored: false, kept: [] }; buckets.set(position, b); order.push(position); }
    return b;
  };
  let last: string | undefined;
  for (const e of events) {
    const position = text(e.position);
    const check = isMap(e.body) ? text(e.body.sandbox) : "";
    if (!position || !check) continue;
    last = position;
    const prior = await ctx.db.tx(async (tx) => (await tx.query("select effects from deliveries where position = $1", [position])).rows[0]);
    const b = bucket(position);
    if (prior) {
      // A stored row defines its calls' ordinals, so it is returned in that order minus a post GitHub already settled; a
      // manual replay files fresh keys, so returning a settled post would post it twice.
      b.stored = true;
      for (const x of Array.isArray(prior.effects) ? prior.effects.filter(isCall) : []) if (!(isPost(x) && (await settledPost(ctx, x)))) b.kept.push(x);
      continue;
    }
    const r = await ctx.db.tx(async (tx) => (await tx.query("select id, repo, number, head, check_hash, status, posted, receipt from runs where check_id = $1", [check])).rows[0]);
    const run = r ? { id: text(r.id), repo: text(r.repo), number: Number(r.number), head: text(r.head), check, hash: text(r.check_hash) } : undefined;
    // A run already settled from this check (a delivery replayed after its record) only owes its post again.
    const posts = !run ? [] : r?.status === "running" ? await settle(ctx, run, position) : r?.status === "done" && r.posted === "pending" && r.receipt ? await owedPost(ctx, run.id, position) : [];
    // The claim and the row commit together, so a retried delivery replays this delivery's cause.
    b.statuses.push(...(await ctx.db.tx(async (tx) => {
      const statuses = run ? await statusFor(ctx, [run], position, tx) : [];
      await tx.query("insert into deliveries (position, effects) values ($1, $2::jsonb) on conflict do nothing", [position, JSON.stringify([...statuses, ...posts])]);
      return statuses;
    })));
    b.posts.push(...posts);
  }
  const out: (CallEffect | Comment | Emit)[] = [];
  for (const p of order) {
    const b = buckets.get(p)!;
    out.push(...(b.stored ? b.kept : [...b.statuses, ...b.posts]));
  }
  out.push(...(await toldAsks(ctx, events.map((e) => text(e.position)).filter(Boolean))));
  await reportHealth(ctx);
  // Ending a check frees nothing to start here: the work pass starts what is queued.
  out.push(...(await wake(ctx, last)));
  return out;
}
