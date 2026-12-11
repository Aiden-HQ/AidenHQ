// Review runs as checks: a queued run is started as the module's `code-review` check (the kernel's `checks.run`, in a
// credential-free box with a model token of its own), and a finished one is recorded only from the kernel's record of that
// check, after its receipt verifies against this module's recipe, that head and that result's exact bytes. Nothing an agent
// says becomes a review. Ported from the legacy state service's runner (`kernelRunner`, `checkSpec`).
import { createHash, randomUUID } from "node:crypto";
import { readTool, text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { entryOf } from "./config.ts";
import { loadConfig } from "./settings.ts";
import { LINE, postOf } from "./post.ts";
import { statusCall, type CallEffect } from "./status.ts";
import { reportHealth } from "./health.ts";
import { cover, failRun, markDue, recordReview, type Tx } from "./state.ts";
import { CATALOG } from "./catalog.ts";
import { pendingFiles, setupCall } from "./setup.ts";
import { absorbDeepsec, deepsecInput } from "./deepsec.ts";
import { hasRoom, NoRoom, readWithin } from "./room.ts";
import { POST_CONFIRM_MS, RETRY_CAP_MIN, RETRY_FIRST_MIN } from "./coverage.ts";

const CHECK = "code-review";
// A run claimed but never given its check (the worker stopped between the two) is claimed again after this long.
const STRANDED = "15 minutes";

type RunRow = { id: string; created_at: string; repo: string; number: number; head: string; kind: string; engine: string; model: string; effort: string; mandatory: boolean; why: string | null; base_sha: string | null; base_ref: string; intent: string; focus: string };

/**
 * One piece of a queued run's spec: a piece an earlier pass read is kept for the continuation, so a slow read is never
 * repeated from the beginning.
 */
async function specPiece<T>(ctx: HostApi, run: string, piece: string, read: () => Promise<T>): Promise<T> {
  const hit = (await ctx.db.query("select value from spec_cache where run = $1 and piece = $2 and at > now() - interval '15 minutes'", [run, piece])).rows[0];
  if (hit) return hit.value as T; // as: the run's own jsonb piece, written by this function
  const value = await read();
  await ctx.db.query("insert into spec_cache (run, piece, value) values ($1, $2, $3::jsonb) on conflict (run, piece) do update set value = excluded.value, at = now()", [run, piece, JSON.stringify(value)]);
  return value;
}

/** The check's spec (every declared field, each a string of its kind): a PR's change against its base, or a whole tree for an audit. */
async function specOf(tx: Tx, ctx: HostApi, r: RunRow): Promise<Record<string, string>> {
  const tree = r.number === 0;
  // A PR's base is its base branch, read fresh from the code host when the check is laid: a base merged into since the
  // PR's last event (Ship merging main) still gives the PR's current merge base. The recorded sha serves a PR without one,
  // or one whose name the feed clipped at 200 characters. A merged PR's one-off carries the commit it merged onto (the merge
  // commit's first parent), whose merge base with the head is what the PR changed.
  const base = tree ? r.head : r.base_ref && r.base_ref.length < 200 ? r.base_ref : r.base_sha;
  if (!base) throw new Error("the pull request's base is not known yet: its next event records it");
  const entry = entryOf(await specPiece(ctx, r.id, "config", () => readWithin(ctx, "reading its settings", () => loadConfig(ctx))), r.repo);
  const target = tree && r.why?.startsWith("audit:") ? r.why.slice("audit:".length) : "";
  const lens = LENSES.find((l) => l === target) ?? "";
  // deepsec's own spend cap (its catalog option's) and, while a setup PR it opened waits for its merge, that branch's small files.
  const cap = r.engine === "deepsec" ? CATALOG.find((o) => o.id === target)?.run.max_cost_usd : undefined;
  const setup = r.engine === "deepsec" ? await specPiece(ctx, r.id, "setup", () => pendingFiles(ctx, r.repo)) : "{}";
  const previous = tree ? "" : await specPiece(ctx, r.id, "previous", () => previousInput(tx, ctx, r));
  const since = tree || r.kind === "oneoff" ? undefined : await baseline(tx, r);
  return {
    base, run: r.id, incremental_from: since?.head ?? base, since: since?.head ?? "", since_base: since?.base ?? "", pr: tree ? "" : String(r.number), target: tree ? "tree" : "pr", option: lens ? "" : target, lens,
    combo: JSON.stringify({ engine: r.engine, model: r.model, effort: r.effort, ignore: entry?.ignore ?? [], max_nits: entry?.max_nits ?? 5, mandatory: r.mandatory, ...(cap ? { max_cost_usd: cap } : {}) }), setup_files: setup,
    deepsec_data: r.engine === "deepsec" ? await specPiece(ctx, r.id, "deepsec", () => deepsecInput(ctx, tx, r.repo)) : "",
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
    `select exists (select 1 from due where ready_at <= now()) or exists (select 1 from inbox where ready_at <= now()) or exists (select 1 from stops) or exists (select 1 from owed_calls) or exists (select 1 from owed_status where pending is not null)
       or exists (select 1 from finished) or exists (select 1 from runs where check_id is null and status = 'queued')
       or exists (select 1 from runs where status = 'done' and posted = 'pending' and receipt is not null and post_position is null)
       or exists (select 1 from thread_due where ready_at <= now()) as owed`,
  );
  return owed.rows[0]?.owed === true ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}

/** Asks for the work pass from a tool (which returns no effects): queued reviews start there, never inline. */
export async function askPass(ctx: HostApi, key: string): Promise<void> {
  await ctx.events.append({ kind: DUE, sourceId: `ask:${key}:${randomUUID()}`, body: {} });
}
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
      await ctx.db.query("delete from spec_cache where run = $1", [r.id]);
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

const CONFIRM = `${POST_CONFIRM_MS / 60_000} minutes`;

/**
 * The post step: every finished PR review whose post is owed is sent (claimed at this position with its send count, so the
 * outcome is fenced to this send), and every send left unsettled past its bound, or answered `unknown`, is decided by the
 * markers on the PR (`pr_review_runs`): there at the run's head, posted; absent, sent again (only what is missing). A review
 * of a head the PR has moved past is never sent (GitHub takes a review only at the current head): it is refused as such.
 * A marker read that fails is tried again in five minutes, the gate still waiting. A PR closed unmerged has nothing to post
 * to: what was never sent is settled skipped, and a sent post is skipped too once its markers show it did not land.
 */
export async function postOwed(ctx: HostApi, position: string, room: () => boolean, budget: number): Promise<CallEffect[]> {
  const out: CallEffect[] = [];
  // The only automatic retry of a refused post, whatever its kind (mandatory, advisory or one-off), as often as it is refused:
  // sent again after the backoff `retryAfterMs` names, the run's own review with no new model run. Its PR is marked due, so its
  // status stops saying the post failed. A review at a head the PR has left is never sent again (GitHub takes a review only at
  // the current head).
  await ctx.db.query(
    `with reset as (update runs set posted = 'pending', why = null, post_position = null
     where status = 'done' and posted = 'refused' and receipt is not null
       and (kind = 'oneoff' or head = (select p.head from prs p where p.repo = runs.repo and p.number = runs.number))
       and not exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open and not p.merged)
       and coalesce(post_claimed_at, ended_at, created_at) + case when post_tries < 1 then interval '0'
         else make_interval(secs => least(${RETRY_CAP_MIN * 60}, ${RETRY_FIRST_MIN * 60} * power(2, post_tries - 1))) end <= now()
     returning repo, number)
     insert into due (repo, number) select distinct r.repo, r.number from reset r join prs p on p.repo = r.repo and p.number = r.number
     on conflict (repo, number) do update set ready_at = least(due.ready_at, now())`,
  );
  const rows = (await ctx.db.query(
    `select r.id, r.repo, r.number, r.head, r.kind, r.engine, r.post_tries, (r.post_tries > 0 or r.post_position is not null) as sent, r.post_position is not null as claimed, p.head as current, p.open as open, p.merged as merged from runs r left join prs p on p.repo = r.repo and p.number = r.number
     where r.status = 'done' and r.posted = 'pending' and r.receipt is not null and (r.post_position is null or r.post_claimed_at < now() - interval '${CONFIRM}')
     order by r.ended_at limit 50`,
  )).rows;
  const marks = new Map<string, { reviews: Set<string>; comments: Set<string> } | Error>();
  for (const r of rows) {
    if (!room()) break;
    const run = { id: text(r.id), repo: text(r.repo), number: Number(r.number), head: text(r.head) };
    // A PR closed unmerged keeps its head, so a moved head is not the only way an owed post has nowhere to go.
    const closed = r.open === false && r.merged === false;
    const skipClosed = async (tx: Tx) => {
      // The update re-reads the PR: a reopen that won the race must send its post, not lose it to the state read above.
      await tx.query("update runs set status = 'skipped', posted = null, why = 'the PR was closed before the review was posted', post_position = null, post_claimed_at = null where id = $1 and status = 'done' and posted = 'pending' and exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open and not p.merged)", [run.id]);
      await markDue(tx, run);
    };
    // deepsec's setup PR is an audit's only post.
    if (run.number === 0) {
      if (!hasRoom(ctx)) break;
      try {
        const calls = await ctx.db.tx(async (tx) => {
          const claim = (await tx.query("update runs set posted = 'posted', post_position = $2 where id = $1 and posted = 'pending' returning review->'setup' as setup", [run.id, position])).rows[0];
          const calls = r.engine === "deepsec" && claim ? await setupCall(ctx, run.repo, claim.setup, position) : [];
          await storeTail(tx, position, calls);
          return calls;
        });
        out.push(...calls);
      } catch (e) {
        // The setup PR's read ran out of room: the claim rolled back, so the continuation asks again.
        if (e instanceof NoRoom) break;
        throw e;
      }
      continue;
    }
    const moved = r.kind !== "oneoff" && text(r.current) !== run.head;
    let have: { reviews: Set<string>; comments: Set<string> } | undefined;
    // A post sent before (its outcome lost, or refused while some of its line comments landed) is checked on the PR first.
    if (r.sent === true) {
      const key = `${run.repo}#${run.number}`;
      if (!marks.has(key)) {
        // The markers are a network read per item: its post stays owed, unclaimed, for the continuation pass.
        if (!hasRoom(ctx)) break;
        marks.set(key, await markers(ctx, run).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
      }
      const got = marks.get(key);
      if (got instanceof NoRoom) break;
      if (got instanceof Error) {
        // The post may have landed even though its markers cannot be read now: settle nothing, so a later read can still
        // confirm it posted (and its findings gate) or show it never landed.
        console.warn(`code-review: the posts on ${key} could not be read, tried again in 5 minutes: ${got.message.slice(0, 200)}`);
        await ctx.db.tx(async (tx) => {
          // Claimed again (by this pass) with its bound five minutes off, so an unclaimed re-send waits too.
          await tx.query(`update runs set post_position = coalesce(post_position, $2), post_claimed_at = now() - interval '${CONFIRM}' + interval '5 minutes' where id = $1`, [run.id, position]);
          await markDue(tx, run, new Date(Date.now() + 5 * 60_000));
        });
        continue;
      }
      have = got;
    }
    // The review landed at its head: it is posted, and its line comments still missing (if any) are sent below.
    const landed = have?.reviews.has(`${run.id}@${run.head}`) === true;
    if (closed && !landed) {
      await ctx.db.tx(skipClosed);
      continue;
    }
    // The claim's time marks the last send: an answer waiting on a line comment re-sent here keeps waiting for it (resolveThreads).
    const settle = (tx: Tx) => tx.query("update runs set posted = 'posted', post_claimed_at = now() where id = $1 and posted = 'pending'", [run.id]).then(async (u) => {
      if (u.rowCount) {
        await cover(tx, run);
        await markDue(tx, run);
      }
    });
    if (landed && moved) {
      await ctx.db.tx(settle);
      continue;
    }
    if (moved) {
      await ctx.db.tx(async (tx) => {
        await tx.query("update runs set posted = 'refused', why = 'the pull request moved on before the review was posted' where id = $1 and posted = 'pending'", [run.id]);
        await markDue(tx, run);
      });
      continue;
    }
    const sent = await ctx.db.tx(async (tx) => {
      // Still owed as selected (another pass may have claimed it meanwhile): unclaimed, or its claim past the bound, at the same send.
      const tries = Number((await tx.query(`select post_tries from runs where id = $1 and posted = 'pending' and post_tries = $2 and (post_position is null or post_claimed_at < now() - interval '${CONFIRM}') for update`, [run.id, Number(r.post_tries)])).rows[0]?.post_tries ?? -1);
      if (tries < 0) return [];
      const calls = (await postOf(ctx, run.id, position, tries + 1, tx)).filter((c) => (c.tool === "github_pr_review" ? !landed : !have?.comments.has(c.ref ?? "")));
      // A reply holds a bounded number of effects: a post that doesn't fit waits for the next pass, unclaimed.
      if (out.length + calls.length > budget) return undefined;
      // Its review is on the PR (the findings with it, in its body): posted now, the missing line comments sent once more.
      if (landed) {
        await settle(tx);
        await storeTail(tx, position, calls);
        return calls;
      }
      await tx.query("update runs set post_position = $2, post_claimed_at = now(), post_tries = post_tries + 1 where id = $1", [run.id, position]);
      await storeTail(tx, position, calls);
      await markDue(tx, run, new Date(Date.now() + 60 * 60_000));
      return calls;
    });
    if (!sent) break;
    out.push(...sent);
  }
  return out;
}

/** The ref of a thread resolve's call: the PR, the finding, the thread's first comment. */
export const THREAD = (at: { repo: string; number: number }, finding: string, comment: number) => `thread:${at.repo}#${at.number}:${finding}:${comment}`;
/** How long an answer that came before its comment landed waits for that comment's thread. */
const THREAD_WAIT = "10 minutes";

/**
 * The review threads of answered and dismissed findings (`thread_due`, queued by `answer` and `dismiss`), resolved: per PR,
 * one read of this install's own posted comments (github's `pr_review_runs`, every page, only its own identities), then a
 * resolve of each thread a queued finding started. A finding with no comment yet waits while a review carrying it on the
 * diff is still being posted, and a while after, then leaves the queue (a body-only finding has no thread). A failed read
 * tries the PR again in five minutes.
 */
export async function resolveThreads(ctx: HostApi, position: string, room: () => boolean, budget: number): Promise<CallEffect[]> {
  const out: CallEffect[] = [];
  const prs = (await ctx.db.query("select distinct repo, number from thread_due where ready_at <= now() order by repo, number limit 20")).rows;
  for (const p of prs) {
    if (!room() || !hasRoom(ctx)) break;
    const at = { repo: text(p.repo), number: Number(p.number) };
    let roots: { finding: string; comment: number }[];
    try {
      const got = await readWithin(ctx, "reading a PR's review threads", () => readTool(ctx, "github", "pr_review_runs", at));
      roots = (isMap(got) && Array.isArray(got.comments) ? got.comments.filter(isMap) : []).flatMap((c) => (typeof c.comment === "number" ? [{ finding: text(c.finding), comment: c.comment }] : []));
    } catch (err) {
      // No room: the thread stays due, for the continuation pass to resolve.
      if (err instanceof NoRoom) break;
      console.warn(`code-review: the threads of ${at.repo}#${at.number} could not be read, tried again in 5 minutes: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      await ctx.db.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2", [at.repo, at.number]);
      continue;
    }
    const calls = await ctx.db.tx(async (tx) => {
      // `owed`: a review carrying the finding on the diff is still being posted, so its comment may yet land.
      const queued = (await tx.query(
        `select q.finding, q.settled, q.queued_at < now() - interval '${THREAD_WAIT}' as stale,
           exists (select 1 from run_findings rf join runs r on r.id = rf.run where r.repo = q.repo and r.number = q.number and rf.id = q.finding and rf.place is not null and r.status = 'done'
             and (r.posted = 'pending' or r.post_claimed_at > now() - interval '${THREAD_WAIT}')) as owed
         from thread_due q where q.repo = $1 and q.number = $2 and q.ready_at <= now() order by q.finding for update skip locked`,
        [at.repo, at.number],
      )).rows;
      const calls: CallEffect[] = [];
      for (const q of queued) {
        const finding = text(q.finding);
        const settled = new Set((Array.isArray(q.settled) ? q.settled : []).map((c) => Number(c)));
        const mine = roots.filter((r) => r.finding === finding);
        if (!mine.length && (q.owed === true || q.stale !== true)) {
          await tx.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          continue;
        }
        const todo = mine.filter((r) => !settled.has(r.comment));
        if (!todo.length) {
          // Every thread GitHub has shown is settled. While a review carrying the finding on the diff may still post another,
          // keep the entry for it; otherwise the finding needs no more resolves.
          if (q.owed === true) await tx.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          else await tx.query("delete from thread_due where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          continue;
        }
        // A reply holds a bounded number of effects: what doesn't fit stays queued for the next pass.
        if (out.length + calls.length + todo.length > budget) break;
        calls.push(...todo.map((r): CallEffect => ({ position, kind: "call", connection: "github", tool: "github_pr_thread_resolve", ref: THREAD(at, finding, r.comment), args: { repo: at.repo, number: at.number, comment: r.comment } })));
        // Kept until GitHub's word on each thread (onPostOutcome); one never heard is sent again in an hour.
        await tx.query("update thread_due set ready_at = now() + interval '60 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
      }
      await storeTail(tx, position, calls);
      return calls;
    });
    out.push(...calls);
    if (out.length >= budget) break;
  }
  return out;
}

/** The review and line-comment markers this install posted on the PR (github's `pr_review_runs`): reviews as `run@commit`, line comments as their call refs. */
async function markers(ctx: HostApi, at: { repo: string; number: number }): Promise<{ reviews: Set<string>; comments: Set<string> }> {
  const got = await readWithin(ctx, "reading a PR's posted reviews", () => readTool(ctx, "github", "pr_review_runs", { repo: at.repo, number: at.number }));
  const list = (k: string) => (isMap(got) && Array.isArray(got[k]) ? got[k].filter(isMap) : []);
  return { reviews: new Set(list("reviews").map((x) => `${text(x.run)}@${text(x.commit)}`)), comments: new Set(list("comments").map((x) => `${text(x.run)}${LINE}${text(x.finding)}`)) };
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
