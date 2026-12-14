// What a PR head's tier owes: the coverage decision (coverage.ts `need`, which the gate reads too) acted on as queued, retried and
// skipped review runs, and the asks of a member that queue a fresh one.
import { isMap, isPassCut, repoNumberArgs, text, type HostApi, passRead } from "@aidenhq/core-sdk";
import { TOO_MANY_RULE } from "../recipe/tiers.ts";
import { entryOf, label, reviewsItself, sameCombo, tierOf, type Combo, type Entry, type Moment, type TierCfg } from "./config.ts";
import { POST_CONFIRM_MS, need, retryAfterMs } from "./coverage.ts";
import { loadConfig } from "./settings.ts";
import { announce } from "./status.ts";
import { forgetUnposted, markDue, prRuns, runId, type Tx } from "./state.ts";
import { carry, classifyHead, patchPrint, prFromRow, type Pr } from "./classify.ts";

/** Skips a run still queued or running, its check box left for the work pass to stop; one already settled stays as it is. */
async function skipRun(tx: Tx, id: string, why: string): Promise<void> {
  const skipped = await tx.query("update runs set status = 'skipped', why = $2, ended_at = now() where id = $1 and status in ('queued', 'running') returning check_id", [id, why]);
  const box = skipped.rows[0]?.check_id;
  if (typeof box === "string") await tx.query("insert into stops (check_id) values ($1) on conflict do nothing", [box]);
}

/**
 * The work pass for one due PR at its current head, the one place reviews are scheduled: the head's tier (GitHub's file list),
 * a bare rebase's carry, then the coverage decision (coverage.ts `need`, which the gate reads too) acted on: an owed review
 * queued, a failed one queued again after its backoff, a refused post sent again after its backoff, a run at the head the tier
 * no longer names skipped. Returns when the PR next needs a pass by itself (a backoff ending, a run to probe), or null.
 */
export async function reconcile(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, retargeted: boolean): Promise<Date | null> {
  // The claim holds the PR's row, so its head is the one read; a head that moved meanwhile is marked due again by its event.
  // An older head's review an event's skip could not see (queued by a pass that had not committed yet) is skipped here.
  for (const r of (await tx.query("select id from runs where repo = $1 and number = $2 and head <> $3 and kind <> 'oneoff' and status in ('queued', 'running')", [p.repo, p.number, p.head])).rows) await skipRun(tx, text(r.id), "superseded: a newer head is being reviewed");
  if (!(await classifyHead(ctx, tx, entry, p, retargeted))) return null;
  const tiered = (await tx.query("select tier, tier_rule from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  const found = tierOf(entry, text(tiered?.tier));
  if (!found) return null;
  const auto = reviewsItself(entry, p);
  // A head whose own change is the earlier head's (a rebase, a base merge) carries that head's reviews and spends no push round.
  const prev = (await tx.query("select patch_head, patch_id from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  // A change too big to list is never read patch by patch for a carry: a bare rebase of it is reviewed again.
  if (auto && Number(tiered?.tier_rule) !== TOO_MANY_RULE && prev?.patch_head !== p.head && !(await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' limit 1", [p.repo, p.number, p.head])).rowCount) {
    const print = await patchPrint(ctx, p);
    await tx.query("update prs set patch_head = $3, patch_id = $4 where repo = $1 and number = $2", [p.repo, p.number, p.head, print]);
    if (print && prev?.patch_id === print && typeof prev.patch_head === "string") await carry(tx, p, prev.patch_head);
  }
  const runs = await prRuns(tx, p, p.head, p.base_ref);
  const n = need(found.cfg, runs, p.head, auto);
  const now = Date.now();
  let next: number | null = null;
  const at = (t: number) => { next = next === null ? t : Math.min(next, t); };
  const owed: { combo: Combo; moment: Moment }[] = [];
  for (const slot of n.slots) {
    const r = slot.run;
    if (slot.state === "missing") owed.push({ combo: slot.combo, moment: slot.moment });
    else if (slot.state === "failed" && r) {
      const due = (r.ended ?? now) + retryAfterMs(slot.failures);
      // Keyed by the failed attempt it retries, so each failure gets exactly one retry, replayed or not.
      if (due <= now) await queueRuns(tx, p, [{ combo: slot.combo, moment: slot.moment }], `command:retry-${r.id}`);
      else at(due);
    } else if (slot.state === "running" && r) {
      at(now + PROBE_MS);
    } else if (slot.state === "posting") at(now + POST_CONFIRM_MS);
  }
  for (const r of n.holds) at(now + POST_CONFIRM_MS);
  // The advisory combos of the moment the head is reviewed at ride with its owed reviews, once.
  const moment = n.moment;
  if (moment && auto && (owed.length || !n.slots.length)) {
    const advisory = (moment === "open" ? found.cfg.on_open : found.cfg.on_push).filter((c) => !c.mandatory).map((combo) => ({ combo, moment }));
    const fresh = [];
    // A skipped advisory run never stands for the head's advice: a reopen, or a tier that names the combo again, owes one.
    for (const a of advisory) if (!runs.some((r) => r.status !== "skipped" && r.mandatory === false && r.head === p.head && r.moment === a.moment && sameCombo(r, a.combo))) fresh.push(a);
    owed.push(...fresh);
  }
  // The base branch is part of an automatic review's identity: a retarget at the same head owes a review of its own.
  if (owed.length) await queueRuns(tx, p, owed, `auto:${p.base_ref}`);
  // A mandatory run at this head that no owed review names any more (the tier changed) stops spending.
  const named = new Set(n.slots.map((x) => `${x.moment}|${label(x.combo)}`));
  for (const r of runs) if (r.mandatory && r.head === p.head && (r.status === "queued" || r.status === "running") && !named.has(`${r.moment}|${label(r)}`)) await skipRun(tx, r.id, "superseded: the tier changed");
  return next === null ? null : new Date(next);
}

/** How often a running review's check is looked at, in case its end was never delivered. */
const PROBE_MS = 30 * 60_000;

/**
 * Each running review of the PR (a one-off or advisory one too, watched repo or not) whose check ended with no `check.finished`
 * delivered: queued for settling, as the event would have. A run still running has the PR looked at again later.
 */
export async function probeRunning(ctx: HostApi, tx: Tx, p: { repo: string; number: number }): Promise<void> {
  const { rows } = await tx.query("select check_id, started_at < now() - interval '30 minutes' as old from runs where repo = $1 and number = $2 and status = 'running' and check_id is not null", [p.repo, p.number]);
  for (const r of rows) {
    if (r.old !== true) continue;
    // A check the kernel can't answer for (pruned, say) is left for its next look: it never holds up the PR's own reconcile.
    const view = await passRead(ctx, "probing a review", () => ctx.host("checks.result", { id: text(r.check_id) })).catch((e: unknown) => {
      if (isPassCut(e)) throw e;
      console.warn(`code-review: check ${text(r.check_id)} could not be probed: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
      return undefined;
    });
    // Committed at once, outside the PR's item: a pass cut short later keeps what it found, and the settle step takes it.
    if (isMap(view) && view.state === "exited") await ctx.db.query("insert into finished (check_id) values ($1) on conflict do nothing", [r.check_id]);
  }
  if (rows.length) await markDue(tx, p, new Date(Date.now() + PROBE_MS));
}

/** One run per owed review, queued for `startQueued`: the same head, moment, kind and combo give the same run, so a replay queues nothing twice. A run a newer head superseded is queued again when its head returns (a force-push back); its old check no longer names it. */
async function queueRuns(tx: Tx, p: { repo: string; number: number; head: string }, owedRuns: { combo: Combo; moment: Moment }[], kind: string): Promise<void> {
  for (const o of owedRuns) {
    const id = runId({ repo: p.repo, number: p.number, head: p.head, moment: o.moment, kind }, o.combo);
    // The base branch the run reviews against is the PR's now: a retarget later makes it another change's review.
    const revived = await tx.query(
      `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, base_ref) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', (select nullif(base_ref, '') from prs where repo = $2 and number = $3))
       on conflict (id) do update set status = 'queued', mandatory = excluded.mandatory, base_ref = excluded.base_ref, why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, post_claimed_at = null, post_tries = 0, cause_position = null, started_at = null, ended_at = null, created_at = now() where runs.status = 'skipped'`,
      [id, p.repo, p.number, p.head, o.moment, kind.split(":")[0], o.combo.engine, o.combo.model, o.combo.effort, o.combo.mandatory],
    );
    if (revived.rowCount) await forgetUnposted(tx, id);
    // A run retired from its tier keeps its failed or posted record; a tier that names it again makes it required again.
    else await tx.query("update runs set mandatory = $2 where id = $1 and status <> 'skipped' and mandatory is distinct from $2", [id, o.combo.mandatory]);
  }
}

/** An open PR's row and its risk tier: a backlog PR (open at the repo's first look, recorded unclassified) waits for an ask, its head is classified now. */
export async function openPrTier(ctx: HostApi, tx: Tx, entry: Entry, repo: string, number: number): Promise<{ pr: { head: string; tier: string; base_ref: string }; found: NonNullable<ReturnType<typeof tierOf>> } | undefined> {
  let pr = (await tx.query("select head, open, tier, base_ref, draft, fork, author, association, own from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  if (pr?.open === true && typeof pr.head === "string") {
    await classifyHead(ctx, tx, entry, prFromRow(repo, number, pr), false);
    pr = (await tx.query("select head, open, tier, base_ref from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  }
  const found = pr && pr.open === true ? tierOf(entry, text(pr.tier)) : undefined;
  return found && typeof pr?.head === "string" ? { pr: { head: pr.head, tier: text(pr.tier), base_ref: text(pr.base_ref) }, found } : undefined;
}

/**
 * A member's ask (`aiden review`, the board's Review fork PR) at the head: what the head owes and hasn't got (missing, failed)
 * runs now with no backoff, and a refused post is sent again now; when nothing is owed, every review the head owes runs again
 * (a fresh look). A head standing on earlier reviews gets its opening reviews again. The count queued or re-sent.
 */
export async function ask(tx: Tx, cfg: TierCfg, at: { repo: string; number: number; head: string; base_ref: string }, kind: string): Promise<number> {
  const n = need(cfg, await prRuns(tx, at, at.head, at.base_ref), at.head, true);
  const behind = n.slots.filter((x) => x.state === "missing" || x.state === "failed");
  for (const x of n.slots) if (x.state === "post_refused" && x.run) await tx.query("update runs set posted = 'pending', why = null, post_position = null where id = $1 and posted = 'refused'", [x.run.id]);
  const refused = n.slots.filter((x) => x.state === "post_refused").length;
  const again = behind.length || refused ? behind : n.slots.length ? n.slots.filter((x) => x.state !== "running" && x.state !== "posting") : cfg.on_open.filter((c) => c.mandatory).map((combo) => ({ combo, moment: "open" as const }));
  await queueRuns(tx, at, again.map((x) => ({ combo: x.combo, moment: x.moment })), kind);
  await markDue(tx, at);
  return again.length + refused;
}

/**
 * The board's "Review fork PR": what an `aiden review` from a member queues for a fork PR waiting under `forks: manual`, the head's mandatory opening
 * reviews (never a one-off, which doesn't gate). The owner's page is the asker; the head's status follows through the usual announcement.
 */
export async function reviewFork(input: unknown, ctx: HostApi): Promise<{ queued: number }> {
  const at = repoNumberArgs(isMap(input) ? input : {});
  const repo = at.repo.toLowerCase();
  const number = at.number;
  const entry = entryOf(await loadConfig(ctx), repo);
  if (!entry) throw new Error(`${repo} isn't watched`);
  const out = await ctx.db.tx(async (tx) => {
    const got = await openPrTier(ctx, tx, entry, repo, number);
    if (!got) throw new Error(`${repo}#${number} isn't an open pull request with a risk tier`);
    const at = { repo, number, head: got.pr.head };
    // Each board request is its own ask: a fresh review at the same head is a new run, not the finished one it would replay.
    const queued = await ask(tx, got.found.cfg, { ...at, base_ref: got.pr.base_ref }, `command:board:${ctx.call.id}`);
    return { at, queued };
  });
  if (out.queued) await announce(ctx, out.at, "asked:board");
  return { queued: out.queued };
}
