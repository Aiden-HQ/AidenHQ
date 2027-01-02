// An adopted PR's work, in the work pass (the tick, or `ship.due`): each due PR in its own transaction takes its intents in log order
// (intake.ts `onPr`, with one read of GitHub shared by them), then its round. A round reads the PR's facts, settles its open fix, and
// lets the pure `round.ts decide` say what Ship owes: code-made writes go as Ship's own calls, a fix is a keyed task for the Engineer
// (box work, one at a time per PR), a green PR is merged through the code host's gated `pr_merge`, a hold tells a person. A member's
// PR gets a new status note each time its status changes; none is edited. Each round stores what the PR waits on and when it is
// next due (`next_at`: when the wait says, or at its bound). How Ship's named writes ended (`onOutcome`) rides the same subscription.
import { randomUUID } from "node:crypto";
import { isPassCut, z, type HostApi } from "@aidenhq/core-sdk";
import { APPROVE, ASSIGN, baseMergedOnly, carryVerify, carryWhy, DISMISS, intentBroken, intentOf, IntentSchema, forkReviewBegan, FORK_REVIEW, isMember, MERGE, NOTE, readFacts, REQUEST_REVIEW, RERUN, RESOLVE_THREAD, RETARGET, RETITLE, UPDATE_BRANCH, workflowRun, type Facts } from "./codehost.ts";
import { parseEvent, type Ev } from "./events.ts";
import { adoption, call, CLOSED_MARKER, closeFixes, due, holdsWhilePaused, NOTE_WAIT, onPr, STATUS_MARKER, url, type Effect, type Query, type Reads, type Row } from "./intake.ts";
import { repairConflict } from "./repair.ts";
import { backoff, CAPPED_FIXES, counted, decide, HELD, PAUSED, refusedWait, RULE_REFUSALS, statusLine, waitOf, wantedAll, type Ask, type Asked, type Book, type Decision, type Fix, type WaitCode } from "./round.ts";
import { isStopLabel, type Cfg, type Settings } from "./settings.ts";

/** The only clock on a fix task: how long one with no activity is believed at all. The kernel's `task.unarmed` ends a fix when a run ends
 *  with nothing armed (done, parked or refused); this backstop covers what it does not report (a reopen that starts no run on a blocked
 *  team route) and a report missed during an upgrade or a run end never heard. */
const STALE_MS = 3 * 60 * 60_000;
/** After an action (a write asked, a fix filed), when the PR is looked at again if no event of its own comes first. */
const AFTER_ACTION_MS = 10 * 60_000;
/** How long a filed fix may wait for its run to start before it is filed afresh: no run event is relied on (a wake may be dropped). */
const QUEUED_MS = 60 * 60_000;
const GRACE_MS = 10 * 60_000;
/** How long a new head waits for its push receipt before Ship counts it as someone else's push. */
const OWN_PUSH_MS = 2 * 60_000;
const RESOLVE_PAGE = 30;
/** How long a PR must keep waiting on the owner's review before they are told: many merge within moments of the wait beginning. */
const TELL_OWNER_AFTER_MS = 15 * 60_000;

/** One task per filing: head, hand-off generation and what it covers, and `:r<n>` for the n-th asking of the same at that head (each its own marker, so a late event of an earlier one never touches it). */
const markerPrefix = (repo: string, n: number, at: { head: string; generation: number }) => `ship:fix:${repo.toLowerCase()}#${n}:${at.head}:g${at.generation}:`;
const markerOf = (repo: string, n: number, at: { head: string; generation: number }, fixes: Fix[], retry: number) => `${markerPrefix(repo, n, at)}${fixes.join("+")}${retry ? `:r${retry + 1}` : ""}`;
const WORDS: Record<Fix, string> = {
  conflicts: "it conflicts with its base branch: merge the base in and resolve the conflicts",
  ci: "its checks are failing (re-running them did not help): read the failing runs, fix the cause and push",
  review: "members' review comments or code review's findings are unanswered: address each and reply",
  carry: "the approval check could not carry a person's approval to this head: redo the change made since the approval as small as it can be, keeping only what the approved change and merging need (and no new behaviour), then push",
  intent: "the last merge of the base undid the pull request's own change",
};

function fixTask(e: Ev, n: number, at: { head: string; generation: number }, fixes: Fix[], retry: number, s: Settings, f: Facts, agent: string, words?: string, undone?: string | null): Extract<Effect, { kind: "create_task" }> {
  const { head } = at;
  const guard = s.protected.length ? ` Do not change these paths: ${s.protected.join(", ")}.` : "";
  // The repo's generated paths take the base side in a conflict and are made again, not merged by hand.
  const gen = fixes.includes("conflicts") && s.generated?.globs.length ? ` Generated paths (${s.generated.globs.join(", ")}) take the base side; ${s.generated.ci ? `the ${s.generated.ci} workflow makes them again on the pushed head` : s.generated.command ? `then run \`${s.generated.command}\` to make them again` : "make them again with the repo's generator"}.` : "";
  const parts = fixes.map((x) => (x === "conflicts" ? (words ?? `${WORDS.conflicts}.${gen}`) : x === "intent" ? `${WORDS.intent}: ${undone ?? ""}. Restore it: every file the pull request deletes stays deleted and every file it adds stays, then push.` : `${WORDS[x]}.`));
  // Asked again at the same head: the earlier task pushed nothing, so this one says so.
  const again = retry ? ` An earlier task asked this at the same head and ended with nothing pushed: push a fix this time, or reply on each finding why none is needed.` : "";
  return {
    position: e.position,
    kind: "create_task",
    agent,
    title: `Ship: fix ${fixes.join(" and ")} on ${e.repo}#${n}`,
    // Everything blocking at this moment is one task, so one push carries it. After Ship's own repair, the words say what it
    // left (they name the generated files too).
    body: `Ship works ${url(e.repo, n)} (head ${head}): ${parts.join(" Also, ")}${fixes.includes("review") && f.threads.length ? ` Review threads still open (root comment ids): ${f.threads.map((t) => t.comment).join(", ")}. Reply on each; Ship resolves them after your push.` : ""}${again} Check the head out with \`aidenhq ship checkout ${url(e.repo, n)} ${head}\` (it lands on \`ship-pr-${n}\`), then \`git checkout -B ${f.headRef} ship-pr-${n}\` (a resumed task whose workspace already has \`${f.headRef}\` containing that head keeps it, with its unpublished commits: switch to it with \`git checkout ${f.headRef}\` instead of resetting it); make the change, commit, and publish to that same branch with \`aidenhq publish ${e.repo} ${f.headRef}\`. Never open a new PR or publish another branch. A publish refused as \`branch_moved\` means the PR's head moved: take the new head with \`aidenhq ship checkout\`, \`git merge ship-pr-${n}\` and publish again.${guard}`,
    markers: [markerOf(e.repo, n, at, fixes, retry)],
  };
}


const member = (r: Row) => r.via === "label" || r.via === "comment";

/** The open filed fixes of a PR as the round reads them: ended in code when their job is over (their push landed, they idled, or
 *  their run never started), else what the PR waits on. Returns the close effects and the open fix's kind. */
async function settleFixes(q: Query, ctx: HostApi, e: Ev, repo: string, n: number, head: string, headAgeMs: number, dirty: boolean): Promise<{ out: Effect[]; busy: Book["busy"] }> {
  const out: Effect[] = [];
  const close = (markers: string[], body: string, unarmedItem?: string) => {
    for (let i = 0; i < markers.length; i += 20) out.push({ position: e.position, kind: "close_marked", markers: markers.slice(i, i + 20), body, ...(unarmedItem === undefined ? {} : { unarmed_item: unarmedItem }) });
  };
  // A task the kernel refused to create (no enabled Engineer) would keep the PR waiting forever: drop it so the fix is asked again.
  // Filing a counted fix spent a wake and a round; a row no task ever linked gives them back.
  const dropped = await q("delete from fixes where repo = $1 and number = $2 and task is null and run <> 'ended' and at < now() - interval '10 minutes' returning kinds && $3::text[] as counted", [repo, n, CAPPED_FIXES]);
  const back = dropped.rows.filter((r) => r.counted === true).length;
  if (back) await q("update adoptions set wakes = greatest(wakes - $1, 0), rounds = greatest(rounds - $1, 0) where repo = $2 and number = $3", [back, repo, n]);
  // A fix whose own push landed (the kernel's receipt, at this PR's branch) and whose run ended has done its job: it ends now, and the
  // threads it answered are Ship's to resolve, unless its head is gone (a force-push): then they stay open for the next fix.
  const pushed = await q("update fixes set run = 'ended', ended_at = now(), threads = case when pushed = $3 then threads else '[]'::jsonb end where repo = $1 and number = $2 and run in ('queued', 'idle', 'capped') and task is not null and pushed is not null returning marker, pushed, intent, kinds", [repo, n, head]);
  for (const r of [...pushed.rows].sort((a, b) => String(a.marker).localeCompare(String(b.marker)))) {
    // A conflict fix keeps the PR's own change: its merge is checked against what the PR added and deleted when it was asked. One
    // that undid any of it is no repair: the fix is asked again at this head with what it undid.
    const was = IntentSchema.nullable().catch(null).parse(r.intent);
    const checked = was !== null && r.pushed === head ? await intentBroken(ctx, repo, n, was) : null;
    // A conflict fix whose stored intent was dropped by the upgrade (or is corrupt) cannot be checked: hold for a person.
    const legacy = was === null && r.pushed === head && z.array(z.string()).parse(r.kinds).some((k) => k === "conflicts" || k === "intent");
    const unverified = legacy ? "its intent was recorded before the merge-base change" : checked?.unverified ?? null;
    if (checked?.broken.length) {
      const words = checked.broken.slice(0, 20).join(", ");
      await q("update adoptions set intent_broken = $3, intent_head = $4, intent = $5, intent_unverified = null where repo = $1 and number = $2", [repo, n, words, head, JSON.stringify(was)]);
      close([String(r.marker)], `Ship ended this task: its merge on ${url(repo, n)} undid the pull request's own change (${words}), so the fix is asked again.`);
    } else if (unverified) {
      await q("update adoptions set intent_unverified = $3, intent_head = $4, intent_broken = null, intent = $5 where repo = $1 and number = $2", [repo, n, unverified, head, was === null ? null : JSON.stringify(was)]);
      close([String(r.marker)], `Ship ended this task: its push landed on ${url(repo, n)}, but Ship could not verify the conflict merge kept the pull request's own change (${unverified}); a person checks it.`);
    } else close([String(r.marker)], `Ship closed this task: its push landed on ${url(repo, n)}, and Ship takes the PR on from its new head.`);
  }
  // One pusher at a time: someone else's push moved the head while a fix was queued or at work (its own push would be the receipt's
  // head). A move that only merged the base in (GitHub's "Update branch", a `merge main`) leaves the fix's work standing: it goes on,
  // and merges the new head in before it publishes (a fix of conflicts alone only while the new head still conflicts); that is
  // read at once, so the fix knows before it publishes again. Any other push ends it, and the round goes on from the new head. A
  // few minutes let the receipt of a fix's own push arrive first.
  {
    const others = (await q("select marker, kinds, coalesce(moved_to, head) as from from fixes where repo = $1 and number = $2 and run <> 'ended' and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3", [repo, n, head])).rows;
    for (const r of others) {
      if (!dirty && z.array(z.string()).parse(r.kinds).join("+") === "conflicts") continue;
      // A read that fails keeps the move unclassified: past the grace the fix ends, as for any other push.
      const only = await baseMergedOnly(ctx, repo, n, String(r.from), head).catch((err: unknown) => {
        if (isPassCut(err)) throw err;
        console.warn(`ship: could not tell how ${repo}#${n} moved to ${head.slice(0, 12)}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
        return false;
      });
      if (only) await q("update fixes set moved_to = $2 where marker = $1", [r.marker, head]);
    }
  }
  const moved = headAgeMs > OWN_PUSH_MS ? await q("update fixes set run = 'ended', ended_at = now(), threads = '[]'::jsonb where repo = $1 and number = $2 and run <> 'ended' and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3 returning marker", [repo, n, head]) : { rows: [] };
  close(moved.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: another push moved ${url(repo, n)} to a new head, so Ship takes the PR on from there.`);
  // The kernel said the fix task has nothing left to wake it (`task.unarmed`, recorded by `onTask`). The close names that episode's
  // item, so the kernel closes the task only while it is still the newest work item and still unarmed; a run or input that arrived
  // since keeps it, and the round waits for the run's next event. When the close lands, the task's `task.cancelled` ends the fix. One
  // whose push landed was ended above.
  const unarmed = await q("select marker, unarmed_item from fixes where repo = $1 and number = $2 and run not in ('ended', 'capped') and task is not null and unarmed_item is not null and pushed is null", [repo, n]);
  for (const r of [...unarmed.rows].sort((a, b) => String(a.marker).localeCompare(String(b.marker)))) {
    const item = z.string().min(1).max(500).safeParse(r.unarmed_item);
    // The guard is the close's whole point: a row with no episode item waits out `STALE_MS` instead of closing blind.
    if (item.success) close([String(r.marker)], `Ship ended this task: its run ended with nothing left to carry it on, so ${url(repo, n)} asks its fix afresh at the PR's head.`, item.data);
  }
  // Only the kernel's `task.unarmed` ends a fix whose run is over (a finish, a parked failure or a refusal), and a task waiting on
  // something (a reminder, a child, a question, a hook wait such as `github_wait`) is armed, so it is never reported. The one clock is
  // `STALE_MS`: a fix quiet that long ends, for what the kernel does not report (a reopen that starts no run on a blocked team route)
  // and a report that was missed. The threads it was asked are no answer: they stay open for the next fix.
  const idle = await q("update fixes set run = 'ended', ended_at = now(), threads = '[]'::jsonb where repo = $1 and number = $2 and run in ('working', 'idle') and task is not null and at < now() - $3 * interval '1 millisecond' returning marker", [repo, n, STALE_MS]);
  close(idle.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: it was quiet for hours and ${url(repo, n)} needs its fix asked afresh at the PR's head.`);
  // A fix whose run never started within the hour (its wake may have been dropped, or no Engineer was free): it ends and is asked afresh.
  const queued = await q(`update fixes set run = 'ended', ended_at = now(), threads = '[]'::jsonb where repo = $1 and number = $2 and run = 'queued' and task is not null and at < now() - interval '${QUEUED_MS / 60_000} minutes' returning marker`, [repo, n]);
  close(queued.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: its run did not start within an hour, so ${url(repo, n)} asks its fix afresh.`);
  // One fix at a time on a PR's branch, whatever it covers and at whatever head or hand-off it was asked (any push moves the head).
  const open = (await q("select task is null as unlinked, run, (extract(epoch from now() - at) * 1000)::float8 as age from fixes where repo = $1 and number = $2 and run <> 'ended'", [repo, n])).rows;
  const ms = (x: Record<string, unknown>) => Number(x.age);
  const working = open.find((x) => x.run === "working");
  // A push that is not yet known as the fix's own: the round comes back when its grace ends, to end the fix if it was someone else's.
  const foreign = headAgeMs <= OWN_PUSH_MS && (await q("select 1 from fixes where repo = $1 and number = $2 and run <> 'ended' and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3 limit 1", [repo, n, head])).rows.length > 0;
  const grace = foreign ? OWN_PUSH_MS - headAgeMs + 1_000 : Infinity;
  if (working) return { out, busy: { kind: "working", ...(foreign ? { leftMs: grace } : {}) } };
  const queuedRow = open.find((x) => x.unlinked === true || x.run === "queued");
  if (queuedRow) return { out, busy: { kind: "queued", leftMs: Math.min(grace, (queuedRow.unlinked === true ? GRACE_MS : QUEUED_MS) - ms(queuedRow)) } };
  // A fix parked at its task's cap is still owed a run: the kernel resumes it once there is room, so it is neither ended nor
  // asked afresh here. Its resume (`attempt.started`) makes the PR due again.
  if (open.find((x) => x.run === "capped")) return { out, busy: { kind: "capped" } };
  const settling = open[0];
  // A run's end waits on the kernel's word (`task.unarmed`), up to `STALE_MS`.
  if (settling) return { out, busy: { kind: "settling", leftMs: Math.min(grace, STALE_MS - ms(settling)) } };
  return { out, busy: null };
}

/** One round of an adopted PR: read its facts, decide, and return what Ship owes for it. */
export async function round(q: Query, ctx: HostApi, e: Ev, n: number, s: Settings, cfg: Cfg, row: Row, aside?: Query): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  // Every read stops at the call's room (`passRead`): a cut is the PR's deferral, never a failed round.
  // Members' comments count from the hand-off; the PR author's own and the repo's automation accounts never do.
  const read: Facts = await readFacts(ctx, e.repo, n, { since: new Date(row.handed_at).toISOString(), ...(row.author ? { author: row.author } : {}), ignore: s.ignore_authors });
  // A failed approval check: whether the module still enforces it (turned off, observing, not installed: it says pass, an old result,
  // not work), and what it says, read together.
  const keep = (err: unknown) => {
    if (isPassCut(err)) throw err;
    return undefined;
  };
  const [verified, carry] = read.holds === "fail" ? await Promise.all([
    carryVerify(ctx, e.repo, n, read.head, { absentOk: true }).catch((err: unknown) => keep(err) ?? { pass: false }),
    carryWhy(ctx, e.repo, n, read.head).catch((err: unknown) => keep(err) ?? null),
  ]) : [{ pass: false }, null];
  const retired = read.holds === "fail" && verified.pass;
  const f: Facts = retired ? { ...read, holds: "absent", threads: [] } : read;
  let r = row;
  // The branch the PR is on and the task that opened it, for the push gate's `codehost:facts` question (asked by branch); its
  // author as GitHub says (who a hold assigns and whose comments ask nothing), never who handed it over.
  await q("update adoptions set head_ref = $3, task = coalesce($4, task), author = coalesce(nullif($5, ''), author), head_repo = coalesce($6, head_repo), can_modify = $7, fork = fork or $8 where repo = $1 and number = $2", [repo, n, f.headRef, f.task, f.author, f.headRepo, f.canModify, f.fork]);
  r = { ...r, fork: r.fork || f.fork, can_modify: f.canModify, author: f.author || r.author, task: r.task ?? f.task };
  const out: Effect[] = [];
  if (f.head !== r.head) {
    // A head made by a conflict fix or by Ship's repair (which took the base side of the files CI makes again), on a repo whose
    // generated paths a workflow makes again, waits for that workflow's run.
    const regen =
      Boolean(s.generated?.ci) &&
      r.head !== "" &&
      (await q(`select 1 from fixes where repo = $1 and number = $2 and head = $3 and 'conflicts' = any(kinds) union all select 1 from repairs where repo = $1 and number = $2 and head = $3 and phase = 'apply' and plan->>'ci_regenerates' = 'true'`, [repo, n, r.head])).rowCount > 0;
    // Ship pushes nothing to a fork: any new head of a fork's PR is its author's, and needs a fresh hand-off. (An adoption recorded
    // before its head was known has none to compare.)
    const outside = r.fork && r.head !== "" && f.state === "open" && r.needs_handoff === null ? "a new commit came from the fork, so it needs a new hand-off" : null;
    // A new head starts its own counters; a retargeted PR's new head has its base.
    await q("update adoptions set head = $3, head_at = now(), regen = $4, retargeted = false, wakes = 0, merge_asked = null, merge_asked_at = null, merge_asks = 0, refused = null, refused_at = null, needs_handoff = coalesce($5, needs_handoff) where repo = $1 and number = $2", [repo, n, f.head, regen, outside]);
    r = (await adoption(q, repo, n)) ?? r;
    // A conflict merge that could not be verified stays held across later heads until the new head is checked against the
    // intent captured before that merge: only a complete check that keeps the pull request's own change lifts the hold.
    if (r.intent_unverified !== null && f.state === "open") {
      const was = IntentSchema.nullable().catch(null).parse(r.intent);
      if (was !== null) {
        const checked = await intentBroken(ctx, repo, n, was);
        if (!checked.broken.length && checked.unverified === null) {
          await q("update adoptions set intent_unverified = null, intent_broken = null, intent_head = null, intent = null where repo = $1 and number = $2", [repo, n]);
          r = { ...r, intent_unverified: null, intent_broken: null, intent_head: null, intent: null };
        } else {
          const why = checked.unverified ?? `the merge lost ${checked.broken.slice(0, 20).join(", ")}`;
          await q("update adoptions set intent_unverified = $3, intent_head = $4 where repo = $1 and number = $2", [repo, n, why, f.head]);
          r = { ...r, intent_unverified: why, intent_head: f.head };
        }
      }
    }
  }
  // The PR moved onto another base (a retarget, by anyone): CI tested its old one, so the new base is brought in first (the branch
  // update's new head runs CI), as after Ship's own retarget. The first base seen is only recorded.
  if (f.state === "open" && f.base && r.base !== f.base) {
    const moved = r.base !== null;
    await q("update adoptions set base = $3, retargeted = retargeted or $4 where repo = $1 and number = $2", [repo, n, f.base, moved]);
    // An update asked at this head before the move brought another base in: the new one is asked afresh.
    if (moved) await q("delete from asks where repo = $1 and number = $2 and head = $3 and kind = 'update'", [repo, n, f.head]);
    r = { ...r, base: f.base, retargeted: r.retargeted || moved };
  }
  // A fork whose author stopped letting maintainers push: Ship can't work it until a fresh hand-off.
  if (r.fork && !f.canModify && f.state === "open" && r.needs_handoff === null) {
    await q("update adoptions set needs_handoff = $3 where repo = $1 and number = $2", [repo, n, "its fork no longer lets maintainers push"]);
    r = { ...r, needs_handoff: "its fork no longer lets maintainers push" };
  }
  const at = { head: f.head, generation: r.generation };
  const settled = f.state === "open" ? await settleFixes(q, ctx, e, repo, n, f.head, r.head_age, f.dirty) : { out: [], busy: null };
  out.push(...settled.out);
  // A fix that just ended may have found its merge undid the PR's change (stored at this head).
  if (settled.out.length) r = (await adoption(q, repo, n)) ?? r;
  const busy = settled.busy;
  const live = r.state === "active" && f.state === "open" && !cfg.paused && !f.draft && !f.labels.some((l) => isStopLabel(l, s)) && r.needs_handoff === null;
  // A Ship-filed fix whose publish the remote refused at this head (the head the refused push was based on): GitHub's words
  // and code, preferring a repository-rule refusal over another if both were recorded at the head.
  const refusedFix = (
    await q(
      "select refused, refused_code from fixes where repo = $1 and number = $2 and generation = $3 and marker like 'ship:fix:%' and run = 'ended' and refused is not null and coalesce(refused_at, head) = $4 order by (refused_code = any($5::text[])) desc, ended_at desc nulls last, at desc limit 1",
      [repo, n, r.generation, f.head, RULE_REFUSALS],
    )
  ).rows[0];
  const publishRefused = refusedFix && typeof refusedFix.refused === "string" && refusedFix.refused.trim() !== "" ? { code: typeof refusedFix.refused_code === "string" ? refusedFix.refused_code : "", reason: refusedFix.refused } : null;
  const ruleRefused = publishRefused !== null && RULE_REFUSALS.includes(publishRefused.code);
  // A conflict gets Ship's own repair first (src/repair.ts): no agent and no review. The Engineer gets what it leaves.
  let leftover: string | undefined;
  // A stacked PR moves onto the default branch first: its conflicts are repaired against the base it ends on.
  if (!busy && live && !ruleRefused && !r.fork && !f.retarget && s.fix.includes("conflicts")) {
    const rep = await repairConflict(q, ctx, { repo: e.repo, number: n, head: f.head, generation: r.generation, dirty: f.dirty }, s, aside);
    if (rep.kind === "apply") return [...out, { position: e.position, kind: "call", ...rep.call, ref: repairRef(e.repo, n, f.head) }, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair", why: "ship's repair is writing its merge commit" }))];
    if (rep.kind === "hold") return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair_held", why: rep.why }))];
    if (rep.kind === "engineer") leftover = rep.why;
    // While the repair runs, a conflicting PR waits for it; once its words went to the Engineer, the round goes on as usual.
    else if (f.dirty && !(await q("select 1 from fixes where marker like $1 and 'conflicts' = any(kinds)", [`${markerPrefix(e.repo, n, at)}%`])).rowCount) return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair", why: rep.why, ...(rep.in === undefined ? {} : { in: rep.in }) }))];
  }
  // The threads a fix task was asked to answer: Ship resolves them once that task ended at an earlier head; until then they wait for it.
  const taken = (await q("select head, run = 'ended' as ended, threads, pushed is not null as pushed from fixes where repo = $1 and number = $2 and generation = $3 and threads <> '[]'::jsonb", [repo, n, r.generation])).rows;
  const ids = (rs: Record<string, unknown>[]) => rs.flatMap((x) => z.array(z.number()).catch([]).parse(x.threads));
  // `waiting`: asked of a task that has not ended (a push that came meanwhile is not its answer). An ended task answered its threads
  // only if its push landed (the kernel's receipt).
  const waiting = taken.filter((x) => x.ended !== true);
  const answered = taken.filter((x) => x.ended === true && x.head !== f.head && x.pushed === true);
  // A passing check ends the retry: the next failure gets its own smaller retry first.
  if (f.holds === "pass" && r.carry_head !== null) {
    await q("update adoptions set carry_head = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, carry_head: null };
  }
  const partial = { carry, carryHead: r.carry_head, intentBroken: r.intent_head === f.head ? r.intent_broken : null, intentUnverified: r.intent_unverified, threads: { before: ids(answered), here: waiting.length ? { ids: ids(waiting), ended: waiting.every((x) => x.ended === true) } : null } };
  const facts = leftover ? { ...f, dirty: true } : f;
  const wantedFixes = f.state === "open" ? wantedAll(s, facts, partial) : [];
  // The Ship-filed fixes asked at this head for any of what is wanted now, all ended with nothing pushed: asked again after a backoff.
  const prefix = markerPrefix(e.repo, n, at);
  // Every ended Ship fix at this head, whatever is wanted now: the empty-fix bound counts CI, conflict and intent tasks even when
  // only one of those is wanted again (CI turned green, then a conflict came); the backoff reads the ones that cover what is wanted.
  const endedFixes = wantedFixes.length ? (await q("select (extract(epoch from now() - coalesce(ended_at, at)) * 1000)::float8 as ago, kinds && $5::text[] as wanted, kinds && $7::text[] as counted, kinds && $6::text[] as other from fixes where repo = $1 and number = $2 and head = $3 and generation = $4 and run = 'ended' and marker like 'ship:fix:%'", [repo, n, f.head, r.generation, wantedFixes, wantedFixes.filter((k) => !counted([k])), CAPPED_FIXES])).rows : [];
  const stat = (rows: typeof endedFixes) => (rows.length ? { n: rows.length, agoMs: Math.min(...rows.map((x) => Number(x.ago))) } : null);
  // `counted`: the ended tasks that held CI, conflict or intent work, which the empty-fix bound counts; `rest`: those that held other work.
  const covering = endedFixes.filter((x) => x.wanted === true);
  const heldEnded = endedFixes.filter((x) => x.counted === true).length;
  const fixEnded = covering.length || heldEnded ? { ...(stat(covering) ?? { n: 0, agoMs: Number.MAX_SAFE_INTEGER }), counted: heldEnded, rest: stat(covering.filter((x) => x.other === true)) } : null;
  const asks = (await q("select kind, tries, landed, refused, base_sha, (extract(epoch from now() - at) * 1000)::float8 as age from asks where repo = $1 and number = $2 and head = $3", [repo, n, f.head])).rows;
  const updateAsk = asks.find((a) => a.kind === "update");
  // A fork's review lands once code review began a run at this head (a delivered call whose runs none could start is no review).
  // Read here, in the round, not in the outcome's handler: handlers make no GitHub or module reads.
  const fork = asks.find((a) => a.kind === "fork_review" && a.landed !== true);
  if (fork && (await forkReviewBegan(ctx, repo, n, f.head))) {
    await q("update asks set landed = true where repo = $1 and number = $2 and head = $3 and kind = 'fork_review'", [repo, n, f.head]);
    fork.landed = true;
  }
  const ci = (await q("select count(*)::int as n from fixes where repo = $1 and number = $2 and generation = $3 and 'ci' = any(kinds)", [repo, n, r.generation])).rows[0];
  const book: Book & { stopped: boolean } = {
    stopped: r.state === "stopped",
    head: f.head,
    wakes: r.wakes,
    rounds: r.rounds,
    mergeAsked: r.merge_asked !== null && r.merge_ago !== null ? { head: r.merge_asked, agoMs: r.merge_ago } : null,
    mergeAsks: r.merge_asked === f.head ? r.merge_asks : 0,
    refused: r.refused !== null && r.refused_ago !== null ? { why: r.refused, agoMs: r.refused_ago } : null,
    ciRounds: z.number().catch(0).parse(ci?.n),
    asked: Object.fromEntries(asks.map((a) => [String(a.kind), Number(a.age)])),
    updateBase: typeof updateAsk?.base_sha === "string" ? updateAsk.base_sha : null,
    tries: Object.fromEntries(asks.map((a) => [String(a.kind), Number(a.tries)])),
    landed: Object.fromEntries(asks.map((a) => [String(a.kind), a.landed === true])),
    refusedAsk: Object.fromEntries(asks.filter((a) => typeof a.refused === "string").map((a) => [String(a.kind), String(a.refused)])),
    retargeted: r.retargeted,
    fixEnded,
    publishRefused,
    busy,
    ...partial,
    fork: r.fork,
    needsHandoff: r.needs_handoff,
    headAgeMs: r.head_age,
    regen: r.regen && s.generated?.ci && f.state === "open" ? { workflow: s.generated.ci, run: await workflowRun(ctx, e.repo, f.head, s.generated.ci), ageMs: r.head_age } : null,
  };
  const d = decide(s, book, facts, cfg.paused);
  // A refusal lasts only while Ship's merge policy still lets it ask again: the owner leaving the merge to a person ends it,
  // not just the hourly retry (health.ts reports a refusal as work still under way).
  if (r.refused !== null && (f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge) !== "ready") {
    await q("update adoptions set refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, refused: null };
  }
  if (d.kind === "done") {
    await q("update adoptions set state = 'closed', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return [...out, ...(await closeFixes(q, e, repo, n, f.state === "merged" ? "merged" : "closed"))];
  }
  if (d.kind === "reapprove") {
    // The retry did not carry the approval: dismiss what could not be carried (approval-carry asks those reviewers again), once at
    // this head, and wait for the person's fresh review. A new approval at this head passes the check and the PR goes on.
    const tries = await upsertAsk(q, repo, n, f.head, "dismiss");
    out.push(call(e.position, DISMISS, { repo: e.repo, number: n, head: f.head }, askRef("dismiss", e.repo, n, f.head, tries)));
    return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "reapprove", why: "the approval check could not carry the earlier approval to this head, so a person's fresh review is asked" }, book))];
  }
  if (d.kind === "resolve") {
    // Each open thread resolved by its root comment (a thread already resolved is gone from the list), asked again while one stays open.
    await upsertAsk(q, repo, n, f.head, "resolve");
    // A page a round, so one PR's reply stays small: the rest are resolved by the next asking.
    for (const comment of d.threads.slice(0, RESOLVE_PAGE)) out.push(call(e.position, RESOLVE_THREAD, { repo: e.repo, number: n, comment }));
  }
  if (d.kind === "merge") {
    // The approval check's stored verdict, held to the PR as it stands now, right before the merge or the enqueue is asked: an old
    // green check that no longer matches (a retarget, a dismissal, a changed setting) sends nothing. A repo the module is off for passes.
    const check = await carryVerify(ctx, e.repo, n, f.head, { absentOk: f.holds === "absent" }).catch((err: unknown) => {
      if (isPassCut(err)) throw err;
      return { pass: false, why: `the approval check could not be read: ${err instanceof Error ? err.message : String(err)}` };
    });
    if (!check.pass) return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "carry_unread", why: check.why }, book))];
    // The code host's merge, bound to this head: its own merge rule (the gate this verdict came from) is checked again at
    // intent and right before sending, so Ship makes it as a module write with no agent and no review (`tools.gated`).
    // A refusal's words stay (its note, the fleet's health) while the ask is in flight; its wait is over (`refused_at`).
    await q("update adoptions set merge_asks = case when merge_asked = $3 then merge_asks + 1 else 1 end, merge_asked = $3, merge_asked_at = now(), refused_at = null where repo = $1 and number = $2", [repo, n, f.head]);
    // `ref` names the merge, so how it ended comes back to Ship as its own `call.outcome`. A head GitHub refused to queue as part
    // of a stack is asked through its stack API (the code host sends it as the owner's sign-in), while the verdict still says the
    // merge goes through a queue.
    const stack = r.stack_head === f.head && f.viaQueue;
    out.push(call(e.position, MERGE, { repo: e.repo, number: n, head: f.head, ask: `ship:${e.position}`, stop_label: s.stop_label, ...(stack ? { stack: "merge_queue" } : {}) }, mergeRef(e.repo, n, f.head, stack)));
  }
  if (d.kind === "ask") {
    const tries = await upsertAsk(q, repo, n, f.head, d.ask, d.ask === "update" && f.baseSha !== "" ? f.baseSha : undefined);
    const sent = askEffect(e, n, f, d, tries, s.stop_label);
    if (sent) out.push(sent);
    if (d.ask === "retarget") await q("update adoptions set retargeted = true where repo = $1 and number = $2", [repo, n]);
  }
  if (d.kind === "fix") {
    // A marker is unique per filing of the same fix set at this head, whatever the retry count the decision read (the wanted kinds move).
    const same = markerOf(e.repo, n, at, d.fixes, 0);
    const filed = Number((await q("select count(*)::int as n from fixes where marker = $1 or starts_with(marker, $2)", [same, `${same}:r%`])).rows[0]?.n ?? 0);
    const task = fixTask(e, n, at, d.fixes, Math.max(d.retry, filed), s, f, cfg.codeAgent, d.fixes.includes("conflicts") ? leftover : undefined, r.intent_broken);
    // A conflict fix carries the PR's own change as it stands now (what its merge must keep); a fix of a merge that undid it carries
    // the change from before that merge.
    const intent = d.fixes.includes("conflicts") ? await intentOf(ctx, e.repo, n) : d.fixes.includes("intent") ? r.intent : null;
    const first = await q("insert into fixes (marker, repo, number, head, generation, threads, intent, kinds) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (marker) do nothing returning marker", [task.markers[0], repo, n, f.head, r.generation, JSON.stringify(d.fixes.includes("review") ? f.threads.map((t) => t.comment) : []), intent === null || intent === undefined ? null : JSON.stringify(intent), d.fixes]);
    if (first.rowCount) {
      // The caps count CI, conflict and intent work only (findings are never capped).
      if (counted(d.fixes)) await q("update adoptions set wakes = wakes + 1, rounds = rounds + 1 where repo = $1 and number = $2", [repo, n]);
      // The one smaller retry of the approval check is asked at this head: a later head that still fails is dismissed.
      if (d.fixes.includes("carry")) await q("update adoptions set carry_head = $3 where repo = $1 and number = $2", [repo, n, f.head]);
      out.push(task);
    }
  }
  return [...out, ...(await finish(q, e, n, r, f, s, d, book))];
}

/** A code-made write asked at this head: recorded once, or asked again (one more try, a fresh wait); → its try number. */
async function upsertAsk(q: Query, repo: string, n: number, head: string, kind: Asked, baseSha?: string): Promise<number> {
  const { rows } = await q("insert into asks (repo, number, head, kind, base_sha) values ($1, $2, $3, $4, $5) on conflict (repo, number, head, kind) do update set at = now(), tries = asks.tries + 1, landed = false, refused = null, base_sha = excluded.base_sha returning tries", [repo, n, head, kind, baseSha ?? null]);
  return Number(rows[0]?.tries ?? 1);
}

/** The waits where a person's approval is all that is left: Ship asks GitHub for a relevant reviewer's review there, once at a head. */
const APPROVAL_WAITS = new Set<WaitCode>(["approval", "app_cannot_approve", "reapprove"]);
/**
 * The waits only a person's review ends: the owner is told of one on a fleet PR, since GitHub's own request reaches nobody. In the
 * owner's words, what blocks it and what to do; the wait's `why` is for the page and the status tools.
 */
const TELL_OWNER: Partial<Record<WaitCode, string>> = {
  approval: "needs an approving review before it can merge",
  app_cannot_approve: "needs an approving review before it can merge, and AidenHQ's GitHub App can't give one",
  reapprove: "needs a fresh approving review before it can merge: an earlier approval no longer covers its latest changes",
  carry_person: "can't merge yet: a reviewer asked for changes, so it needs a new approving review once they are made",
};
// The owner may be its author (a task's PR opened with their own token), whom GitHub never lets approve it.
const HOW_TO_APPROVE = "Approve it on GitHub, or ask another reviewer if GitHub won't let you";

/** A review request refusal that re-asking at the same head cannot change: no eligible reviewer, or an App that cannot send it. */
const FINAL_REVIEW_REFUSAL = /nobody fits on |App is not installed on [^,]+, or has not accepted what this write needs|App is not set up, so nothing was filed/;

/**
 * The end of every round: what the PR waits on and when it is next due, stored for the pass, the page and the Fleet Steward. The
 * people of a wait that holds it for a person are told once at a head (a fleet PR's own task hears it unless quiet: its agent's push
 * would cancel an approval; a member's PR gets its author assigned); where a person's approval is all that is left, a review is asked
 * on GitHub, and for a fleet PR the owner is told once at a head if it still waits after TELL_OWNER_AFTER_MS; the status note says
 * what changed.
 */
async function finish(q: Query, e: Ev, n: number, r: Row, f: Facts, s: Settings, d: Decision, book?: Book): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [];
  let decided = d;
  if (d.kind === "wait" && APPROVAL_WAITS.has(d.code) && !f.reviewRequested && f.state === "open") {
    // A review asked at this head is not asked again once GitHub took it or refused it finally; a transient failure is asked again later.
    const ago = book?.asked.review;
    const final = book?.refusedAsk.review !== undefined && FINAL_REVIEW_REFUSAL.test(book.refusedAsk.review);
    const left = ago === undefined ? 0 : book?.landed.review || final ? Infinity : backoff(book?.tries.review ?? 1) - ago;
    if (left <= 0) {
      const tries = await upsertAsk(q, repo, n, f.head, "review");
      out.push(call(e.position, REQUEST_REVIEW, { repo: e.repo, number: n, head: f.head }, askRef("review", e.repo, n, f.head, tries)));
    } else if (book?.refusedAsk.review) decided = { ...d, why: `${d.why} (Ship could not ask for a review: ${book.refusedAsk.review})`, in: Math.min(d.in ?? left, left) };
  }
  // An action starts the wait it is for (kept across its retries, so a wait that never ends still reaches its bound).
  const waiting = decided.kind === "wait" ? decided
    : decided.kind === "ask" || decided.kind === "resolve" ? decided.then
    : decided.kind === "fix" ? { code: "fix_queued" as const, why: "a fix task was filed and its run has not started" }
    : undefined;
  const code = waiting?.code ?? null;
  const w = code ? waitOf(code) : null;
  const owner = w?.owner ?? "ship";
  // A wait is read again at the soonest of when it says, its recheck and its bound, or sooner when an event of its PR or the feed's
  // snapshot (`onState`) shows it changed. Only the kill switch and a repo turned off wait with no deadline.
  const soonest = decided.kind === "wait" ? Math.min(decided.in ?? Infinity, w?.recheck ?? Infinity, w?.bound ?? Infinity) : Infinity;
  const inMs = decided.kind === "wait" ? (Number.isFinite(soonest) ? soonest : null) : decided.kind === "ask" && decided.ask === "settle" ? refusedWait(1) : AFTER_ACTION_MS;
  const sticky = code === "paused" || code === "off" || inMs === null;
  const forOwner = decided.kind === "wait" && f.state === "open" && (r.task !== null || f.published || !member(r)) ? TELL_OWNER[decided.code] : undefined;
  const stored = await q(
    `update adoptions set wait_code = $3, wait_why = $4, wait_since = case when wait_key is distinct from $5 then now() else wait_since end, wait_key = $5
       where repo = $1 and number = $2 returning (extract(epoch from now() - wait_since) * 1000)::float8 as age`,
    // Its own key, so the age the owner is told at never includes another of a person's waits.
    [repo, n, code, waiting?.why ?? null, `${f.head}:${r.generation}:${forOwner ? "owner_review" : owner}`],
  );
  // Once a head, whichever approval wait it is; not while GitHub's merge state is still unknown (`settling`), which clears by itself.
  const untold = forOwner && !f.settling && r.owner_told !== f.head ? forOwner : undefined;
  const tellIn = untold ? TELL_OWNER_AFTER_MS - Number(stored.rows[0]?.age) : Infinity;
  const nextIn = tellIn > 0 ? Math.min(inMs ?? 0, Math.ceil(tellIn)) : (inMs ?? 0);
  await q("update due set next_at = case when $3 then null else now() + $4 * interval '1 millisecond' end where repo = $1 and number = $2", [repo, n, sticky, Math.max(0, Math.round(nextIn))]);
  // A machine's wait past its bound (GitHub's merge state still stale, checks or a fix running long): said on the PR.
  const late = w && w.bound !== null && waiting && Number(stored.rows[0]?.age) > w.bound ? { kind: "late" as const, owner: w.owner, why: waiting.why, head: f.head } : undefined;
  if (decided.kind === "wait" && w?.hold && r.told !== `${f.head}:${decided.code}`) {
    await q("update adoptions set told = $3 where repo = $1 and number = $2", [repo, n, `${f.head}:${decided.code}`]);
    const resumes = w.cap ? "A person lifts it, or a new hand-off resumes it." : decided.code === "fork_handoff" ? "It needs a new hand-off." : decided.code === "intent_unverified" ? "A person checks the merge, or a new hand-off resumes it." : "Push a new commit to it to resume.";
    if (r.task && !w.quiet) out.push({ position: e.position, kind: "comment", task: r.task, body: `Ship holds ${url(e.repo, n)}: ${decided.why}. ${resumes}` });
    else if (!r.task && r.author && !/\[bot\]$/i.test(r.author)) out.push(call(e.position, ASSIGN, { repo: e.repo, number: n, login: r.author }));
  }
  if (untold && tellIn <= 0) {
    await q("update adoptions set owner_told = $3 where repo = $1 and number = $2", [repo, n, f.head]);
    out.push({ position: e.position, kind: "notify", notice: { kind: "decision", text: `${e.repo}#${n} ${untold}. ${HOW_TO_APPROVE}: ${url(e.repo, n)}` } });
  }
  return [...out, ...(await note(q, e, n, r, late ?? decided, s.stop_label))];
}

function askEffect(e: Ev, n: number, f: Facts, d: Extract<Decision, { kind: "ask" }>, tries: number, stop_label: string): Effect | undefined {
  const pr = { repo: e.repo, number: n };
  const { head } = f;
  const ask: Ask = d.ask;
  switch (ask) {
    case "retarget":
      return call(e.position, RETARGET, pr);
    // Named, so GitHub's answer comes back (`onOutcome`): nothing to bring in ends a retargeted PR's wait.
    case "update":
      return call(e.position, UPDATE_BRANCH, { ...pr, head }, askRef("update", e.repo, n, head, tries));
    // Named, so a re-run GitHub refused (or that found nothing to re-run) goes on to the CI fix at once.
    case "rerun":
      return call(e.position, RERUN, { ...pr, head }, askRef("rerun", e.repo, n, head, tries));
    // Named, so only a re-run GitHub took counts as landed.
    case "unwedge":
      return call(e.position, RERUN, { ...pr, head }, askRef("unwedge", e.repo, n, head, tries));
    // A one-off review of the fork's PR (no model is chosen: code review's default), landed once its call delivered.
    case "fork_review":
      return call(e.position, FORK_REVIEW, { pr_url: url(e.repo, n), head }, askRef("fork_review", e.repo, n, head, tries));
    // The App's approving review at this head, named so a refusal ("needs a person") comes back (`onOutcome`).
    case "approve":
      return call(e.position, APPROVE, { ...pr, head, stop_label, ask: `ship:${e.position}` }, askRef("approve", e.repo, n, head, tries));
    // Only the dismissal of the App's earlier approvals: the next round approves afresh, or leaves it to a person.
    case "unapprove":
      return call(e.position, APPROVE, { ...pr, head, dismiss_only: true, ask: `ship:${e.position}` }, askRef("unapprove", e.repo, n, head, tries));
    // Bound to the title it was made from: one a person changed since is left alone.
    case "title":
      return call(e.position, RETITLE, { ...pr, title: d.title ?? "", if_title: f.title });
    // A read again of a PR GitHub has not yet called mergeable: nothing is sent.
    case "settle":
      return undefined;
    default: {
      const never: never = ask;
      return never;
    }
  }
}

/** The status note: a member's PR shows what Ship is doing, a new comment each time it changes (the last one said is remembered
 *  here, so an unchanged status posts nothing, and nothing is ever edited); a fleet PR only what holds it for a person. A note counts
 *  as said only once its post is delivered (`onOutcome`): one that failed is sent again by a later round, one still in flight is not
 *  sent twice. */
async function note(q: Query, e: Ev, n: number, r: Row, d: Parameters<typeof statusLine>[0], stopLabel = "ship:stop"): Promise<Effect[]> {
  // A fleet PR hears only what needs someone: a hold, or a machine's wait running late.
  const held = (d.kind === "wait" && waitOf(d.code).hold === true) || d.kind === "late";
  if (!member(r) && !held) return [];
  // An hourly ask after GitHub's refusal says nothing new: the refusal's own line stands until the merge or a new head, and one
  // whose post failed is sent again by a later round (a retry's own "asked to merge" line would say the wrong thing).
  const refusal = r.refused === null ? undefined : statusLine({ kind: "refused", why: r.refused });
  // The hand-off line once, and again only when Ship works a PR it had said was held or paused.
  const resumed = r.saying === null && (r.said === null || r.said === PAUSED || r.said.startsWith(HELD));
  const decided = d.kind === "merge" && r.refused !== null ? undefined : statusLine(d);
  const line = decided ?? refusal ?? (resumed && member(r) ? statusLine({ kind: "adopted", stopLabel }) : undefined);
  if (!line || line === r.said || line === r.saying) return [];
  const ref = noteRef(e.repo, n);
  await q("update adoptions set saying = $3, saying_ref = $4, saying_at = now() where repo = $1 and number = $2", [e.repo.toLowerCase(), n, line, ref]);
  return [call(e.position, NOTE, { repo: e.repo, number: n, marker: STATUS_MARKER, body: line }, ref)];
}

const mergeRef = (repo: string, n: number, head: string, stack = false) => `merge${stack ? "-stack" : ""}:${repo.toLowerCase()}#${n}@${head}`;
// Each asking of a write has its own ref (its try), so a late answer to an earlier one never settles a later one.
const askRef = (kind: "update" | "rerun" | "unwedge" | "fork_review" | "approve" | "unapprove" | "review" | "dismiss", repo: string, n: number, head: string, tries: number) => `${kind}:${repo.toLowerCase()}#${n}@${head}${tries > 1 ? `~${tries}` : ""}`;
// One ref per send, so a receipt settles only the send it is for, whenever it arrives.
const noteRef = (repo: string, n: number) => `note:${repo.toLowerCase()}#${n}@${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const NoteRef = /^note:([\w.-]+\/[\w.-]+)#(\d+)@[0-9a-f]{16}$/;
const AskRef = /^(update|rerun|unwedge|fork_review|approve|unapprove|review|dismiss):([\w.-]+\/[\w.-]+)#(\d+)@([^\s~]+)(?:~(\d+))?$/;
const MergeRef = /^merge(-stack)?:([\w.-]+\/[\w.-]+)#(\d+)@(\S+)$/;
/** Ship's repair commit at a head, so its outcome finds its repair row. */
const repairRef = (repo: string, n: number, head: string) => `repair:${repo.toLowerCase()}#${n}@${head}`;
const RepairRef = /^repair:([\w.-]+\/[\w.-]+)#(\d+)@(\S+)$/;
/** The quiet duty's close of a PR, so its outcome brings the closing words. */
export const quietCloseRef = (repo: string, n: number) => `quiet-close:${repo.toLowerCase()}#${n}`;
const QuietCloseRef = /^quiet-close:([\w.-]+\/[\w.-]+)#(\d+)$/;
const Outcome = z.object({
  position: z.string(),
  kind: z.literal("call.outcome"),
  body: z.object({ ref: z.string(), tool: z.string(), outcome: z.string(), why: z.string().default("") }).loose(),
});
/** How one of Ship's named writes ended (the kernel's `call.outcome`): recorded at the head it was asked at, and the PR made due,
 *  so the next round decides from it. Nothing here decides a wait. */
export async function onOutcome(q: Query, raw: unknown): Promise<Effect[]> {
  const o = Outcome.safeParse(raw);
  // GitHub's own answer to the request; a recheck that stopped it before sending is asked again on a later round.
  const refused = /^the vendor refused the write(?: \(-?\d+\))?: /;
  if (!o.success) return [];
  const { ref, outcome, why: said } = o.data.body;
  // A status note's post: delivered (or of unknown end, which a repeat could double) makes it said. Any other end keeps the line as
  // said-in-flight, so the status is asked again only once NOTE_WAIT has passed (the next round inside it sends nothing): the PR is
  // due by then, whatever it waits on.
  const nt = NoteRef.exec(ref);
  if (nt) {
    const kept = outcome === "delivered" || outcome === "unknown";
    const was = await q(kept
      ? "update adoptions set said = saying, saying = null, saying_ref = null, saying_at = null where repo = $1 and number = $2 and saying_ref = $3"
      : "update adoptions set saying_ref = null where repo = $1 and number = $2 and saying_ref = $3", [nt[1]!, Number(nt[2]), ref]);
    if (!kept && was.rowCount) await q(`update due set next_at = least(coalesce(next_at, 'infinity'), now() + interval '${NOTE_WAIT}') where repo = $1 and number = $2`, [nt[1]!, Number(nt[2])]);
    return [];
  }
  const k = AskRef.exec(ref);
  if (k) {
    const [kind, repo, n, head, tries] = [k[1]!, k[2]!, Number(k[3]), k[4]!, Number(k[5] ?? 1)];
    // Only the answer to the latest asking of this write at this head settles it.
    const mine = "repo = $1 and number = $2 and head = $3 and kind = $4 and tries = $5";
    const at = [repo, n, head, kind, tries];
    // A re-run that was not made (GitHub refused it, or no red run was left to re-run) is past its grace: the PR is rounded now,
    // and a red head goes on to the CI fix instead of waiting on a re-run that will never come.
    if (kind === "rerun") {
      if (outcome !== "failed" && outcome !== "refused") return [];
      // The red runs changed between the decision and the send (re-run by someone, or another went red): nothing was sent, so the
      // re-run is asked again with the runs as they are now.
      if (/changed since the re-run was decided/.test(said)) {
        const gone = await q(`delete from asks where ${mine} returning kind`, at);
        if (gone.rowCount) await due(q, repo, n);
        return [];
      }
      const moved = await q(`update asks set at = least(at, now() - interval '1 hour') where ${mine} returning kind`, at);
      if (moved.rowCount) await due(q, repo, n);
      return [];
    }
    // A fork's review delivered: the round reads whether code review began its run at this head (and only then is it landed).
    if (kind === "fork_review") {
      if (outcome === "delivered") await due(q, repo, n);
      return [];
    }
    if (outcome === "delivered") {
      await q(`update asks set landed = true where ${mine}`, at);
      return [];
    }
    // The App can't approve (not installed with pull requests write, or it opened the PR itself): a person approves.
    if (kind === "approve") {
      const needs = /(?:the (?:install|checker) App is not installed on [^,]+|is its App's alone[^,]*|needs a person \(([^)]*)\))/.exec(said);
      if (!needs) return [];
      await q(`update asks set refused = $6 where ${mine}`, [...at, `the GitHub App can't approve it (${needs[1] ?? "it isn't installed on this repo with pull requests write"}): a person approves it`]);
      await due(q, repo, n);
      return [];
    }
    // Ship's request for a person's review: its refusal is said on the wait, and only a transient one is asked again later. A dismissal
    // that did not land is asked again later too.
    if (kind === "review" || kind === "dismiss") {
      if (outcome !== "failed" && outcome !== "refused") return [];
      await q(`update asks set refused = $6 where ${mine}`, [...at, said.replace(refused, "").slice(0, 300) || "no reason given"]);
      await due(q, repo, n);
      return [];
    }
    if (kind !== "update" || outcome !== "failed" || !refused.test(said)) return [];
    const why = said.replace(refused, "");
    // A head that moved since brings its own round; nothing new to bring in, or a conflict, is the normal path's.
    if (/expected head sha/i.test(why)) return [];
    if (/no new commits|merge conflict/i.test(why)) await q("update adoptions set retargeted = false where repo = $1 and number = $2 and head = $3", [repo, n, head]);
    else await q(`update asks set refused = $6 where ${mine}`, [...at, `GitHub refused to bring the default branch in: ${why.slice(0, 300)}`]);
    await due(q, repo, n);
    return [];
  }
  // The quiet duty's close landed: its closing words follow.
  const qc = QuietCloseRef.exec(ref);
  if (qc) return outcome === "delivered" ? [call(o.data.position, NOTE, { repo: qc[1]!, number: Number(qc[2]), marker: CLOSED_MARKER, body: "Closing: no activity since the reminder. Reopen it any time." })] : [];
  // A repair commit that wasn't made (refused, or failed) owes no regeneration: its row is done. GitHub's own no is a person's.
  const rp = RepairRef.exec(ref);
  if (rp && (outcome === "failed" || outcome === "refused")) {
    const [repo, n, head] = [rp[1]!, Number(rp[2]), rp[3]!];
    const held = outcome === "failed" && refused.test(said) ? `GitHub refused ship's repair commit: ${said.replace(refused, "").slice(0, 300)}` : null;
    // The code host's own no to what the check kept (the kernel's merge took none of it): the conflicts are the Engineer's.
    const left = outcome === "refused" && /refused: [^\n]*the repair /.test(said) ? said.slice(0, 300) : null;
    await q("update repairs set phase = 'done', held = $4, refused = $5 where repo = $1 and number = $2 and head = $3 and phase = 'apply'", [repo, n, head, held, left]);
    await due(q, repo, n);
    return [];
  }
  if (o.data.body.tool !== MERGE.tool) return [];
  const m = MergeRef.exec(ref);
  if (!m) return [];
  const [asStack, repo, n, head] = [m[1] !== undefined, m[2]!.toLowerCase(), Number(m[3]), m[4]!];
  // A merge GitHub made ends its refusal (the default branch's push that follows is the move, `onGithub`).
  if (outcome === "delivered") {
    await q("update adoptions set refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return [];
  }
  if (outcome === "unknown") return [];
  const row = await adoption(q, repo, n);
  if (row?.state !== "active" || row.head !== head || row.merge_asked !== head) return [];
  // Not sent: the code host's recheck right before sending found the PR no longer ready (a check re-run after the round read it
  // green, a review verdict not in yet), or the write was stopped on its way. The next round reads the PR as it is then, on the
  // same backoff as GitHub's own refusal; never held.
  if (outcome !== "failed" || !refused.test(said)) {
    await q("update adoptions set merge_asked_at = 'epoch' where repo = $1 and number = $2", [repo, n]);
    await q("update due set next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [repo, n, refusedWait(row.merge_asks)]);
    return [];
  }
  const why = said.replace(refused, "").slice(0, 300);
  // GitHub queues a PR that is part of a stack only through its async merge API: the next round (every gate it has: the switch, the
  // approval check, the merge rule) asks at this head that way, as the owner's sign-in.
  if (/part of a stack/i.test(why) && !asStack) {
    await q("update adoptions set stack_head = $3, merge_asked = null, merge_asked_at = null where repo = $1 and number = $2", [repo, n, head]);
    await due(q, repo, n);
    return [];
  }
  // GitHub's no to a merge may lift with no new commit (its merge state caught up, another merge landed first, an App permission
  // granted, a rule changed): the PR stays Ship's, its merge is asked again on a backoff (`refusedWait`, by the asks at this head) or
  // sooner when the default branch moves, and the fleet hears of it while it lasts (health.ts). Its words are said on the PR once each.
  await q("update adoptions set refused = $3, refused_at = now(), merge_asked_at = 'epoch' where repo = $1 and number = $2", [repo, n, why]);
  await q("update due set next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [repo, n, refusedWait(row.merge_asks)]);
  const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
  return note(q, e, n, { ...row, refused: why }, { kind: "refused", why });
}

/** What a PR's intents read of GitHub, once for all of them: its state as the code host reports it, and who of its actors is a member. */
function readsOf(ctx: HostApi, repo: string, n: number): Reads {
  let facts: Promise<Facts> | undefined;
  const members = new Map<string, Promise<boolean>>();
  return {
    facts: () => (facts ??= readFacts(ctx, repo, n)),
    member: (login) => {
      const k = login.toLowerCase();
      const known = members.get(k) ?? isMember(ctx, repo, login);
      members.set(k, known);
      return known;
    },
  };
}

/**
 * One due PR's work in the pass, in its own transaction (`workPass`): its intents in log order with one read of GitHub shared by them,
 * then its round. A row of a repo Ship no longer works is only read for its state, and closed if GitHub says so.
 */
export async function workPr(q: Query, ctx: HostApi, position: string, pr: { repo: string; number: number }, cfg: Cfg, aside?: Query): Promise<Effect[]> {
  const out: Effect[] = [];
  const rd = readsOf(ctx, pr.repo, pr.number);
  // One pass at a time on a PR: a second one waits here, then finds the intents taken and the round not yet due again. The adoption
  // is locked before the schedule, the order every event handler takes them in (a close updates the adoption, then its due row).
  await q("select 1 from adoptions where repo = $1 and number = $2 for update", [pr.repo, pr.number]);
  const held = await q("select next_at <= now() as due from due where repo = $1 and number = $2 for update", [pr.repo, pr.number]);
  const { rows } = await q("select position, body, held, to_json(at) #>> '{}' as at from pending where repo = $1 and number = $2 order by position::bigint for update", [pr.repo, pr.number]);
  if (!rows.length && held.rows[0]?.due !== true) return [];
  const closed = (e: Ev | undefined) => e !== undefined && (e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && (e.data.change === "merged" || e.data.change === "closed")));
  const heldBefore: string[] = [];
  for (const r of rows) {
    const e = parseEvent(r.body);
    // While paused, an adoption or hand-off intent waits for the resume; the rest still lands.
    if (cfg.paused && (r.held === true || (e !== undefined && holdsWhilePaused(e)))) {
      heldBefore.push(String(r.position));
      continue;
    }
    if (e) out.push(...(await onPr(q, rd, e, pr.number, cfg, String(r.at))));
    await q("delete from pending where position = $1 and repo = $2 and number = $3", [r.position, pr.repo, pr.number]);
    // A close supersedes the held adoption or hand-off before it: on resume it must not replay after the close.
    if (cfg.paused && closed(e)) {
      for (const p of heldBefore) await q("delete from pending where position = $1 and repo = $2 and number = $3", [p, pr.repo, pr.number]);
      heldBefore.length = 0;
    }
  }
  // Any held intent left (a reopened PR, a fresh hand-off) keeps the PR due for the resume.
  if (cfg.paused && rows.length && (await q("select 1 from pending where repo = $1 and number = $2 limit 1", [pr.repo, pr.number])).rowCount) await due(q, pr.repo, pr.number, true);
  const row = await adoption(q, pr.repo, pr.number);
  if (cfg.paused) return out.map((x) => ({ ...x, position }));
  // A PR Ship does not hold, its intents taken, is due no more.
  if (!row || row.state === "closed") await q("delete from due where repo = $1 and number = $2", [pr.repo, pr.number]);
  if (!row || row.state === "closed") return out.map((x) => ({ ...x, position }));
  const s = cfg.of(pr.repo);
  const e: Ev = { position, kind: "ship.again", repo: pr.repo, author: "", text: "", bot: false, data: {} };
  if (!s?.enabled) {
    // Ship no longer works this repo: the row is kept only until GitHub says the PR closed.
    const f = await rd.facts();
    if (f.state !== "open") {
      await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [pr.repo, pr.number]);
      out.push(...(await closeFixes(q, e, pr.repo, pr.number, f.state === "merged" ? "merged" : "closed")));
    } else await q("update due set next_at = null where repo = $1 and number = $2", [pr.repo, pr.number]);
    return out.map((x) => ({ ...x, position }));
  }
  out.push(...(await round(q, ctx, e, pr.number, s, cfg, row, aside)));
  return out.map((x) => ({ ...x, position }));
}
