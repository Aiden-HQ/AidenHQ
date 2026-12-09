// The module's subscriber on the GitHub PR events of the watched repos: it keeps each PR's row, classifies the head's risk
// tier (no model call), and queues the review runs the tier names for this moment, each started as the module's own
// `code-review` check (runs.ts). One review per head, moment and combo: the run id makes a replay start nothing twice.
import { createHash } from "node:crypto";
import { deliverEach, isMap, readTool, text, type HostApi } from "@aidenhq/core-sdk";
import { authorKind, classify, factsOf, tooMany, TOO_MANY_FILES, type FileChange } from "../recipe/tiers.ts";
import { entryOf, rowAuthorKind, tierOf, tierStamp, type Combo, type TierCfg, type Entry, type Moment } from "./config.ts";
import { capped, openOnlyPr, verdict } from "./rubric.ts";
import { loadConfig } from "./settings.ts";
import { LINE, postOf, unplacedOf } from "./post.ts";
import { announce, headOf, isCall, statusCall, type CallEffect } from "./status.ts";
import { eventRoom, startQueued, statusFor, storeTail, tickRoom } from "./runs.ts";
import { toldAsks, type Comment } from "./asks.ts";
import { answer, answerOf } from "./findings.ts";
import { setupOutcome } from "./setup.ts";
import { factsFor, pushRounds, reservedRounds, runHead, runId, settlePost, type Tx } from "./state.ts";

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


/** The PR's changed files, every page the GitHub module's reader gives (at most TOO_MANY_FILES); null when the PR has more. */
async function filesOf(ctx: HostApi, p: Pr): Promise<FileChange[] | null> {
  const out: FileChange[] = [];
  for (let offset = 0; offset <= TOO_MANY_FILES; ) {
    const page = await readTool(ctx, "github", "github_pr_files", { repo: p.repo, number: p.number, offset });
    const files = isMap(page) && Array.isArray(page.files) ? page.files : [];
    // A rename names its old path too, so a rule on either path sees the change.
    for (const f of files) if (isMap(f) && typeof f.filename === "string") out.push({ path: f.filename, ...(typeof f.previous_filename === "string" ? { previous: f.previous_filename } : {}), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 });
    if (!isMap(page) || typeof page.more !== "string" || !files.length) break;
    offset += files.length;
  }
  return out.length > TOO_MANY_FILES ? null : out;
}

/**
 * The head's tier, read again unless it was read at this head under these rules and, `retargeted` false, against this base.
 * The update names the head it classified: a push that landed while the files were read is never overwritten with the older head's
 * tier (the push event classifies its own). Whether this head is now classified (false: a newer head took it meanwhile).
 */
async function classifyHead(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, retargeted: boolean): Promise<boolean> {
  const author = authorKind(p.author, p.association, p.own, p.fork);
  const stamp = tierStamp(entry, author);
  const row = (await tx.query("select tier_head, tier_config from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  if (!retargeted && row?.tier_head === p.head && row.tier_config === stamp) return true;
  const files = await filesOf(ctx, p);
  const c = files ? classify(factsOf(files, { author, base: p.base_ref, repo_class: entry.repo_class }), entry.rules) : tooMany(TOO_MANY_FILES + 1);
  const updated = await tx.query("update prs set tier = $3, tier_rule = $4, tier_why = $5, tier_head = $6, tier_config = $7 where repo = $1 and number = $2 and head = $6", [p.repo, p.number, c.tier, c.rule, c.why.slice(0, 500), p.head, stamp]);
  if (!updated.rowCount) return false;
  await retireObsolete(ctx, tx, entry, p, c.tier);
  // A draft or a manual fork is not reviewed by itself: what its tier retired is not started here either.
  if (autoReviews(entry, p)) await restoreNamed(tx, entry, p, c.tier);
  return true;
}

/**
 * The head's mandatory runs the new tier no longer names stop gating: a queued or running one is skipped (its check box stopped, so
 * the old tier's reviewer stops spending) and a failed one keeps its cause but is marked non-mandatory. A posted review keeps its
 * findings, which gate whatever the tier.
 */
async function retireObsolete(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, tier: string): Promise<void> {
  const found = tierOf(entry, tier);
  if (!found) return;
  const { rows } = await tx.query("select id, moment, engine, model, effort from runs where repo = $1 and number = $2 and head = $3 and mandatory and kind <> 'oneoff' and status in ('queued', 'running', 'failed')", [p.repo, p.number, p.head]);
  for (const r of rows) {
    const named = (r.moment === "push" ? found.cfg.on_push : found.cfg.on_open).some((c) => c.mandatory && c.engine === r.engine && c.model === r.model && c.effort === r.effort);
    if (named) continue;
    await tx.query("update runs set mandatory = false where id = $1 and mandatory", [text(r.id)]);
    await skipRun(ctx, tx, text(r.id), "superseded: the tier changed");
  }
}

/**
 * The head's retired runs the new tier names again: a failed one gates again, and one the old tier stopped runs again instead of
 * staying stranded. A tier change and change back (a re-judged author, a retarget, a settings change) must never leave a failed
 * push review hidden behind the spent round. The exact attempt is restored, so a later `aiden review` failure is not passed by an
 * older automatic review of the same combo.
 */
async function restoreNamed(tx: Tx, entry: Entry | undefined, at: { repo: string; number: number; head: string }, tier: string): Promise<boolean> {
  const found = entry ? tierOf(entry, tier) : undefined;
  if (!found) return false;
  const { rows } = await tx.query("select id, moment, engine, model, effort, status from runs where repo = $1 and number = $2 and head = $3 and not mandatory and kind <> 'oneoff' and status in ('failed', 'skipped')", [at.repo, at.number, at.head]);
  let restored = false;
  for (const r of rows) {
    const moment: Moment = r.moment === "push" ? "push" : "open";
    const named = (moment === "push" ? found.cfg.on_push : found.cfg.on_open).some((c) => c.mandatory && c.engine === r.engine && c.model === r.model && c.effort === r.effort);
    if (!named) continue;
    const changed = r.status === "skipped"
      ? await tx.query("update runs set status = 'queued', mandatory = true, why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, cause_position = null, started_at = null, ended_at = null, created_at = now() where id = $1 and status = 'skipped'", [text(r.id)])
      : await tx.query("update runs set mandatory = true where id = $1 and status <> 'skipped' and not mandatory", [text(r.id)]);
    restored = restored || Boolean(changed.rowCount);
  }
  return restored;
}

/**
 * A fingerprint of the PR's own change at its current head: each file's name, status and patch (hunk headers included), so two
 * heads with the same one made the same change over their own merge bases (a bare rebase or base merge). Null when GitHub cannot
 * show all of it (a patch left out or clipped, more than a few pages), which is never taken as the same.
 */
async function patchPrint(ctx: HostApi, p: Pr): Promise<string | null> {
  const parts: unknown[] = [];
  for (let offset = 0, page = 0; page < 10; page++) {
    const got = await readTool(ctx, "github", "github_pr_files", { repo: p.repo, number: p.number, patches: true, offset });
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

/**
 * The combos this head is owed at this moment: the opening review the PR has never had (a superseded one never counts), else each
 * push round the tier allows. One head gets one review: a push whose PR still owes a mandatory opening review gets that review
 * alone, as it covers the whole change (legacy `decide`).
 */
async function owed(tx: Tx, cfg: TierCfg, p: Pr, moment: Moment): Promise<{ combo: Combo; moment: Moment }[]> {
  // An opening review whose post GitHub refused at an earlier head was never seen: it is owed again at this one (legacy).
  const had = (await tx.query(
    `select engine, model, effort, mandatory from (select distinct on (engine, model, effort, mandatory) engine, model, effort, mandatory, head, posted from runs
       where repo = $1 and number = $2 and moment = 'open' and kind <> 'oneoff' and status <> 'skipped' order by engine, model, effort, mandatory, created_at desc) n
     where posted is distinct from 'refused' or head = $3`,
    [p.repo, p.number, p.head],
  )).rows;
  const never = cfg.on_open.filter((c) => !had.some((h) => h.engine === c.engine && h.model === c.model && h.effort === c.effort && (h.mandatory === true || !c.mandatory)));
  const opening = never.map((combo) => ({ combo, moment: "open" as const }));
  // A PR's first review is its opening one whichever event brings it (its opening head may have been overtaken in the batch).
  if (moment === "open" || never.some((c) => c.mandatory) || (!had.length && opening.length)) return opening;
  // A push gets its round only while the tier has one left.
  // A round is reserved when its review is queued, so two pushes before the first settles never exceed push_rounds.
  const rounds = await reservedRounds(tx, p);
  // A head already reviewed (any moment) is never reviewed again as a push.
  const seen = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and status <> 'skipped' limit 1", [p.repo, p.number, p.head])).rowCount > 0;
  return !seen && !capped(cfg, rounds) ? cfg.on_push.map((combo) => ({ combo, moment: "push" as const })) : [];
}

/**
 * The PR moved to a new head: its reviews of older heads still queued or running are superseded (legacy). Each is skipped, so it
 * never posts over the new head and holds no push round. Only an automatic mandatory opening review that the new head's tier still
 * opens with, while the PR has push rounds left, runs on: it stands as the PR's opening review, and the new head gets the push review.
 * A superseded run's check box is stopped too, so a review nobody will read stops spending (a stop of a box that already ended changes nothing).
 */
async function supersede(ctx: HostApi, tx: Tx, p: Pr, cfg: TierCfg | undefined): Promise<void> {
  const { rows } = await tx.query("select id, kind, moment, mandatory, engine, model, effort, status from runs where repo = $1 and number = $2 and head <> $3 and status in ('queued', 'running')", [p.repo, p.number, p.head]);
  if (!rows.length) return;
  const rounds = await pushRounds(tx, p);
  for (const r of rows) {
    const stands = r.status === "running" && r.kind === "auto" && r.moment === "open" && r.mandatory === true && cfg !== undefined && !openOnlyPr(cfg, rounds) && cfg.on_open.some((c) => c.mandatory && c.engine === r.engine && c.model === r.model && c.effort === r.effort);
    if (stands) continue;
    const why = r.status === "queued" ? "superseded: a newer push" : "superseded: a newer head is being reviewed";
    // The guarded update names the box to stop: a check linked meanwhile is stopped by whichever of this and the starter sees the skip.
    await skipRun(ctx, tx, text(r.id), why);
  }
}

/** Skips a run still queued or running and stops its check box; one already settled stays as it is. */
async function skipRun(ctx: HostApi, tx: Tx, id: string, why: string): Promise<void> {
  const skipped = await tx.query("update runs set status = 'skipped', why = $2, ended_at = now() where id = $1 and status in ('queued', 'running') returning check_id", [id, why]);
  const box = skipped.rows[0]?.check_id;
  if (typeof box === "string") await ctx.host("checks.stop", { id: box });
}

/** The PR closed or merged: its automatic reviews still queued or running are skipped (never posted, their boxes stopped). A one-off review of a PR keeps running: it is asked for by name, and may review a merged PR. A PR reopened is reviewed afresh. */
async function closeRuns(ctx: HostApi, tx: Tx, p: Pr): Promise<void> {
  const { rows } = await tx.query("select id from runs where repo = $1 and number = $2 and kind <> 'oneoff' and status in ('queued', 'running')", [p.repo, p.number]);
  for (const r of rows) await skipRun(ctx, tx, text(r.id), `the PR was ${p.merged ? "merged" : "closed"}`);
}

/** The PR's title and description as the opening event carries them (the feed's text; other events carry the title alone). */
const intentOf = (e: Delivered): string | null => (e.kind === "pull_request.opened" && isMap(e.body) && typeof e.body.text === "string" ? e.body.text.slice(0, 4000) : null);

async function queue(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean): Promise<Effect[]> {
  const p = prOf(e.body, e.kind);
  if (p && !entry && e.kind === "pull_request.closed") await closeRuns(ctx, tx, p);
  if (!p || !entry) return [];
  const before = (await tx.query("select head, base_ref from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  const was = before?.head;
  // A retarget at the same head: the tier's `base` rules may read differently (legacy reads the head again on a base change).
  const retargeted = before !== undefined && was === p.head && typeof before.base_ref === "string" && before.base_ref !== "" && before.base_ref !== p.base_ref;
  await tx.query(
    `insert into prs (repo, number, head, base_ref, draft, fork, author, association, own, open, merged, base_sha, intent) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     on conflict (repo, number) do update set head = excluded.head, base_ref = excluded.base_ref, draft = excluded.draft, fork = excluded.fork, author = excluded.author,
       association = excluded.association, own = excluded.own, open = excluded.open, merged = excluded.merged, base_sha = coalesce(excluded.base_sha, prs.base_sha),
       intent = coalesce(excluded.intent, prs.intent), updated_at = now()`,
    [p.repo, p.number, p.head, p.base_ref, p.draft, p.fork, p.author, p.association, p.own, p.open, p.merged, p.base, intentOf(e)],
  );
  if (e.kind === "pull_request.closed" || !p.open) {
    await closeRuns(ctx, tx, p);
    return [];
  }
  // A head the batch's later event has already replaced is neither classified nor reviewed (and takes no push round): the later event is the PR's head.
  if (overtaken) return [];
  // A PR reopened at the head its close cut short gets those reviews again.
  if (e.kind === "pull_request.reopened") await tx.query("update runs set status = 'queued', why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, cause_position = null, started_at = null, ended_at = null, created_at = now() where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and status = 'skipped' and why in ('the PR was closed', 'the PR was merged')", [p.repo, p.number, p.head]);
  await classifyHead(ctx, tx, entry, p, retargeted);
  const tier = (await tx.query("select tier from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0]?.tier;
  const found = tierOf(entry, typeof tier === "string" ? tier : "");
  // Only a new head supersedes: an edit or a draft toggle at the same head leaves its reviews running.
  if (typeof was === "string" && was !== p.head) await supersede(ctx, tx, p, found?.cfg);
  // A draft, and a fork's PR until someone with write access asks, are classified but not reviewed.
  if (!autoReviews(entry, p)) return [];
  if (!found) return [];
  // Only a new head or an opening asks for a review; an edit or a draft toggle changes the row and nothing else.
  const moment: Moment | undefined = e.kind === "pull_request.synchronize" ? "push" : OPENS.has(e.kind) ? "open" : undefined;
  // A retarget keeps the reviews the PR had and adds only a mandatory opening review its new tier names that it never had (legacy).
  if (!moment) {
    if (retargeted) await queueOwedOpening(tx, entry, p);
    return [];
  }
  // A push whose own change is the earlier head's (a rebase, a base merge, a deploy commit) is not re-reviewed and spends no push round.
  const print = await patchPrint(ctx, p);
  const prev = (await tx.query("select patch_head, patch_id from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  await tx.query("update prs set patch_head = $3, patch_id = $4 where repo = $1 and number = $2", [p.repo, p.number, p.head, print]);
  if (moment === "push" && print && prev?.patch_id === print && typeof prev.patch_head === "string" && prev.patch_head !== p.head) {
    if (await carry(tx, p, prev.patch_head)) return [];
  }
  await queueRuns(tx, p, await owed(tx, found.cfg, p, moment), "auto");
  return [];
}

/** One run per owed review, queued for `startQueued`: the same head, moment, kind and combo give the same run, so a replay queues nothing twice. A run a newer head superseded is queued again when its head returns (a force-push back); its old check no longer names it. */
async function queueRuns(tx: Tx, p: { repo: string; number: number; head: string }, owedRuns: { combo: Combo; moment: Moment }[], kind: string): Promise<void> {
  for (const o of owedRuns) {
    const id = runId({ repo: p.repo, number: p.number, head: p.head, moment: o.moment, kind }, o.combo);
    const revived = await tx.query(
      `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued')
       on conflict (id) do update set status = 'queued', mandatory = excluded.mandatory, why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, cause_position = null, started_at = null, ended_at = null, created_at = now() where runs.status = 'skipped'`,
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
async function openPrTier(ctx: HostApi, tx: Tx, entry: Entry, repo: string, number: number): Promise<{ pr: { head: string; tier: string }; found: NonNullable<ReturnType<typeof tierOf>> } | undefined> {
  let pr = (await tx.query("select head, open, tier, base_ref, draft, fork, author, association, own from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  if (pr?.open === true && typeof pr.head === "string") {
    await classifyHead(ctx, tx, entry, prFromRow(repo, number, pr), false);
    pr = (await tx.query("select head, open, tier from prs where repo = $1 and number = $2", [repo, number])).rows[0];
  }
  const found = pr && pr.open === true ? tierOf(entry, text(pr.tier)) : undefined;
  return found && typeof pr?.head === "string" ? { pr: { head: pr.head, tier: text(pr.tier) }, found } : undefined;
}

/**
 * `aiden review` on a pull request from someone with write access (an owner, member or collaborator): the head's mandatory
 * reviews run again, once for this comment. It is what a fork PR under `forks: manual` waits for and how a failed or unposted
 * review is tried again; the new run replaces the old one in the gate.
 */
async function onComment(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered): Promise<(Effect | CallEffect)[]> {
  const b = isMap(e.body) ? e.body : {};
  const d = isMap(b.data) ? b.data : {};
  const repo = text(b.resource).toLowerCase();
  const first = text(b.text).split("\n")[0] ?? "";
  // A review-thread comment is always on a pull request; a conversation comment says so.
  const onPr = e.kind === "pull_request_review_comment.created" || d.pr === true;
  if (entry && entry.repo === repo && typeof d.number === "number" && typeof d.in_reply_to === "number" && e.kind === "pull_request_review_comment.created") {
    const answered = await onReply(ctx, tx, entry, { repo, number: d.number, root: d.in_reply_to, author: text(b.author), body: text(b.text) }, e.position);
    if (answered) return answered;
  }
  if (entry && entry.repo === repo && onPr && e.kind === "issue_comment.created" && typeof d.number === "number") {
    const answered = await onAnswer(ctx, tx, entry, { repo, number: d.number, author: text(b.author), body: text(b.text) }, e.position);
    if (answered) return answered;
  }
  if (!entry || entry.repo !== repo || !onPr || d.author_kind !== "owner" || typeof d.number !== "number") return [];
  if (WHY.test(first)) return [{ position: e.position, kind: "create_task", agent: AGENT, markers: [`why:${e.position}`], title: `Code review question: ${repo}#${d.number}`.slice(0, 200), body: `A member asked about a review on ${repo}#${d.number} (${text(b.url)}). Read the question with github_pr_threads or github_issue_read, answer it in one short comment as your handbook says, and finish.` }];
  if (!COMMAND.test(first)) return [];
  const got = await openPrTier(ctx, tx, entry, repo, d.number);
  if (!got) return [];
  const at = { repo, number: d.number, head: got.pr.head };
  await queueRuns(tx, at, await rerunsOf(tx, got.found.cfg, at), `command:${e.position}`);
  return statusCall(tx, entry, at, e.position);
}

/** The head's mandatory reviews to run again: what failed or was refused at this head first; else the tier's opening reviews, and the push reviews once the head has had its opening one. */
async function rerunsOf(tx: Tx, cfg: TierCfg, at: { repo: string; number: number; head: string }): Promise<{ combo: Combo; moment: Moment }[]> {
  // Each combo's newest attempt at the head: one a later attempt replaced is history, not a failure.
  const failed = (await tx.query(
    `select moment, engine, model, effort from (select distinct on (moment, engine, model, effort) moment, engine, model, effort, status, posted from runs
       where repo = $1 and number = $2 and head = $3 and mandatory and kind <> 'oneoff' order by moment, engine, model, effort, created_at desc) n
     where status = 'failed' or posted = 'refused'`,
    [at.repo, at.number, at.head],
  )).rows;
  const have = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and moment = 'open' limit 1", [at.repo, at.number, at.head])).rowCount > 0;
  const mandatory = (list: Combo[], moment: Moment) => list.filter((c) => c.mandatory).map((combo) => ({ combo, moment }));
  const again = failed.flatMap((r) => [...mandatory(cfg.on_open, "open"), ...mandatory(cfg.on_push, "push")].filter((o) => o.moment === r.moment && o.combo.engine === r.engine && o.combo.model === r.model && o.combo.effort === r.effort));
  return again.length ? again : [...mandatory(cfg.on_open, "open"), ...(have ? mandatory(cfg.on_push, "push") : [])];
}


/**
 * The board's "Review fork PR": what an `aiden review` from a member queues for a fork PR waiting under `forks: manual`, the head's mandatory opening
 * reviews (never a one-off, which doesn't gate). The owner's page is the asker; the head's status follows through the usual announcement.
 */
export async function reviewFork(input: unknown, ctx: HostApi): Promise<{ queued: number }> {
  const repo = isMap(input) ? text(input.repo).toLowerCase() : "";
  const number = isMap(input) ? input.number : undefined;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new Error("repo is owner/name and number is the pull request's");
  const entry = entryOf(await loadConfig(ctx), repo);
  if (!entry) throw new Error(`${repo} isn't watched`);
  const out = await ctx.db.tx(async (tx) => {
    const got = await openPrTier(ctx, tx, entry, repo, number);
    if (!got) throw new Error(`${repo}#${number} isn't an open pull request with a risk tier`);
    const at = { repo, number, head: got.pr.head };
    // The head's required opening reviews it has no live run of yet (a failed or refused one is asked again, as the command does).
    const had = (await tx.query("select engine, model, effort from runs where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and moment = 'open' and mandatory and status <> 'skipped' and status <> 'failed' and posted is distinct from 'refused'", [repo, number, at.head])).rows;
    const wanted = got.found.cfg.on_open.filter((c) => c.mandatory && !had.some((r) => r.engine === c.engine && r.model === c.model && r.effort === c.effort)).map((combo) => ({ combo, moment: "open" as const }));
    await queueRuns(tx, at, wanted, "command:board");
    return { at, queued: wanted.length };
  });
  if (out.queued) await announce(ctx, out.at, "asked:board");
  return { queued: out.queued };
}

/** Whether a login has write access to the repo, as GitHub's collaborator record says (legacy's WRITERS read). */
async function writer(ctx: HostApi, repo: string, login: string): Promise<boolean> {
  if (login.endsWith("[bot]")) return false;
  // A read GitHub refuses (a credential that can't see collaborators) or that fails is no proof of access: the reply is not an answer.
  const got = await readTool(ctx, "github", "repo_permission", { repo, login }).catch(() => undefined);
  return isMap(got) && got.member === true;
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
    const got = await readTool(ctx, "github", "github_pr_threads", { repo: r.repo, number: r.number, include_resolved: true, offset });
    const list = isMap(got) && Array.isArray(got.threads) ? got.threads.filter(isMap) : [];
    thread = list.find((t) => t.comment === r.root);
    if (!isMap(got) || typeof got.more !== "string" || !list.length) break;
    offset += list.length;
  }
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
    any = (await answer(tx, { repo: r.repo, number: r.number, id }, { word: said.word, reason: said.reason.slice(0, 1400) }, `reply:${r.author}`).catch(() => false)) || any;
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

/** The PR's rows, its owed reviews as work, and its head's status (pending while a review is to come). */
async function onEvent(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean): Promise<(Effect | CallEffect)[]> {
  const work = await queue(ctx, tx, entry, e, overtaken);
  const p = prOf(e.body, e.kind);
  const status = p?.open ? await statusCall(tx, entry, p, e.position) : [];
  return [...work, ...status];
}

/** Whether a later event of the batch moves the same PR to another head: the diff read for this one is then the later head's, and this head is never reviewed. */
function overtaken(events: Delivered[], e: Delivered): boolean {
  const now = prOf(e.body, e.kind);
  return events.slice(events.indexOf(e) + 1).some((later) => {
    const p = prOf(later.body, later.kind);
    return p !== undefined && now !== undefined && p.repo === now.repo && p.number === now.number && p.head !== now.head;
  });
}

/**
 * A resync (the feed read the repo afresh: after a cutover, a lost state or a repo's first look) names the PRs open now, none of
 * them announced. Each one the module's rows don't match is handled as the event it missed: a PR it never saw as opened, a closed
 * one as reopened, a moved head as a push, a draft marked ready or made a draft again, a retarget (legacy's reconcile). So at a repo's first look (newly watched, or watched again) every open PR with no record gets its opening review once.
 */
async function onResync(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered): Promise<(Effect | CallEffect)[]> {
  const b = isMap(e.body) ? e.body : {};
  const repo = text(b.resource).toLowerCase();
  const open = isMap(b.data) && Array.isArray(b.data.open) ? b.data.open.filter(isMap) : [];
  if (!entry || !open.length) return [];
  const rows = new Map((await tx.query("select number, head, open, draft, base_ref, author, association, own from prs where repo = $1", [repo])).rows.map((r) => [Number(r.number), r]));
  const out: (Effect | CallEffect)[] = [];
  for (const p of open) {
    if (typeof p.number !== "number" || typeof p.head !== "string") continue;
    const row = rows.get(p.number);
    const facts = authorFacts(p.author_kind, p.fork === true);
    const authorMoved = row !== undefined && (row.author !== text(p.author) || row.association !== facts.association || row.own !== facts.own);
    const baseMoved = row !== undefined && row.base_ref !== text(p.base_ref);
    const kind = !row ? "pull_request.opened"
      : row.open !== true ? "pull_request.reopened"
      : row.head !== p.head ? "pull_request.synchronize"
      : row.draft === true && p.draft !== true ? "pull_request.ready_for_review"
      : row.draft !== true && p.draft === true ? "pull_request.converted_to_draft"
      : baseMoved ? "pull_request.edited"
      : authorMoved ? "pull_request.edited"
      : undefined;
    if (!kind) continue;
    // An author-only change carries the same marker the feed's own event does; a head move or retarget still wins.
    const data = kind === "pull_request.edited" && authorMoved && !baseMoved ? { ...p, changed: "author" } : p;
    // A PR never seen opened gets its title and description as its opening event would carry them: the review reads them as the PR's intent.
    // A read that fails leaves the review without them rather than holding up the whole resync.
    const said = kind === "pull_request.opened" ? await readTool(ctx, "github", "github_issue_read", { repo, number: p.number }).catch(() => undefined) : undefined;
    const words = isMap(said) && typeof said.title === "string" ? { text: `${said.title}\n\n${text(said.body)}`.slice(0, 2000) } : {};
    out.push(...(await onEvent(ctx, tx, entry, { position: e.position, kind, body: { resource: repo, author: text(p.author), data, ...words } }, false)));
  }
  return out;
}

export async function onPullRequest(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect | Comment)[]> {
  const delivered = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const events = delivered.filter((e) => KINDS.has(e.kind) || e.kind === "github.resync");
  const cfg = await loadConfig(ctx);
  const begun = Date.now();
  // Each event commits on its own; a batch past the event budget hands the rest back to the kernel (deliverEach).
  const stored = (effects: unknown) => (Array.isArray(effects) ? effects.flatMap(asEffect) : []);
  const out = await deliverEach(ctx, events, stored, async (e, tx) => {
    const byResource = COMMENTS.has(e.kind) || e.kind === "github.resync";
    const repo = byResource ? (isMap(e.body) ? text(e.body.resource).toLowerCase() : "") : prOf(e.body, e.kind)?.repo;
    const entry = entryOf(cfg, repo ?? "");
    if (e.kind === "github.resync") return onResync(ctx, tx, entry, e);
    return COMMENTS.has(e.kind) ? onComment(ctx, tx, entry, e) : onEvent(ctx, tx, entry, e, overtaken(events, e));
  });
  // The batch's last position, a resync's too: the reviews it starts report their outcome on it.
  const last = delivered.at(-1)?.position;
  const started = await startQueued(ctx, last, eventRoom(begun));
  const tail = last && (started.posts.length || started.heads.length)
    ? await ctx.db.tx(async (tx) => {
        const statuses = started.heads.length ? await statusFor(ctx, started.heads, last, tx) : [];
        if (statuses.length) await storeTail(tx, last, statuses);
        return [...statuses, ...started.posts];
      })
    : started.posts;
  // A push superseded a one-off's run: its ask may have settled.
  return [...out, ...tail, ...(await toldAsks(ctx, delivered.map((e) => e.position)))];
}

/** The mandatory opening reviews this open head's tier names that the PR never had: a settings change adds them, and nothing else would queue them before the next push. */
async function queueOwedOpening(tx: Tx, entry: Entry | undefined, at: { repo: string; number: number; head: string }): Promise<boolean> {
  if (!entry) return false;
  const r = (await tx.query("select head, open, draft, fork, author, association, own, tier, tier_head, tier_config from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0];
  if (!r) return false;
  const found = r.open === true && r.head === at.head && r.tier_head === at.head && r.tier_config === tierStamp(entry, rowAuthorKind(r)) ? tierOf(entry, text(r.tier)) : undefined;
  if (!found || !autoReviews(entry, { draft: r.draft === true, fork: r.fork === true })) return false;
  // A settings change that names a retired review again (a `by_tier` edit is not in the tier's stamp, so the tick does not reclassify).
  const restored = await restoreNamed(tx, entry, at, text(r.tier));
  const pr = { ...at, base: null, base_ref: "", draft: false, fork: false, author: "", association: "", own: false, open: true, merged: false };
  await queueRuns(tx, pr, (await owed(tx, found.cfg, pr, "open")).filter((o) => o.combo.mandatory), "auto");
  return restored;
}

const TICK = "code-review.tick";
/** A post GitHub may have taken though it never said so: never posted again by itself (a second review would duplicate it). */
const UNCONFIRMED = "GitHub did not confirm the post";
/** How long after the PR's `n`th failed or unposted mandatory review the gate's reviews run again: the first at once, then 5 minutes doubling to an hour. */
export const retryAfterMs = (n: number): number => (n <= 1 ? 0 : Math.min(60, 5 * 2 ** (n - 2)) * 60_000);

/**
 * One open PR, on the tick: an opening review it is owed is queued, and a mandatory review the gate waits on that failed or was not
 * posted is run again after its backoff, as `aiden review` would. A review that failed for a system reason never stays failed.
 * Whether it queued anything.
 */
async function heal(tx: Tx, entry: Entry, at: { repo: string; number: number; head: string }): Promise<boolean> {
  const queued = async () => Number((await tx.query("select count(*)::int as n from runs where repo = $1 and number = $2 and status = 'queued'", [at.repo, at.number])).rows[0]?.n);
  const before = await queued();
  const restored = await queueOwedOpening(tx, entry, at);
  const v = verdict(await factsFor(tx, entry, at, at.head));
  const found = v.tier ? tierOf(entry, v.tier) : undefined;
  // Only a combo's newest attempt at the head counts: an unconfirmed post a later attempt replaced holds nothing.
  const unconfirmed = (await tx.query(
    `select 1 from (select distinct on (moment, engine, model, effort) posted, why from runs where repo = $1 and number = $2 and head = $3 and mandatory and kind <> 'oneoff'
       order by moment, engine, model, effort, created_at desc) n where posted = 'refused' and why = $4 limit 1`,
    [at.repo, at.number, at.head, UNCONFIRMED],
  )).rowCount > 0;
  if (found && !unconfirmed && v.reasons.some((r) => r.code === "failed" || r.code === "not_posted")) {
    const t = (await tx.query(
      // The failures since the PR's last posted mandatory review: one that landed starts the backoff over.
      `select count(*)::int as n, extract(epoch from now() - max(coalesce(ended_at, created_at))) * 1000 as age,
         (select count(*)::int from runs a where a.repo = $1 and a.number = $2 and a.mandatory and a.kind <> 'oneoff' and (a.status = 'failed' or a.posted = 'refused')) as ever
       from runs r where repo = $1 and number = $2 and mandatory and kind <> 'oneoff' and (status = 'failed' or posted = 'refused')
         and created_at > coalesce((select max(created_at) from runs d where d.repo = r.repo and d.number = r.number and d.mandatory and d.kind <> 'oneoff' and d.status = 'done' and d.posted = 'posted'), '-infinity')`,
      [at.repo, at.number],
    )).rows[0];
    // The PR's failure count names the run, so a replayed tick queues nothing twice and each new failure gets a new attempt.
    if (Number(t?.age ?? 0) >= retryAfterMs(Number(t?.n ?? 0))) await queueRuns(tx, at, await rerunsOf(tx, found.cfg, at), `command:retry-${Number(t?.ever ?? 0)}`);
  }
  return restored || (await queued()) > before;
}

/** The module's tick: each open, classified PR of a watched repo is healed (`heal`), and its head's status follows what it queued. */
async function onTick(ctx: HostApi, position: string): Promise<CallEffect[]> {
  const cfg = await loadConfig(ctx);
  const out = await ctx.db.tx(async (tx) => {
    const prior = (await tx.query("select effects from deliveries where position = $1", [position])).rows[0];
    if (prior) return Array.isArray(prior.effects) ? prior.effects.filter(isCall) : [];
    const mine: CallEffect[] = [];
    // A bounded random sample each minute, so a large fleet stays within one transaction and any PR is reached within a few ticks.
    const prs = (await tx.query("select repo, number, head, draft, fork, base_ref, author, association, own, tier_config from prs where open and number > 0 and tier_head = head order by random() limit 100")).rows;
    for (const r of prs) {
      const entry = entryOf(cfg, text(r.repo));
      // A draft, and a fork's PR under `forks: manual` (each review is a member's `aiden review`), get no review by themselves.
      if (!entry || !autoReviews(entry, { draft: r.draft === true, fork: r.fork === true })) continue;
      const at = { repo: text(r.repo), number: Number(r.number), head: text(r.head) };
      // A stored tier keyed by another config (a rules hash or a cache from before the author-kind stamp) re-reads here.
      let reclassified = false;
      if (r.tier_config !== tierStamp(entry, rowAuthorKind(r))) {
        // One PR's failed read is its own: the sample's other PRs still heal, and this one is tried again next tick.
        // A push that landed while the files were read is not overwritten with this sample's older head.
        try {
          if (!(await classifyHead(ctx, tx, entry, prFromRow(at.repo, at.number, r), false))) continue;
          reclassified = true;
        } catch { continue; }
      }
      if ((await heal(tx, entry, at)) || reclassified) mine.push(...(await statusCall(tx, entry, at, position)));
    }
    // Only a tick that did something is kept for its replay: a quiet one each minute leaves no row.
    if (mine.length) await tx.query("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [position, JSON.stringify(mine)]);
    return mine;
  });
  const started = await startQueued(ctx, position, tickRoom(ctx));
  const tail = started.posts.length || started.heads.length
    ? await ctx.db.tx(async (tx) => {
        const statuses = started.heads.length ? await statusFor(ctx, started.heads, position, tx) : [];
        if (statuses.length) await storeTail(tx, position, statuses);
        return [...statuses, ...started.posts];
      })
    : started.posts;
  return [...out, ...tail];
}

/** The module's own events: its tick (`onTick`), and the kernel's word on a review post (`call.outcome`, ref = the run): a delivered post marks the run posted, anything else marks it refused with why; the head's status follows. A line comment GitHub refused (422: its path or line isn't on the diff) leaves the review and the other comments standing and goes into a follow-up comment instead. */
export async function onPostOutcome(input: unknown, ctx: HostApi): Promise<(CallEffect | Comment)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  const out: (CallEffect | Comment)[] = [];
  // The module's own tick rides the same subscription (both come from the module itself): the batch's last one heals the open PRs.
  const tick = events.filter((e) => isMap(e) && e.kind === TICK).at(-1);
  if (isMap(tick) && text(tick.position)) out.push(...(await onTick(ctx, text(tick.position))));
  for (const e of events) {
    const b = isMap(e) && e.kind === "call.outcome" && isMap(e.body) ? e.body : undefined;
    if (!isMap(e) || !b || typeof b.ref !== "string") continue;
    if (b.tool === "github_pr_line_comment") {
      // `unknown` may have been posted: no second copy.
      const [run, finding] = b.ref.split(LINE);
      if ((b.outcome === "failed" || b.outcome === "refused") && run && finding && text(e.position)) {
        const late = await unplacedOf(ctx, run, finding, text(e.position));
        if (late) out.push(late);
      }
      continue;
    }
    if (b.tool === "pr_setup") {
      if (b.ref.startsWith("setup:")) await setupOutcome(ctx, b.ref.slice("setup:".length), b);
      continue;
    }
    if (b.tool === "github_issue_comment" && b.ref.startsWith("cause:")) {
      // A cause comment GitHub refused keeps no claim, so the next status write files it again; an unknown one may have landed.
      if (b.outcome === "failed" || b.outcome === "refused") {
        const run = b.ref.slice("cause:".length);
        await ctx.db.tx((tx) => tx.query("update runs set cause_position = null where id = $1 and cause_position = $2", [run, text(b.position)]));
      }
      continue;
    }
    if (b.tool !== "github_pr_review") continue;
    const ref = b.ref;
    const position = text(e.position);
    if (!position) continue;
    const posted = b.outcome === "delivered";
    const why = posted ? undefined : b.outcome === "unknown" ? UNCONFIRMED : text(b.why) || "GitHub refused the review";
    // Settling the post, the head's status and the whole-cause comment it may claim commit with this position's deliveries row,
    // so a redelivery replays the stored calls instead of recomputing under a spent claim.
    out.push(...(await ctx.db.tx(async (tx) => {
      await settlePost(tx, ref, posted ? "posted" : "refused", why);
      const at = await runHead(tx, ref);
      if (!at || at.number <= 0) return [];
      // Reserve the position first: a concurrent delivery of the same event waits here and then replays these effects.
      const reserved = (await tx.query("insert into deliveries (position, effects) values ($1, '[]'::jsonb) on conflict (position) do nothing returning position", [position])).rowCount > 0;
      if (!reserved) {
        const prior = (await tx.query("select effects from deliveries where position = $1", [position])).rows[0];
        return Array.isArray(prior?.effects) ? prior.effects.filter(isCall) : [];
      }
      // A refused post holds the head as not posted: its status follows what the run came to, and the current head's too.
      const current = await headOf(tx, at);
      const heads = current && current !== at.head ? [at, { ...at, head: current }] : [at];
      const effects = await statusFor(ctx, heads, position, tx);
      await tx.query("update deliveries set effects = $2::jsonb where position = $1", [position, JSON.stringify(effects)]);
      return effects;
    })));
  }
  // A one-off ask whose last run this settled tells its asker.
  out.push(...(await toldAsks(ctx, events.map((e) => (isMap(e) ? text(e.position) : "")).filter(Boolean))));
  return out;
}

export async function onHeadChanged(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  const cfg = await loadConfig(ctx);
  const begun = Date.now();
  const out = await ctx.db.tx(async (tx) => {
    const out: (Effect | CallEffect)[] = [];
    for (const e of events) {
      const position = isMap(e) ? text(e.position) : "";
      const d = isMap(e) && isMap(e.body) && isMap(e.body.data) ? e.body.data : undefined;
      if (!position || !d || typeof d.number !== "number") continue;
      const at = { repo: text(d.repo).toLowerCase(), number: d.number, head: text(d.head) };
      const prior = (await tx.query("select effects from deliveries where position = $1", [position])).rows[0];
      const entry = entryOf(cfg, at.repo);
      // The opening reviews the head newly owes (a combo the owner added since) are queued first, so its status says they are to come.
      if (!prior) await queueOwedOpening(tx, entry, at);
      const mine: (Effect | CallEffect)[] = prior ? [] : await statusCall(tx, entry, at, position);
      if (prior) out.push(...(Array.isArray(prior.effects) ? prior.effects.flatMap(asEffect) : []));
      else await tx.query("insert into deliveries (position, effects) values ($1, $2)", [position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
  const last = events.at(-1);
  const position = isMap(last) ? text(last.position) || undefined : undefined;
  const started = await startQueued(ctx, position, eventRoom(begun));
  const tail = position && (started.posts.length || started.heads.length)
    ? await ctx.db.tx(async (tx) => {
        const statuses = started.heads.length ? await statusFor(ctx, started.heads, position, tx) : [];
        if (statuses.length) await storeTail(tx, position, statuses);
        return [...statuses, ...started.posts];
      })
    : started.posts;
  out.push(...tail);
  return out;
}
