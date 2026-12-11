// The module's subscriber on the GitHub PR events of the watched repos: it keeps each PR's row, classifies the head's risk
// tier (no model call), and queues the review runs the tier names for this moment, each started as the module's own
// `code-review` check (runs.ts). One review per head, moment and combo: the run id makes a replay start nothing twice.
import { createHash } from "node:crypto";
import { deliverBatch, isMap, readTool, Refused, repoNumberArgs, text, z, type HostApi } from "@aidenhq/core-sdk";
import { authorKind, classify, factsOf, tooMany, TOO_MANY_FILES, TOO_MANY_RULE, type FileChange } from "../recipe/tiers.ts";
import { entryOf, gatesAny, label, sameCombo, tierOf, tierStamp, type Combo, type TierCfg, type Entry, type Moment } from "./config.ts";
import { need, POST_CONFIRM_MS, retryAfterMs } from "./coverage.ts";
import { loadConfig } from "./settings.ts";
import { LINE, postOf, unplacedOf } from "./post.ts";
import { announce, CONTEXT, headOf, isCall, pendingStatus, statusCall, type CallEffect } from "./status.ts";
import { DUE, postOwed, resolveThreads, settleFinished, startQueued, statusFor, storeTail, wake, type Emit } from "./runs.ts";
import { hasRoom, NoRoom, readWithin } from "./room.ts";
import { toldAsks, type Comment } from "./asks.ts";
import { answer, answerOf } from "./findings.ts";
import { setupOutcome } from "./setup.ts";
import { stuckReviews } from "./stuck.ts";
import { markDue, prRuns, runId, settlePost, type Ref, type Tx } from "./state.ts";

const AGENT = "reviewer-manager";
const OPENS = new Set(["pull_request.opened", "pull_request.ready_for_review", "pull_request.reopened"]);
const COMMENTS = new Set(["issue_comment.created", "pull_request_review_comment.created"]);
const KINDS = new Set([...OPENS, ...COMMENTS, "pull_request.synchronize", "pull_request.edited", "pull_request.converted_to_draft", "pull_request.closed"]);


export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };
type Delivered = { position: string; kind: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

type Pr = { repo: string; number: number; head: string; base: string | null; base_ref: string; draft: boolean; fork: boolean; author: string; association: string; own: boolean; open: boolean; merged: boolean };
/** A head the module reviews by itself: a draft only when the entry reviews drafts, a fork only when it reviews forks automatically. */
const autoReviews = (entry: Entry, p: { draft: boolean; fork: boolean }) => !(p.draft && !entry.drafts) && !(p.fork && entry.forks === "manual");
// The GitHub source's event as it is logged: the repo is the event's `resource`, the login its `author`, and the PR's own facts are in
// `data`; `author_kind` is owner (an owner, member or collaborator), agent (a PR our agents wrote) or outside. A PR is open for every
// kind but `closed`. `agent` rests on a footer anyone can paste: only a same-repository PR (its author can push here) is own.
/** The row facts a PR's author kind names, as `prOf` derives them: the inputs `authorKind` reads. */
const authorFacts = (kind: unknown, fork: boolean): { association: string; own: boolean } => ({ association: kind === "owner" ? "MEMBER" : "", own: kind === "agent" && !fork });
function prOf(body: unknown, kind: string): Pr | undefined {
  const d = isMap(body) && isMap(body.data) ? body.data : undefined;
  const repo = isMap(body) ? text(body.resource).toLowerCase() : "";
  if (!d || !repo || typeof d.number !== "number" || typeof d.head !== "string") return undefined;
  const closed = kind === "pull_request.closed";
  return { repo, number: d.number, head: d.head, base: typeof d.base === "string" && /^[0-9a-f]{40}$/.test(d.base) ? d.base : null, base_ref: text(d.base_ref), draft: d.draft === true, fork: d.fork === true, author: isMap(body) ? text(body.author) : "", ...authorFacts(d.author_kind, d.fork === true), open: !closed, merged: closed && d.merged === true };
}

/** A PR's facts from its row: the inputs a head is classified by, without a live base commit. */
const prFromRow = (repo: string, number: number, r: Record<string, unknown>): Pr => ({ repo, number, head: text(r.head), base: null, base_ref: text(r.base_ref), draft: r.draft === true, fork: r.fork === true, author: text(r.author), association: text(r.association), own: r.own === true, open: true, merged: false });


type Diff = { head: string; base: string };
// The PR's live facts, read once a pass: the drift item and the classification that follows it share one read.
const lives = new WeakMap<HostApi, Map<string, Promise<unknown>>>();

/** The PR's facts as GitHub answers them now, one read a pass. */
async function liveRaw(ctx: HostApi, repo: string, number: number): Promise<unknown> {
  let seen = lives.get(ctx);
  if (!seen) {
    seen = new Map();
    lives.set(ctx, seen);
  }
  const held = seen;
  const key = `${repo}#${number}`;
  let got = held.get(key);
  if (!got) {
    got = readWithin(ctx, "reading the PR's facts", () => readTool(ctx, "github", "pr_facts", { repo, number }));
    held.set(key, got);
    got.catch(() => held.delete(key));
  }
  return got;
}

/** The live facts a drift item acts on; a malformed answer fails it, as GitHub being unreadable does. */
async function liveFacts(ctx: HostApi, repo: string, number: number): Promise<z.infer<typeof Live>> {
  return Live.parse(await liveRaw(ctx, repo, number));
}

/** The head and base GitHub is diffing now: the base branch moves without a PR event, so cached pages are bound to the base they were read against. */
async function diffAt(ctx: HostApi, p: Pr): Promise<Diff> {
  // A live read GitHub refuses leaves the row's own base in place; only the room running out stops the item.
  const live = await liveRaw(ctx, p.repo, p.number).catch((e: unknown) => {
    if (e instanceof NoRoom) throw e;
    return undefined;
  });
  const m = isMap(live) ? live : {};
  // The head being classified is the row's: a drift item settles a newer head before this one reads its diff.
  const base = typeof m.base === "string" && m.base ? m.base : p.base ?? p.base_ref;
  return { head: p.head, base };
}

/** A PR's diff page from the cache the pass filled before it ran out of room; a page is reused only for the head and base GitHub is diffing now. */
async function diffPage(ctx: HostApi, p: Pr, kind: "files" | "patch", offset: number, at: Diff): Promise<unknown> {
  const key = [p.repo, p.number, at.head, at.base] as const;
  const hit = (await ctx.db.query("select answer from diff_cache where repo = $1 and number = $2 and head = $3 and base = $4 and kind = $5 and page = $6 and at > now() - interval '15 minutes'", [...key, kind, offset])).rows[0];
  if (hit) return hit.answer;
  const got = await readWithin(ctx, "reading the PR's diff", () => readTool(ctx, "github", "github_pr_files", kind === "files" ? { repo: p.repo, number: p.number, offset } : { repo: p.repo, number: p.number, patches: true, offset }));
  await ctx.db.query("insert into diff_cache (repo, number, head, base, kind, page, answer) values ($1, $2, $3, $4, $5, $6, $7) on conflict (repo, number, head, base, kind, page) do update set answer = $7, at = now()", [...key, kind, offset, JSON.stringify(got)]);
  return got;
}

/** The PR's changed files, every page the GitHub module's reader gives (at most TOO_MANY_FILES); null when the PR has more. */
async function filesOf(ctx: HostApi, p: Pr): Promise<FileChange[] | null> {
  // The count comes first: a PR past what GitHub lists is never paged (some thirty sequential reads, past the pass's call), only said too big.
  // The pass's one live facts read answers it too; a count that cannot be read only loses the shortcut: the list is paged as before.
  const facts = await liveRaw(ctx, p.repo, p.number).catch((e: unknown) => {
    if (e instanceof NoRoom) throw e;
    return undefined;
  });
  if (isMap(facts) && typeof facts.changed_files === "number" && facts.changed_files > TOO_MANY_FILES) return null;
  const out: FileChange[] = [];
  const at = await diffAt(ctx, p);
  // No room means the next item waits, owed, for the continuation pass.
  const room = () => hasRoom(ctx);
  for (let offset = 0; offset <= TOO_MANY_FILES; ) {
    // A list that outlasts the call is a failed read, not a big PR: the pass fails before its deadline, the failure is counted and the
    // next pass reads the list again (a PR past what GitHub lists never pages: the count above says so first).
    if (!room()) throw new Error("the file list could not be read within the call");
    const page = await diffPage(ctx, p, "files", offset, at);
    const files = isMap(page) && Array.isArray(page.files) ? page.files : [];
    // A rename names its old path too, so a rule on either path sees the change.
    for (const f of files) if (isMap(f) && typeof f.filename === "string") out.push({ path: f.filename, ...(typeof f.previous_filename === "string" ? { previous: f.previous_filename } : {}), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 });
    if (!isMap(page) || typeof page.more !== "string" || !files.length) break;
    offset += files.length;
  }
  // GitHub stops at TOO_MANY_FILES, so a list that reaches it may be cut: it is never classified from.
  return out.length >= TOO_MANY_FILES ? null : out;
}

/**
 * The head's tier, read again unless it was read at this head under these rules and, `retargeted` false, against this base.
 * The update names the head it classified and the state it read: a push that landed while the files were read is never
 * overwritten with the older head's tier, and a classification computed from the pre-change author kind or rules never
 * overwrites the newer one at the same head. Whether this head is now classified (false: a newer head or state took it).
 */
async function classifyHead(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, retargeted: boolean): Promise<boolean> {
  const author = authorKind(p.author, p.association, p.own, p.fork);
  const stamp = tierStamp(entry, author);
  const row = (await tx.query("select tier, tier_head, tier_config from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  // A cached classification still reconciles what its tier names: a head that was ineligible when the tier was read (a draft, a manual
  // fork) becomes eligible without a new classification, and the run retired then must gate again rather than hide behind a posted one.
  if (!retargeted && row?.tier_head === p.head && row.tier_config === stamp) return true;
  const files = await filesOf(ctx, p);
  const c = files ? classify(factsOf(files, { author, base: p.base_ref, repo_class: entry.repo_class }), entry.rules) : tooMany(TOO_MANY_FILES + 1);
  const updated = await tx.query(
    "update prs set tier = $3, tier_rule = $4, tier_why = $5, tier_head = $6, tier_config = $7 where repo = $1 and number = $2 and head = $6 and tier_head is not distinct from $8 and tier_config is not distinct from $9",
    [p.repo, p.number, c.tier, c.rule, c.why.slice(0, 500), p.head, stamp, row?.tier_head ?? null, row?.tier_config ?? null],
  );
  return updated.rowCount > 0;
}

/**
 * A fingerprint of the PR's own change at its current head: each file's name, status and patch (hunk headers included), so two
 * heads with the same one made the same change over their own merge bases (a bare rebase or base merge). Null when GitHub cannot
 * show all of it (a patch left out or clipped, more than a few pages), which is never taken as the same.
 */
async function patchPrint(ctx: HostApi, p: Pr): Promise<string | null> {
  const parts: unknown[] = [];
  const at = await diffAt(ctx, p);
  for (let offset = 0, page = 0; page < 10; page++) {
    const got = await diffPage(ctx, p, "patch", offset, at);
    const files = isMap(got) && Array.isArray(got.files) ? got.files : [];
    for (const f of files) {
      if (!isMap(f) || typeof f.filename !== "string" || f.patch_clipped !== undefined || f.status === "renamed" || typeof f.patch !== "string" || !f.patch) return null;
      parts.push([f.filename, text(f.status), f.patch]);
    }
    if (!isMap(got) || typeof got.more !== "string" || !files.length) return createHash("sha256").update(JSON.stringify(parts.sort())).digest("hex");
    offset += files.length;
  }
  return null;
}

/** The earlier head's finished, posted mandatory reviews, recorded again at this head: its change is the same, so they still stand and no round is spent. */
async function carry(tx: Tx, p: Pr, from: string): Promise<boolean> {
  // Only a head whose mandatory reviews are all finished and posted can stand for this one: else this head is reviewed on its own.
  const open = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and mandatory and kind <> 'oneoff' and not (status = 'done' and posted = 'posted') limit 1", [p.repo, p.number, from])).rowCount;
  if (open) return false;
  const { rows } = await tx.query("select id, moment, engine, model, effort, partial from runs where repo = $1 and number = $2 and head = $3 and mandatory and status = 'done' and posted = 'posted' and kind <> 'oneoff'", [p.repo, p.number, from]);
  for (const r of rows) {
    const combo = { engine: text(r.engine), model: text(r.model), effort: text(r.effort) };
    const id = `cr-${createHash("sha256").update(JSON.stringify([p.repo, p.number, p.head, "carried", text(r.id)])).digest("hex").slice(0, 16)}`;
    await tx.query(
      "insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted, why, partial, ended_at) values ($1, $2, $3, $4, $5, 'carried', $6, $7, $8, true, 'done', 'posted', 'carried: only the base was merged', $9, now()) on conflict do nothing",
      [id, p.repo, p.number, p.head, text(r.moment), combo.engine, combo.model, combo.effort, typeof r.partial === "string" ? r.partial : null],
    );
  }
  return rows.length > 0;
}

/** Skips a run still queued or running, its check box left for the work pass to stop; one already settled stays as it is. */
async function skipRun(tx: Tx, id: string, why: string): Promise<void> {
  const skipped = await tx.query("update runs set status = 'skipped', why = $2, ended_at = now() where id = $1 and status in ('queued', 'running') returning check_id", [id, why]);
  const box = skipped.rows[0]?.check_id;
  if (typeof box === "string") await tx.query("insert into stops (check_id) values ($1) on conflict do nothing", [box]);
}

/** The PR closed or merged: its automatic reviews still queued or running are skipped (never posted, their boxes stopped). A one-off review of a PR keeps running: it is asked for by name, and may review a merged PR. A PR reopened is reviewed afresh. */
async function closeRuns(tx: Tx, p: Pr): Promise<void> {
  await tx.query(
    `with skipped as (update runs set status = 'skipped', why = $3, ended_at = now() where repo = $1 and number = $2 and kind <> 'oneoff' and status in ('queued', 'running') returning check_id),
     boxes as (insert into stops (check_id) select check_id from skipped where check_id is not null on conflict do nothing)
     delete from due where repo = $1 and number = $2`,
    [p.repo, p.number, `the PR was ${p.merged ? "merged" : "closed"}`],
  );
}

/** The PR's title and description as the opening event carries them (the feed's text; other events carry the title alone). */
const intentOf = (e: Delivered): string | null => (e.kind === "pull_request.opened" && isMap(e.body) && typeof e.body.text === "string" ? e.body.text.slice(0, 4000) : null);

/**
 * The event path: the PR's row, a close's skipped runs, and the PR marked due for the work pass (`reviewDue`). One statement for
 * an ordinary event: the row before and after, the queued reviews of an older head skipped, and the due mark.
 */
async function queue(tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean, authorAt: string, stateAt: string | null): Promise<{ retargeted: boolean; authorChanged: boolean }> {
  const p = prOf(e.body, e.kind);
  // A re-judged author re-reads the tier at this head, so the head's old success must not stand until it does.
  const authorChanged = e.kind === "pull_request.edited" && isMap(e.body) && isMap(e.body.data) && e.body.data.changed === "author";
  if (p && !entry && e.kind === "pull_request.closed") await closeRuns(tx, p);
  if (!p || !entry) return { retargeted: false, authorChanged: false };
  // An event logged before the live read that last wrote the row tells of an older GitHub: only an opening's words are kept.
  const was = (await tx.query("select state_pos, association, own, author_pos from prs where repo = $1 and number = $2 for update", [p.repo, p.number])).rows[0];
  if (stateAt === null && was?.state_pos !== null && was?.state_pos !== undefined && BigInt(String(was.state_pos)) > BigInt(e.position)) {
    const words = intentOf(e);
    if (words) await tx.query("update prs set intent = coalesce(intent, $3) where repo = $1 and number = $2", [p.repo, p.number, words]);
    // Its author judgement is still the feed's word, kept when newer than the row's (a live read has none of its own); a
    // changed one re-reads the tier.
    if (was.author_pos === null || BigInt(String(was.author_pos)) < BigInt(authorAt)) {
      await tx.query("update prs set association = $3, own = $4, author_pos = $5::bigint where repo = $1 and number = $2", [p.repo, p.number, p.association, p.own, authorAt]);
      if (was.association !== p.association || was.own !== p.own) await markDue(tx, p);
    }
    return { retargeted: false, authorChanged: false };
  }
  // A PR reopened at the head its close cut short gets those reviews again.
  if (e.kind === "pull_request.reopened") await tx.query("update runs set status = 'queued', why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, post_claimed_at = null, cause_position = null, started_at = null, ended_at = null, created_at = now() where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and status = 'skipped' and why in ('the PR was closed', 'the PR was merged')", [p.repo, p.number, p.head]);
  const closed = e.kind === "pull_request.closed" || !p.open;
  const done = await tx.query(
    `with before as (select head, base_ref from prs where repo = $1 and number = $2),
     up as (
       insert into prs (repo, number, head, base_ref, draft, fork, author, association, own, open, merged, base_sha, intent, author_pos, state_pos) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $15::bigint, $16::bigint)
       on conflict (repo, number) do update set state_pos = coalesce(excluded.state_pos, prs.state_pos), head = excluded.head, base_ref = excluded.base_ref, draft = excluded.draft, fork = excluded.fork, author = excluded.author,
         -- The author's kind is the feed's judgement, kept from the newest word on it by log position (an edge or a snapshot).
         association = case when prs.author_pos > excluded.author_pos then prs.association else excluded.association end,
         own = case when prs.author_pos > excluded.author_pos then prs.own else excluded.own end, author_pos = greatest(prs.author_pos, excluded.author_pos), open = excluded.open, merged = excluded.merged, base_sha = coalesce(excluded.base_sha, prs.base_sha),
         intent = coalesce(excluded.intent, prs.intent), updated_at = now(),
         -- A retarget at the same head reads the tier again: until the pass does, the gate waits on no tier.
         tier_head = case when prs.head = excluded.head and prs.base_ref <> '' and prs.base_ref <> excluded.base_ref then null else prs.tier_head end
       returning 1),
     -- A new head's reviews of older heads never post (GitHub takes a review only at the PR's current head): queued and running
     -- ones are skipped and their boxes stopped.
     skipped as (
       update runs set status = 'skipped', ended_at = now(), why = case when status = 'queued' then 'superseded: a newer push' else 'superseded: a newer head is being reviewed' end
       where $14 and repo = $1 and number = $2 and head <> $3 and kind <> 'oneoff' and status in ('queued', 'running') and exists (select 1 from before b where b.head <> $3)
       returning check_id),
     boxes as (insert into stops (check_id) select check_id from skipped where check_id is not null on conflict do nothing),
     -- Several events before the pass are one: the PR at its newest head. A retarget at the same head may read the tier's base
     -- rules differently (legacy reads the head again on a base change).
     marked as (
       insert into due (repo, number, retargeted)
       select $1, $2, coalesce((select b.head = $3 and b.base_ref <> '' and b.base_ref <> $4 from before b), false)
       where $14
       -- An event logged after the snapshot that marked the drift brings newer facts than it: no live read is owed.
       on conflict (repo, number) do update set retargeted = due.retargeted or excluded.retargeted, ready_at = least(due.ready_at, now()),
         drift = due.drift and coalesce(due.drift_pos >= $17::bigint, true)
       returning 1)
     select coalesce((select b.head = $3 and b.base_ref <> '' and b.base_ref <> $4 from before b), false) as retargeted`,
    // A head the batch's later event has already replaced is neither classified nor reviewed: the later event is the PR's head.
    [p.repo, p.number, p.head, p.base_ref, p.draft, p.fork, p.author, p.association, p.own, p.open, p.merged, p.base, intentOf(e), !closed && !overtaken, authorAt, stateAt, e.position],
  );
  if (closed) await closeRuns(tx, p);
  // Only a retarget marked due gets a pending status: an overtaken head is never classified again, so it is left as it is.
  return { retargeted: !closed && !overtaken && done.rows[0]?.retargeted === true, authorChanged: authorChanged && !closed && !overtaken };
}

/**
 * The work pass for one due PR at its current head, the one place reviews are scheduled: the head's tier (GitHub's file list),
 * a bare rebase's carry, then the coverage decision (coverage.ts `need`, which the gate reads too) acted on: an owed review
 * queued, a failed one queued again after its backoff, a refused post sent again after its backoff, a run at the head the tier
 * no longer names skipped. Returns when the PR next needs a pass by itself (a backoff ending, a run to probe), or null.
 */
async function reconcile(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, retargeted: boolean): Promise<Date | null> {
  // The claim holds the PR's row, so its head is the one read; a head that moved meanwhile is marked due again by its event.
  // An older head's review an event's skip could not see (queued by a pass that had not committed yet) is skipped here.
  for (const r of (await tx.query("select id from runs where repo = $1 and number = $2 and head <> $3 and kind <> 'oneoff' and status in ('queued', 'running')", [p.repo, p.number, p.head])).rows) await skipRun(tx, text(r.id), "superseded: a newer head is being reviewed");
  if (!(await classifyHead(ctx, tx, entry, p, retargeted))) return null;
  const tiered = (await tx.query("select tier, tier_rule from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  const found = tierOf(entry, text(tiered?.tier));
  if (!found) return null;
  const auto = autoReviews(entry, p);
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
      await probe(ctx, tx, r.id);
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

/** A running review whose check ended with no `check.finished` delivered: queued for settling, as the event would have. */
async function probe(ctx: HostApi, tx: Tx, run: string): Promise<void> {
  const r = (await tx.query("select check_id, started_at < now() - interval '30 minutes' as old from runs where id = $1", [run])).rows[0];
  if (typeof r?.check_id !== "string" || r.old !== true) return;
  const view = await readWithin(ctx, "probing a review", () => ctx.host("checks.result", { id: r.check_id }));
  if (isMap(view) && view.state === "exited") await tx.query("insert into finished (check_id) values ($1) on conflict do nothing", [r.check_id]);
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
    // A run retired from its tier keeps its failed or posted record; a tier that names it again makes it required again.
    if (!revived.rowCount) await tx.query("update runs set mandatory = $2 where id = $1 and status <> 'skipped' and mandatory is distinct from $2", [id, o.combo.mandatory]);
  }
}

// The supported form only: `aiden review` alone on the comment's first line (not indented as a code example, not a longer command).
const COMMAND = /^ {0,3}aiden (?:review|recheck)(?: (?:please|now))?[.!]?\s*$/i;
// `aiden why …` in a review thread (or on the PR): a question on a review, answered by the PR reviewer. The question is the commenter's text and never enters a task.
const WHY = /^ {0,3}aiden why\b/i;

/** An open PR's row and its risk tier: a backlog PR (open at the repo's first look, recorded unclassified) waits for an ask (legacy), its head is classified now. */
async function openPrTier(ctx: HostApi, tx: Tx, entry: Entry, repo: string, number: number): Promise<{ pr: { head: string; tier: string; base_ref: string }; found: NonNullable<ReturnType<typeof tierOf>> } | undefined> {
  let pr = (await tx.query("select head, open, tier, base_ref, draft, fork, author, association, own from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  if (pr?.open === true && typeof pr.head === "string") {
    await classifyHead(ctx, tx, entry, prFromRow(repo, number, pr), false);
    pr = (await tx.query("select head, open, tier, base_ref from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  }
  const found = pr && pr.open === true ? tierOf(entry, text(pr.tier)) : undefined;
  return found && typeof pr?.head === "string" ? { pr: { head: pr.head, tier: text(pr.tier), base_ref: text(pr.base_ref) }, found } : undefined;
}

/**
 * A comment on a watched PR, handled by the work pass with its effects at `at` (the pass's position); `e` is the comment's own event.
 * `aiden review` on a pull request from someone with write access (an owner, member or collaborator) or from the install's
 * own App bot (the fleet's GitHub tools): the head's mandatory reviews run again, once for this comment. It is what a fork PR
 * under `forks: manual` waits for and how a failed or unposted review is tried again; the new run replaces the old one in the gate.
 */
async function onComment(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered, at: string): Promise<(Effect | CallEffect)[]> {
  const b = isMap(e.body) ? e.body : {};
  const d = isMap(b.data) ? b.data : {};
  const repo = text(b.resource).toLowerCase();
  const first = text(b.text).split("\n")[0] ?? "";
  // A review-thread comment is always on a pull request; a conversation comment says so.
  const onPr = e.kind === "pull_request_review_comment.created" || d.pr === true;
  if (entry && entry.repo === repo && typeof d.number === "number" && typeof d.in_reply_to === "number" && e.kind === "pull_request_review_comment.created") {
    const answered = await onReply(ctx, tx, entry, { repo, number: d.number, root: d.in_reply_to, author: text(b.author), body: text(b.text) }, at);
    if (answered) return answered;
  }
  if (entry && entry.repo === repo && onPr && e.kind === "issue_comment.created" && typeof d.number === "number") {
    const answered = await onAnswer(ctx, tx, entry, { repo, number: d.number, author: text(b.author), body: text(b.text) }, at);
    if (answered) return answered;
  }
  if (!entry || entry.repo !== repo || !onPr || typeof d.number !== "number") return [];
  // The App bot's comments are trusted only for the review command, and only when the source matched it to the App's exact login.
  if (d.author_kind !== "owner" && d.app_bot !== true) return [];
  if (WHY.test(first)) {
    if (d.author_kind !== "owner") return [];
    return [{ position: at, kind: "create_task", agent: AGENT, markers: [`why:${e.position}`], title: `Code review question: ${repo}#${d.number}`.slice(0, 200), body: `A member asked about a review on ${repo}#${d.number} (${text(b.url)}). Read the question with github_pr_threads or github_issue_read, answer it in one short comment as your handbook says, and finish.` }];
  }
  if (!COMMAND.test(first)) return [];
  const got = await openPrTier(ctx, tx, entry, repo, d.number);
  if (!got && !(await tx.query("select 1 from prs where repo = $1 and number = $2", [repo, d.number])).rowCount) {
    // A PR the module has no row for yet (open before the repo's first snapshot reached it): read live by the drift pass, and
    // the command waits a minute for its row.
    await tx.query("insert into due (repo, number, drift) values ($1, $2, true) on conflict (repo, number) do update set drift = true, ready_at = least(due.ready_at, now())", [repo, d.number]);
    await tx.query("insert into inbox (position, kind, body, ready_at) values ($1, $2, $3, now() + interval '1 minute') on conflict do nothing", [e.position, e.kind, JSON.stringify(e.body)]);
    return [];
  }
  if (!got) return [];
  const pr = { repo, number: d.number, head: got.pr.head };
  await ask(tx, got.found.cfg, { ...pr, base_ref: got.pr.base_ref }, `command:${e.position}`);
  return statusCall(tx, entry, pr, at);
}

/**
 * A member's ask (`aiden review`, the board's Review fork PR) at the head: what the head owes and hasn't got (missing, failed)
 * runs now with no backoff, and a refused post is sent again now; when nothing is owed, every review the head owes runs again
 * (a fresh look). A head standing on earlier reviews gets its opening reviews again. The count queued or re-sent.
 */
async function ask(tx: Tx, cfg: TierCfg, at: { repo: string; number: number; head: string; base_ref: string }, kind: string): Promise<number> {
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

/** Whether a login has write access to the repo, as GitHub's collaborator record says (legacy's WRITERS read). */
async function writer(ctx: HostApi, repo: string, login: string): Promise<boolean> {
  if (login.endsWith("[bot]")) return false;
  // A read that fails throws: the comment stays in the inbox and is tried again, never taken as no access.
  const got = await readWithin(ctx, "reading a permission", () => readTool(ctx, "github", "repo_permission", { repo, login }));
  return isMap(got) && got.member === true;
}

/** One page of the PR's threads, kept per reply and page so a pass that ran out of room resumes the lookup instead of reading it again. */
async function threadPage(ctx: HostApi, repo: string, number: number, root: number, offset: number): Promise<unknown> {
  const hit = (await ctx.db.query("select answer from thread_cache where repo = $1 and number = $2 and root = $3 and page = $4 and at > now() - interval '15 minutes'", [repo, number, root, offset])).rows[0];
  if (hit) return hit.answer;
  const got = await readWithin(ctx, "reading a PR's threads", () => readTool(ctx, "github", "github_pr_threads", { repo, number, include_resolved: true, offset }));
  await ctx.db.query("insert into thread_cache (repo, number, root, page, answer) values ($1, $2, $3, $4, $5) on conflict (repo, number, root, page) do update set answer = $5, at = now()", [repo, number, root, offset, JSON.stringify(got)]);
  return got;
}

// A top-level answer's reason starts with the finding id it answers.
const NAMED = /^(`?)([A-Za-z0-9_-]{1,64})\1(?![\w-])[\s:,.;–—]*([\s\S]*)$/;
const RUN_MARK = /<!-- aidenhq-review-run: ([\w-]{1,80}) -->/;

/**
 * A reply in one of code review's own finding threads that answers it (`fixed: …`, `disputed: …`, `by design: …`, `won't fix: …`
 * with a reason), from the PR's author (not a fork's) or someone with write access: the finding closes at once and the head's status follows
 * (legacy `claims`). The thread counts only when its first comment names a review this module posted on this PR. Undefined when
 * the comment is no such answer, so the other comment handling goes on.
 */
async function onReply(ctx: HostApi, tx: Tx, entry: Entry, r: { repo: string; number: number; root: number; author: string; body: string }, position: string): Promise<CallEffect[] | undefined> {
  const said = answerOf(r.body);
  const pr = said && r.author ? await answerable(ctx, tx, r) : undefined;
  if (!said || !pr) return undefined;
  let thread: Record<string, unknown> | undefined;
  for (let offset = 0, page = 0; !thread && page < 20; page++) {
    const got = await threadPage(ctx, r.repo, r.number, r.root, offset);
    const list = isMap(got) && Array.isArray(got.threads) ? got.threads.filter(isMap) : [];
    thread = list.find((t) => t.comment === r.root);
    if (!isMap(got) || typeof got.more !== "string" || !list.length) break;
    offset += list.length;
  }
  // The lookup ended: a later answer starts its own.
  await ctx.db.query("delete from thread_cache where repo = $1 and number = $2 and root = $3", [r.repo, r.number, r.root]);
  const finding = typeof thread?.finding === "string" ? thread.finding : "";
  const run = RUN_MARK.exec(text(thread?.first))?.[1];
  if (!finding || !run) return undefined;
  if (!(await tx.query("select 1 from runs where id = $1 and repo = $2 and number = $3 and posted = 'posted'", [run, r.repo, r.number])).rowCount) return undefined;
  return close(tx, entry, { ...r, head: pr.head }, finding, said, position);
}

/** The open PR an answer from this author may close findings of: one with an open finding, the answerer being the PR's author (not a fork's) or someone with write access. */
async function answerable(ctx: HostApi, tx: Tx, r: { repo: string; number: number; author: string }): Promise<{ head: string } | undefined> {
  const pr = (await tx.query("select head, open, author, fork from prs where repo = $1 and number = $2", [r.repo, r.number])).rows[0];
  if (pr?.open !== true || typeof pr.head !== "string") return undefined;
  // Only a PR with an open finding costs a read of its threads or of the answerer's permission.
  if (!(await tx.query("select 1 from findings where repo = $1 and number = $2 and outcome is null limit 1", [r.repo, r.number])).rowCount) return undefined;
  const author = pr.fork !== true && text(pr.author).toLowerCase() === r.author.toLowerCase();
  return author || (await writer(ctx, r.repo, r.author)) ? { head: pr.head } : undefined;
}

/** An answer closes the finding and the head's status follows; an answer to a closed finding changes nothing. */
async function close(tx: Tx, entry: Entry, r: { repo: string; number: number; author: string; head: string }, id: string, said: { word: string; reason: string }, position: string): Promise<CallEffect[]> {
  return (await closeAll(tx, r, [{ id, said }])) ? statusCall(tx, entry, { repo: r.repo, number: r.number, head: r.head }, position) : [];
}

/** Closes each named finding; whether any closed (the head's status then follows once). */
async function closeAll(tx: Tx, r: { repo: string; number: number; author: string }, answers: { id: string; said: { word: string; reason: string } }[]): Promise<boolean> {
  let any = false;
  for (const { id, said } of answers) {
    any = (await answer(tx, { repo: r.repo, number: r.number, id }, { word: said.word, reason: said.reason.slice(0, 1400) }, `reply:${r.author}`).catch((e: unknown) => { if (e instanceof Refused) return false; throw e; })) || any;
  }
  return any;
}

// One answer starts at a line that opens with an answer word and its colon or dash; a comment may hold several.
const ANSWER_START = /^ {0,3}(?=(?:fixed|disputed|by design|won['’]?t fix)\s*(?::|[-–—]\s))/gim;

/**
 * A top-level PR comment that answers findings by naming them: `fixed: <finding id> what changed` (or disputed, by design, won't
 * fix), one per line or paragraph, from the PR's author or someone with write access. It is the one way to answer a finding the
 * review posted in its body, which has no thread of its own (the review body shows each one's id and this form). Each id must be an
 * open finding of this PR whose review was posted, so a comment that merely starts with `fixed` closes nothing. An answer whose
 * first word is no finding id (a commit sha, say) names its finding by its exact full title then a colon or dash and what changed, when exactly one open finding has that title. Fenced
 * examples are no answers. Undefined when no answer in it closes anything.
 */
async function onAnswer(ctx: HostApi, tx: Tx, entry: Entry, r: { repo: string; number: number; author: string; body: string }, position: string): Promise<CallEffect[] | undefined> {
  const all = (await tx.query("select f.id, f.title, f.outcome is null as open from findings f where f.repo = $1 and f.number = $2 and exists (select 1 from run_findings rf join runs x on x.id = rf.run where x.repo = f.repo and x.number = f.number and rf.id = f.id and x.posted = 'posted')", [r.repo, r.number])).rows.map((f) => ({ id: text(f.id), title: text(f.title).toLowerCase().trim(), open: f.open === true }));
  const answers: { id: string; said: { word: string; reason: string } }[] = [];
  // An example in a code fence is no answer.
  for (const part of r.body.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, "").split(ANSWER_START).map((x) => x.replace(/^\s*\n/, "")).filter((x) => /^ {0,3}\S/.test(x))) {
    // Like the `aiden review` command, an answer starts outside an indented code block.
    const said = answerOf(part);
    if (!said) continue;
    const named = NAMED.exec(said.reason);
    const byId = named?.[2] ? all.find((f) => f.open && f.id === named[2]) : undefined;
    if (byId) { answers.push({ id: byId.id, said: { word: said.word, reason: named?.[3] ?? "" } }); continue; }
    // The answer opens with a finding's whole title, then a colon or dash and its reason. The longest such title is the one named
    // (a closed or shared title is no reason to fall to a shorter one): it closes that finding only if exactly one open finding has it.
    for (const rest of [said.reason, named?.[3] ?? ""]) {
      const lower = rest.toLowerCase().trim();
      const hits = all.filter((f) => f.title.length > 0 && lower.startsWith(f.title) && /^\s*(?::|[–—]|-\s)/.test(lower.slice(f.title.length)));
      if (!hits.length) continue;
      const top = Math.max(...hits.map((f) => f.title.length));
      const open = hits.filter((f) => f.title.length === top && f.open);
      if (open.length === 1) answers.push({ id: open[0]!.id, said: { word: said.word, reason: rest.trim().slice(top).replace(/^[\s:,.;\-–—]+/, "") } });
      break;
    }
  }
  const pr = answers.length && r.author ? await answerable(ctx, tx, r) : undefined;
  if (!pr || !(await closeAll(tx, r, answers))) return undefined;
  return statusCall(tx, entry, { repo: r.repo, number: r.number, head: pr.head }, position);
}

const asEffect = (x: unknown): (Effect | CallEffect)[] =>
  isCall(x) ? [x] : asWork(x);
const asWork = (x: unknown): Effect[] =>
  isMap(x) && x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? [{ position: x.position, kind: "create_task", agent: x.agent, title: x.title, body: x.body, markers: x.markers.filter((m): m is string => typeof m === "string") }]
    : [];

/**
 * The PR's rows, marked due for the work pass (which sets the head's status once it has done the PR's work). A retarget or a
 * re-judged author clears the head's tier: what its pending status should say is returned, so an earlier success never stands
 * while the pass reads the stricter tier. An event delivery records it (`owe`) for the pass; it files no call.
 */
async function onEvent(tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean, live?: { authorAt: string; stateAt: string }): Promise<{ at: Ref & { head: string }; pending: string } | undefined> {
  const { retargeted, authorChanged } = await queue(tx, entry, e, overtaken, live?.authorAt ?? e.position, live?.stateAt ?? null);
  const p = prOf(e.body, e.kind);
  if (!p || !(retargeted || authorChanged)) return undefined;
  return { at: p, pending: retargeted ? PENDING_BASE : PENDING_AUTHOR };
}

const PENDING_BASE = "code review is reading the risk tier for the new base";
const PENDING_AUTHOR = "code review is reading the risk tier for the new author";

/** What a head's status owes the work pass: a pending state (a retarget or author change), and/or the head's verdict written again. One row per PR head. */
export async function owe(tx: Tx, at: Ref & { head: string }, what: { pending?: string; verdict?: true }): Promise<void> {
  await tx.query(
    `insert into owed_status (repo, number, head, pending, verdict) values ($1, $2, $3, $4, $5)
     on conflict (repo, number, head) do update set pending = coalesce(excluded.pending, owed_status.pending), verdict = owed_status.verdict or excluded.verdict`,
    [at.repo, at.number, at.head, what.pending ?? null, what.verdict === true],
  );
}

/**
 * Call effects a delivery of an earlier version stored at an event's position (and so would replay from the event path) are
 * handed to the work pass (`owed_calls`), once: the stored row keeps only what is not a call. Database work only.
 */
async function handOver(ctx: HostApi, positions: string[]): Promise<void> {
  if (!positions.length) return;
  await ctx.db.tx(async (tx) => {
    const rows = (await tx.query("select position, effects from deliveries where position = any($1::text[]) and effects @> '[{\"kind\":\"call\"}]'::jsonb for update", [positions])).rows;
    for (const r of rows) {
      const all = Array.isArray(r.effects) ? r.effects : [];
      const calls = all.filter(isCall);
      for (const c of calls) await tx.query("insert into owed_calls (effect) values ($1::jsonb)", [JSON.stringify(c)]);
      await tx.query("update deliveries set effects = $2::jsonb where position = $1", [text(r.position), JSON.stringify(all.filter((x) => !isCall(x)))]);
    }
  });
}

/** Whether a later event of the batch moves the same PR to another head: the diff read for this one is then the later head's, and this head is never reviewed. */
function overtaken(events: Delivered[], e: Delivered): boolean {
  const now = prOf(e.body, e.kind);
  return events.slice(events.indexOf(e) + 1).some((later) => {
    const p = prOf(later.body, later.kind);
    return p !== undefined && now !== undefined && p.repo === now.repo && p.number === now.number && p.head !== now.head;
  });
}

const STATUS_DRIFT = "its status is not the one set";
const Snapshot = z.object({
  position: z.string(),
  body: z.object({
    resource: z.string(),
    data: z.object({
      fingerprint: z.string(),
      prs: z.array(z.object({ number: z.number().int(), head: z.string(), base_ref: z.string(), draft: z.boolean(), fork: z.boolean(), author: z.string(), author_kind: z.string(), statuses: z.record(z.string(), z.string()) }).loose()),
    }).loose(),
  }).loose(),
}).loose();

/**
 * `github.pr_state`, the feed's snapshot of every open PR of a repo (DB only, no GitHub read). It only marks PRs due: a PR
 * whose row it shows drifted is marked `drift`, and the work pass reads it live before reconciling (`readDrift`), so a stale
 * snapshot never writes a row. Drift: a PR with no row, a row closed here or still open but gone from the snapshot, another
 * head, draft, base or author, or this module's status at the head not the state it last set. A snapshot at or before the
 * last one taken (a replay) is skipped; one that drifts nothing and repeats the last fingerprint writes nothing.
 */
async function onState(tx: Tx, cfg: Awaited<ReturnType<typeof loadConfig>>, raw: unknown): Promise<void> {
  const p = Snapshot.safeParse(raw);
  if (!p.success) throw new Error(`code-review: a github.pr_state it can't read: ${p.error.issues[0]?.message ?? "invalid"}`);
  const repo = p.data.body.resource.toLowerCase();
  const s = p.data.body.data;
  if (!entryOf(cfg, repo)) return;
  const prior = (await tx.query("select position, fingerprint from snapshots where repo = $1 for update", [repo])).rows[0];
  if (prior && BigInt(String(prior.position)) >= BigInt(p.data.position)) return;
  const prs = s.prs.map((pr) => ({ number: pr.number, head: pr.head, base_ref: pr.base_ref, draft: pr.draft, fork: pr.fork, author: pr.author, kind: pr.author_kind, ...authorFacts(pr.author_kind, pr.fork), status: pr.statuses[CONTEXT] ?? null }));
  // A snapshot that changed is the feed's newest word on each listed author it agrees with: recorded on those rows, so an older
  // event's other word never undoes it. Before any due mark, in the event path's lock order (the PR's row, then its due row);
  // a heartbeat repeating the last fingerprint writes nothing.
  if (prior?.fingerprint !== s.fingerprint) {
    await tx.query(
      `update prs p set author_pos = $3::bigint from jsonb_to_recordset($2::jsonb) as s(number integer, association text, own boolean)
       where p.repo = $1 and p.number = s.number and p.association = s.association and p.own = s.own and (p.author_pos is null or p.author_pos < $3::bigint)`,
      [repo, JSON.stringify(prs), p.data.position],
    );
  }
  const { rows } = await tx.query(
    `with s as (select * from jsonb_to_recordset($2::jsonb) as x(number integer, head text, base_ref text, draft boolean, fork boolean, author text, kind text, association text, own boolean, status text)),
     d as (
       select s.number, s.kind, case
         when p.number is null then 'not seen'
         when not p.open then 'closed here, open on GitHub'
         when p.head <> s.head then 'another head'
         when p.draft <> s.draft then 'draft changed'
         when p.base_ref <> s.base_ref then 'another base'
         when p.fork <> s.fork or p.author <> s.author then 'author changed'
         -- The feed's judgement of the author, when it is newer than the one the row holds.
         when (p.association <> s.association or p.own <> s.own) and (p.author_pos is null or p.author_pos < $3::bigint) then 'author re-judged'
         -- Only a head no other open PR shares: GitHub keeps one status per commit, and two PRs' verdicts would undo each other.
         when ss.head = s.head and ss.state is distinct from s.status
           and not exists (select 1 from prs o where o.repo = p.repo and o.open and o.number <> p.number and o.head = p.head) then '${STATUS_DRIFT}'
       end as why
       from s left join prs p on p.repo = $1 and p.number = s.number left join status_set ss on ss.repo = $1 and ss.number = s.number
       union all
       select p.number, null, 'no longer open' from prs p where p.repo = $1 and p.open and p.number > 0 and not exists (select 1 from s where s.number = p.number)),
     -- The snapshot's judgement of each marked PR's author goes with the mark: the live read gives none (driftEvent).
     marked as (
       -- A status not the one set needs no live read: the ordinary pass sets it again.
       insert into due (repo, number, drift, drift_pos, author_kind, author_pos) select $1, number, why <> '${STATUS_DRIFT}', $3::bigint, kind, case when kind is null then null else $3::bigint end from d where why is not null
       on conflict (repo, number) do update set drift = due.drift or excluded.drift, drift_pos = greatest(due.drift_pos, excluded.drift_pos), ready_at = least(due.ready_at, now()),
         author_kind = case when due.author_pos > excluded.author_pos or excluded.author_pos is null then due.author_kind else excluded.author_kind end,
         author_pos = greatest(due.author_pos, excluded.author_pos)
       returning number)
     select d.number, d.why from d join marked m on m.number = d.number order by d.number`,
    [repo, JSON.stringify(prs), p.data.position],
  );
  // Each mark is said, so a feed whose edges keep missing what its snapshot shows is visible.
  for (const r of rows) console.log(`code-review: github.pr_state made ${repo}#${Number(r.number)} due: ${text(r.why)}`);
  if (rows.length || prior?.fingerprint !== s.fingerprint) {
    await tx.query("insert into snapshots (repo, position, fingerprint) values ($1, $2, $3) on conflict (repo) do update set position = excluded.position, fingerprint = excluded.fingerprint", [repo, p.data.position, s.fingerprint]);
  }
}

const Live = z.object({ state: z.string(), head: z.string(), base: z.string().nullable(), base_ref: z.string(), draft: z.boolean(), fork: z.boolean(), author: z.string(), merged: z.boolean() }).loose();
/** The author kind a row's facts name (authorFacts' inverse; an agent's fork reads as outside, the same facts). */
const rowKind = (r: Record<string, unknown>) => (r.own === true ? "agent" : r.association === "MEMBER" ? "owner" : "outside");

/**
 * A drifted PR read live (github `pr_facts`; a failed read fails the item, which waits a minute) and compared with its row:
 * the edge event it missed, carrying the live facts, or undefined when the row already agrees. The author's kind is the
 * feed's judgement: the snapshot's when it is newer than the row's (`authorAt`, its log position), else the row's.
 */
async function driftEvent(ctx: HostApi, key: [string, number], row: Record<string, unknown> | undefined, d: Record<string, unknown>, position: string): Promise<{ event: Delivered; authorAt: string } | undefined> {
  const live = await liveFacts(ctx, key[0], key[1]);
  const open = live.state === "OPEN";
  const snapshot = typeof d.author_kind === "string" && d.author_pos !== null && d.author_pos !== undefined && (!row || row.author_pos === null || BigInt(String(row.author_pos)) < BigInt(String(d.author_pos)));
  const kind = snapshot ? text(d.author_kind) : row ? rowKind(row) : "outside";
  const facts = authorFacts(kind, live.fork);
  const authorMoved = row !== undefined && (row.association !== facts.association || row.own !== facts.own);
  const factsMoved = row !== undefined && (row.fork !== live.fork || row.author !== live.author);
  // A PR never seen and already closed gets its row as closed, so what waits on it (a command) settles.
  const event = !row ? (open ? "pull_request.opened" : "pull_request.closed")
    : !open ? (row.open === true || row.merged !== live.merged ? "pull_request.closed" : undefined)
    : row.open !== true ? "pull_request.reopened"
    : row.head !== live.head ? "pull_request.synchronize"
    : row.draft === true && !live.draft ? "pull_request.ready_for_review"
    : row.draft !== true && live.draft ? "pull_request.converted_to_draft"
    : row.base_ref !== live.base_ref || authorMoved || factsMoved ? "pull_request.edited"
    : undefined;
  if (!event) return undefined;
  const data = { number: key[1], head: live.head, base: live.base, base_ref: live.base_ref, draft: live.draft, fork: live.fork, author_kind: kind, merged: live.merged, ...(event === "pull_request.edited" && authorMoved && row?.base_ref === live.base_ref ? { changed: "author" } : {}) };
  return { event: { position, kind: event, body: { resource: key[0], author: live.author, data } }, authorAt: snapshot ? String(d.author_pos) : String(row?.author_pos ?? 0) };
}

/** The state-only subscription: each snapshot in one transaction, then the work pass asked for when a PR is due. */
export async function onPrState(input: unknown, ctx: HostApi): Promise<Emit[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const cfg = await loadConfig(ctx);
  await ctx.db.tx(async (tx) => {
    for (const e of events) await onState(tx, cfg, e);
  });
  return wake(ctx, events.at(-1)?.position);
}

export async function onPullRequest(input: unknown, ctx: HostApi): Promise<(Effect | Emit)[]> {
  const delivered = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const events = delivered.filter((e) => KINDS.has(e.kind));
  const cfg = await loadConfig(ctx);
  // Database work only: each event records what changed and what is due, and the work pass (`work`) does the reads and host calls.
  await handOver(ctx, events.map((e) => e.position));
  const stored = (effects: unknown) => (Array.isArray(effects) ? effects.flatMap(asWork) : []);
  const out = await deliverBatch(ctx, events, stored, async (e, tx): Promise<Effect[]> => {
    const repo = COMMENTS.has(e.kind) ? (isMap(e.body) ? text(e.body.resource).toLowerCase() : "") : prOf(e.body, e.kind)?.repo;
    const entry = entryOf(cfg, repo ?? "");
    if (!COMMENTS.has(e.kind)) {
      const clears = await onEvent(tx, entry, e, overtaken(events, e));
      if (clears) await owe(tx, clears.at, { pending: clears.pending });
      return [];
    }
    // A comment on a watched repo is handled by the work pass, in log order: an answer or `aiden review` may read GitHub.
    if (entry && entry.repo === repo) await tx.query("insert into inbox (position, kind, body) values ($1, $2, $3) on conflict do nothing", [e.position, e.kind, JSON.stringify(e.body)]);
    return [];
  });
  return [...out, ...(await wake(ctx, delivered.at(-1)?.position))];
}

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
  const cfg = await loadConfig(ctx);
  // Pages and spec pieces a pass read before it stopped are resumed from for a while; older ones are dropped.
  await ctx.db.query("delete from diff_cache where at < now() - interval '1 hour'");
  await ctx.db.query("delete from thread_cache where at < now() - interval '1 hour'");
  await ctx.db.query("delete from spec_cache where at < now() - interval '1 hour'");
  // No room means the next item waits, owed, for the continuation pass.
  const room = () => hasRoom(ctx);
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
    const head = (await tx.query("select head from prs where repo = $1 and number = $2 and open for update", [repo, number])).rows[0]?.head;
    await tx.query("select 1 from due where repo = $1 and number = $2 for update", [repo, number]);
    // Only the head that kept failing is given up: a push since has its own mark, which stays.
    const spent = await tx.query("delete from due where repo = $1 and number = $2 and failures >= $3 and failed_head is not distinct from $4", [repo, number, DUE_ATTEMPTS, typeof head === "string" ? head : null]);
    if (!spent.rowCount) return [];
    console.error(`code-review: ${repo}#${number} could not be reviewed after ${DUE_ATTEMPTS} attempts: ${why}`);
    const entry = entryOf(cfg, repo);
    if (typeof head !== "string" || !(entry && gatesAny(entry))) return [];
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
  // Calls an earlier version's event deliveries stored (`handOver`), sent once, at this pass's position.
  while (roomy()) {
    const sent = await ctx.db.tx(async (tx) => {
      const rows = (await tx.query("delete from owed_calls where id in (select id from owed_calls order by id limit 50 for update skip locked) returning id, effect")).rows.sort((a, b) => Number(a.id) - Number(b.id));
      const calls = rows.flatMap((r) => (isCall(r.effect) ? [r.effect] : []));
      // A cause comment's claim (`runs.cause_position`) moves with it, so the kernel's word on a refusal releases it.
      for (const c of calls) if (c.ref?.startsWith("cause:")) await tx.query("update runs set cause_position = $3 where id = $1 and cause_position = $2", [c.ref.slice("cause:".length), c.position, position]);
      return kept(tx, calls.map((c) => ({ ...c, position })));
    });
    if (!sent.length) break;
    out.push(...sent);
  }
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
      await tx.query("delete from due where repo = $1 and number = $2", key);
      // The heads whose verdict events owe written again (`owe`); a pending state is sent by the pass's own step before this.
      const owed = (await tx.query("update owed_status set verdict = false where repo = $1 and number = $2 and verdict returning head, seq", key)).rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      await tx.query("delete from owed_status where repo = $1 and number = $2 and pending is null and not verdict", key);
      const entry = entryOf(cfg, key[0]);
      if (!entry) return [];
      const at = (head: string) => ({ repo: key[0], number: key[1], head });
      const verdicts = async (except?: string) => (await Promise.all(owed.filter((o) => text(o.head) !== except).map((o) => statusCall(tx, entry, at(text(o.head)), position)))).flat();
      const finish = async (rest: (Effect | CallEffect)[], except?: string) => {
        // The pages this item read helped it finish: a later classification of the same head reads the files afresh.
        await tx.query("delete from diff_cache where repo = $1 and number = $2", key);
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
        const said = await readWithin(ctx, "reading the PR's words", () => readTool(ctx, "github", "github_issue_read", { repo: key[0], number: key[1] })).catch((e: unknown) => {
          if (e instanceof NoRoom) throw e;
          return undefined;
        });
        if (isMap(said) && typeof said.title === "string") {
          await tx.query("update prs set intent = $3 where repo = $1 and number = $2", [...key, `${said.title}\n\n${text(said.body)}`.slice(0, 2000)]);
          // The words are kept even when the head's files no longer fit: the continuation classifies from them.
          if (!hasRoom(ctx)) {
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
      await tx.query("delete from inbox where position = $1", key);
      const repo = isMap(c.body) ? text(c.body.resource).toLowerCase() : "";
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
  const started = await startQueued(ctx, roomy);
  if (started.length) out.push(...(await ctx.db.tx(async (tx) => kept(tx, await statusFor(ctx, started, position, tx)))));
  // A one-off ask the pass settled is told by the caller's `toldAsks` over the batch's positions, this one included.
  // Work left (out of room, or a start that failed marked its PR due): the next pass is asked for now rather than at the next tick.
  out.push(...(await wake(ctx, position)));
  return out;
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
      if (err instanceof NoRoom) break;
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
    } else if (b.tool === "pr_setup") {
      if (ref.startsWith("setup:")) await setupOutcome(ctx, ref.slice("setup:".length), b);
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
        // retryAfterMs's steps: 5 minutes, doubling to an hour.
        await ctx.db.query("update thread_due set tries = tries + 1, ready_at = now() + make_interval(secs => least(3600, 300 * power(2, tries))) where repo = $1 and number = $2 and finding = $3", [m[1], Number(m[2]), m[3]]);
      // The finding is looked at again soon: a thread a later review posted meanwhile is resolved then, not an hour on.
      else if (m?.[1] && m[4]) await ctx.db.query("update thread_due set settled = settled || to_jsonb($4::bigint), ready_at = least(ready_at, now() + interval '5 minutes') where repo = $1 and number = $2 and finding = $3", [m[1], Number(m[2]), m[3], m[4]]);
    }
  }
  // The work pass runs once a batch, at the first tick or due event, so a retried batch keeps its position; an outcome above
  // marked its PR due, so the pass sees it.
  // Once a tick, before the work pass so a busy queue never starves it: the reviews waiting past their bound are raised as
  // incidents, and those that moved on resolved. A failure is said and tried again at the next tick; it never fails the pass.
  if (events.some((e) => isMap(e) && e.kind === TICK)) await stuckReviews(ctx).catch((err: unknown) => console.error(`code-review: its stuck reviews could not be reconciled: ${err instanceof Error ? err.message : String(err)}`));
  const asks = events.filter((e) => isMap(e) && (e.kind === TICK || e.kind === DUE) && text(e.position));
  const first = asks[0];
  if (isMap(first)) out.push(...(await work(ctx, text(first.position))));
  else out.push(...(await wake(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean).at(-1))));
  // A one-off ask whose last run the pass settled tells its asker.
  out.push(...(await toldAsks(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean))));
  return out;
}

/** A head's verdict may have changed (an answer, a dismissal, a tool's ask): the head owes its status and its PR is marked due, and the work pass writes the status and reconciles. A tool's `code-review.due` (no head) only wakes the work pass. */
export async function onHeadChanged(input: unknown, ctx: HostApi): Promise<(Effect | Emit)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  await handOver(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean));
  await ctx.db.tx(async (tx) => {
    for (const e of events) {
      const position = isMap(e) ? text(e.position) : "";
      const d = isMap(e) && isMap(e.body) && isMap(e.body.data) ? e.body.data : undefined;
      if (!position || !d || typeof d.number !== "number") continue;
      const at = { repo: text(d.repo).toLowerCase(), number: d.number, head: text(d.head) };
      if ((await tx.query("select 1 from deliveries where position = $1", [position])).rowCount) continue;
      await markDue(tx, at);
      await owe(tx, at, { verdict: true });
      await tx.query("insert into deliveries (position, effects) values ($1, '[]'::jsonb)", [position]);
    }
  });
  const last = events.at(-1);
  return wake(ctx, isMap(last) ? text(last.position) || undefined : undefined);
}
