// The work pass, the module's one worker: what the event path and the kernel's word left is done here, with the call's room.
import { isMap, readTool, text, type HostApi, isPassCut, passRead, passRoom } from "@aidenhq/core-sdk";
import { awaitsAdd, entryOf, gatesAny, rowAuthorKind, tierStamp } from "./config.ts";
import { backoffSecs } from "./coverage.ts";
import { addFleetRepos, loadConfig } from "./settings.ts";
import { LINE, postOwed, unplacedOf } from "./post.ts";
import { CONTEXT, pendingStatus, statusCall, type CallEffect } from "./status.ts";
import { DUE, statusFor, storeTail, wake, type Emit } from "./delivery.ts";
import { resolveThreads } from "./threads.ts";
import { settleFinished, startQueued } from "./checks.ts";
import { forget } from "./cache.ts";
import { toldAsks, type Comment } from "./asks.ts";
import { stuckReviews } from "./stuck.ts";
import { markDue, settlePost, type Tx } from "./state.ts";
import { diffKeys, type Pr } from "./classify.ts";
import { onComment } from "./comments.ts";
import { asEffect, driftEvent, onEvent, owe, type Effect } from "./events.ts";
import { probeRunning, reconcile } from "./schedule.ts";

const TICK = "code-review.tick";

/** Most effects one work pass returns (a subscriber reply holds 500; a heal adds up to 100 statuses). */
const WORK_EFFECTS = 300;

type WorkEffect = Effect | CallEffect | Comment | Emit;

/**
 * The work pass, the module's one worker: what the event path and the kernel's word left is done here, on the module's own
 * subscription with the call's room, never inline in an event's delivery. In order: ended checks settled, due PRs (each
 * reconciled at its newest head, one transaction each, oldest due first), comments in log order, check boxes to stop, owed
 * posts sent or confirmed, then the queued reviews are started. Its effects are kept at `position` (the batch's first tick or
 * due event) as each item commits, so a retried batch replays them. An item that fails waits a minute; one left for lack of
 * room is taken by the next pass, asked for at once.
 */
async function work(ctx: HostApi, position: string): Promise<WorkEffect[]> {
  // A fleet-org repo an event marked due or left a comment on (events.ts) joins the setting before either is claimed.
  const cfg = await addFleetRepos(ctx, await loadConfig(ctx), (await ctx.db.query("select repo from due union select lower(body->>'resource') from inbox")).rows.map((r) => text(r.repo)));
  // Pages and spec pieces a pass read before it stopped are resumed from for a while; older ones are dropped.
  await ctx.db.query("delete from pass_cache where at < now() - interval '1 hour'");
  // No room means the next item waits, owed, for the continuation pass.
  const room = () => passRoom(ctx);
  const prior: unknown = (await ctx.db.query("select effects from deliveries where position = $1", [position])).rows[0]?.effects;
  const out: WorkEffect[] = Array.isArray(prior) ? prior.flatMap(asEffect) : [];
  const roomy = () => room() && out.length < WORK_EFFECTS;
  const kept = async (tx: Tx, effects: (Effect | CallEffect)[]) => {
    if (effects.length) await storeTail(tx, position, effects);
    return effects;
  };
  // A PR whose pass kept failing is not tried again: its head's status says the review could not run, and why, until something changes it.
  const giveUp = (key: readonly (string | number)[], why: string): Promise<(Effect | CallEffect)[]> => ctx.db.tx(async (tx) => {
    const [repo, number] = [text(key[0]), Number(key[1])];
    // The PR row, then its due row (the order an event takes them), so a push either lands before this reads or waits for its commit.
    const row = (await tx.query("select head, author, association, own, fork, tier_head, tier_config from prs where repo = $1 and number = $2 and open for update", [repo, number])).rows[0];
    const head = row?.head;
    await tx.query("select 1 from due where repo = $1 and number = $2 for update", [repo, number]);
    // Only the head that kept failing is given up: a push since has its own mark, which stays.
    const spent = await tx.query("delete from due where repo = $1 and number = $2 and failures >= $3 and failed_head is not distinct from $4", [repo, number, DUE_ATTEMPTS, typeof head === "string" ? head : null]);
    if (!spent.rowCount) return [];
    console.error(`code-review: ${repo}#${number} could not be reviewed after ${DUE_ATTEMPTS} attempts: ${why}`);
    const entry = entryOf(cfg, repo);
    if (typeof head !== "string" || !entry) return [];
    // A head given up on while its stamp was stale is not swept back in: its error status is the record until an event or an ask retries it.
    if (row && row.tier_head === head && text(row.tier_config) !== tierStamp(entry, rowAuthorKind(row))) await tx.query("update prs set tier_head = null where repo = $1 and number = $2 and tier_head = $3", [repo, number, head]);
    if (!gatesAny(entry)) return [];
    const description = `the review could not run (comment "aiden review" to retry): ${why}`.replace(/\s+/g, " ").slice(0, 140);
    // No status is recorded as set: a snapshot showing another one must not mark the PR due again, whether or not GitHub takes this write.
    await tx.query("delete from status_set where repo = $1 and number = $2", [repo, number]);
    return kept(tx, [{ position, kind: "call", connection: "github", tool: "github_commit_status", ref: `abandoned:${repo}#${number}`, args: { repo, sha: head, context: CONTEXT, state: "error", description } }]);
  });
  // A retry whose earlier attempt kept calls has not handed them to the consumer yet: return them before any PR read, and ask
  // for another pass for the rest.
  if (out.some((x) => x.kind === "call")) return [...out, ...(await wake(ctx, position))];
  // Ended checks first: settling one marks its PR due, which this pass then reconciles.
  await settleFinished(ctx, roomy);
  // The statuses events owe, in their own commits before any PR is read: a pending state (a retarget or a re-judged author
  // clears a head's tier), and the verdict of a PR with no due row left (it closed meanwhile).
  const ready = "pending is not null or (verdict and not exists (select 1 from due d where d.repo = owed_status.repo and d.number = owed_status.number))";
  let wroteStatus = false;
  while (roomy()) {
    const sent = await ctx.db.tx(async (tx) => {
      const rows = (await tx.query(`select repo, number, head, pending, verdict from owed_status where ${ready} order by seq limit 50 for update skip locked`)).rows;
      const calls: CallEffect[] = [];
      for (const r of rows) {
        const at = { repo: text(r.repo), number: Number(r.number), head: text(r.head) };
        const entry = entryOf(cfg, at.repo);
        if (typeof r.pending === "string") calls.push(...pendingStatus(entry, at, position, r.pending));
        if (r.verdict === true && !(await tx.query("select 1 from due where repo = $1 and number = $2", [at.repo, at.number])).rowCount) calls.push(...(await statusCall(tx, entry, at, position)));
        await tx.query("update owed_status set pending = null, verdict = verdict and exists (select 1 from due where repo = $1 and number = $2) where repo = $1 and number = $2 and head = $3", [at.repo, at.number, at.head]);
      }
      await tx.query("delete from owed_status where pending is null and not verdict");
      return rows.length ? kept(tx, calls) : [];
    });
    if (!sent.length && !(await ctx.db.query(`select 1 from owed_status where ${ready} limit 1`)).rowCount) break;
    if (sent.length) wroteStatus = true;
    out.push(...sent);
  }
  // The consumer files a pass's calls only when it returns: end this pass with the statuses, so they are filed before the reads,
  // and ask for the pass that does the reads.
  if (wroteStatus) return [...out, ...(await wake(ctx, position))];
  // Each claim locks the due row and its PR row, so an event of the same PR waits for the pass's commit and then marks it due again.
  await drain(ctx, out, "due", giveUp, async (tx) => {
    // The claim takes the due row and its PR's row together, skipping a PR an event batch holds (which locks the PR row, then
    // the due row); a due PR with no row yet (a snapshot's drift) is claimed alone.
    const d = (await tx.query(
      `select d.repo, d.number, d.retargeted, d.intent, d.drift, d.drift_pos, d.author_kind, d.author_pos, true as has_row, p.head, p.base_sha, p.base_ref, p.draft, p.fork, p.author, p.association, p.own, p.open, p.merged, p.author_pos as row_author_pos, p.intent is null as wordless
       from due d join prs p on p.repo = d.repo and p.number = d.number where d.ready_at <= now() order by d.ready_at limit 1 for update of d, p skip locked`,
    )).rows[0] ?? (await tx.query(
      "select d.repo, d.number, d.retargeted, d.intent, d.drift, d.drift_pos, d.author_kind, d.author_pos, false as has_row from due d where d.ready_at <= now() and not exists (select 1 from prs p where p.repo = d.repo and p.number = d.number) order by d.ready_at limit 1 for update of d skip locked",
    )).rows[0];
    if (!d) return undefined;
    const key: [string, number] = [text(d.repo), Number(d.number)];
    const row: Record<string, unknown> | undefined = d.has_row === true ? { ...d, author_pos: d.row_author_pos } : undefined;
    return { key, run: async () => {
      // Its repo couldn't be added to the setting this pass (addFleetRepos said why): the mark waits a minute for the next try.
      if (awaitsAdd(cfg, key[0])) {
        await tx.query("update due set ready_at = now() + interval '1 minute' where repo = $1 and number = $2", key);
        return [];
      }
      await tx.query("delete from due where repo = $1 and number = $2", key);
      // The heads whose verdict events owe written again (`owe`); a pending state is sent by the pass's own step before this.
      const owed = (await tx.query("update owed_status set verdict = false where repo = $1 and number = $2 and verdict returning head, seq", key)).rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      await tx.query("delete from owed_status where repo = $1 and number = $2 and pending is null and not verdict", key);
      await probeRunning(ctx, tx, { repo: key[0], number: key[1] });
      const entry = entryOf(cfg, key[0]);
      if (!entry) return [];
      const at = (head: string) => ({ repo: key[0], number: key[1], head });
      const verdicts = async (except?: string) => (await Promise.all(owed.filter((o) => text(o.head) !== except).map((o) => statusCall(tx, entry, at(text(o.head)), position)))).flat();
      const finish = async (rest: (Effect | CallEffect)[], except?: string) => {
        // The pages this item read helped it finish: a later classification of the same head reads the files afresh.
        await forget(tx, diffKeys({ repo: key[0], number: key[1] }));
        return kept(tx, [...rest, ...(await verdicts(except))]);
      };
      // A PR a snapshot showed drifted is read live first: what it missed is handled as the event it missed, which writes the
      // row and marks it due again, so the drain's next item reconciles it (carrying this mark's flags).
      if (d.drift === true) {
        const missed = await driftEvent(ctx, key, row, d, position);
        // A live read that found the row right still fences the events logged before it.
        // The live read is at least as new as the snapshot that asked for it, even when this pass's own position is older.
        const readAt = String(BigInt(position) > BigInt(String(d.drift_pos ?? 0)) ? position : String(d.drift_pos));
        if (!missed) {
          if (row) await tx.query("update prs set state_pos = greatest(state_pos, $3::bigint) where repo = $1 and number = $2", [...key, readAt]);
          // Classifying the head is the next item, so this item's own live read is never repeated for lack of room.
          await tx.query(
            "insert into due (repo, number, intent, retargeted) values ($1, $2, $3, $4) on conflict (repo, number) do update set ready_at = least(due.ready_at, now()), intent = due.intent or excluded.intent, retargeted = due.retargeted or excluded.retargeted",
            [...key, d.intent === true, d.retargeted === true],
          );
          return finish([]);
        }
        const clears = await onEvent(tx, entry, missed.event, false, { authorAt: missed.authorAt, stateAt: readAt });
        await tx.query("update due set intent = intent or $3, retargeted = retargeted or $4 where repo = $1 and number = $2", [...key, d.intent === true || missed.event.kind === "pull_request.opened", d.retargeted === true]);
        return finish(clears ? pendingStatus(entry, clears.at, position, clears.pending) : []);
      }
      if (row?.open !== true) return finish([]);
      if (d.intent === true && row.wordless === true) {
        // A read that fails leaves the review without the PR's words rather than holding up its review.
        const said = await passRead(ctx, "reading the PR's words", () => readTool(ctx, "github", "github_issue_read", { repo: key[0], number: key[1] })).catch((e: unknown) => {
          if (isPassCut(e)) throw e;
          return undefined;
        });
        if (isMap(said) && typeof said.title === "string") {
          await tx.query("update prs set intent = $3 where repo = $1 and number = $2", [...key, `${said.title}\n\n${text(said.body)}`.slice(0, 2000)]);
          // The words are kept even when the head's files no longer fit: the continuation classifies from them.
          if (!passRoom(ctx)) {
            await markDue(tx, { repo: key[0], number: key[1] });
            return finish([]);
          }
        }
      }
      const p: Pr = { repo: key[0], number: key[1], head: text(row.head), base: typeof row.base_sha === "string" ? row.base_sha : null, base_ref: text(row.base_ref), draft: row.draft === true, fork: row.fork === true, author: text(row.author), association: text(row.association), own: row.own === true, open: true, merged: false };
      const next = await reconcile(ctx, tx, entry, p, d.retargeted === true);
      // The PR's next pass: when a backoff ends or a running review is looked at again (a fresh mark from an event wins).
      if (next) await markDue(tx, p, next);
      return finish(await statusCall(tx, entry, p, position), p.head);
    } };
  }, roomy);
  await drain(ctx, out, "inbox", undefined, async (tx) => {
    const c = (await tx.query("select position, kind, body from inbox where ready_at <= now() order by position::bigint limit 1 for update skip locked")).rows[0];
    if (!c) return undefined;
    const key: [string] = [text(c.position)];
    return { key, run: async () => {
      const repo = isMap(c.body) ? text(c.body.resource).toLowerCase() : "";
      // Its repo couldn't be added to the setting this pass: the comment waits a minute for the next try.
      if (awaitsAdd(cfg, repo)) {
        await tx.query("update inbox set ready_at = now() + interval '1 minute' where position = $1", key);
        return [];
      }
      await tx.query("delete from inbox where position = $1", key);
      return kept(tx, await onComment(ctx, tx, entryOf(cfg, repo), { position: key[0], kind: text(c.kind), body: c.body }, position));
    } };
  }, roomy);
  for (const r of (await ctx.db.query("select check_id from stops order by check_id limit 100")).rows) {
    if (!roomy()) break;
    // A stop of a box that already ended changes nothing; one the kernel refuses is not tried again (its run is skipped either way).
    await ctx.host("checks.stop", { id: text(r.check_id) }).catch((err: unknown) => console.warn(`code-review: check ${text(r.check_id)} could not be stopped: ${err instanceof Error ? err.message : String(err)}`));
    await ctx.db.query("delete from stops where check_id = $1", [r.check_id]);
  }
  out.push(...(await postOwed(ctx, position, roomy, WORK_EFFECTS - out.length)));
  out.push(...(await resolveThreads(ctx, position, roomy, WORK_EFFECTS - out.length)));
  const started = await startQueued(ctx, cfg, roomy);
  if (started.length) out.push(...(await ctx.db.tx(async (tx) => kept(tx, await statusFor(ctx, started, position, tx)))));
  // A one-off ask the pass settled is told by the caller's `toldAsks` over the batch's positions, this one included.
  // Work left (out of room, or a start that failed marked its PR due): the next pass is asked for now rather than at the next tick.
  out.push(...(await wake(ctx, position)));
  return out;
}

/** How many rows of one repo a tick's stale-stamp sweep reads, and how long it may hold the tick before the work pass. */
const RESTAMP_ROWS = 200;
const RESTAMP_BUDGET_MS = 2_000;
/** The status a head owes while its stored tier under a changed stamp is read again. */
const PENDING_STALE = "code review is reading the risk tier for the changed rules";

/**
 * A stored tier read at a PR's current head under another stamp (the repo class or rules hash moved outside the setting, or a
 * cache from before the author kind) is marked due, so the work pass's own reconcile reclassifies it. DB only: the sweep never
 * reads GitHub, and a classification that keeps failing goes through the due failure path. Bounded and rotated: each repo is
 * read one page a tick, the pages and repos move on over the ticks, and the sweep stops at its budget for the work pass.
 */
async function restampDue(ctx: HostApi): Promise<void> {
  const cfg = await loadConfig(ctx);
  const { rows: repos } = await ctx.db.query("select distinct repo from prs where open and number > 0");
  const entries = repos.flatMap((r) => entryOf(cfg, text(r.repo)) ?? []);
  const stop = Date.now() + RESTAMP_BUDGET_MS;
  const at = Math.floor(Date.now() / 60_000);
  // A different entry leads each minute, so a budget that runs out part way still reaches every repo over the ticks.
  const start = entries.length ? at % entries.length : 0;
  for (const entry of [...entries.slice(start), ...entries.slice(0, start)]) {
    if (Date.now() > stop) return;
    const total = Number((await ctx.db.query("select count(*)::int as n from prs where repo = $1 and open and number > 0 and tier_head = head", [entry.repo])).rows[0]?.n ?? 0);
    if (!total) continue;
    // A repo with more rows than one page advances one page each rotation; a rotation is one full pass over the entries.
    const pages = Math.ceil(total / RESTAMP_ROWS);
    const offset = (Math.floor(at / entries.length) % pages) * RESTAMP_ROWS;
    const { rows } = await ctx.db.query(
      "select number, head, author, association, own, fork, tier_config from prs where repo = $1 and open and number > 0 and tier_head = head order by number limit $2 offset $3",
      [entry.repo, RESTAMP_ROWS, offset],
    );
    const stale = rows.filter((r) => text(r.tier_config) !== tierStamp(entry, rowAuthorKind(r)));
    if (!stale.length) continue;
    await ctx.db.tx(async (tx) => {
      for (const r of stale) {
        const at = { repo: entry.repo, number: Number(r.number), head: text(r.head) };
        // An unchanged head's own failure backoff keeps its scheduled retry; any other mark is brought forward.
        await tx.query(
          "insert into due (repo, number, ready_at) values ($1, $2, now()) on conflict (repo, number) do update set ready_at = least(due.ready_at, now()) where not (due.failures > 0 and due.failed_head is not distinct from $3)",
          [at.repo, at.number, at.head],
        );
        // An ungated repo is never sent a status, so recording one would leave every snapshot seeing drift that never clears.
        if (!gatesAny(entry)) continue;
        // While the tier is read again its old success must not stand mergeable. Owed again on every sweep: `status_set` records
        // the state asked for, not one GitHub took, so a refused pending (whose outcome only marks the PR due) would otherwise
        // never be sent again.
        await owe(tx, at, { pending: PENDING_STALE });
        await tx.query(
          "insert into status_set (repo, number, head, state) values ($1, $2, $3, 'pending') on conflict (repo, number) do update set head = excluded.head, state = excluded.state where (status_set.head, status_set.state) is distinct from (excluded.head, excluded.state)",
          [at.repo, at.number, at.head],
        );
      }
    });
  }
}

/** How many times a PR's work may fail before it is given up with an error status. */
const DUE_ATTEMPTS = 6;

/** Takes the next ready item of `table` (claimed in its own transaction) while there is room; an item whose work throws is rolled back and waits a minute. */
async function drain(ctx: HostApi, out: WorkEffect[], table: "due" | "inbox", giveUp: ((key: readonly (string | number)[], why: string) => Promise<(Effect | CallEffect)[]>) | undefined, claim: (tx: Tx) => Promise<{ key: readonly (string | number)[]; run: () => Promise<(Effect | CallEffect)[]> } | undefined>, roomy: () => boolean): Promise<void> {
  while (roomy()) {
    let key: readonly (string | number)[] | undefined;
    try {
      const got = await ctx.db.tx(async (tx) => {
        const item = await claim(tx);
        if (!item) return undefined;
        key = item.key;
        return item.run();
      });
      if (!got) break;
      out.push(...got);
    } catch (err) {
      if (!key) throw err;
      // No room: the claim rolled back, so the row is owed again; the pass's wake asks for the continuation.
      if (isPassCut(err)) break;
      const why = err instanceof Error ? err.message : String(err);
      if (table === "due") {
        // The claim rolled back, so the row is as it was (or an event marked it since). Each failure doubles its wait; the last one gives the PR up, said on its status.
        const n = Number((await ctx.db.query("update due d set failures = case when d.failed_head is not distinct from h.head then d.failures + 1 else 1 end, failed_head = h.head, ready_at = greatest(d.ready_at, now() + make_interval(mins => least(2 ^ (case when d.failed_head is not distinct from h.head then d.failures else 0 end), 30)::int)) from (select (select head from prs where repo = $1 and number = $2) as head) h where d.repo = $1 and d.number = $2 returning d.failures", [...key])).rows[0]?.failures ?? 0);
        console.warn(`code-review: due ${key.join("#")} failed (${n} of ${DUE_ATTEMPTS}): ${why}`);
        if (n >= DUE_ATTEMPTS && giveUp) out.push(...(await giveUp(key, why)));
      } else {
        console.warn(`code-review: ${table} ${key.join("#")} failed and waits a minute: ${why}`);
        await ctx.db.query("update inbox set ready_at = greatest(ready_at, now() + interval '1 minute') where position = $1", [...key]);
      }
    }
  }
}

/**
 * The module's own events: its tick and `code-review.due` (the work pass, `work`), and the kernel's word on a call it filed
 * (`call.outcome`), which is only recorded here: a review post's send settled (`settlePost`), a refused status or cause comment
 * marked for the pass to write again, a line comment GitHub couldn't place said in a follow-up comment. The pass does the rest.
 */
export async function onPostOutcome(input: unknown, ctx: HostApi): Promise<WorkEffect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  const out: WorkEffect[] = [];
  for (const e of events) {
    const b = isMap(e) && e.kind === "call.outcome" && isMap(e.body) ? e.body : undefined;
    if (!isMap(e) || !b || typeof b.ref !== "string") continue;
    const ref = b.ref;
    const failed = b.outcome === "failed" || b.outcome === "refused";
    if (b.tool === "github_pr_line_comment") {
      // `unknown` may have been posted: no second copy.
      const [run, finding] = ref.split(LINE);
      if (failed && run && finding && text(e.position)) {
        const late = await unplacedOf(ctx, run, finding, text(e.position));
        if (late) out.push(late);
      }
    } else if (b.tool === "github_issue_comment" && ref.startsWith("cause:")) {
      // A cause comment GitHub refused keeps no claim, so the next status write files it again; an unknown one may have landed.
      if (failed) await ctx.db.tx((tx) => tx.query("update runs set cause_position = null where id = $1 and cause_position = $2", [ref.slice("cause:".length), text(b.position)]));
    } else if (b.tool === "github_commit_status" && ref.startsWith("status:")) {
      // A status GitHub didn't take is written again by the PR's next pass, in a minute.
      const m = /^status:(.+)#(\d+)$/.exec(ref);
      if (b.outcome !== "delivered" && m?.[1]) await ctx.db.tx((tx) => markDue(tx, { repo: m[1]!, number: Number(m[2]) }, new Date(Date.now() + 60_000)));
    } else if (b.tool === "github_pr_review") {
      const outcome = b.outcome === "delivered" ? "delivered" : failed ? "refused" : "unknown";
      await ctx.db.tx((tx) => settlePost(tx, ref, outcome, text(b.why) || undefined));
    } else if (b.tool === "github_pr_thread_resolve") {
      // A resolve that failed, or whose word was lost, is queued again after a growing backoff; one GitHub answered
      // (delivered, or refused as already resolved) settles that thread alone, so another thread the finding started is
      // still resolved (or retried) on its own.
      const m = /^thread:(.+)#(\d+):([^:]+):(\d+)$/.exec(ref);
      if (m?.[1] && (b.outcome === "failed" || b.outcome === "unknown"))
        await ctx.db.query(`update thread_due set tries = tries + 1, ready_at = now() + make_interval(secs => ${backoffSecs("tries")}) where repo = $1 and number = $2 and finding = $3`, [m[1], Number(m[2]), m[3]]);
      // The finding is looked at again soon: a thread a later review posted meanwhile is resolved then, not an hour on.
      else if (m?.[1] && m[4]) await ctx.db.query("update thread_due set settled = settled || to_jsonb($4::bigint), ready_at = least(ready_at, now() + interval '5 minutes') where repo = $1 and number = $2 and finding = $3", [m[1], Number(m[2]), m[3], m[4]]);
    }
  }
  // The work pass runs once a batch, at the first tick or due event, so a retried batch keeps its position; an outcome above
  // marked its PR due, so the pass sees it.
  // Once a tick, before the work pass so a busy queue never starves it: the reviews waiting past their bound are raised as
  // incidents, and those that moved on resolved. A failure is said and tried again at the next tick; it never fails the pass.
  if (events.some((e) => isMap(e) && e.kind === TICK)) {
    await stuckReviews(ctx).catch((err: unknown) => console.error(`code-review: its stuck reviews could not be reconciled: ${err instanceof Error ? err.message : String(err)}`));
    // A classification input that changed outside the setting (the rules hash, or a cache from before the author kind) has no
    // event of its own: the sweep marks its head due, and the pass below reclassifies it.
    await restampDue(ctx).catch((err: unknown) => console.error(`code-review: its stale tier stamps could not be swept: ${err instanceof Error ? err.message : String(err)}`));
  }
  const asks = events.filter((e) => isMap(e) && (e.kind === TICK || e.kind === DUE) && text(e.position));
  const first = asks[0];
  if (isMap(first)) out.push(...(await work(ctx, text(first.position))));
  else out.push(...(await wake(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean).at(-1))));
  // A one-off ask whose last run the pass settled tells its asker.
  out.push(...(await toldAsks(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean))));
  return out;
}
