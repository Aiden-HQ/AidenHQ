// Ship's subscriber on the GitHub change feed, the core's task events and its own tick. One event is handled once, by its
// position (`deliveries`): the rows it changes and the effects it owes commit together, so a re-delivery returns exactly
// what the first one did.
//   hand-off   a member's `ship` label or `/ship` comment adopts a PR (a new generation); the stop label, a draft or a close
//              stops it; the fleet's own task PRs and Dependabot's (by the repo's setting) are adopted when opened. A fork's
//              PR is adopted only where its author lets maintainers push.
//   round      an adopted PR's facts decide (round.ts): code-made writes go as Ship's own calls, a fix is a keyed task for the
//              Engineer (box work, one at a time per PR), a green PR is merged through the code host's gated `pr_merge`, a
//              hold tells a person. A member's PR gets a new status note each time its status changes; none is edited.
//   re-round   a fix task that ended, a resync of the repo, or the code host's own PR change rounds the PR again.
//   tick       the daily duties (quiet PRs, the branch sweep) and the PRs waiting on time (duties.ts).
//   work pass  the event handlers are database work only: an event that reads GitHub (an opening, a hand-off, a fix task's start)
//              waits in `pending` with its PR's later events, and every round is put off; the pass (the tick, or `ship.due`, which
//              a handler emits when it left work) handles them with their reads (`drainPending`, then duties.ts `waiting`).
import type { HostApi } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { deliverBatch, deliverEach, retryAtOf, z } from "@aidenhq/core-sdk";
import { repairConflict } from "./repair.ts";
import { APPROVE, ASSIGN, carryVerify, carryWhy, DISMISS, forkReviewBegan, FORK_REVIEW, isMember, MERGE, NOTE, readFacts, RERUN, RESOLVE_THREAD, RETARGET, RETITLE, UPDATE_BRANCH, workflowRun, type Facts } from "./codehost.ts";
import { parseEvent, prsOf, type Ev } from "./events.ts";
import { decide, HELD, PAUSED, REFUSES, refusesWhy, statusLine, wantedAll, type Ask, type Book, type Decision, type Fix } from "./round.ts";
import { effective, type Settings } from "./settings.ts";

export type Query = HostApi["db"]["query"];
export const ENGINEER = "engineer";
/** The status note's marker: code review never reads a note carrying it as an answer. */
const STATUS_MARKER = "aidenhq-ship";
/** The quiet-PR notes: the nudge, and the closing words once the close is confirmed. */
export const QUIET_MARKER = "aidenhq-ship-quiet";
const CLOSED_MARKER = "aidenhq-ship-closed";
/** A fix task's grace after its last activity before it counts as idle, and how long a run that reported no end is believed. */
const IDLE_GRACE = "10 minutes";
const STALE_RUN = "3 hours";
const SHIP_COMMAND = /^\/ship\s*$/;

export type Effect =
  | { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] }
  | { position: string; kind: "call"; connection: string; tool: string; args: Record<string, unknown>; ref?: string | undefined }
  | { position: string; kind: "comment"; task: string; body: string }
  | { position: string; kind: "close_marked"; markers: string[]; body: string }
  | { position: string; kind: "emit"; event: string; body: Record<string, never> };
const Stored = z.array(z.union([
  z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string(), title: z.string(), body: z.string(), markers: z.array(z.string()) }),
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional() }),
  z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }),
  z.object({ position: z.string(), kind: z.literal("close_marked"), markers: z.array(z.string()), body: z.string() }),
]));
export const call = (position: string, t: { connection: string; tool: string }, args: Record<string, unknown>, ref?: string): Effect => ({ position, kind: "call", connection: t.connection, tool: t.tool, args, ...(ref ? { ref } : {}) });

const Value = z.object({ value: z.unknown(), rev: z.number().optional() }).optional();
/** Ship's settings from one read: the values, and the revisions they are at (a change computed from them is pinned to those). */
export async function readConfig(ctx: HostApi): Promise<{ raw: unknown; paused: boolean; fleet: string[]; revs: Record<string, number> }> {
  const got = z.record(z.string(), Value).parse(await ctx.host("settings.read", { keys: ["ship", "ship_paused", "ship_fleet", "github_fleet_org"] }));
  // The fleet's own repos are Ship's with no entry: the agents org (the github module's `github_fleet_org`, whose repos the change feed watches), and what the owner lists.
  const text = (key: string) => z.string().trim().min(1).catch("").parse(got[key]?.value);
  const own = text("github_fleet_org") ? [`${text("github_fleet_org")}/*`] : [];
  return { raw: got.ship?.value, paused: got.ship_paused?.value === true, fleet: [...z.array(z.string()).catch([]).parse(got.ship_fleet?.value), ...own], revs: Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v?.rev ?? 0])) };
}
export type Cfg = Awaited<ReturnType<typeof readConfig>>;

const RowSchema = z.object({
  state: z.enum(["active", "stopped", "held", "closed"]),
  via: z.string(),
  head: z.string(),
  generation: z.number(),
  wakes: z.number(),
  rounds: z.number(),
  merge_asked: z.string().nullable(),
  stack_head: z.string().nullable(),
  merge_asks: z.number(),
  merge_recent: z.boolean(),
  settling: z.boolean(),
  fork: z.boolean(),
  can_modify: z.boolean(),
  task: z.string().nullable(),
  author: z.string().nullable(),
  said: z.string().nullable(),
  saying: z.string().nullable(),
  held_kind: z.enum(["cap", "stall", "fork"]).nullable().catch(null),
  retargeted: z.boolean(),
  base: z.string().nullable(),
  carry_head: z.string().nullable(),
  held_for: z.string().nullable(),
  held_why: z.string().nullable(),
  regen: z.boolean(),
  refused: z.string().nullable(),
  head_age: z.number(),
  handed_at: z.string(),
});
type Row = z.infer<typeof RowSchema>;
// A merge asked this recently is waited for; after it the ask is made again at the same head (a refusal such as a pending gate is
// definite and must not skip the PR for good, and the code host's merge is bound to the head, so a repeat after a merge does nothing).
export const MERGE_WAIT = "10 minutes";
/** How long after a merge at a head was refused (by GitHub, or by its own recheck before sending) it is asked again: doubling
 *  with each ask at that head from a minute, at most an hour. A refusal is often GitHub's merge state catching up after the base
 *  moved, or two merges landing at once ("base branch was modified"): the next ask a minute later merges it. */
/** How long GitHub may not call a PR Ship finds green mergeable before it is said loudly. */
const SETTLE_LOUD = "15 minutes";
const refusedWait = (asks: string) => `least(60, power(2, least(greatest(${asks} - 1, 0), 6)))::int * interval '1 minute'`;
// A status note sent and not yet heard delivered holds back a repeat of itself this long; after it the next round sends it again.
const NOTE_WAIT = "10 minutes";
async function adoption(q: Query, repo: string, number: number): Promise<Row | undefined> {
  const r = (await q(`select state, via, head, generation, wakes, rounds, merge_asked, stack_head, merge_asks, coalesce(merge_asked_at > now() - interval '${MERGE_WAIT}', false) as merge_recent, settling_since is not null as settling, fork, can_modify, task, author, said, case when saying_at > now() - interval '${NOTE_WAIT}' then saying end as saying, held_kind, retargeted, base, carry_head, held_for, held_why, regen, refused, (extract(epoch from now() - head_at) * 1000)::float8 as head_age, to_json(at) #>> '{}' as handed_at from adoptions where repo = $1 and number = $2`, [repo, number])).rows[0];
  return r ? RowSchema.parse(r) : undefined;
}

/** One task per head and hand-off generation (a new hand-off may ask again), and none while an earlier one is at work: the marker names every fix it covers. */
const markerPrefix = (repo: string, n: number, at: { head: string; generation: number }) => `ship:fix:${repo.toLowerCase()}#${n}:${at.head}:g${at.generation}:`;
const markerOf = (repo: string, n: number, at: { head: string; generation: number }, fixes: Fix[]) => `${markerPrefix(repo, n, at)}${fixes.join("+")}`;
const url = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const WORDS: Record<Fix, string> = {
  conflicts: "it conflicts with its base branch: merge the base in and resolve the conflicts",
  ci: "its checks are failing (re-running them did not help): read the failing runs, fix the cause and push",
  review: "members' review comments or code review's findings are unanswered: address each and reply",
  carry: "the approval check could not carry a person's approval to this head: redo the change made since the approval as small as it can be, keeping only what the approved change and merging need (and no new behaviour), then push",
};

function fixTask(e: Ev, n: number, at: { head: string; generation: number }, fixes: Fix[], s: Settings, f: Facts, words?: string): Extract<Effect, { kind: "create_task" }> {
  const { head } = at;
  const guard = s.protected.length ? ` Do not change these paths: ${s.protected.join(", ")}.` : "";
  // The repo's generated paths take the base side in a conflict and are made again, not merged by hand.
  const gen = fixes.includes("conflicts") && s.generated?.globs.length ? ` Generated paths (${s.generated.globs.join(", ")}) take the base side; ${s.generated.ci ? `the ${s.generated.ci} workflow makes them again on the pushed head` : s.generated.command ? `then run \`${s.generated.command}\` to make them again` : "make them again with the repo's generator"}.` : "";
  const parts = fixes.map((x) => (x === "conflicts" ? (words ?? `${WORDS.conflicts}.${gen}`) : `${WORDS[x]}.`));
  return {
    position: e.position,
    kind: "create_task",
    agent: ENGINEER,
    title: `Ship: fix ${fixes.join(" and ")} on ${e.repo}#${n}`,
    // Everything blocking at this moment is one task, so one push carries it. After Ship's own repair, the words say what it
    // left (they name the generated files too).
    body: `Ship works ${url(e.repo, n)} (head ${head}): ${parts.join(" Also, ")}${fixes.includes("review") && f.threads.length ? ` Review threads still open (root comment ids): ${f.threads.map((t) => t.comment).join(", ")}. Reply on each; Ship resolves them after your push.` : ""} Check the branch out and publish to that same branch with \`aidenhq publish\`; do not open a new PR. Follow your ship skill.${guard}`,
    markers: [markerOf(e.repo, n, at, fixes)],
  };
}

/** Hand a PR to Ship: a new generation, with its counters and asks reset. `pr`: the PR as the code host read it (its author,
 *  and a fork's head); without it the author is the opening event's own. */
async function adopt(q: Query, e: Ev, n: number, via: string, by: string | null, pr?: Facts): Promise<void> {
  const author = pr ? pr.author || null : e.kind === "pull_request.opened" && e.author ? e.author : null;
  await q(
    `insert into adoptions (repo, number, state, via, head, handed_by, author, fork, can_modify, head_repo, task) values ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (repo, number) do update set state = 'active', via = excluded.via, handed_by = excluded.handed_by, generation = adoptions.generation + 1, head = excluded.head, regen = false, carry_head = null, held_for = null,
       wakes = 0, rounds = 0, merge_asked = null, refused = null, refused_at = null, settling_since = null, held_why = null, held_kind = null, said = null, saying = null, saying_ref = null, saying_at = null, at = now(), fork = excluded.fork or adoptions.fork,
       can_modify = excluded.can_modify, head_repo = coalesce(excluded.head_repo, adoptions.head_repo), author = coalesce(excluded.author, adoptions.author), task = coalesce(excluded.task, adoptions.task)`,
    [e.repo.toLowerCase(), n, via, e.data.head ?? "", by, author, pr?.fork === true, pr?.fork === true && pr.canModify, pr?.fork ? pr.headRepo : null, pr?.task ?? null],
  );  // A new hand-off tries again each code-made write a hold may have come from (one that did not land); the head's one re-run stays spent, and so does a landed fork review (the head has been reviewed).
  await q("delete from asks where repo = $1 and number = $2 and kind <> 'rerun' and not (kind = 'fork_review' and landed)", [e.repo.toLowerCase(), n]);
}

/** A member's hand-off, judged on the PR as the code host reads it now (a label or comment event says nothing of a fork, and
 *  its author is the member who handed it over): a fork's PR is adopted only where its author lets maintainers push; else a
 *  note says why. */
async function handOff(q: Query, ctx: HostApi, e: Ev, n: number, via: string, by: string): Promise<Effect[]> {
  const f = await readFacts(ctx, e.repo, n);
  if (!f.fork || f.canModify) {
    await adopt(q, e, n, via, by, f);
    return [];
  }
  return [call(e.position, NOTE, { repo: e.repo, number: n, marker: STATUS_MARKER, body: "Ship can't work on this pull request: its branch is in a fork whose author doesn't let maintainers push to it. Turn on \"Allow edits by maintainers\" and hand it over again." })];
}

// Dependabot by its login and GitHub's bot mark; a person's login can't end in `[bot]`.
const isDependabot = (e: Ev) => e.bot && e.author.toLowerCase().startsWith("dependabot");
const AUTHORED = new Set(["pull_request.synchronize", "issue_comment.created", "pull_request_review_comment.created"]);

/** The quiet-PR bookkeeping: a person's open PR (no bot's, no fleet task's), and when its author last did anything. */
async function watch(q: Query, e: Ev, n: number, fleet: boolean): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  // Either word of the close (the code host's own, or the feed's) ends the watch; only a close the quiet duty asked for gets the closing words.
  if (e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && e.data.change === "closed")) {
    const quiet = (await q("delete from watched where repo = $1 and number = $2 returning closing_at", [repo, n])).rows[0]?.closing_at != null;
    return quiet ? [call(e.position, NOTE, { repo: e.repo, number: n, marker: CLOSED_MARKER, body: "Closing: no activity since the reminder. Reopen it any time." })] : [];
  }
  // A reopened PR starts a fresh quiet period (its row went when it closed).
  if ((e.kind === "pull_request.opened" || e.kind === "pull_request.reopened") && !e.bot && !fleet) {
    await q("insert into watched (repo, number, author, draft, activity) values ($1, $2, $3, $4, now()) on conflict do nothing", [repo, n, e.author.toLowerCase(), e.data.draft === true]);
  } else if (e.kind === "pull_request.converted_to_draft" || e.kind === "pull_request.ready_for_review") {
    await q("update watched set draft = $3 where repo = $1 and number = $2", [repo, n, e.kind === "pull_request.converted_to_draft"]);
  } else if (AUTHORED.has(e.kind)) {
    await q("update watched set activity = now(), nudged_at = null, nudge_head = null, closing_at = null, close_by = null where repo = $1 and number = $2 and author = $3", [repo, n, e.author.toLowerCase()]);
  }
  return [];
}

type CloseHow = "merged" | "closed" | "handed back";
const CLOSE_WORDS: Record<CloseHow, string> = { merged: "merged", closed: "closed without being merged", "handed back": "handed back" };

/** A closed PR's open fix tasks end in code (the kernel closes the tasks Ship filed and stops their computers): an agent is
 *  never woken to close its own. By marker, so a fix whose task Ship has not heard of yet ends too. The task that opened the
 *  PR is told what the close means (no effect closes another agent's task). */
async function closeFixes(q: Query, e: Ev, repo: string, n: number, how: CloseHow): Promise<Effect[]> {
  const { rows } = await q("update fixes set ended = true where repo = $1 and number = $2 and not ended returning marker", [repo, n]);
  const markers = rows.map((r) => String(r.marker)).sort();
  const what = how === "handed back" && e.data.actor ? `handed back by @${e.data.actor}` : CLOSE_WORDS[how];
  const body = `${url(e.repo, n)} was ${what}: nothing is left to fix on it.`;
  // The kernel takes up to 20 markers an effect.
  const out: Effect[] = Array.from({ length: Math.ceil(markers.length / 20) }, (_, i) => ({ position: e.position, kind: "close_marked" as const, markers: markers.slice(i * 20, i * 20 + 20), body }));
  // The opener's task is told once, and only when the PR ended: a hand-back to a person leaves it be.
  const opener = how === "handed back" ? [] : (await q("with was as (select task from adoptions where repo = $1 and number = $2 and task is not null for update) update adoptions a set task = null from was where a.repo = $1 and a.number = $2 returning was.task", [repo, n])).rows;
  // A close without a merge did not land the opener's change, so its task is not done (a replacement PR may still carry it).
  const openerBody = how === "merged" ? `${url(e.repo, n)} was merged: nothing is left to fix on it.` : `${url(e.repo, n)} was ${what}: its change has not landed, so this task is not done.`;
  return [
    ...out,
    ...opener.map((r) => ({ position: e.position, kind: "comment" as const, task: String(r.task), body: openerBody })),
  ];
}

/** Whether handling this event reads GitHub: it then waits in `pending` for the work pass, never read in the event path. */
function reads(e: Ev, s: Settings | null): boolean {
  if (e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" || (e.kind === "codehost.pr_changed" && e.data.change === "opened")) return true;
  if (!s?.enabled) return false;
  if (e.kind === "pull_request.labeled" || e.kind === "pull_request.unlabeled") return e.data.label === "ship";
  return e.kind === "issue_comment.created" && SHIP_COMMAND.test(e.text.split("\n")[0] ?? "");
}

/** One PR's part of a change-feed event. Its own changes are made here; its round is the work pass's (the PR is put off, first in line). */
async function onPr(q: Query, ctx: HostApi, e: Ev, n: number, cfg: Cfg): Promise<Effect[]> {
  // A fleet task PR is the one the code host recorded a task opening (never the feed's footer-based author_kind).
  // So is a PR the kernel opened for the owner's own app code (its publication, recorded before the PR opened): the install's own, with no task.
  const opening = e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" || (e.kind === "codehost.pr_changed" && e.data.change === "opened") ? await readFacts(ctx, e.repo, n) : undefined;
  const ours = opening !== undefined && (opening.task !== null || opening.published);
  const said = await watch(q, e, n, ours);
  // Paused, nothing is adopted and no round runs, but stops, drafts, closes and reopens still land, so a resume starts from the PR as it is.
  const adopting = !cfg.paused;
  const s = effective(cfg.raw, e.repo, cfg.fleet);
  // A repo Ship is off for records nothing and files nothing (the quiet-PR watch above still runs).
  if (!s?.enabled) return said;
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [...said];
  let row = await adoption(q, repo, n);
  const stopLabel = s.stop_label;
  const closed = e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && (e.data.change === "merged" || e.data.change === "closed"));
  if (closed) {
    if (row) await q("update adoptions set state = 'closed', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return [...out, ...(await closeFixes(q, e, repo, n, e.data.merged === true || e.data.change === "merged" ? "merged" : "closed"))];
  }
  switch (e.kind) {
    case "pull_request.opened":
      if (!adopting) break;
      if (ours) {
        // Adopted already by the code host's word that it opened (below): its opening adds nothing.
        if (!row) await adopt(q, e, n, "task", null, opening);
      } else if (isDependabot(e) && s.dependabot !== "off") {
        await adopt(q, e, n, "dependabot", null);
        if (s.dependabot === "all") {
          // Kept with the fixes, so the task filed under it is one the push gate lets push to the PR.
          const marker = `ship:dependabot:${repo}#${n}`;
          const g = (await adoption(q, repo, n))?.generation ?? 1;
          if ((await q("insert into fixes (marker, repo, number, head, generation, filed) values ($1, $2, $3, $4, $5, true) on conflict do nothing returning marker", [marker, repo, n, e.data.head ?? "", g])).rowCount)
            out.push({ position: e.position, kind: "create_task", agent: ENGINEER, title: `Ship: take the Dependabot bump ${e.repo}#${n}`, body: `Dependabot opened ${url(e.repo, n)}. Follow your dependabot skill to get it green and published.`, markers: [marker, `dependabot:${repo}/${n}`] });
        }
      } else if (s.handoff === "all" && !e.bot && e.data.fork !== true) await adopt(q, e, n, "label", e.author);
      break;
    case "codehost.pr_changed":
      // The code host's word that the kernel opened this PR for the owner's app code: adopted now, whether or not the feed's own opening comes.
      if (e.data.change === "opened" && adopting && ours && !row) await adopt(q, e, n, "task", null, opening);
      break;
    case "pull_request.labeled": {
      const label = e.data.label ?? "";
      if (label === "ship" && adopting && s.handoff !== "none" && !(await isStopped(q, repo, n)) && (await isMember(ctx, e.repo, e.data.actor ?? ""))) out.push(...(await handOff(q, ctx, e, n, "label", e.data.actor ?? "")));
      else if (label === stopLabel && row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    }
    case "pull_request.unlabeled":
      if (e.data.label === stopLabel && row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      // A member taking `ship` off hands the PR back (legacy): the adoption ends and its fix tasks are told, until a fresh hand-off
      // adopts it again as a new generation. A task's own PR stays its task's.
      else if (e.data.label === "ship" && row && row.state !== "closed" && row.via !== "task" && row.task === null && !e.bot && (await isMember(ctx, e.repo, e.data.actor ?? ""))) {
        await q("update adoptions set state = 'closed', held_for = 'handback', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
        return [...out, ...(await closeFixes(q, e, repo, n, "handed back"))];
      }
      break;
    case "issue_comment.created":
      // A member is a collaborator with write access, as for the label (the feed's `owner` also counts members without it).
      // `/ship` alone on the comment's first line (legacy): a sentence that starts with it hands nothing over.
      if (SHIP_COMMAND.test(e.text.split("\n")[0] ?? "") && adopting && s.handoff !== "none" && !e.bot && !(await isStopped(q, repo, n)) && (await isMember(ctx, e.repo, e.author))) out.push(...(await handOff(q, ctx, e, n, "comment", e.author)));
      break;
    case "pull_request.converted_to_draft":
      if (row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    case "pull_request.ready_for_review":
      if (row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    case "pull_request.reopened":
      // A PR handed back stays handed back across a close and reopen: only a fresh hand-off takes it again.
      if (row?.state === "closed" && row.held_for !== "handback") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    default:
  }
  row = await adoption(q, repo, n);
  if (cfg.paused || !row || row.state === "closed") return out;
  // Each event's own change (a hand-off, a stop, a close) is made above; the round is the PR's, read as it is then by the work pass
  // (a held one too: its round may resume it). Several events before the pass are one round.
  await defer(q, repo, n);
  return out;
}

/** The PR is due a round, first in line for the work pass. */
const defer = (q: Query, repo: string, n: number) => q(`update adoptions set rounded_at = ${PUT_OFF} where repo = $1 and number = $2`, [repo.toLowerCase(), n]);

// A stop label that is on the PR keeps a `ship` label from adopting it: the stop wins until someone removes it.
async function isStopped(q: Query, repo: string, n: number): Promise<boolean> {
  return (await q("select 1 from adoptions where repo = $1 and number = $2 and state = 'stopped'", [repo, n])).rowCount > 0;
}

/** The `rounded_at` of a PR whose round a call had no room for: older than any real round, so the tick takes it first (a held or
 *  stopped one too, which the tick otherwise leaves alone). */
export const PUT_OFF = "'epoch'::timestamptz";
/** The part of a subscriber call a round may not start in: one round's reads fit in it, and so does the commit after the last. */
const ROUND_RESERVE_MS = 15_000;
/** Whether this call has room to start another round. */
const roomFor = (ctx: HostApi) => ctx.call.deadline() - Date.now() > ROUND_RESERVE_MS;

const member = (r: Row) => r.via === "label" || r.via === "comment";

/** One round of an adopted PR: read its facts, decide, and return what Ship owes for it. */
export async function round(q: Query, ctx: HostApi, e: Ev, n: number, s: Settings, cfg: Cfg, row: Row): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  // Members' comments count from the hand-off; the PR author's own and the repo's automation accounts never do.
  const read: Facts = await readFacts(ctx, e.repo, n, { since: new Date(row.handed_at).toISOString(), ...(row.author ? { author: row.author } : {}), ignore: s.ignore_authors });
  // A failed approval check that the module no longer enforces (turned off, observing, not installed: it says pass) is an old result, not work.
  const retired = read.holds === "fail" && (await carryVerify(ctx, e.repo, n, read.head, { absentOk: true }).catch(() => ({ pass: false }))).pass;
  const f: Facts = retired ? { ...read, holds: "absent", threads: [] } : read;
  let r = row;
  // The branch the PR is on and the task that opened it, for the push gate's `codehost:facts` question (asked by branch); its
  // author as GitHub says (who a hold assigns and whose comments ask nothing), never who handed it over.
  await q(
    "update adoptions set head_ref = $3, task = coalesce($4, task), author = coalesce(nullif($5, ''), author), head_repo = coalesce($6, head_repo), can_modify = $7, fork = fork or $8, rounded_at = now() where repo = $1 and number = $2",
    [repo, n, f.headRef, f.task, f.author, f.headRepo, f.canModify, f.fork],
  );
  r = { ...r, fork: r.fork || f.fork, can_modify: f.canModify, author: f.author || r.author, task: r.task ?? f.task };
  const out: Effect[] = [];
  if (f.head !== r.head) {
    // A fork's new commit is its author's: it needs a new hand-off.
    // (An adoption recorded before its head was known has none to compare.)
    // Ship pushes nothing to a fork: any new head of a fork's PR is its author's.
    // A head made by a conflict fix, on a repo whose generated paths a workflow makes again, waits for that workflow's run.
    // A head made by a conflict fix or by Ship's repair (which took the base side of the files CI makes again).
    const regen =
      Boolean(s.generated?.ci) &&
      r.head !== "" &&
      (await q(
        "select 1 from fixes where repo = $1 and number = $2 and head = $3 and (marker like '%:conflicts' or marker like '%:conflicts+%') union all select 1 from repairs where repo = $1 and number = $2 and head = $3 and phase = 'apply' and plan->>'ci_regenerates' = 'true'",
        [repo, n, r.head],
      )).rowCount > 0;
    // Whatever hold the PR was under: the generic resume below takes a new head, but a fork's new commit is its author's and needs
    // a fresh hand-off, so a held fork is checked here too (a fork hold itself already says it).
    if (r.fork && r.head !== "" && f.state === "open" && (r.state === "active" || (r.state === "held" && r.held_kind !== "fork"))) return hold(q, e, n, r, { kind: "hold", hold: "fork", why: "a new commit came from the fork, so it needs a new hand-off" }, out);
    // A new head starts its own counters, and resumes a PR held by a cap or a stalled fix; a retargeted PR's new head has its base.
    await q("update adoptions set head = $3, head_at = now(), regen = $4, retargeted = false, wakes = 0, merge_asked = null, merge_asked_at = null, refused = null, refused_at = null, settling_since = null, state = case when state = 'held' and held_kind in ('cap', 'stall') and held_for is distinct from 'reapprove' then 'active' else state end, held_kind = case when state = 'held' and held_kind in ('cap', 'stall') and held_for is distinct from 'reapprove' then null else held_kind end, held_for = case when state = 'held' and held_kind in ('cap', 'stall') and held_for is distinct from 'reapprove' then null else held_for end where repo = $1 and number = $2", [repo, n, f.head, regen]);
    r = (await adoption(q, repo, n)) ?? r;
  }
  // The PR moved onto another base (a retarget, by anyone): CI tested its old one, so the new base is brought in first (the branch
  // update's new head runs CI), as after Ship's own retarget. The first base seen is only recorded.
  if (f.state === "open" && f.base && r.base !== f.base) {
    const moved = r.base !== null;
    await q("update adoptions set base = $3, retargeted = retargeted or $4 where repo = $1 and number = $2", [repo, n, f.base, moved]);
    // An update asked at this head before the move (or before a second move) brought another base in: the new one is asked afresh.
    if (moved) await q("delete from asks where repo = $1 and number = $2 and head = $3 and kind = 'update'", [repo, n, f.head]);
    r = { ...r, base: f.base, retargeted: r.retargeted || moved };
  }
  // A hold on the code host's refusal lifts once it no longer refuses at that head (a change request dismissed, a rule changed).
  // A verdict that still fails for a new reason is lifted too, so the round re-decides and the PR says its current blocker.
  // Work that arrived at this head (a conflict, a red required check, a member's comment, a finding, an open thread) is still
  // Ship's to fix.
  if (r.state === "held" && r.held_kind === "stall" && r.held_why?.startsWith(REFUSES) && f.state === "open" && f.head === r.head) {
    const why = refusesWhy(f.verdict.why);
    const work =
      (f.dirty && s.fix.includes("conflicts")) ||
      (f.checks.state === "red" && f.checks.complete && s.fix.includes("ci")) ||
      ((f.member_comments > 0 || f.open_findings > 0 || f.threads.length > 0) && s.fix.includes("review"));
    if (f.verdict.do !== "fail" || why !== r.held_why || work) {
      await q("update adoptions set state = 'active', held_kind = null, held_why = null where repo = $1 and number = $2", [repo, n]);
      r = { ...r, state: "active", held_kind: null, held_why: null };
    }
  }
  // A fork whose author stopped letting maintainers push: Ship can't work it.
  if (r.fork && !f.canModify && f.state === "open" && r.state === "active") return hold(q, e, n, r, { kind: "hold", hold: "fork", why: "its fork no longer lets maintainers push" }, out);
  // A PR held for a person's fresh review resumes once an approval lands at the same head and the approval check passes it.
  if (r.state === "held" && r.held_for === "reapprove" && f.state === "open" && f.approved && f.holds === "pass" && f.head === r.head) {
    await q("update adoptions set state = 'active', held_for = null, held_kind = null, held_why = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, state: "active", held_for: null, held_kind: null };
  }
  const at = { head: f.head, generation: r.generation };
  // A task the kernel refused to create (no enabled Engineer) would keep the PR waiting forever: drop it so the fix is asked again.
  const dropped = await q("delete from fixes where repo = $1 and number = $2 and filed and task is null and not ended and at < now() - interval '10 minutes' returning marker", [repo, n]);
  // Filing the fix spent a wake and a round; a row no task ever linked must give them back, so its retry is not judged on the cap.
  if (dropped.rowCount) {
    await q("update adoptions set wakes = greatest(wakes - $1, 0), rounds = greatest(rounds - $1, 0) where repo = $2 and number = $3", [dropped.rowCount, repo, n]);
    r = (await adoption(q, repo, n)) ?? r;
  }
  // A fix task that is idle (no run at work, none lately started or ended) can make no progress, so it must not keep the PR waiting
  // (an agent's task stays open between wake-ups and nothing wakes it): it ends in code, and the PR is asked afresh. A run that
  // never reported its end counts as idle after `STALE_RUN`. The threads it was asked are no answer: they stay open for the next fix.
  if (f.state === "open") {
    const idle = await q(`update fixes set ended = true, working = false, threads = '[]'::jsonb where repo = $1 and number = $2 and filed and not ended and task is not null and ran and at < now() - interval '${IDLE_GRACE}' and (not working or at < now() - interval '${STALE_RUN}') returning marker`, [repo, n]);
    if (idle.rowCount) out.push({ position: e.position, kind: "close_marked", markers: idle.rows.map((x) => String(x.marker)).slice(0, 20), body: `Ship ended this task: it was idle and ${url(e.repo, n)} needs its fix asked afresh at the PR's head.` });
  }
  // One fix at a time on a PR's branch, whatever it covers and at whatever head or hand-off it was asked (any push moves the head).
  // A row with no task yet is the brief window of its create; only a row Ship filed counts, never an import (not `filed`), and a
  // task with no run at work counts only in its grace.
  const busy = (await q(`select 1 from fixes where repo = $1 and number = $2 and filed and not ended and (task is null or not ran or working or at > now() - interval '${IDLE_GRACE}')`, [repo, n])).rowCount > 0;
  // A conflict gets Ship's own repair first (src/repair.ts): no agent and no review. The Engineer gets what it leaves.
  let leftover: string | undefined;
  // A stacked PR moves onto the default branch first: its conflicts are repaired against the base it ends on.
  if (!busy && r.state === "active" && f.state === "open" && !cfg.paused && !r.fork && !f.draft && !f.retarget && !f.labels.includes(s.stop_label) && s.fix.includes("conflicts")) {
    const rep = await repairConflict(q, ctx, { repo: e.repo, number: n, head: f.head, generation: r.generation, dirty: f.dirty }, s);
    if (rep.kind === "apply") return [...out, { position: e.position, kind: "call", ...rep.call, ref: repairRef(e.repo, n, f.head) }];
    if (rep.kind === "hold") return hold(q, e, n, r, { kind: "hold", hold: "stall", why: rep.why }, out);
    if (rep.kind === "engineer") leftover = rep.why;
    // While the repair runs, a conflicting PR waits for it; once its words went to the Engineer, the round goes on as usual.
    else if (f.dirty && !(await q("select 1 from fixes where marker like $1", [`${markerPrefix(e.repo, n, at)}conflicts%`])).rowCount) return [...out, ...(await note(q, e, n, r, { kind: "idle", why: rep.why }))];
  }
  // What the approval check says while it fails, and whether a review fix was already asked in this hand-off (its threads are then Ship's to resolve).
  const carry = f.holds === "fail" ? await carryWhy(ctx, e.repo, n, f.head).catch(() => null) : null;
  // The threads a fix task was asked to answer: Ship resolves them once that task ended at an earlier head; until then they wait for it.
  const taken = (await q("select head, ended, threads from fixes where repo = $1 and number = $2 and generation = $3 and threads <> '[]'::jsonb", [repo, n, r.generation])).rows;
  const ids = (rs: Record<string, unknown>[]) => rs.flatMap((x) => z.array(z.number()).catch([]).parse(x.threads));
  // `waiting`: asked at this head, or by a task that has not ended (a push that came meanwhile is not its answer).
  const waiting = taken.filter((x) => x.head === f.head || x.ended !== true);
  // A passing check ends the retry: the next failure gets its own smaller retry first.
  if (f.holds === "pass" && r.carry_head !== null) {
    await q("update adoptions set carry_head = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, carry_head: null };
  }
  const partial = { carry, carryHead: r.carry_head, threads: { before: ids(taken.filter((x) => x.head !== f.head && x.ended === true)), here: waiting.length ? { ids: ids(waiting), ended: waiting.every((x) => x.ended === true) } : null } };
  const wantedFixes = f.state === "open" ? wantedAll(s, leftover ? { ...f, dirty: true } : f, partial) : [];
  // A Ship-filed task asked at this head for any of what is wanted now: waited for, or ended with nothing pushed (a kind no task
  // covers is asked for). An imported row's task may have closed before the import, so it never makes the round wait.
  const asked = wantedFixes.length ? (await q("select marker, ended from fixes where repo = $1 and number = $2 and head = $3 and generation = $4 and filed and marker like 'ship:fix:%'", [repo, n, f.head, r.generation])).rows : [];
  const covering = asked.filter((x) => String(x.marker).slice(markerPrefix(e.repo, n, at).length).split("+").some((k) => wantedFixes.some((w) => w === k)));
  const fixRow = busy ? { ended: false } : covering.length ? { ended: covering.every((x) => x.ended === true) } : undefined;
  const asks = (await q("select kind, tries, landed, (extract(epoch from now() - at) * 1000)::float8 as age from asks where repo = $1 and number = $2 and head = $3", [repo, n, f.head])).rows;
  const ci = (await q("select count(*)::int as n from fixes where repo = $1 and number = $2 and generation = $3 and marker ~ ':(\\w+\\+)*ci(\\+\\w+)*$'", [repo, n, r.generation])).rows[0];
  const book: Book = {
    state: r.state,
    head: f.head,
    wakes: r.wakes,
    rounds: r.rounds,
    // A settle's wait is no merge ask: a read that finds the PR ready merges it at once.
    mergeAsked: r.merge_recent && !r.settling ? r.merge_asked : null,
    settleWait: r.merge_recent && r.settling && r.merge_asked === f.head,
    ciRounds: z.number().catch(0).parse(ci?.n),
    asked: Object.fromEntries(asks.map((a) => [String(a.kind), Number(a.age)])),
    tries: Object.fromEntries(asks.map((a) => [String(a.kind), Number(a.tries)])),
    landed: Object.fromEntries(asks.map((a) => [String(a.kind), a.landed === true])),
    retargeted: r.retargeted,
    fixAsked: fixRow ? { ended: fixRow.ended === true } : null,
    busy,
    ...partial,
    fork: r.fork,
    headAgeMs: r.head_age,
    heldFor: r.held_for,
    heldWhy: r.held_why,
    regen: r.regen && s.generated?.ci && f.state === "open" ? { workflow: s.generated.ci, run: await workflowRun(ctx, e.repo, f.head, s.generated.ci), ageMs: r.head_age } : null,
  };
  const d = decide(s, book, leftover ? { ...f, dirty: true } : f, cfg.paused);
  if (d.kind === "repair") return [...out, ...(await note(q, e, n, r, { kind: "idle", why: d.why }))];
  // A repair hold whose blocker cleared resumes as an ordinary active adoption; one still blocked returns above. A pause, a
  // draft, the stop label or a closed PR leaves it as it is, so resuming re-reads the blocker.
  if (r.held_for === "repair" && d.kind !== "hold" && !cfg.paused && s.enabled && f.state === "open" && !f.draft && !f.labels.includes(s.stop_label)) {
    await q("update adoptions set state = 'active', held_kind = null, held_why = null, held_for = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, state: "active", held_kind: null, held_why: null, held_for: null };
  }
  // A refusal lasts only while Ship's merge policy still lets it ask again: the owner leaving the merge to a person ends it,
  // not just the retry (health.ts reports a refusal as work still under way).
  if (r.refused !== null && (f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge) !== "ready") {
    await q("update adoptions set refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, refused: null };
  }
  if (d.kind === "done") {
    await q("update adoptions set state = 'closed', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return closeFixes(q, e, repo, n, f.state === "merged" ? "merged" : "closed");
  }
  if (d.kind === "hold") return hold(q, e, n, r, d, out);
  if (d.kind === "reapprove") {
    // The retry did not carry the approval: dismiss what could not be carried and ask those reviewers again (the module's one gated
    // action), and hold for the person's fresh review. A new approval at this head resumes it (above).
    return hold(q, e, n, r, { kind: "hold", hold: "stall", why: "the approval check could not carry the earlier approval to this head, so a person's fresh review is asked", quiet: true }, [...out, call(e.position, DISMISS, { repo: e.repo, number: n, head: f.head })], { kind: "reapprove" });
  }
  if (d.kind === "resolve") {
    // Once per head: each open thread resolved by its root comment (a thread already resolved is gone from the list).
    if ((await q("insert into asks (repo, number, head, kind) values ($1, $2, $3, 'resolve') on conflict do nothing returning kind", [repo, n, f.head])).rowCount) for (const comment of d.threads) out.push(call(e.position, RESOLVE_THREAD, { repo: e.repo, number: n, comment }));
  }
  if (d.kind === "settle") {
    // Kept as an ask at this head on the merge's backoff (a minute, doubling, at most an hour), so the tick reads it again then, and
    // sooner when the default branch moves (`refused_at`, `baseMoved`); nothing is sent and nothing is held.
    const asks = "(case when merge_asked = $3 then merge_asks + 1 else 1 end)";
    const { rows } = await q(`update adoptions set merge_asks = ${asks}, merge_asked = $3, merge_asked_at = now() + ${refusedWait(asks)} - interval '${MERGE_WAIT}', refused_at = now(), settling_since = coalesce(settling_since, now()) where repo = $1 and number = $2 returning settling_since < now() - interval '${SETTLE_LOUD}' and refused is null as loud`, [repo, n, f.head]);
    // Still not mergeable a quarter of an hour on: said on the PR, and the fleet hears of it while it lasts (health.ts); Ship keeps
    // reading it, hourly at most.
    if (rows[0]?.loud === true) {
      const why = `${d.why}, for over a quarter of an hour`.slice(0, 300);
      await q("update adoptions set refused = $3 where repo = $1 and number = $2", [repo, n, why]);
      return [...out, ...(await note(q, e, n, { ...r, refused: why, settling: true }, { kind: "stale", why }))];
    }
  }
  if (d.kind === "merge") {
    // The approval check's stored verdict, held to the PR as it stands now, right before the merge or the enqueue is asked: an old
    // green check that no longer matches (a retarget, a dismissal, a changed setting) sends nothing. A repo the module is off for passes.
    const verified = await carryVerify(ctx, e.repo, n, f.head, { absentOk: f.holds === "absent" }).catch((err: unknown) => ({ pass: false, why: `the approval check could not be read: ${err instanceof Error ? err.message : String(err)}` }));
    if (!verified.pass) return [...out, ...(await note(q, e, n, r, { kind: "idle", why: verified.why }))];
    // The code host's merge, bound to this head: its own merge rule (the gate this verdict came from) is checked again at
    // intent and right before sending, so Ship makes it as a module write with no agent and no review (`tools.gated`).
    // A refusal's words stay (its note, the fleet's health row) while the ask is in flight; its time ends (`baseMoved`).
    await q("update adoptions set merge_asks = case when merge_asked = $3 then merge_asks + 1 else 1 end, merge_asked = $3, merge_asked_at = now(), refused_at = null, refused = case when settling_since is null then refused end, settling_since = null where repo = $1 and number = $2", [repo, n, f.head]);
    // `ref` names the merge, so how it ended comes back to Ship as its own `call.outcome`.
    // A head GitHub refused to queue as part of a stack is asked through its stack API (the code host sends it as the owner's sign-in),
    // while the verdict still says the merge goes through a queue.
    const stack = r.stack_head === f.head && f.viaQueue;
    out.push(call(e.position, MERGE, { repo: e.repo, number: n, head: f.head, ask: `ship:${e.position}`, ...(stack ? { stack: "merge_queue" } : {}) }, mergeRef(e.repo, n, f.head, stack)));
  }
  // A retarget or title edit asked again (the first did not land), or a refused re-run of stuck jobs, refreshes its ask; the
  // others are asked once per head.
  if (d.kind === "ask" && (await q("insert into asks (repo, number, head, kind) values ($1, $2, $3, $4) on conflict (repo, number, head, kind) do update set at = now(), tries = asks.tries + 1, landed = false where asks.kind in ('retarget', 'title', 'unwedge', 'fork_review', 'approve', 'unapprove') returning kind", [repo, n, f.head, d.ask])).rowCount) out.push(askEffect(e, n, f, d));
  if (d.kind === "ask" && d.ask === "retarget") await q("update adoptions set retargeted = true where repo = $1 and number = $2", [repo, n]);
  if (d.kind === "fix") {
    const task = fixTask(e, n, at, d.fixes, s, f, d.fixes.includes("conflicts") ? leftover : undefined);
    // An imported row at the same marker is superseded: the fix is filed afresh, so its task is created and linked again.
    const first = await q("insert into fixes (marker, repo, number, head, generation, threads, filed) values ($1, $2, $3, $4, $5, $6, true) on conflict (marker) do update set filed = true, task = null, ended = false, at = now(), threads = excluded.threads where fixes.filed = false returning marker", [task.markers[0], repo, n, f.head, r.generation, JSON.stringify(d.fixes.includes("review") ? f.threads.map((t) => t.comment) : [])]);
    if (first.rowCount) {
      await q("update adoptions set wakes = wakes + 1, rounds = rounds + 1 where repo = $1 and number = $2", [repo, n]);
      // The one smaller retry of the approval check is asked at this head: a later head that still fails is dismissed.
      if (d.fixes.includes("carry")) await q("update adoptions set carry_head = $3 where repo = $1 and number = $2", [repo, n, f.head]);
      out.push(task);
    }
  }
  const stopped = d.kind === "idle" && (r.state === "stopped" || f.draft || f.labels.includes(s.stop_label));
  return [...out, ...(await note(q, e, n, r, stopped ? { kind: "stopped" } : d))];
}

function askEffect(e: Ev, n: number, f: Facts, d: Extract<Decision, { kind: "ask" }>): Effect {
  const pr = { repo: e.repo, number: n };
  const { head } = f;
  const ask: Ask = d.ask;
  switch (ask) {
    case "retarget":
      return call(e.position, RETARGET, pr);
    // Named, so GitHub's answer comes back (`onOutcome`): nothing to bring in ends a retargeted PR's wait.
    case "update":
      return call(e.position, UPDATE_BRANCH, { ...pr, head }, askRef("update", e.repo, n, head));
    // Named, so a re-run GitHub refused (or that found nothing to re-run) goes on to the CI fix at once.
    case "rerun":
      return call(e.position, RERUN, { ...pr, head }, askRef("rerun", e.repo, n, head));
    // Named, so only a re-run GitHub took starts the wait for a hold.
    case "unwedge":
      return call(e.position, RERUN, { ...pr, head }, askRef("unwedge", e.repo, n, head));
    // A one-off review of the fork's PR (no model is chosen: code review's default), landed once its call delivered.
    case "fork_review":
      return call(e.position, FORK_REVIEW, { pr_url: url(e.repo, n), head }, askRef("fork_review", e.repo, n, head));
    // Bound to the title it was made from: one a person changed since is left alone.
    // The App's approving review at this head, named so a refusal ("needs a person") comes back (`onOutcome`).
    case "approve":
      return call(e.position, APPROVE, { ...pr, head, ask: `ship:${e.position}` }, askRef("approve", e.repo, n, head));
    // Only the dismissal of the App's earlier approvals: the next round approves afresh, or leaves it to a person.
    case "unapprove":
      return call(e.position, APPROVE, { ...pr, head, dismiss_only: true, ask: `ship:${e.position}` }, askRef("unapprove", e.repo, n, head));
    case "title":
      return call(e.position, RETITLE, { ...pr, title: d.title ?? "", if_title: f.title });
    default: {
      const never: never = ask;
      return never;
    }
  }
}

/** The status note: a member's PR shows what Ship is doing, a new comment each time it changes (the last one said is remembered
 *  here, so an unchanged status posts nothing, and nothing is ever edited); a fleet PR only a hold. A note counts as said only once
 *  its post is delivered (`onOutcome`): one that failed is sent again by the next round, one still in flight is not sent twice. */
async function note(q: Query, e: Ev, n: number, r: Row, d: Decision | { kind: "stopped" } | { kind: "refused" | "stale"; why: string }): Promise<Effect[]> {
  // A PR still held says why, again if the post of that note failed (the hold itself is decided once).
  const heldAgain = d.kind === "idle" && r.state === "held" && r.held_why !== null && r.held_kind !== null;
  const heldLine = r.held_for === "reapprove" ? statusLine({ kind: "reapprove" }) : r.held_kind !== null ? statusLine({ kind: "hold", hold: r.held_kind, why: r.held_why ?? "" }) : undefined;
  if (!member(r) && d.kind !== "hold" && !heldAgain) return [];
  // A retried ask after GitHub's refusal says nothing new: the refusal's own line stands until the merge or a new head, and one
  // whose post failed is sent again by a later round (a retry's own "asked to merge" line would say the wrong thing).
  const refusal = r.refused === null ? undefined : statusLine({ kind: r.settling ? "stale" : "refused", why: r.refused });
  // The hand-off line once, and again only when Ship works a PR it had said was held or paused.
  const resumed = r.saying === null && (r.said === null || r.said === PAUSED || r.said.startsWith(HELD));
  const decided = d.kind === "merge" && r.refused !== null ? undefined : statusLine(d);
  const line = heldAgain ? heldLine : (decided ?? refusal ?? (resumed && member(r) && r.state !== "held" ? statusLine({ kind: "adopted" }) : undefined));
  if (!line || line === r.said || line === r.saying) return [];
  const ref = noteRef(e.repo, n);
  await q("update adoptions set saying = $3, saying_ref = $4, saying_at = now() where repo = $1 and number = $2", [e.repo.toLowerCase(), n, line, ref]);
  return [call(e.position, NOTE, { repo: e.repo, number: n, marker: STATUS_MARKER, body: line }, ref)];
}

/** A hold tells someone: a fleet PR's own task hears it (not for a merge GitHub would not make: its agent's push would cancel
 *  an approval); a member's PR gets its author assigned; both get the status note on the PR. */
async function hold(q: Query, e: Ev, n: number, r: Row, d: Extract<Decision, { kind: "hold" }>, out: Effect[], said: Decision = d): Promise<Effect[]> {
  const heldFor = d.repair === true ? "repair" : said.kind === "reapprove" ? "reapprove" : null;
  await q("update adoptions set state = 'held', held_why = $3, held_kind = $4, held_for = $5 where repo = $1 and number = $2", [e.repo.toLowerCase(), n, d.why, d.hold, heldFor]);
  const resumes = d.hold === "cap" ? "A person lifts it, or a new hand-off resumes it." : d.hold === "fork" ? "It needs a new hand-off." : "Push a new commit to it to resume.";
  if (r.task && !d.quiet) out.push({ position: e.position, kind: "comment", task: r.task, body: `Ship holds ${url(e.repo, n)}: ${d.why}. ${resumes}` });
  else if (!r.task && r.author && !/\[bot\]$/i.test(r.author)) out.push(call(e.position, ASSIGN, { repo: e.repo, number: n, login: r.author }));
  return [...out, ...(await note(q, e, n, r, said))];
}

const CoreEv = z.object({ position: z.string(), kind: z.string(), taskId: z.string().optional(), body: z.object({ markers: z.array(z.string()).default([]) }).loose().nullish().transform((v) => v ?? { markers: [] }) });

/** The core's task events: a task carrying one of Ship's markers is that fix's task; one that ended rounds its PR again. */
async function onTask(q: Query, ctx: HostApi, raw: unknown, cfg: Cfg): Promise<Effect[]> {
  const e = CoreEv.safeParse(raw);
  if (!e.success) return [];
  // A check Ship started (its conflict repair) ended: its PR is rounded again, which reads the result.
  if (e.data.kind === "check.finished") {
    const check = z.string().catch("").parse(e.data.body["sandbox"]);
    const { rows } = await q("select distinct repo, number from repairs where check_id = $1 and phase = 'check'", [check]);
    const out: Effect[] = [];
    for (const x of rows) out.push(...(await again(q, ctx, e.data.position, { repo: String(x.repo), number: Number(x.number) }, cfg)));
    return out;
  }
  if (!e.data.taskId) return [];
  const id = e.data.taskId;
  if (e.data.kind === "task.created") {
    for (const m of e.data.body.markers) if (m.startsWith("ship:fix:") || m.startsWith("ship:dependabot:")) await q("update fixes set task = $2 where marker = $1 and task is null", [m, id]);
    return [];
  }
  // A reopened task is at work again: its fix no longer ended, so the PR waits for it rather than merging or filing a second one.
  if (e.data.kind === "task.reopened") {
    // Only when no newer fix is at work on the same PR: the push gate admits one task at a time, so an older reopened task stays ended.
    // A newer row filed but not yet linked is at work too: the round waits for it in its first minutes.
    const { rows } = await q("update fixes set ended = false, at = now() where task = $1 and ended and not exists (select 1 from fixes o where o.repo = fixes.repo and o.number = fixes.number and o.filed and not o.ended and (o.task <> $1 or o.task is null and o.at > now() - interval '10 minutes')) returning repo, number", [id]);
    // A cap or stall hold was about this fix: it resumes with the task, so the engineer's push is not refused and the PR waits.
    await q("update adoptions a set state = 'active', held_kind = null, held_why = null from fixes f where f.task = $1 and f.repo = a.repo and f.number = a.number and a.state = 'held' and a.held_kind in ('cap', 'stall') and a.held_for is distinct from 'reapprove'", [id]);
    return rounds(q, ctx, e.data.position, rows, cfg);
  }
  if (e.data.kind === "attempt.started") return onStarted(q, e.data.position, id);
  // A run ended: the task is idle until it is woken again (its `at` starts the grace the task's own end may come in).
  if (e.data.kind === "attempt.done" || e.data.kind === "attempt.failed" || e.data.kind === "attempt.stopped" || e.data.kind === "attempt.refused") {
    await q("update fixes set working = false, at = now() where task = $1 and not ended", [id]);
    return [];
  }
  if (e.data.kind !== "task.done" && e.data.kind !== "task.cancelled") return [];
  const { rows } = await q("update fixes set ended = true where task = $1 and not ended returning repo, number", [id]);
  return rounds(q, ctx, e.data.position, rows, cfg);
}

/** A round of each PR the task events named, once each. */
async function rounds(q: Query, ctx: HostApi, position: string, rows: Record<string, unknown>[], cfg: Cfg): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const pr of new Map(rows.map((x) => [`${x.repo}#${x.number}`, { repo: String(x.repo), number: Number(x.number) }])).values()) out.push(...(await again(q, ctx, position, pr, cfg)));
  return out;
}

/** A fix task's run started: if its PR is no longer open (the close not yet heard, as when the change feed stalls), the task
 *  ends before it works. A PR Ship already closed needs no read; the others wait for the work pass's read (`startedRead`). */
async function onStarted(q: Query, position: string, task: string): Promise<Effect[]> {
  const { rows } = await q("select f.marker, f.repo, f.number, f.ended, a.state from fixes f left join adoptions a on a.repo = f.repo and a.number = f.number where f.task = $1", [task]);
  await q("update fixes set working = true, ran = true, at = now() where task = $1 and not ended", [task]);
  const out: Effect[] = [];
  for (const r of rows) {
    const repo = String(r.repo);
    const n = Number(r.number);
    if (r.state === "closed") {
      await q("update fixes set ended = true where marker = $1", [r.marker]);
      out.push({ position, kind: "close_marked", markers: [String(r.marker)], body: `Ship is no longer working ${url(repo, n)}: nothing is left to fix on it.` });
      continue;
    }
    if (r.ended === true) continue;
    // Whether the PR is still open is the work pass's read.
    await q("insert into pending (position, repo, number, kind, body) values ($1, $2, $3, 'started', '{}') on conflict do nothing", [position, repo, n]);
  }
  return out;
}

/** The work pass's part of a fix task's start: a PR found merged or closed ends its fix tasks; a failed read is retried by the pass. */
async function startedRead(q: Query, ctx: HostApi, position: string, repo: string, n: number): Promise<Effect[]> {
  const state = (await readFacts(ctx, repo, n)).state;
  if (state === "open") return [];
  await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [repo, n]);
  return closeFixes(q, { position, kind: "ship.started", repo, author: "", text: "", bot: false, data: {} }, repo, n, state);
}

/** A round of one adopted PR that no PR event of its own asked for (a task ended, a resync, the tick). `putOff`: the work pass's
 *  own round, which rounds a held or stopped PR too (one whose event's round was put off: that event may resume it, or its stop is
 *  to be said); any other caller puts the PR off for the pass. */
export async function again(q: Query, ctx: HostApi, position: string, pr: { repo: string; number: number }, cfg: Cfg, putOff = false): Promise<Effect[]> {
  const s = effective(cfg.raw, pr.repo, cfg.fleet);
  const row = await adoption(q, pr.repo.toLowerCase(), pr.number);
  // A repair hold may clear with no PR event (a thread a person resolved): the tick rounds it again.
  const repair = row?.state === "held" && row.held_for === "repair";
  if (!s?.enabled || cfg.paused || !row || !(row.state === "active" || repair || (putOff && row.state !== "closed"))) return [];
  // Asked outside the work pass (an event's handler), or out of room in it: the PR is due on the next pass, first in line.
  if (!putOff || !roomFor(ctx)) {
    await defer(q, pr.repo, pr.number);
    return [];
  }
  const e: Ev = { position, kind: "ship.again", repo: pr.repo, author: "", text: "", bot: false, data: {} };
  return round(q, ctx, e, pr.number, s, cfg, row);
}

const mergeRef = (repo: string, n: number, head: string, stack = false) => `merge${stack ? "-stack" : ""}:${repo.toLowerCase()}#${n}@${head}`;
const askRef = (kind: "update" | "rerun" | "unwedge" | "fork_review" | "approve" | "unapprove", repo: string, n: number, head: string) => `${kind}:${repo.toLowerCase()}#${n}@${head}`;
// One ref per send, so a receipt settles only the send it is for, whenever it arrives.
const noteRef = (repo: string, n: number) => `note:${repo.toLowerCase()}#${n}@${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const NoteRef = /^note:([\w.-]+\/[\w.-]+)#(\d+)@[0-9a-f]{16}$/;
const AskRef = /^(update|rerun|unwedge|fork_review|approve|unapprove):([\w.-]+\/[\w.-]+)#(\d+)@(\S+)$/;
const MergeRef = /^merge(-stack)?:([\w.-]+\/[\w.-]+)#(\d+)@(\S+)$/;
/** Ship's repair commit at a head, so its outcome finds its repair row. */
const repairRef = (repo: string, n: number, head: string) => `repair:${repo.toLowerCase()}#${n}@${head}`;
const RepairRef = /^repair:([\w.-]+\/[\w.-]+)#(\d+)@(\S+)$/;
const Outcome = z.object({
  position: z.string(),
  kind: z.literal("call.outcome"),
  body: z.object({ ref: z.string(), tool: z.string(), outcome: z.string(), why: z.string().default("") }).loose(),
});
/** How one of Ship's named writes ended (the kernel's `call.outcome`): a merge GitHub refused at the head it was asked at
 *  holds the PR for a person, loudly; a re-run of stuck jobs GitHub took starts its wait; a retargeted PR's branch update GitHub
 *  found nothing to do for (its base is in, or it conflicts: the repair's) ends its wait, and one GitHub refused otherwise holds
 *  it. Nothing else wakes on it; one stopped before sending is asked again, a few times. */
export async function onOutcome(q: Query, ctx: HostApi, raw: unknown, cfg: Cfg): Promise<Effect[]> {
  const o = Outcome.safeParse(raw);
  // GitHub's own answer to the merge request; a recheck that stopped it before sending is asked again on the next round.
  const refused = /^the vendor refused the write(?: \(-?\d+\))?: /;
  if (!o.success) return [];
  // A status note's post: delivered (or of unknown end, which a repeat could double) makes it said. Any other end keeps the line as
  // said-in-flight, so the status is asked again only once NOTE_WAIT has passed (the next round inside it sends nothing).
  const nt = NoteRef.exec(o.data.body.ref);
  if (nt) {
    const kept = o.data.body.outcome === "delivered" || o.data.body.outcome === "unknown";
    await q(kept
      ? "update adoptions set said = saying, saying = null, saying_ref = null, saying_at = null where repo = $1 and number = $2 and saying_ref = $3"
      : "update adoptions set saying_ref = null where repo = $1 and number = $2 and saying_ref = $3", [nt[1]!, Number(nt[2]), o.data.body.ref]);
    return [];
  }
  const k = AskRef.exec(o.data.body.ref);
  if (k) {
    const [kind, repo, n, head] = [k[1]!, k[2]!, Number(k[3]), k[4]!];
    // A re-run that was not made (GitHub refused it, or no red run was left to re-run) is past its grace: the PR is rounded now,
    // and a red head goes on to the CI fix instead of waiting on a re-run that will never come.
    if (kind === "rerun") {
      if (o.data.body.outcome !== "failed" && o.data.body.outcome !== "refused") return [];
      // The red runs changed between the decision and the send (re-run by someone, or another went red): nothing was sent, so the
      // re-run is asked again with the runs as they are now.
      if (/changed since the re-run was decided/.test(o.data.body.why)) {
        const gone = await q("delete from asks where repo = $1 and number = $2 and head = $3 and kind = 'rerun' returning kind", [repo, n, head]);
        return gone.rowCount ? again(q, ctx, o.data.position, { repo, number: n }, cfg) : [];
      }
      const moved = await q("update asks set at = least(at, now() - interval '1 hour') where repo = $1 and number = $2 and head = $3 and kind = 'rerun' returning kind", [repo, n, head]);
      return moved.rowCount ? again(q, ctx, o.data.position, { repo, number: n }, cfg) : [];
    }
    if (kind === "unwedge") {
      if (o.data.body.outcome === "delivered") await q("update asks set landed = true where repo = $1 and number = $2 and head = $3 and kind = 'unwedge'", [repo, n, head]);
      return [];
    }
    // The fork's review began: its PR is put off for the work pass (an ask that failed, or began no review, is asked again by a later round).
    if (kind === "fork_review") {
      // A delivered call may have queued runs none could start (a spend cap, a repo out of reach): that is not a review.
      if (o.data.body.outcome !== "delivered" || !(await forkReviewBegan(ctx, repo, n, head))) return [];
      await q("update asks set landed = true where repo = $1 and number = $2 and head = $3 and kind = 'fork_review'", [repo, n, head]);
      return again(q, ctx, o.data.position, { repo, number: n }, cfg);
    }
    const row = await adoption(q, repo, n);
    // The App can't approve (not installed with pull requests write, or it opened the PR itself): said once, and a person approves.
    if (kind === "approve") {
      const needs = /(?:the (?:install|checker) App is not installed on [^,]+|is its App's alone[^,]*|needs a person \(([^)]*)\))/.exec(o.data.body.why);
      if (!needs || row?.state !== "active" || row.head !== head) return [];
      const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
      return hold(q, e, n, row, { kind: "hold", hold: "stall", why: `the GitHub App can't approve it (${needs[1] ?? "it isn't installed on this repo with pull requests write"}): a person approves it`, quiet: true }, []);
    }
    if (o.data.body.outcome !== "failed" || !refused.test(o.data.body.why) || !row?.retargeted || row.state !== "active" || row.head !== head) return [];
    const why = o.data.body.why.replace(refused, "");
    // A head that moved since brings its own round; nothing new to bring in, or a conflict, is the normal path's.
    if (/expected head sha/i.test(why)) return [];
    if (/no new commits|merge conflict/i.test(why)) {
      await q("update adoptions set retargeted = false where repo = $1 and number = $2", [repo, n]);
      return again(q, ctx, o.data.position, { repo, number: n }, cfg);
    }
    const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
    return hold(q, e, n, row, { kind: "hold", hold: "stall", why: `GitHub refused to bring the default branch in after its retarget: ${why.slice(0, 300)}` }, []);
  }
  // A repair commit that wasn't made (refused, or failed) owes no regeneration: its row is done. GitHub's own no holds the PR.
  const r = RepairRef.exec(o.data.body.ref);
  if (r && (o.data.body.outcome === "failed" || o.data.body.outcome === "refused")) {
    const [repo, n, head] = [r[1]!, Number(r[2]), r[3]!];
    await q("update repairs set phase = 'done' where repo = $1 and number = $2 and head = $3 and phase = 'apply'", [repo, n, head]);
    const row = await adoption(q, repo, n);
    if (o.data.body.outcome !== "failed" || !refused.test(o.data.body.why) || row?.state !== "active" || row.head !== head) return [];
    const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
    return hold(q, e, n, row, { kind: "hold", hold: "stall", why: `GitHub refused ship's repair commit: ${o.data.body.why.replace(refused, "").slice(0, 300)}` }, []);
  }
  if (o.data.body.tool !== MERGE.tool) return [];
  const m = MergeRef.exec(o.data.body.ref);
  if (!m) return [];
  const [asStack, repo, n, head] = [m[1] !== undefined, m[2]!, Number(m[3]), m[4]!];
  // A merge GitHub made ends its refusal (the default branch's push that follows is the move, onGithub).
  if (o.data.body.outcome === "delivered") {
    await q("update adoptions set refused = null, refused_at = null where repo = $1 and number = $2", [repo.toLowerCase(), n]);
    return [];
  }
  if (o.data.body.outcome === "unknown") return [];
  const row = await adoption(q, repo.toLowerCase(), n);
  if (row?.state !== "active" || row.head !== head || row.merge_asked !== head) return [];
  // Not sent: the code host's recheck right before sending found the PR no longer ready (a check re-run after the round read it
  // green, a review verdict not in yet), or the write was stopped on its way. Asked again on the same backoff as GitHub's own
  // refusal, never held: the next round reads the PR as it is then.
  if (o.data.body.outcome !== "failed" || !refused.test(o.data.body.why)) {
    // A PR still carrying GitHub's refusal waits it out again, so a move of the default branch may bring its ask forward (`baseMoved`).
    await q(`update adoptions set merge_asked_at = now() + ${refusedWait("merge_asks")} - interval '${MERGE_WAIT}', refused_at = case when refused is null then null else now() end where repo = $1 and number = $2`, [repo.toLowerCase(), n]);
    return [];
  }
  const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
  const why = o.data.body.why.replace(refused, "").slice(0, 300);
  // GitHub queues a PR that is part of a stack only through its async merge API: the next round (every gate it has: the switch, the
  // approval check, the merge rule) asks at this head that way, as the owner's sign-in, the way legacy queued stacks. If that is
  // refused too, a person queues it.
  const stacked = /part of a stack/i.test(why);
  if (stacked && !asStack) {
    await q("update adoptions set stack_head = $3, merge_asked = null, merge_asked_at = null where repo = $1 and number = $2", [repo.toLowerCase(), n, head]);
    return again(q, ctx, o.data.position, { repo, number: n }, cfg);
  }
  // GitHub's no to a direct merge may lift with no new commit (its merge state caught up, another merge landed first, an App
  // permission granted, a rule changed): the PR stays Ship's, its merge is asked again on a backoff (an ask counts as recent until
  // then) or sooner when the default branch moves, and the fleet hears of it while it lasts (health.ts). Its words are said on the
  // PR once each.
  if (!asStack && !stacked) {
    await q(`update adoptions set refused = $3, refused_at = now(), merge_asked_at = now() + ${refusedWait("merge_asks")} - interval '${MERGE_WAIT}' where repo = $1 and number = $2`, [repo.toLowerCase(), n, why]);
    return note(q, e, n, row, { kind: "refused", why });
  }
  return hold(q, e, n, row, { kind: "hold", hold: "stall", why: stacked ? `it is part of a stack, and GitHub refused to queue it through its stack API too (${why.slice(0, 120)}): a person queues it` : `GitHub refused the merge: ${why}`, quiet: true }, []);
}

/** The default branch moved (the feed's push: a merge, anyone's push): GitHub's refusal of the repo's longest-refused PR may have
 *  lifted (its merge state recomputed, the merge it collided with landed), so its merge is due on the next tick. One PR a move,
 *  never a read per PR. Only a PR waiting out a refusal (`refused_at`, cleared when its merge is asked again), never one whose ask is
 *  in flight. */
const baseMoved = (q: Query, repo: string) =>
  q(`update adoptions set merge_asked_at = now() - interval '${MERGE_WAIT}' where (repo, number) = (select repo, number from adoptions where repo = $1 and state = 'active' and refused_at is not null and merge_asked_at > now() - interval '${MERGE_WAIT}' order by refused_at, number limit 1)`, [repo.toLowerCase()]);

export type Handlers = { on_ship?: (q: Query, ctx: HostApi, raw: unknown, cfg: Cfg) => Promise<Effect[]> };

const prKey = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`;

async function onGithub(q: Query, ctx: HostApi, raw: unknown, cfg: Cfg): Promise<Effect[]> {
  const e = parseEvent(raw);
  if (!e) return [];
  // After a gap or a first read the feed may have missed a PR's own events: every PR Ship holds in the repo is due a round,
  // which the tick takes a page at a time, each on its own (duties.ts `waiting`), so one slow or failing read holds no other.
  // A person's PR open at the first read starts its quiet watch now (the fleet's own leave it at the duty's first read).
  if (e.kind === "github.resync") {
    const repo = e.repo.toLowerCase();
    for (const p of e.data.open ?? []) if (!/\[bot\]$/i.test(p.author)) await q("insert into watched (repo, number, author, draft, activity) values ($1, $2, $3, $4, now()) on conflict do nothing", [repo, p.number, p.author.toLowerCase(), p.draft]);
    await q("update adoptions set rounded_at = null where repo = $1 and state = 'active'", [repo]);
    return [];
  }
  // The feed's push is its default branch's.
  if (e.kind === "push") {
    await baseMoved(q, e.repo);
    return [];
  }
  const s = effective(cfg.raw, e.repo, cfg.fleet);
  const out: Effect[] = [];
  for (const n of prsOf(e)) {
    const repo = e.repo.toLowerCase();
    // An event that reads waits for the work pass, and so does every later event of its PR, so each PR's events keep their order.
    if (reads(e, s) || (await q("select 1 from pending where repo = $1 and number = $2 limit 1", [repo, n])).rowCount > 0) {
      await q("insert into pending (position, repo, number, kind, body) values ($1, $2, $3, 'event', $4) on conflict do nothing", [e.position, repo, n, JSON.stringify(raw)]);
      continue;
    }
    out.push(...(await onPr(q, ctx, e, n, cfg)));
  }
  return out;
}

/** What the current work pass left (one pass at a time runs on Ship's own subscription): a full page asks for another pass at
 *  once, unless something in it failed (the tick then tries again, so a failing read never loops). Reset as each pass starts. */
export const pass = { more: false, failed: false };

/** Most pending events one work pass takes: each may read GitHub. */
const PENDING_PER_PASS = 50;
/** The effects after which a pass takes no more pending events. */
const PENDING_EFFECTS = 200;
/** Failures after which a pending event is dropped. */
const PENDING_TRIES = 3;

/**
 * The work pass's first part (duties.ts `onTick`, on the tick or Ship's own `ship.due`): the events the event path left pending,
 * in log order, each handled as it would have been with its reads, its effects at the pass's `position`. One that fails waits a
 * minute and holds back only its own PR's later events.
 */
export async function drainPending(q: Query, ctx: HostApi, position: string, cfg: Cfg): Promise<Effect[]> {
  const out: Effect[] = [];
  const { rows } = await q(`select position, repo, number, kind, body from pending p where ready_at <= now()
    and not exists (select 1 from pending o where o.repo = p.repo and o.number = p.number and o.position::bigint < p.position::bigint and o.ready_at > now())
    order by position::bigint, repo, number limit ${PENDING_PER_PASS}`);
  const stuck = new Set<string>();
  if (rows.length === PENDING_PER_PASS) pass.more = true;
  for (const r of rows) {
    const repo = String(r.repo), n = Number(r.number), key = prKey(repo, n);
    // Room for the rounds after, and within a reply's 500 effects (a round may add dozens).
    if (!roomFor(ctx) || out.length >= PENDING_EFFECTS) {
      pass.more = true;
      break;
    }
    if (stuck.has(key)) continue;
    // Each item's reads come before its writes (the opening's facts, a hand-off's access and fork, a start's state), so a read
    // that fails leaves nothing half done; the item waits a minute, as a vendor failure in the tick's other parts does.
    try {
      const e = r.kind === "event" ? parseEvent(r.body) : undefined;
      const mine = r.kind === "started" ? await startedRead(q, ctx, String(r.position), repo, n) : e ? await onPr(q, ctx, e, n, cfg) : [];
      await q("delete from pending where position = $1 and repo = $2 and number = $3", [r.position, repo, n]);
      out.push(...mine.map((x) => ({ ...x, position })));
    } catch (err) {
      stuck.add(key);
      pass.failed = true;
      // The item's count is kept outside the pass's transaction (`ctx.db.query` commits on its own), so it holds even when the
      // failure was the database's and the pass must end: a database failure is dropped on its third, so the PR's later events and
      // every other PR go on, while a read failure waits and is retried.
      const why = err instanceof Error ? err.message.slice(0, 300) : String(err);
      const at = [r.position, repo, n];
      // GitHub's budget is used up until a known reset: the event waits for it, and no try is counted (as the kernel parks a subscription).
      const reset = retryAtOf(err);
      if (reset !== undefined) {
        await ctx.db.query("update pending set ready_at = to_timestamp($4::double precision / 1000) where position = $1 and repo = $2 and number = $3", [...at, reset]);
        break;
      }
      const left = await ctx.db.query("update pending set tries = tries + 1, ready_at = now() + interval '1 minute' where position = $1 and repo = $2 and number = $3 returning tries", at);
      // A failure the database raised leaves the pass's transaction unusable: it ends the pass, and a third drops the event so
      // the pass goes on. A read failure is retried: it may be a transient outage, and the event is not in the log a replay reads.
      const aborted = !(await q("select 1").then(() => true, () => false));
      if (aborted && Number(left.rows[0]?.tries) >= PENDING_TRIES) {
        await ctx.db.query("delete from pending where position = $1 and repo = $2 and number = $3", at);
        console.error(`ship: pending ${r.kind} ${String(r.position)} on ${key} failed ${PENDING_TRIES} times and is dropped: ${why}`);
      } else console.error(`ship: pending ${r.kind} ${String(r.position)} on ${key} failed and waits a minute: ${why}`);
      if (aborted) throw err;
    }
  }
  return out;
}

/** Ship's own `ship.due` when the work pass has something to do now, in a repo Ship works and is not paused (an event left pending, a PR put off): the event path never waits on it. */
async function wake(q: Query, position: string | undefined, cfg: Cfg): Promise<Effect[]> {
  if (!position || cfg.paused) return [];
  const { rows } = await q(`select distinct repo from pending where ready_at <= now() union select distinct repo from adoptions where rounded_at = ${PUT_OFF} and state <> 'closed'`);
  return rows.some((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled) ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}
export const DUE = "ship.due";

export async function handle(handler: string, input: unknown, ctx: HostApi, extra: Handlers = {}): Promise<Effect[]> {
  const by: Record<string, ((q: Query, ctx: HostApi, raw: unknown, cfg: Cfg) => Promise<Effect[]>) | undefined> = { on_github: onGithub, on_task: onTask, on_ship: extra.on_ship };
  const fn = by[handler];
  if (!fn) throw new Error(`ship has no subscriber ${handler}`);
  const raw = z.object({ events: z.array(z.unknown()) }).safeParse(input);
  const events = (raw.success ? raw.data.events : []).flatMap((v) => {
    const p = z.object({ position: z.string() }).loose().safeParse(v);
    return p.success ? [{ position: p.data.position, raw: v }] : [];
  });
  const cfg = await readConfig(ctx);
  // A replay returns what the first delivery owed, except Ship's own writes once it is paused: the kill switch holds them.
  const stored = (effects: unknown) => Stored.parse(effects).filter((x) => !(cfg.paused && x.kind === "call"));
  const run = (e: { position: string; raw: unknown }, { query: q }: { query: Query }) => fn(q, ctx, e.raw, cfg);
  if (handler === "on_ship") Object.assign(pass, { more: false, failed: false });
  // The work pass (the tick, `ship.due`, and the outcomes riding its subscription) reads GitHub: each event commits on its own and a
  // batch past the event budget hands the rest back (deliverEach). The event handlers are database work only: one transaction.
  const out = handler === "on_ship" ? await deliverEach(ctx, events, stored, run) : await deliverBatch(ctx, events, stored, run);
  // The work pass asks for another only when it ran out of room or an outcome it heard put a PR off; else the tick takes what is
  // left (a PR put off in a repo Ship no longer works, or while it is paused, would otherwise ask again at once, forever).
  const asks = handler !== "on_ship" || !roomFor(ctx) || events.some((e) => z.object({ kind: z.literal("call.outcome") }).loose().safeParse(e.raw).success);
  const last = events.at(-1)?.position;
  // A full page (pending events, or rounds events put off) asks for the next pass directly: the next page moves on.
  if (handler === "on_ship" && pass.more && !pass.failed && last) return [...out, { position: last, kind: "emit", event: DUE, body: {} }];
  return asks ? [...out, ...(await wake(ctx.db.query, last, cfg))] : out;
}
