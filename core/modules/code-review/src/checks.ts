// Review runs as checks: a queued run is started as the module's `code-review` check (the kernel's `checks.run`, in a
// credential-free box with a model token of its own), and a finished one is recorded only from the kernel's record of that
// check, after its receipt verifies against this module's recipe, that head and that result's exact bytes. Nothing an agent
// says becomes a review.
import { createHash } from "node:crypto";
import { isMap, text, type HostApi } from "@aidenhq/core-sdk";
import { reportHealth } from "./health.ts";
import { failRun, markDue, recordReview } from "./state.ts";
import { absorbDeepsec } from "./deepsec.ts";
import { NoRoom, forget, hasRoom, readWithin } from "./room.ts";
import { wake, type Emit, type Head } from "./delivery.ts";
import { specOf, type RunRow } from "./spec.ts";

const CHECK = "code-review";

// A run claimed but never given its check (the worker stopped between the two) is claimed again after this long.
const STRANDED = "15 minutes";

/** Claims the oldest queued run (or one stranded mid-start); none when nothing waits. */
async function claimOne(ctx: HostApi): Promise<RunRow | undefined> {
  return ctx.db.tx(async (tx) => (
      await tx.query(
        `update runs set status = 'running', started_at = now() where id in (
           select r.id from runs r where r.check_id is null and (r.status = 'queued' or (r.status = 'running' and r.started_at < now() - interval '${STRANDED}'))
             -- A PR still due is classified first: an automatic review of its old tier or head never starts before the pass decides.
             -- A one-off carries its own base and needs no tier.
             and (r.kind = 'oneoff' or not exists (select 1 from due d where d.repo = r.repo and d.number = r.number and d.ready_at <= now()))
           order by r.created_at limit 1 for update skip locked)
         returning id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as created_at, repo, number, head, kind, engine, model, effort, mandatory, why, focus, (select base_sha from prs p where p.repo = runs.repo and p.number = runs.number) as base_sha,
           coalesce(runs.base_ref, (select base_ref from prs p where p.repo = runs.repo and p.number = runs.number)) as base_ref,
           (select intent from prs p where p.repo = runs.repo and p.number = runs.number) as intent`,
      )
    ).rows.map((x): RunRow => ({ id: text(x.id), created_at: text(x.created_at), repo: text(x.repo), number: Number(x.number), head: text(x.head), kind: text(x.kind), engine: text(x.engine), model: text(x.model), effort: text(x.effort), mandatory: x.mandatory === true, why: typeof x.why === "string" ? x.why : null, base_sha: typeof x.base_sha === "string" ? x.base_sha : null, base_ref: text(x.base_ref), intent: typeof x.intent === "string" ? x.intent : "", focus: typeof x.focus === "string" ? x.focus : "" }))[0]);
}

/** Starts queued runs as their checks while `room` says so, one claim at a time, so a run never waits claimed past the call: claimed
 *  first, so two workers never start one twice; a run the kernel refuses fails with why (its PR then retries it after a backoff),
 *  and one whose check already ended is recorded as finished, for `settleFinished`. What is left waits queued for the next pass.
 *  Returns the heads whose status changed. Only the work pass calls it. */
export async function startQueued(ctx: HostApi, room: () => boolean): Promise<Head[]> {
  // A review of a PR closed or merged since it was queued never starts (a one-off may name a merged PR, so it is left).
  await ctx.db.query("update runs set status = 'skipped', why = 'the PR was closed', ended_at = now() where check_id is null and status in ('queued', 'running') and kind <> 'oneoff' and exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open)");
  const heads: Head[] = [];
  // A claim taken with no room to lay its check goes back to the queue, so the next pass starts it.
  const unclaim = (r: RunRow) => ctx.db.query("update runs set status = 'queued', started_at = null where id = $1 and status = 'running' and check_id is null", [r.id]);
  for (let r = room() ? await claimOne(ctx) : undefined; r; r = room() ? await claimOne(ctx) : undefined) {
    let check: { id: string; hash: string };
    if (!hasRoom(ctx)) {
      await unclaim(r);
      break;
    }
    try {
      const spec = await ctx.db.tx((tx) => specOf(tx, ctx, r));
      // The spec's own host reads may have used the room a start needs: the claim is released rather than left to strand.
      if (!hasRoom(ctx)) {
        await unclaim(r);
        break;
      }
      const started = await readWithin(ctx, "laying its check", () => ctx.host("checks.run", { check: CHECK, repo: r.repo, sha: r.head, spec, key: `${r.id}:${r.created_at}` }));
      if (!isMap(started) || typeof started.id !== "string" || typeof started.hash !== "string") throw new Error("the kernel did not start the check");
      check = { id: started.id, hash: started.hash };
      // The link names the attempt it claimed: a run skipped or re-queued while its box was being laid is not this one's any more.
      const linked = await ctx.db.tx(async (tx) => {
        const l = await tx.query("update runs set check_id = $2, check_hash = $3 where id = $1 and status = 'running' and to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') = $4 returning status", [r.id, check.id, check.hash, r.created_at]);
        // The PR is looked at again in half an hour, in case the check's end is never delivered (reconcile's probe).
        if (l.rowCount) await markDue(tx, r, new Date(Date.now() + 30 * 60_000));
        return l;
      });
      // A newer head superseded this run or a tier change re-queued it: its result belongs to no attempt here, so stop it and skip it.
      if (!linked.rowCount) {
        await ctx.host("checks.stop", { id: check.id });
        continue;
      }
      await forget(ctx.db, `spec:${r.id}:`);
    } catch (e) {
      // The room ran out inside the spec: nothing was laid, so the claim goes back to the queue for the continuation pass.
      if (e instanceof NoRoom) {
        await unclaim(r);
        break;
      }
      // Only the attempt this starter claimed fails: a tier change may have skipped and re-queued the run while its box was being
      // laid, and if a newer starter already has that attempt, its own result is the one read.
      await ctx.db.tx((tx) => failRun(tx, r.id, `the review could not start: ${e instanceof Error ? e.message : String(e)}`, r.created_at));
      heads.push(r);
      continue;
    }
    heads.push(r);
    // A check that ended before it was linked had its `check.finished` find no run: it is settled like any other. The check is
    // linked and running, so with no room left to ask, its own finish event or the 30-minute probe settles it.
    const view = await readWithin(ctx, "reading the started check's state", () => ctx.host("checks.result", { id: check.id })).catch((e: unknown) => {
      if (e instanceof NoRoom) return undefined;
      throw e;
    });
    if (isMap(view) && view.state === "exited") await ctx.db.query("insert into finished (check_id) values ($1) on conflict do nothing", [check.id]);
  }
  if (hasRoom(ctx)) await reportHealth(ctx);
  return heads;
}

/** Each ended check (`finished`, recorded by `check.finished` or a start that found it over) settled from the kernel's record: its run's verified result recorded, or the run failed with why. The post is the post step's. */
export async function settleFinished(ctx: HostApi, room: () => boolean): Promise<void> {
  for (const f of (await ctx.db.query("select check_id from finished order by check_id limit 100")).rows) {
    if (!room()) break;
    const id = text(f.check_id);
    const r = (await ctx.db.query("select id, repo, number, head, check_hash, status from runs where check_id = $1", [id])).rows[0];
    // A check with no run yet (its start hasn't linked it) is recorded again by that start.
    // One check whose record can't be settled fails its own run (retried like any failure), never the pass for every PR.
    if (r?.status === "running") {
      const settled = await settle(ctx, { id: text(r.id), repo: text(r.repo), number: Number(r.number), head: text(r.head), check: id, hash: text(r.check_hash) }).catch((e: unknown) => ctx.db.tx(async (tx) => {
        const why = `the review's result could not be recorded: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
        console.warn(`code-review: ${text(r.id)}: ${why}`);
        if ((await tx.query("update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running' and check_id = $3", [r.id, why, id])).rowCount) await markDue(tx, { repo: text(r.repo), number: Number(r.number) });
      }).then(() => true));
      // No room: the check stays in `finished` for the continuation pass to settle.
      if (!settled) break;
    }
    await ctx.db.query("delete from finished where check_id = $1", [id]);
  }
}

/** One finished check: the run's verified result is recorded (or the run fails with why); a deepsec audit's setup files are filed. */
async function settle(ctx: HostApi, run: { id: string; repo: string; number: number; head: string; check: string; hash: string }): Promise<boolean> {
  try {
    return await settleRun(ctx, run);
  } catch (e) {
    // No room: the check stays in `finished` for the continuation pass to settle, never failed for it.
    if (e instanceof NoRoom) return false;
    throw e;
  }
}

async function settleRun(ctx: HostApi, run: { id: string; repo: string; number: number; head: string; check: string; hash: string }): Promise<boolean> {
  if (!hasRoom(ctx)) return false;
  const view = await readWithin(ctx, "reading a review check's result", () => ctx.host("checks.result", { id: run.check }));
  const receipt = isMap(view) ? view.receipt : undefined;
  const result = isMap(view) && isMap(view.result) && typeof view.result.result === "string" ? view.result.result : undefined;
  // Only a run still waiting on its check fails: one the other path settled stays.
  const fail = (why: string): Promise<boolean> => ctx.db.tx(async (tx) => {
    const r = await tx.query("update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running' and check_id = $3", [run.id, why, run.check]);
    if (r.rowCount) await markDue(tx, run);
  }).then(() => true);
  if (!isMap(receipt)) return fail("the review check ended with no receipt");
  // deepsec's records are kept whatever the review came to (a failed or capped run still analysed files).
  const engine = (await ctx.db.query("select engine from runs where id = $1", [run.id])).rows[0]?.engine;
  if (engine === "deepsec") {
    if (!hasRoom(ctx)) return false;
    await absorbDeepsec(ctx, run);
  }
  if (receipt.verdict !== "pass" || result === undefined) {
    await fail(`the review check failed: ${failureText(result) ?? text(receipt.summary)}`);
    return true;
  }
  const binding = { repo: run.repo, head: run.head, run: CHECK, hash: run.hash, result: createHash("sha256").update(result).digest("hex") };
  if (!hasRoom(ctx)) return false;
  const v = await readWithin(ctx, "verifying a review's receipt", () => ctx.host("checks.verify", { receipt, binding, id: run.check }));
  if (!isMap(v) || v.ok !== true) return fail(`the review's receipt is refused: ${isMap(v) ? text(v.why) : "no answer"}`);
  let review: unknown;
  try {
    review = JSON.parse(result);
  } catch {
    return fail("the review's result is not JSON");
  }
  if (!isMap(review) || !Array.isArray(review.findings)) return fail("the review's result has no findings list");
  await ctx.db.tx(async (tx) => {
    // A result that finishes after the PR moved on files its findings but closes none: a newer head may have brought one back.
    const current = run.number === 0 || (await tx.query("select head from prs where repo = $1 and number = $2", [run.repo, run.number])).rows[0]?.head === run.head;
    await recordReview(tx, run.id, review, { closes: current, check: run.check });
    await tx.query("update runs set receipt = $2 where id = $1 and check_id = $3", [run.id, JSON.stringify(receipt), run.check]);
  });
  return true;
}

/** A failed review's whole engine error: its result file carries it past the receipt's 12,000-character summary. */
function failureText(result: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  try {
    const j: unknown = JSON.parse(result);
    return isMap(j) && typeof j.failure === "string" && j.failure ? j.failure : undefined;
  } catch { return undefined; }
}

/**
 * The kernel's events, recorded for the work pass and the pass asked for: `check.finished` (a trigger only) records the check
 * for `settleFinished`; `settings.changed` of the code review setting marks every open PR due, so an added reviewer is
 * queued and a retired one stopped (a repo the fleet org newly covers comes in through the feed's first look at it).
 */
export async function onCheckFinished(input: unknown, ctx: HostApi): Promise<Emit[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  for (const e of events) {
    const b = isMap(e.body) ? e.body : {};
    if (e.kind === "settings.changed") {
      // The kernel hands a module only its own settings' changes, as `keys` (here `code_review`).
      if (Array.isArray(b.keys) && b.keys.includes("code_review")) await ctx.db.query("insert into due (repo, number) select repo, number from prs where open and number > 0 on conflict (repo, number) do update set ready_at = least(due.ready_at, now())");
    } else if (text(b.sandbox)) await ctx.db.query("insert into finished (check_id) values ($1) on conflict do nothing", [text(b.sandbox)]);
  }
  return wake(ctx, text(events.at(-1)?.position) || undefined);
}
