// Ship's subscriber on the GitHub change feed, the core's task events and its own tick. One event is handled once, by its
// position (`deliveries`): the rows it changes and the effects it owes commit together, so a re-delivery returns exactly
// what the first one did.
//   hand-off   a member's `ship` label or `/ship` comment adopts a PR (a new generation); the stop label, a draft or a close
//              stops it; the fleet's own task PRs and Dependabot's (by the repo's setting) are adopted when opened. A fork's
//              PR is adopted only where its author lets maintainers push.
//   round      an adopted PR's facts decide (round.ts): code-made writes go as Ship's own calls, a fix is a keyed task for the
//              Engineer (box work, one at a time per PR), a green PR is merged through the code host's gated `pr_merge`, a
//              hold tells a person. A member's PR gets a new status note each time its status changes; none is edited.
//   re-round   a fix task's push, run end or close, the code host's own PR change, or the feed's snapshot showing the PR changed
//              or gone (`onState`) makes the PR due now.
//   tick       the daily duties (quiet PRs, the branch sweep) and the PRs that are due (duties.ts).
//   work pass  the event handlers are database work only: an event that reads GitHub (an opening, a hand-off) is kept as an intent in
//              `pending` with its PR's later events, and the PR is due; the pass (the tick, or `ship.due`, which a handler emits when it
//              left work) takes each due PR in its own transaction: its intents in log order, then its round (`workPr`). Each round
//              stores what the PR waits on and when it is next due (`next_at`: when the wait says, or at its bound).
import type { HostApi } from "@aidenhq/core-sdk";
import { createHash, randomUUID } from "node:crypto";
import { deliverBatch, deliverOnce, RetryAt, retryAtOf, z } from "@aidenhq/core-sdk";
import { batchYield, CALL_COST_MS, DEFAULT_CALL_COST_MS, effectsCost, isPassCut, PassCut, roomIn } from "./deadline.ts";
import { repairConflict } from "./repair.ts";
import { APPROVE, ASSIGN, baseMergedOnly, carryVerify, carryWhy, DISMISS, intentBroken, intentOf, IntentSchema, forkReviewBegan, FORK_REVIEW, isMember, MERGE, NOTE, readFacts, REQUEST_REVIEW, RERUN, RESOLVE_THREAD, RETARGET, RETITLE, UPDATE_BRANCH, workflowRun, type Facts } from "./codehost.ts";
import { parseEvent, prsOf, type Ev } from "./events.ts";
import { backoff, counted, decide, HELD, PAUSED, refusedWait, statusLine, waitOf, wantedAll, type Ask, type Asked, type Book, type Decision, type Fix, type WaitCode } from "./round.ts";
import { effective, isStopLabel, type Settings } from "./settings.ts";

export type Query = HostApi["db"]["query"];
export const ENGINEER = "engineer";
/** The status note's marker: code review never reads a note carrying it as an answer. */
const STATUS_MARKER = "aidenhq-ship";
/** The quiet-PR notes: the nudge, and the closing words once the close is confirmed. */
export const QUIET_MARKER = "aidenhq-ship-quiet";
const CLOSED_MARKER = "aidenhq-ship-closed";
/** The only clock on a fix task: how long one with no activity is believed at all. The kernel's `task.unarmed` ends a fix when a run ends
 *  with nothing armed (done, parked or refused); this backstop covers what it does not report (a reopen that starts no run on a blocked
 *  team route) and a report missed during an upgrade or a run end never heard. */
const STALE_MS = 3 * 60 * 60_000;
/** The start of the kernel's refusal when a run hits its task's own spend cap (core/src/policy/spend.ts `CAP_REFUSAL`): that task
 *  parks and resumes by itself once there is room, so Ship keeps it rather than ending it and filing a fix with a fresh budget. */
const CAP_REFUSAL = "Task spend cap reached";
const SHIP_COMMAND = /^\/ship\s*$/;

export type Effect =
  | { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] }
  | { position: string; kind: "call"; connection: string; tool: string; args: Record<string, unknown>; ref?: string | undefined; of?: string[] | undefined }
  | { position: string; kind: "comment"; task: string; body: string }
  | { position: string; kind: "close_marked"; markers: string[]; body: string; unarmed_item?: string | undefined }
  | { position: string; kind: "emit"; event: string; body: Record<string, never> };
const Stored = z.array(z.union([
  z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string(), title: z.string(), body: z.string(), markers: z.array(z.string()) }),
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional(), of: z.array(z.string()).optional() }),
  z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }),
  z.object({ position: z.string(), kind: z.literal("close_marked"), markers: z.array(z.string()), body: z.string(), unarmed_item: z.string().optional() }),
  // A pass's ask for the next one (a full page), kept with the pass so a replay asks it too.
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.string(), body: z.object({}).strict().transform((): Record<string, never> => ({})) }),
]));
/** Effects as a delivery stored them. */
export const storedEffects = (effects: unknown): Effect[] => Stored.parse(effects);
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
  state: z.enum(["active", "stopped", "closed"]),
  via: z.string(),
  head: z.string(),
  generation: z.number(),
  wakes: z.number(),
  rounds: z.number(),
  merge_asked: z.string().nullable(),
  merge_ago: z.number().nullable(),
  stack_head: z.string().nullable(),
  merge_asks: z.number(),
  fork: z.boolean(),
  can_modify: z.boolean(),
  task: z.string().nullable(),
  author: z.string().nullable(),
  said: z.string().nullable(),
  saying: z.string().nullable(),
  retargeted: z.boolean(),
  carry_head: z.string().nullable(),
  regen: z.boolean(),
  refused: z.string().nullable(),
  refused_ago: z.number().nullable(),
  handed_back: z.boolean(),
  needs_handoff: z.string().nullable(),
  told: z.string().nullable(),
  head_age: z.number(),
  handed_at: z.string(),
  base: z.string().nullable(),
  intent_broken: z.string().nullable(),
  intent_head: z.string().nullable(),
  intent: z.unknown(),
});
type Row = z.infer<typeof RowSchema>;
// A status note sent and not yet heard delivered holds back a repeat of itself this long; after it the next round sends it again.
const NOTE_WAIT = "10 minutes";
/** After an action (a write asked, a fix filed), when the PR is looked at again if no event of its own comes first. */
const AFTER_ACTION_MS = 10 * 60_000;
/** How long a filed fix may wait for its run to start before it is filed afresh: no run event is relied on (a wake may be dropped). */
const QUEUED_MS = 60 * 60_000;
const GRACE_MS = 10 * 60_000;
/** How long a new head waits for its push receipt before Ship counts it as someone else's push. */
const OWN_PUSH_MS = 2 * 60_000;
async function adoption(q: Query, repo: string, number: number): Promise<Row | undefined> {
  const r = (await q(`select state, via, head, generation, wakes, rounds, merge_asked, (extract(epoch from now() - merge_asked_at) * 1000)::float8 as merge_ago, stack_head, merge_asks, fork, can_modify, task, author, said, case when saying_at > now() - interval '${NOTE_WAIT}' then saying end as saying, retargeted, carry_head, regen, refused, (extract(epoch from now() - refused_at) * 1000)::float8 as refused_ago, handed_back, needs_handoff, told, (extract(epoch from now() - head_at) * 1000)::float8 as head_age, to_json(at) #>> '{}' as handed_at, base, intent_broken, intent_head, intent from adoptions where repo = $1 and number = $2`, [repo, number])).rows[0];
  return r ? RowSchema.parse(r) : undefined;
}

/** One task per filing: head, hand-off generation and what it covers, and `:r<n>` for the n-th asking of the same at that head (each its own marker, so a late event of an earlier one never touches it). */
const markerPrefix = (repo: string, n: number, at: { head: string; generation: number }) => `ship:fix:${repo.toLowerCase()}#${n}:${at.head}:g${at.generation}:`;
const markerOf = (repo: string, n: number, at: { head: string; generation: number }, fixes: Fix[], retry: number) => `${markerPrefix(repo, n, at)}${fixes.join("+")}${retry ? `:r${retry + 1}` : ""}`;
/** The fix kinds a marker of this head names. */
const kindsOf = (marker: string, prefix: string) => marker.slice(prefix.length).split(":")[0]?.split("+") ?? [];
/** A marker whose fix holds CI or conflict work (the caps count those), whatever head it was asked at. */
const COUNTED = ":((\\w+\\+)*(ci|conflicts)(\\+\\w+)*)(:r\\d+)?$";
const CI = ":(\\w+\\+)*ci(\\+\\w+)*(:r\\d+)?$";
const CONFLICTS = ":(\\w+\\+)*conflicts(\\+\\w+)*(:r\\d+)?$";
const ONLY_CONFLICTS = ":conflicts(:r\\d+)?$";
const url = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const WORDS: Record<Fix, string> = {
  conflicts: "it conflicts with its base branch: merge the base in and resolve the conflicts",
  ci: "its checks are failing (re-running them did not help): read the failing runs, fix the cause and push",
  review: "members' review comments or code review's findings are unanswered: address each and reply",
  carry: "the approval check could not carry a person's approval to this head: redo the change made since the approval as small as it can be, keeping only what the approved change and merging need (and no new behaviour), then push",
  intent: "the last merge of the base undid the pull request's own change",
};

function fixTask(e: Ev, n: number, at: { head: string; generation: number }, fixes: Fix[], retry: number, s: Settings, f: Facts, words?: string, undone?: string | null): Extract<Effect, { kind: "create_task" }> {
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
    agent: ENGINEER,
    title: `Ship: fix ${fixes.join(" and ")} on ${e.repo}#${n}`,
    // Everything blocking at this moment is one task, so one push carries it. After Ship's own repair, the words say what it
    // left (they name the generated files too).
    body: `Ship works ${url(e.repo, n)} (head ${head}): ${parts.join(" Also, ")}${fixes.includes("review") && f.threads.length ? ` Review threads still open (root comment ids): ${f.threads.map((t) => t.comment).join(", ")}. Reply on each; Ship resolves them after your push.` : ""}${again} Check the branch out and publish to that same branch with \`aidenhq publish\`; do not open a new PR. Follow your ship skill.${guard}`,
    markers: [markerOf(e.repo, n, at, fixes, retry)],
  };
}

/** Hand a PR to Ship: a new generation, with its counters, asks and waits reset. `pr`: the PR as the code host read it (its author,
 *  and a fork's head); without it the author is the opening event's own. `at`: when the hand-off happened (its comment window). */
async function adopt(q: Query, e: Ev, n: number, via: string, by: string | null, pr?: Facts, at?: string): Promise<void> {
  const author = pr ? pr.author || null : e.kind === "pull_request.opened" && e.author ? e.author : null;
  await q(
    `insert into adoptions (repo, number, state, via, head, handed_by, author, fork, can_modify, head_repo, task, at, next_at) values ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11::timestamptz, now()), now())
     on conflict (repo, number) do update set state = 'active', via = excluded.via, handed_by = excluded.handed_by, generation = adoptions.generation + 1, head = excluded.head, regen = false, carry_head = null,
       wakes = 0, rounds = 0, merge_asked = null, refused = null, refused_at = null, handed_back = false, needs_handoff = null, told = null, wait_code = null, wait_why = null, wait_key = null, wait_since = null,
       said = null, saying = null, saying_ref = null, saying_at = null, at = excluded.at, next_at = now(), fails = 0, fork = excluded.fork or adoptions.fork,
       can_modify = excluded.can_modify, head_repo = coalesce(excluded.head_repo, adoptions.head_repo), author = coalesce(excluded.author, adoptions.author), task = coalesce(excluded.task, adoptions.task)`,
    [e.repo.toLowerCase(), n, via, e.data.head ?? "", by, author, pr?.fork === true, pr?.fork === true && pr.canModify, pr?.fork ? pr.headRepo : null, pr?.task ?? null, at ?? null],
  );
  // A new hand-off tries again each code-made write a wait may have come from; the head's one re-run stays spent, and so does a
  // landed fork review (the head has been reviewed).
  await q("delete from asks where repo = $1 and number = $2 and kind <> 'rerun' and not (kind = 'fork_review' and landed)", [e.repo.toLowerCase(), n]);
  await setClosed(q, e.repo.toLowerCase(), n, false);
}

/** A member's hand-off, judged on the PR as the code host reads it (a label or comment event says nothing of a fork, and its author
 *  is the member who handed it over): a fork's PR is adopted only where its author lets maintainers push; else a note says why. */
async function handOff(q: Query, e: Ev, n: number, via: string, by: string, f: Facts, at?: string): Promise<Effect[]> {
  if (!f.fork || f.canModify) {
    await adopt(q, e, n, via, by, f, at);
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

/** A PR's rows become prunable 90 days after its adoption closes (`closed_at`, manifest `retention`), unless it was handed back; an adopted or reopened PR keeps them. */
async function setClosed(q: Query, repo: string, n: number, closed: boolean): Promise<void> {
  for (const table of ["adoptions", "fixes", "repairs", "asks"]) await q(`update ${table} set closed_at = ${closed ? "coalesce(closed_at, now())" : "null"} where repo = $1 and number = $2`, [repo, n]);
}

type CloseHow = "merged" | "closed" | "handed back";
const CLOSE_WORDS: Record<CloseHow, string> = { merged: "merged", closed: "closed without being merged", "handed back": "handed back" };

/** A closed PR's open fix tasks end in code (the kernel closes the tasks Ship filed and stops their computers): an agent is
 *  never woken to close its own. By marker, so a fix whose task Ship has not heard of yet ends too. The task that opened the
 *  PR is told what the close means (no effect closes another agent's task). */
async function closeFixes(q: Query, e: Ev, repo: string, n: number, how: CloseHow): Promise<Effect[]> {
  if (how !== "handed back" && !(await q("select 1 from adoptions where repo = $1 and number = $2 and handed_back", [repo, n])).rowCount) await setClosed(q, repo, n, true);
  await q("update adoptions set next_at = null, wait_code = null, wait_why = null, wait_key = null, wait_since = null where repo = $1 and number = $2", [repo, n]);
  const { rows } = await q("update fixes set ended = true, ended_at = now() where repo = $1 and number = $2 and not ended returning marker", [repo, n]);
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

/** Whether handling this event reads GitHub: it is then kept as an intent for the PR's work, never read in the event path. */
function reads(e: Ev, s: Settings | null): boolean {
  if (e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" || (e.kind === "codehost.pr_changed" && e.data.change === "opened")) return true;
  if (!s?.enabled) return false;
  if (e.kind === "pull_request.labeled" || e.kind === "pull_request.unlabeled") return e.data.label === "ship";
  return e.kind === "issue_comment.created" && SHIP_COMMAND.test(e.text.split("\n")[0] ?? "");
}

/** What a PR's intents read of GitHub, once for all of them: its state as the code host reports it, and who of its actors is a member. */
type Reads = { facts: () => Promise<Facts>; member: (login: string) => Promise<boolean> };
function readsOf(ctx: HostApi, repo: string, n: number, cutoff?: number): Reads {
  let facts: Promise<Facts> | undefined;
  const members = new Map<string, Promise<boolean>>();
  return {
    facts: () => (facts ??= readFacts(ctx, repo, n, undefined, cutoff)),
    member: (login) => {
      const k = login.toLowerCase();
      const known = members.get(k) ?? isMember(ctx, repo, login, cutoff);
      members.set(k, known);
      return known;
    },
  };
}
/** The event path's reads: none (an event that would read is an intent, `reads`). */
const NO_READS: Reads = {
  facts: () => Promise.reject(new Error("the event path reads nothing")),
  member: () => Promise.reject(new Error("the event path reads nothing")),
};

/** One PR's part of a change-feed event. Its own changes are made here; its round is the work pass's (the PR is made due). */
async function onPr(q: Query, rd: Reads, e: Ev, n: number, cfg: Cfg, at?: string): Promise<Effect[]> {
  // A fleet task PR is the one the code host recorded a task opening (never the feed's footer-based author_kind).
  // So is a PR the kernel opened for the owner's own app code (its publication, recorded before the PR opened): the install's own, with no task.
  const opening = e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" || (e.kind === "codehost.pr_changed" && e.data.change === "opened") ? await rd.facts() : undefined;
  const ours = opening !== undefined && (opening.task !== null || opening.published);
  const said = await watch(q, e, n, ours);
  // Paused, nothing is adopted and no round runs, but stops, drafts, closes and reopens still land, so a resume starts from the PR as it is.
  const adopting = !cfg.paused;
  const s = effective(cfg.raw, e.repo, cfg.fleet);
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [...said];
  let row = await adoption(q, repo, n);
  // A PR that closed ends its adoption whatever its state, and whatever the repo's settings now (one Ship is off for included).
  const closed = e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && (e.data.change === "merged" || e.data.change === "closed"));
  if (closed) {
    if (row && row.state !== "closed") await q("update adoptions set state = 'closed', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return [...out, ...(await closeFixes(q, e, repo, n, e.data.merged === true || e.data.change === "merged" ? "merged" : "closed"))];
  }
  // A repo Ship is off for records nothing else and files nothing (the quiet-PR watch above still runs).
  if (!s?.enabled) return said;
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
      if (label === "ship" && adopting && s.handoff !== "none" && !(await isStopped(q, repo, n)) && (await rd.member(e.data.actor ?? ""))) out.push(...(await handOff(q, e, n, "label", e.data.actor ?? "", await rd.facts(), at)));
      else if (isStopLabel(label, s) && row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    }
    case "pull_request.unlabeled":
      if (isStopLabel(e.data.label ?? "", s) && row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      // A member taking `ship` off hands the PR back (legacy): the adoption ends and its fix tasks are told, until a fresh hand-off
      // adopts it again as a new generation. A task's own PR stays its task's.
      else if (e.data.label === "ship" && row && row.state !== "closed" && row.via !== "task" && row.task === null && !e.bot && (await rd.member(e.data.actor ?? ""))) {
        await q("update adoptions set state = 'closed', handed_back = true, refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
        return [...out, ...(await closeFixes(q, e, repo, n, "handed back"))];
      }
      break;
    case "issue_comment.created":
      // A member is a collaborator with write access, as for the label (the feed's `owner` also counts members without it).
      // `/ship` alone on the comment's first line (legacy): a sentence that starts with it hands nothing over.
      if (SHIP_COMMAND.test(e.text.split("\n")[0] ?? "") && adopting && s.handoff !== "none" && !e.bot && !(await isStopped(q, repo, n)) && (await rd.member(e.author))) out.push(...(await handOff(q, e, n, "comment", e.author, await rd.facts(), at)));
      break;
    case "pull_request.converted_to_draft":
      if (row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    case "pull_request.ready_for_review":
      if (row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    case "pull_request.reopened":
      // A PR handed back stays handed back across a close and reopen: only a fresh hand-off takes it again.
      if (row?.state === "closed" && !row.handed_back) {
        await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
        await setClosed(q, repo, n, false);
      }
      break;
    default:
  }
  row = await adoption(q, repo, n);
  if (cfg.paused || !row || row.state === "closed") return out;
  // Each event's own change (a hand-off, a stop, a close) is made above; the round is the PR's, read as it is then by the work pass.
  // Several events before the pass are one round.
  await due(q, repo, n);
  return out;
}

/** The PR is due a round now (the work pass takes it in due order; a handler's `ship.due` asks for that pass). */
const due = (q: Query, repo: string, n: number) => q("update adoptions set next_at = least(coalesce(next_at, now()), now()) where repo = $1 and number = $2 and state <> 'closed'", [repo.toLowerCase(), n]);

// A stop label that is on the PR keeps a `ship` label from adopting it: the stop wins until someone removes it.
async function isStopped(q: Query, repo: string, n: number): Promise<boolean> {
  return (await q("select 1 from adoptions where repo = $1 and number = $2 and state = 'stopped'", [repo, n])).rowCount > 0;
}

const member = (r: Row) => r.via === "label" || r.via === "comment";

/** The open filed fixes of a PR as the round reads them: ended in code when their job is over (their push landed, they idled, or
 *  their run never started), else what the PR waits on. Returns the close effects and the open fix's kind. */
async function settleFixes(q: Query, ctx: HostApi, e: Ev, repo: string, n: number, head: string, headAgeMs: number, dirty: boolean, cutoff?: number): Promise<{ out: Effect[]; busy: Book["busy"] }> {
  const out: Effect[] = [];
  const close = (markers: string[], body: string, unarmedItem?: string) => {
    for (let i = 0; i < markers.length; i += 20) out.push({ position: e.position, kind: "close_marked", markers: markers.slice(i, i + 20), body, ...(unarmedItem === undefined ? {} : { unarmed_item: unarmedItem }) });
  };
  // A task the kernel refused to create (no enabled Engineer) would keep the PR waiting forever: drop it so the fix is asked again.
  // Filing a counted fix spent a wake and a round; a row no task ever linked gives them back.
  const dropped = await q(`delete from fixes where repo = $1 and number = $2 and filed and task is null and not ended and at < now() - interval '10 minutes' returning marker ~ '${COUNTED}' as counted`, [repo, n]);
  const back = dropped.rows.filter((r) => r.counted === true).length;
  if (back) await q("update adoptions set wakes = greatest(wakes - $1, 0), rounds = greatest(rounds - $1, 0) where repo = $2 and number = $3", [back, repo, n]);
  // A fix whose own push landed (the kernel's receipt, at this PR's branch) and whose run ended has done its job: it ends now, and the
  // threads it answered are Ship's to resolve, unless its head is gone (a force-push): then they stay open for the next fix.
  const pushed = await q("update fixes set ended = true, ended_at = now(), threads = case when pushed = $3 then threads else '[]'::jsonb end where repo = $1 and number = $2 and filed and not ended and task is not null and not working and pushed is not null returning marker, pushed, intent", [repo, n, head]);
  for (const r of [...pushed.rows].sort((a, b) => String(a.marker).localeCompare(String(b.marker)))) {
    // A conflict fix keeps the PR's own change: its merge is checked against what the PR added and deleted when it was asked. One
    // that undid any of it is no repair: the fix is asked again at this head with what it undid.
    const was = IntentSchema.nullable().catch(null).parse(r.intent);
    const undone = was !== null && r.pushed === head ? await intentBroken(ctx, repo, n, was, cutoff) : [];
    if (undone.length) {
      const words = undone.slice(0, 20).join(", ");
      await q("update adoptions set intent_broken = $3, intent_head = $4, intent = $5 where repo = $1 and number = $2", [repo, n, words, head, JSON.stringify(was)]);
      close([String(r.marker)], `Ship ended this task: its merge on ${url(repo, n)} undid the pull request's own change (${words}), so the fix is asked again.`);
    } else close([String(r.marker)], `Ship closed this task: its push landed on ${url(repo, n)}, and Ship takes the PR on from its new head.`);
  }
  // One pusher at a time: someone else's push moved the head while a fix was queued or at work (its own push would be the receipt's
  // head). A move that only merged the base in (GitHub's "Update branch", a `merge main`) leaves the fix's work standing: it goes on,
  // and merges the new head in before it publishes (a fix of conflicts alone only while the new head still conflicts); that is
  // read at once, so the fix knows before it publishes again. Any other push ends it, and the round goes on from the new head. A
  // few minutes let the receipt of a fix's own push arrive first.
  {
    const others = (await q("select marker, coalesce(moved_to, head) as from from fixes where repo = $1 and number = $2 and filed and not ended and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3", [repo, n, head])).rows;
    for (const r of others) {
      if (!dirty && new RegExp(ONLY_CONFLICTS).test(String(r.marker))) continue;
      // A read that fails keeps the move unclassified: past the grace the fix ends, as for any other push.
      const only = await baseMergedOnly(ctx, repo, n, String(r.from), head, cutoff).catch((err: unknown) => {
        if (isPassCut(err)) throw err;
        console.warn(`ship: could not tell how ${repo}#${n} moved to ${head.slice(0, 12)}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
        return false;
      });
      if (only) await q("update fixes set moved_to = $2 where marker = $1", [r.marker, head]);
    }
  }
  const moved = headAgeMs > OWN_PUSH_MS ? await q("update fixes set ended = true, ended_at = now(), working = false, threads = '[]'::jsonb where repo = $1 and number = $2 and filed and not ended and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3 returning marker", [repo, n, head]) : { rows: [] };
  close(moved.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: another push moved ${url(repo, n)} to a new head, so Ship takes the PR on from there.`);
  // The kernel said the fix task has nothing left to wake it (`task.unarmed`, recorded by `onTask`). The close names that episode's
  // item, so the kernel closes the task only while it is still the newest work item and still unarmed; a run or input that arrived
  // since keeps it, and the round waits for the run's next event. When the close lands, the task's `task.cancelled` ends the fix. One
  // whose push landed was ended above.
  const unarmed = await q("select marker, unarmed_item from fixes where repo = $1 and number = $2 and filed and not ended and task is not null and unarmed_item is not null and not capped and pushed is null", [repo, n]);
  for (const r of [...unarmed.rows].sort((a, b) => String(a.marker).localeCompare(String(b.marker)))) {
    const item = z.string().min(1).max(500).safeParse(r.unarmed_item);
    // The guard is the close's whole point: a row with no episode item waits out `STALE_MS` instead of closing blind.
    if (item.success) close([String(r.marker)], `Ship ended this task: its run ended with nothing left to carry it on, so ${url(repo, n)} asks its fix afresh at the PR's head.`, item.data);
  }
  // Only the kernel's `task.unarmed` ends a fix whose run is over (a finish, a parked failure or a refusal), and a task waiting on
  // something (a reminder, a child, a question, a hook wait such as `github_wait`) is armed, so it is never reported. The one clock is
  // `STALE_MS`: a fix quiet that long ends, for what the kernel does not report (a reopen that starts no run on a blocked team route)
  // and a report that was missed. The threads it was asked are no answer: they stay open for the next fix.
  const idle = await q(`update fixes set ended = true, ended_at = now(), working = false, threads = '[]'::jsonb where repo = $1 and number = $2 and filed and not ended and task is not null and ran and not capped and at < now() - $3 * interval '1 millisecond' returning marker`, [repo, n, STALE_MS]);
  close(idle.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: it was quiet for hours and ${url(repo, n)} needs its fix asked afresh at the PR's head.`);
  // A fix whose run never started within the hour (its wake may have been dropped, or no Engineer was free): it ends and is asked afresh.
  const queued = await q(`update fixes set ended = true, ended_at = now(), threads = '[]'::jsonb where repo = $1 and number = $2 and filed and not ended and task is not null and not ran and at < now() - interval '${QUEUED_MS / 60_000} minutes' returning marker`, [repo, n]);
  close(queued.rows.map((r) => String(r.marker)).sort(), `Ship ended this task: its run did not start within an hour, so ${url(repo, n)} asks its fix afresh.`);
  // One fix at a time on a PR's branch, whatever it covers and at whatever head or hand-off it was asked (any push moves the head).
  // Only a row Ship filed counts, never an import (not `filed`).
  const open = (await q("select task is null as unlinked, ran, working, capped, (extract(epoch from now() - at) * 1000)::float8 as age from fixes where repo = $1 and number = $2 and filed and not ended", [repo, n])).rows;
  const ms = (x: Record<string, unknown>) => Number(x.age);
  const working = open.find((x) => x.working === true);
  // A push that is not yet known as the fix's own: the round comes back when its grace ends, to end the fix if it was someone else's.
  const foreign = headAgeMs <= OWN_PUSH_MS && (await q("select 1 from fixes where repo = $1 and number = $2 and filed and not ended and task is not null and head <> $3 and moved_to is distinct from $3 and pushed is distinct from $3 limit 1", [repo, n, head])).rows.length > 0;
  const grace = foreign ? OWN_PUSH_MS - headAgeMs + 1_000 : Infinity;
  if (working) return { out, busy: { kind: "working", ...(foreign ? { leftMs: grace } : {}) } };
  const queuedRow = open.find((x) => x.unlinked === true || x.ran !== true);
  if (queuedRow) return { out, busy: { kind: "queued", leftMs: Math.min(grace, (queuedRow.unlinked === true ? GRACE_MS : QUEUED_MS) - ms(queuedRow)) } };
  // A fix parked at its task's cap is still owed a run: the kernel resumes it once there is room, so it is neither ended nor
  // asked afresh here. Its resume (`attempt.started`) makes the PR due again.
  if (open.find((x) => x.capped === true)) return { out, busy: { kind: "capped" } };
  const settling = open[0];
  // A run's end waits on the kernel's word (`task.unarmed`), up to `STALE_MS`.
  if (settling) return { out, busy: { kind: "settling", leftMs: Math.min(grace, STALE_MS - ms(settling)) } };
  return { out, busy: null };
}

/** One round of an adopted PR: read its facts, decide, and return what Ship owes for it. */
export async function round(q: Query, ctx: HostApi, e: Ev, n: number, s: Settings, cfg: Cfg, row: Row, cutoff?: number, room?: () => number, aside?: Query): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  // Every read in the round starts inside the pass; a cut is the PR's deferral, never a failed round.
  const need = () => {
    if (cutoff !== undefined && !roomIn(cutoff)) throw new PassCut("the round ran out of time");
  };
  need();
  // Members' comments count from the hand-off; the PR author's own and the repo's automation accounts never do.
  const read: Facts = await readFacts(ctx, e.repo, n, { since: new Date(row.handed_at).toISOString(), ...(row.author ? { author: row.author } : {}), ignore: s.ignore_authors }, cutoff);
  // A failed approval check: whether the module still enforces it (turned off, observing, not installed: it says pass, an old result,
  // not work), and what it says, read together.
  need();
  const keep = (err: unknown) => {
    if (isPassCut(err)) throw err;
    return undefined;
  };
  const [verified, carry] = read.holds === "fail" ? await Promise.all([
    carryVerify(ctx, e.repo, n, read.head, { absentOk: true }, cutoff).catch((err: unknown) => keep(err) ?? { pass: false }),
    carryWhy(ctx, e.repo, n, read.head, cutoff).catch((err: unknown) => keep(err) ?? null),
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
      (await q(`select 1 from fixes where repo = $1 and number = $2 and head = $3 and marker ~ '${CONFLICTS}' union all select 1 from repairs where repo = $1 and number = $2 and head = $3 and phase = 'apply' and plan->>'ci_regenerates' = 'true'`, [repo, n, r.head])).rowCount > 0;
    // Ship pushes nothing to a fork: any new head of a fork's PR is its author's, and needs a fresh hand-off. (An adoption recorded
    // before its head was known has none to compare.)
    const outside = r.fork && r.head !== "" && f.state === "open" && r.needs_handoff === null ? "a new commit came from the fork, so it needs a new hand-off" : null;
    // A new head starts its own counters; a retargeted PR's new head has its base.
    await q("update adoptions set head = $3, head_at = now(), regen = $4, retargeted = false, wakes = 0, merge_asked = null, merge_asked_at = null, merge_asks = 0, refused = null, refused_at = null, needs_handoff = coalesce($5, needs_handoff) where repo = $1 and number = $2", [repo, n, f.head, regen, outside]);
    r = (await adoption(q, repo, n)) ?? r;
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
  need();
  const settled = f.state === "open" ? await settleFixes(q, ctx, e, repo, n, f.head, r.head_age, f.dirty, cutoff) : { out: [], busy: null };
  out.push(...settled.out);
  // A fix that just ended may have found its merge undid the PR's change (stored at this head).
  if (settled.out.length) r = (await adoption(q, repo, n)) ?? r;
  const busy = settled.busy;
  const live = r.state === "active" && f.state === "open" && !cfg.paused && !f.draft && !f.labels.some((l) => isStopLabel(l, s)) && r.needs_handoff === null;
  // A conflict gets Ship's own repair first (src/repair.ts): no agent and no review. The Engineer gets what it leaves.
  let leftover: string | undefined;
  // A stacked PR moves onto the default branch first: its conflicts are repaired against the base it ends on.
  if (!busy && live && !r.fork && !f.retarget && s.fix.includes("conflicts")) {
    need();
    const rep = await repairConflict(q, ctx, { repo: e.repo, number: n, head: f.head, generation: r.generation, dirty: f.dirty }, s, cutoff, aside);
    if (rep.kind === "apply") return [...out, { position: e.position, kind: "call", ...rep.call, ref: repairRef(e.repo, n, f.head) }, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair", why: "ship's repair is writing its merge commit" }))];
    if (rep.kind === "hold") return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair_held", why: rep.why }))];
    if (rep.kind === "engineer") leftover = rep.why;
    // While the repair runs, a conflicting PR waits for it; once its words went to the Engineer, the round goes on as usual.
    else if (f.dirty && !(await q(`select 1 from fixes where marker like $1 and marker ~ '${CONFLICTS}'`, [`${markerPrefix(e.repo, n, at)}%`])).rowCount) return [...out, ...(await finish(q, e, n, r, f, s, { kind: "wait", code: "repair", why: rep.why, ...(rep.in === undefined ? {} : { in: rep.in }) }))];
  }
  // The threads a fix task was asked to answer: Ship resolves them once that task ended at an earlier head; until then they wait for it.
  const taken = (await q("select head, ended, threads, pushed is not null as pushed, filed from fixes where repo = $1 and number = $2 and generation = $3 and threads <> '[]'::jsonb", [repo, n, r.generation])).rows;
  const ids = (rs: Record<string, unknown>[]) => rs.flatMap((x) => z.array(z.number()).catch([]).parse(x.threads));
  // `waiting`: asked of a task that has not ended (a push that came meanwhile is not its answer). An ended task answered its threads
  // only if its push landed (the kernel's receipt; an imported row's push is not known, so it counts as legacy did).
  const waiting = taken.filter((x) => x.ended !== true);
  const answered = taken.filter((x) => x.ended === true && x.head !== f.head && (x.pushed === true || x.filed !== true));
  // A passing check ends the retry: the next failure gets its own smaller retry first.
  if (f.holds === "pass" && r.carry_head !== null) {
    await q("update adoptions set carry_head = null where repo = $1 and number = $2", [repo, n]);
    r = { ...r, carry_head: null };
  }
  const partial = { carry, carryHead: r.carry_head, intentBroken: r.intent_head === f.head ? r.intent_broken : null, threads: { before: ids(answered), here: waiting.length ? { ids: ids(waiting), ended: waiting.every((x) => x.ended === true) } : null } };
  const facts = leftover ? { ...f, dirty: true } : f;
  const wantedFixes = f.state === "open" ? wantedAll(s, facts, partial) : [];
  // The Ship-filed fixes asked at this head for any of what is wanted now, all ended with nothing pushed: asked again after a backoff
  // (an imported row's task may have closed before the import, so it never counts).
  const prefix = markerPrefix(e.repo, n, at);
  const asked = wantedFixes.length ? (await q("select marker, (extract(epoch from now() - coalesce(ended_at, at)) * 1000)::float8 as ago from fixes where repo = $1 and number = $2 and head = $3 and generation = $4 and filed and ended and marker like 'ship:fix:%'", [repo, n, f.head, r.generation])).rows : [];
  const covering = asked.filter((x) => kindsOf(String(x.marker), prefix).some((k) => wantedFixes.some((w) => w === k)));
  const fixEnded = covering.length ? { n: covering.length, agoMs: Math.min(...covering.map((x) => Number(x.ago))) } : null;
  const asks = (await q("select kind, tries, landed, refused, (extract(epoch from now() - at) * 1000)::float8 as age from asks where repo = $1 and number = $2 and head = $3", [repo, n, f.head])).rows;
  // A fork's review lands once code review began a run at this head (a delivered call whose runs none could start is no review).
  // Read here, in the round, not in the outcome's handler: handlers make no GitHub or module reads.
  const fork = asks.find((a) => a.kind === "fork_review" && a.landed !== true);
  need();
  if (fork && (await forkReviewBegan(ctx, repo, n, f.head, cutoff))) {
    await q("update asks set landed = true where repo = $1 and number = $2 and head = $3 and kind = 'fork_review'", [repo, n, f.head]);
    fork.landed = true;
  }
  const ci = (await q(`select count(*)::int as n from fixes where repo = $1 and number = $2 and generation = $3 and marker ~ '${CI}'`, [repo, n, r.generation])).rows[0];
  need();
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
    tries: Object.fromEntries(asks.map((a) => [String(a.kind), Number(a.tries)])),
    landed: Object.fromEntries(asks.map((a) => [String(a.kind), a.landed === true])),
    refusedAsk: Object.fromEntries(asks.filter((a) => typeof a.refused === "string").map((a) => [String(a.kind), String(a.refused)])),
    retargeted: r.retargeted,
    fixEnded,
    busy,
    ...partial,
    fork: r.fork,
    needsHandoff: r.needs_handoff,
    headAgeMs: r.head_age,
    regen: r.regen && s.generated?.ci && f.state === "open" ? { workflow: s.generated.ci, run: await workflowRun(ctx, e.repo, f.head, s.generated.ci, cutoff), ageMs: r.head_age } : null,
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
    // Resolutions are returned calls filed after the answer: page them by the filing time the pass has left, keeping one call for the
    // round's own note. A page of zero leaves the PR due (its transaction rolls back) instead of returning calls past the deadline.
    const spend = CALL_COST_MS.pr_resolve_thread ?? DEFAULT_CALL_COST_MS;
    const budget = room === undefined ? Infinity : room() - effectsCost(out) - DEFAULT_CALL_COST_MS;
    const page = Math.min(30, Math.max(0, Math.floor(budget / spend)));
    if (page === 0) throw new PassCut("the round has no room for its thread resolutions");
    // Each open thread resolved by its root comment (a thread already resolved is gone from the list), asked again while one stays open.
    await upsertAsk(q, repo, n, f.head, "resolve");
    // A page a round, so one PR's reply stays small: the rest are resolved by the next asking.
    for (const comment of d.threads.slice(0, page)) out.push(call(e.position, RESOLVE_THREAD, { repo: e.repo, number: n, comment }));
  }
  if (d.kind === "merge") {
    // The approval check's stored verdict, held to the PR as it stands now, right before the merge or the enqueue is asked: an old
    // green check that no longer matches (a retarget, a dismissal, a changed setting) sends nothing. A repo the module is off for passes.
    need();
    const check = await carryVerify(ctx, e.repo, n, f.head, { absentOk: f.holds === "absent" }, cutoff).catch((err: unknown) => {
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
    const tries = await upsertAsk(q, repo, n, f.head, d.ask);
    const sent = askEffect(e, n, f, d, tries, s.stop_label);
    if (sent) out.push(sent);
    if (d.ask === "retarget") await q("update adoptions set retargeted = true where repo = $1 and number = $2", [repo, n]);
  }
  if (d.kind === "fix") {
    const task = fixTask(e, n, at, d.fixes, d.retry, s, f, d.fixes.includes("conflicts") ? leftover : undefined, r.intent_broken);
    // A conflict fix carries the PR's own change as it stands now (what its merge must keep); a fix of a merge that undid it carries
    // the change from before that merge.
    need();
    const intent = d.fixes.includes("conflicts") ? await intentOf(ctx, e.repo, n, cutoff) : d.fixes.includes("intent") ? r.intent : null;
    // An imported row at the same marker is superseded: the fix is filed afresh, so its task is created and linked again.
    const first = await q("insert into fixes (marker, repo, number, head, generation, threads, filed, intent) values ($1, $2, $3, $4, $5, $6, true, $7) on conflict (marker) do update set filed = true, task = null, ended = false, ended_at = null, at = now(), threads = excluded.threads, intent = excluded.intent where fixes.filed = false returning marker", [task.markers[0], repo, n, f.head, r.generation, JSON.stringify(d.fixes.includes("review") ? f.threads.map((t) => t.comment) : []), intent === null || intent === undefined ? null : JSON.stringify(intent)]);
    if (first.rowCount) {
      // The caps count CI and conflict work only (findings are never capped).
      if (counted(d.fixes)) await q("update adoptions set wakes = wakes + 1, rounds = rounds + 1 where repo = $1 and number = $2", [repo, n]);
      // The one smaller retry of the approval check is asked at this head: a later head that still fails is dismissed.
      if (d.fixes.includes("carry")) await q("update adoptions set carry_head = $3 where repo = $1 and number = $2", [repo, n, f.head]);
      out.push(task);
    }
  }
  return [...out, ...(await finish(q, e, n, r, f, s, d, book))];
}

/** A code-made write asked at this head: recorded once, or asked again (one more try, a fresh wait); → its try number. */
async function upsertAsk(q: Query, repo: string, n: number, head: string, kind: Asked): Promise<number> {
  const { rows } = await q("insert into asks (repo, number, head, kind) values ($1, $2, $3, $4) on conflict (repo, number, head, kind) do update set at = now(), tries = asks.tries + 1, landed = false, refused = null returning tries", [repo, n, head, kind]);
  return Number(rows[0]?.tries ?? 1);
}

/** The waits where a person's approval is all that is left: Ship asks GitHub for a relevant reviewer's review there, once at a head. */
const APPROVAL_WAITS = new Set<WaitCode>(["approval", "app_cannot_approve", "reapprove"]);

/**
 * The end of every round: what the PR waits on and when it is next due, stored for the pass, the page and the Fleet Steward. The
 * people of a wait that holds it for a person are told once at a head (a fleet PR's own task hears it unless quiet: its agent's push
 * would cancel an approval; a member's PR gets its author assigned); where a person's approval is all that is left, a review is asked
 * on GitHub; the status note says what changed.
 */
async function finish(q: Query, e: Ev, n: number, r: Row, f: Facts, s: Settings, d: Decision, book?: Book): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [];
  let decided = d;
  if (d.kind === "wait" && APPROVAL_WAITS.has(d.code) && !f.reviewRequested && f.state === "open") {
    // A review asked at this head is not asked again once GitHub took it; one it refused, or that did not land, is asked again later.
    const ago = book?.asked.review;
    const left = ago === undefined ? 0 : book?.landed.review ? Infinity : backoff(book?.tries.review ?? 1) - ago;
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
  const stored = await q(
    `update adoptions set wait_code = $3, wait_why = $4, wait_since = case when wait_key is distinct from $5 then now() else wait_since end, wait_key = $5, fails = 0,
       next_at = case when $6 then null else now() + $7 * interval '1 millisecond' end where repo = $1 and number = $2 returning (extract(epoch from now() - wait_since) * 1000)::float8 as age`,
    [repo, n, code, waiting?.why ?? null, `${f.head}:${r.generation}:${owner}`, sticky, Math.max(0, Math.round(inMs ?? 0))],
  );
  // A machine's wait past its bound (GitHub's merge state still stale, checks or a fix running long): said on the PR.
  const late = w && w.bound !== null && waiting && Number(stored.rows[0]?.age) > w.bound ? { kind: "late" as const, owner: w.owner, why: waiting.why, head: f.head } : undefined;
  if (decided.kind === "wait" && w?.hold && r.told !== `${f.head}:${decided.code}`) {
    await q("update adoptions set told = $3 where repo = $1 and number = $2", [repo, n, `${f.head}:${decided.code}`]);
    const resumes = w.cap ? "A person lifts it, or a new hand-off resumes it." : decided.code === "fork_handoff" ? "It needs a new hand-off." : "Push a new commit to it to resume.";
    if (r.task && !w.quiet) out.push({ position: e.position, kind: "comment", task: r.task, body: `Ship holds ${url(e.repo, n)}: ${decided.why}. ${resumes}` });
    else if (!r.task && r.author && !/\[bot\]$/i.test(r.author)) out.push(call(e.position, ASSIGN, { repo: e.repo, number: n, login: r.author }));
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

const CoreEv = z.object({ position: z.string(), kind: z.string(), taskId: z.string().optional(), body: z.object({ markers: z.array(z.string()).default([]) }).loose().nullish().transform((v) => v ?? { markers: [] }) });
const Pushed = z.object({ repo: z.string(), branch: z.string(), head: z.string() }).loose();

/** The core's task events: a task carrying one of Ship's markers is that fix's task; its push, its run's start and end, its close and
 *  the kernel's word that it has nothing left to wake it (`task.unarmed`) make its PR due now. */
async function onTask(q: Query, raw: unknown): Promise<Effect[]> {
  const e = CoreEv.safeParse(raw);
  if (!e.success) return [];
  // A check Ship started (its conflict repair) ended: its PR is due, which reads the result.
  if (e.data.kind === "check.finished") {
    const check = z.string().catch("").parse(e.data.body["sandbox"]);
    const { rows } = await q("select distinct repo, number from repairs where check_id = $1 and phase = 'check'", [check]);
    for (const x of rows) await due(q, String(x.repo), Number(x.number));
    return [];
  }
  // Ship's settings changed: every PR it holds is rounded under them now (a repo turned back on has no other event to wait for).
  if (e.data.kind === "settings.changed") {
    await q("update adoptions set next_at = now() where state <> 'closed'");
    return [];
  }
  if (!e.data.taskId) return [];
  const id = e.data.taskId;
  if (e.data.kind === "task.created") {
    for (const m of e.data.body.markers) if (m.startsWith("ship:fix:") || m.startsWith("ship:dependabot:")) await q("update fixes set task = $2 where marker = $1 and task is null", [m, id]);
    return [];
  }
  // A fix task's push landed (the kernel's receipt): kept when it is to the PR's own branch, so the round knows the new head is the fix's.
  if (e.data.kind === "code.pushed") {
    const p = Pushed.safeParse(e.data.body);
    if (!p.success) return [];
    const { rows } = await q("update fixes f set pushed = $2 from adoptions a where f.task = $1 and not f.ended and a.repo = f.repo and a.number = f.number and a.repo = lower($3) and a.head_ref = $4 returning f.repo, f.number", [id, p.data.head, p.data.repo, p.data.branch]);
    return dueAll(q, rows);
  }
  // A reopened task is at work again: its fix no longer ended, so the PR waits for it rather than merging or filing a second one.
  if (e.data.kind === "task.reopened") {
    // Only when no newer fix is at work on the same PR: the push gate admits one task at a time, so an older reopened task stays ended.
    // A newer row filed but not yet linked is at work too: the round waits for it in its first minutes.
    const { rows } = await q("update fixes set ended = false, ended_at = null, at = now(), capped = false, unarmed_item = null where task = $1 and ended and not exists (select 1 from fixes o where o.repo = fixes.repo and o.number = fixes.number and o.filed and not o.ended and (o.task <> $1 or o.task is null and o.at > now() - interval '10 minutes')) returning repo, number", [id]);
    return dueAll(q, rows);
  }
  // A run started: the task is at work. Its PR is due, so one closed meanwhile (the close not yet heard) ends the task before it works.
  if (e.data.kind === "attempt.started") {
    const { rows } = await q("update fixes set working = true, ran = true, capped = false, unarmed_item = null, at = now() where task = $1 and not ended returning repo, number", [id]);
    const closed = (await q("select f.marker, f.repo, f.number from fixes f join adoptions a on a.repo = f.repo and a.number = f.number where f.task = $1 and a.state = 'closed'", [id])).rows;
    const out: Effect[] = [];
    for (const r of closed) {
      await q("update fixes set ended = true, ended_at = now() where marker = $1", [r.marker]);
      out.push({ position: e.data.position, kind: "close_marked", markers: [String(r.marker)], body: `Ship is no longer working ${url(String(r.repo), Number(r.number))}: nothing is left to fix on it.` });
    }
    await dueAll(q, rows);
    return out;
  }
  // A run ended: the PR is due now, whatever the run did (its push, a failure, nothing): the round ends a fix whose push landed. A run's
  // end with nothing left to wake the task is the kernel's to report (`task.unarmed`).
  if (e.data.kind === "attempt.done" || e.data.kind === "attempt.failed" || e.data.kind === "attempt.stopped" || e.data.kind === "attempt.refused") {
    const why = typeof e.data.body["why"] === "string" ? e.data.body["why"] : "";
    // A run that failed at its task's cap is parked, not done: the kernel resumes it once there is room, so the fix is kept.
    const capped = e.data.kind === "attempt.failed" && why.startsWith(CAP_REFUSAL);
    const { rows } = await q("update fixes set working = false, capped = $2, at = now() where task = $1 and not ended returning repo, number", [id, capped]);
    return dueAll(q, rows);
  }
  // The kernel's word that the fix task has nothing left to wake it (its run finished; no reminder, child or wait is armed): recorded, and
  // the PR's round ends the fix (`settleFixes`), under the kill switch and the repo's settings like every other end. A run that starts
  // before that round clears it. A task that is no open Ship fix changes nothing.
  if (e.data.kind === "task.unarmed") {
    const item = z.string().min(1).max(500).safeParse(e.data.body["item"]);
    if (!item.success) return [];
    const reason = typeof e.data.body["reason"] === "string" ? e.data.body["reason"] : "";
    // A task parked at its spend cap is not unarmed: its own resume wakes it, and a fresh fix would spend past that cap.
    if (reason.startsWith(CAP_REFUSAL)) {
      const { rows } = await q("update fixes set capped = true, unarmed_item = null, working = false where task = $1 and filed and not ended returning repo, number", [id]);
      return dueAll(q, rows);
    }
    const { rows } = await q("update fixes set unarmed_item = $2, working = false where task = $1 and filed and not ended and not capped returning repo, number", [id, item.data]);
    return dueAll(q, rows);
  }
  if (e.data.kind !== "task.done" && e.data.kind !== "task.cancelled") return [];
  // A fix whose push landed is ended by the PR's round (`settleFixes`), which first checks its merge kept the PR's own change.
  const { rows } = await q("update fixes set ended = pushed is null, ended_at = case when pushed is null then now() end, working = false where task = $1 and not ended returning repo, number", [id]);
  return dueAll(q, rows);
}

/** Each PR the task events named is due now. */
async function dueAll(q: Query, rows: Record<string, unknown>[]): Promise<Effect[]> {
  for (const pr of new Map(rows.map((x) => [`${x.repo}#${x.number}`, { repo: String(x.repo), number: Number(x.number) }])).values()) await due(q, pr.repo, pr.number);
  return [];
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
    await q(kept
      ? "update adoptions set said = saying, saying = null, saying_ref = null, saying_at = null where repo = $1 and number = $2 and saying_ref = $3"
      : `update adoptions set saying_ref = null, next_at = least(coalesce(next_at, 'infinity'), now() + interval '${NOTE_WAIT}') where repo = $1 and number = $2 and saying_ref = $3`, [nt[1]!, Number(nt[2]), ref]);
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
    // Ship's request for a person's review: its refusal (no eligible reviewer, a missing App permission) is said on the wait and asked
    // again later. A dismissal that did not land is asked again later too.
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
    await q("update adoptions set merge_asked_at = 'epoch', next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [repo, n, refusedWait(row.merge_asks)]);
    return [];
  }
  const why = said.replace(refused, "").slice(0, 300);
  // GitHub queues a PR that is part of a stack only through its async merge API: the next round (every gate it has: the switch, the
  // approval check, the merge rule) asks at this head that way, as the owner's sign-in, the way legacy queued stacks.
  if (/part of a stack/i.test(why) && !asStack) {
    await q("update adoptions set stack_head = $3, merge_asked = null, merge_asked_at = null where repo = $1 and number = $2", [repo, n, head]);
    await due(q, repo, n);
    return [];
  }
  // GitHub's no to a merge may lift with no new commit (its merge state caught up, another merge landed first, an App permission
  // granted, a rule changed): the PR stays Ship's, its merge is asked again on a backoff (`refusedWait`, by the asks at this head) or
  // sooner when the default branch moves, and the fleet hears of it while it lasts (health.ts). Its words are said on the PR once each.
  await q("update adoptions set refused = $3, refused_at = now(), merge_asked_at = 'epoch', next_at = now() + $4 * interval '1 millisecond' where repo = $1 and number = $2", [repo, n, why, refusedWait(row.merge_asks)]);
  const e: Ev = { position: o.data.position, kind: "call.outcome", repo, author: "", text: "", bot: false, data: {} };
  return note(q, e, n, { ...row, refused: why }, { kind: "refused", why });
}

async function onGithub(q: Query, raw: unknown, cfg: Cfg): Promise<Effect[]> {
  const e = parseEvent(raw);
  if (!e) return [];
  // The default branch moved (the feed's push: a merge, anyone's push): GitHub's refusal of the repo's longest-waiting PR may have
  // lifted, or its stale merge state been worked out (the merge it collided with landed), so it is asked or read again now. One PR a
  // move, no read per PR; never one whose merge ask is in flight.
  if (e.kind === "push") {
    const { rows } = await q(
      `update adoptions set refused_at = case when refused_at is null then null else 'epoch'::timestamptz end, next_at = now() where (repo, number) = (
         select repo, number from adoptions where repo = $1 and state = 'active' and (refused_at is not null or wait_code = 'settling')
         order by coalesce(refused_at, wait_since), number limit 1) returning repo, number, head`,
      [e.repo.toLowerCase()],
    );
    for (const r of rows) await q("delete from asks where repo = $1 and number = $2 and head = $3 and kind = 'settle'", [r.repo, r.number, r.head]);
    return [];
  }
  const s = effective(cfg.raw, e.repo, cfg.fleet);
  const out: Effect[] = [];
  for (const n of prsOf(e)) {
    const repo = e.repo.toLowerCase();
    // An event that reads is an intent for the PR's work, and so is every later event of its PR, so each PR's events keep their order.
    if (reads(e, s) || (await q("select 1 from pending where repo = $1 and number = $2 limit 1", [repo, n])).rowCount > 0) {
      await q("insert into pending (position, repo, number, kind, body) values ($1, $2, $3, 'event', $4) on conflict do nothing", [e.position, repo, n, JSON.stringify(raw)]);
      continue;
    }
    out.push(...(await onPr(q, NO_READS, e, n, cfg)));
  }
  return out;
}

/** What the current work pass left (one pass at a time runs on Ship's own subscription): a full page asks for another pass at
 *  once, unless something in it failed (the tick then tries again, so a failing read never loops). Reset as each pass starts. */
export const pass = { more: false, failed: false };

const Snapshot = z.object({
  position: z.string(),
  body: z.object({
    resource: z.string(),
    data: z.object({
      reason: z.string(),
      default_branch: z.string(),
      default_tip: z.string(),
      prs: z.array(z.object({ number: z.number().int(), head: z.string(), base_ref: z.string(), draft: z.boolean(), author: z.string(), labels: z.array(z.string()), reviews: z.string(), checks: z.unknown(), statuses: z.unknown() }).loose()),
    }).loose(),
  }).loose(),
}).loose();

/**
 * `github.pr_state`, the feed's snapshot of every open PR of a repo (DB only). It only marks PRs due; the round's live read
 * decides and writes. A PR Ship holds is due now when it is no longer open, when its entry changed since the last snapshot
 * (head, draft, base, labels, reviews, checks, statuses), when it targets a default branch that moved, or, after the feed lost
 * events, whatever it shows (a state that went and came back in the gap may have been read meanwhile). A snapshot at or
 * before the last one seen (a replay) is skipped. The baseline and a loss start the quiet watch of the people's PRs open then,
 * since no opening of theirs was announced (the fleet's own leave it at the duty's first read).
 */
async function onState(q: Query, raw: unknown): Promise<void> {
  const p = Snapshot.safeParse(raw);
  if (!p.success) throw new Error(`ship: a github.pr_state it can't read: ${p.error.issues[0]?.message ?? "invalid"}`);
  const repo = p.data.body.resource.toLowerCase();
  const s = p.data.body.data;
  const prior = (await q("select position, tip from snapshots where repo = $1 for update", [repo])).rows[0];
  if (prior && BigInt(String(prior.position)) >= BigInt(p.data.position)) return;
  await q("insert into snapshots (repo, position, tip) values ($1, $2, $3) on conflict (repo) do update set position = excluded.position, tip = excluded.tip", [repo, p.data.position, s.default_tip]);
  // The first snapshot Ship sees of a repo counts as its baseline (a baseline logged before Ship read snapshots is never delivered).
  const baseline = !prior || s.reason === "baseline" || s.reason === "loss";
  if (baseline) {
    for (const pr of s.prs) if (!/\[bot\]$/i.test(pr.author)) await q("insert into watched (repo, number, author, draft, activity) values ($1, $2, $3, $4, now()) on conflict do nothing", [repo, pr.number, pr.author.toLowerCase(), pr.draft]);
  }
  const open = s.prs.map((pr) => pr.number);
  const was = new Map((await q("select number, fp from seen where repo = $1", [repo])).rows.map((r) => [Number(r.number), String(r.fp)]));
  const changed: number[] = [];
  for (const pr of s.prs) {
    const fp = createHash("sha256").update(JSON.stringify([pr.head, pr.draft, pr.base_ref, pr.labels, pr.reviews, pr.checks, pr.statuses])).digest("hex").slice(0, 32);
    if (was.get(pr.number) === fp) continue;
    changed.push(pr.number);
    await q("insert into seen (repo, number, fp) values ($1, $2, $3) on conflict (repo, number) do update set fp = excluded.fp", [repo, pr.number, fp]);
  }
  await q("delete from seen where repo = $1 and not (number = any($2))", [repo, open]);
  const moved = prior && String(prior.tip) !== s.default_tip ? s.prs.filter((pr) => pr.base_ref === s.default_branch).map((pr) => pr.number) : [];
  const { rows } = await q(
    `update adoptions set next_at = now() where repo = $1 and state <> 'closed' and (next_at is null or next_at > now())
       and ($4 or not (number = any($2)) or number = any($3)) returning number`,
    [repo, open, [...changed, ...moved], s.reason === "loss"],
  );
  // Each mark is said, so a feed whose edges keep missing what its snapshot shows is visible.
  for (const r of rows) {
    const n = Number(r.number);
    console.log(`ship: github.pr_state made ${repo}#${n} due: ${!open.includes(n) ? "no longer open" : changed.includes(n) ? "its entry changed" : moved.includes(n) ? "the default branch moved" : "the feed lost events"}`);
  }
}

/**
 * One due PR's work in the pass, in its own transaction (`workPass`): its intents in log order with one read of GitHub shared by them,
 * then its round. A row of a repo Ship no longer works is only read for its state, and closed if GitHub says so.
 */
export async function workPr(q: Query, ctx: HostApi, position: string, pr: { repo: string; number: number }, cfg: Cfg, cutoff?: number, room?: () => number, aside?: Query): Promise<Effect[]> {
  const out: Effect[] = [];
  const need = () => {
    if (cutoff !== undefined && !roomIn(cutoff)) throw new PassCut("the PR's work ran out of time");
  };
  need();
  const rd = readsOf(ctx, pr.repo, pr.number, cutoff);
  // One pass at a time on a PR: a second one waits here, then finds the intents taken and the round not yet due again.
  const held = await q("select next_at <= now() as due from adoptions where repo = $1 and number = $2 for update", [pr.repo, pr.number]);
  const { rows } = await q("select position, body, to_json(at) #>> '{}' as at from pending where repo = $1 and number = $2 order by position::bigint for update", [pr.repo, pr.number]);
  if (!rows.length && held.rows[0]?.due !== true) return [];
  for (const r of rows) {
    need();
    const e = parseEvent(r.body);
    if (e) out.push(...(await onPr(q, rd, e, pr.number, cfg, String(r.at))));
    await q("delete from pending where position = $1 and repo = $2 and number = $3", [r.position, pr.repo, pr.number]);
  }
  const row = await adoption(q, pr.repo, pr.number);
  if (!row || row.state === "closed" || cfg.paused) return out.map((x) => ({ ...x, position }));
  const s = effective(cfg.raw, pr.repo, cfg.fleet);
  const e: Ev = { position, kind: "ship.again", repo: pr.repo, author: "", text: "", bot: false, data: {} };
  if (!s?.enabled) {
    // Ship no longer works this repo: the row is kept only until GitHub says the PR closed (a legacy row included).
    const f = await rd.facts();
    if (f.state !== "open") {
      await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [pr.repo, pr.number]);
      out.push(...(await closeFixes(q, e, pr.repo, pr.number, f.state === "merged" ? "merged" : "closed")));
    } else await q("update adoptions set next_at = null where repo = $1 and number = $2", [pr.repo, pr.number]);
    return out.map((x) => ({ ...x, position }));
  }
  need();
  out.push(...(await round(q, ctx, e, pr.number, s, cfg, row, cutoff, room, aside)));
  return out.map((x) => ({ ...x, position }));
}

/** The PRs a work pass has something to do for now (`due` is when they became due): the one predicate the pass selects by (`duties.ts`)
 *  and `wake` asks, so an event never wakes a pass that would find nothing. */
export const DUE_PRS = `(
  select repo, number, due from (
    select repo, number, ready_at as due from pending p where ready_at <= now()
      -- A PR backing off after a failure waits whole: an intent recorded since does not cut its backoff short.
      and not exists (select 1 from pending o where o.repo = p.repo and o.number = p.number and o.tries > 0 and o.ready_at > now())
      and not exists (select 1 from adoptions a where a.repo = p.repo and a.number = p.number and a.fails > 0 and a.next_at > now())
      -- A PR a pass deferred waits whole too: an intent recorded since does not cut its backoff short.
      and not exists (select 1 from adoptions a where a.repo = p.repo and a.number = p.number and a.deferrals > 0 and a.next_at > now())
    union all
    select repo, number, next_at from adoptions a where state <> 'closed' and next_at <= now()
      and not exists (select 1 from pending p where p.repo = a.repo and p.number = a.number and p.ready_at > now())
  ) u where not exists (select 1 from round_claims c where c.repo = u.repo and c.number = u.number and c.until > now())
) d`;

/** Ship's own `ship.due` when the work pass has something to do now (an intent, a PR an event made due) in a repo Ship works and is
 *  not paused: the event path never waits on it. */
async function wake(q: Query, position: string | undefined, cfg: Cfg): Promise<Effect[]> {
  if (!position || cfg.paused) return [];
  if ((await q("select 1 from owed_calls limit 1")).rows.length) return [{ position, kind: "emit", event: DUE, body: {} }];
  // The PRs the work pass would pick: a backing-off PR has nothing for a pass until its wait runs out.
  const { rows } = await q(`select distinct repo from ${DUE_PRS}`);
  return rows.some((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled) ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}
export const DUE = "ship.due";

/** One work pass; `reservedMs` is the filing time the effects of earlier events in this delivery already hold. */
type PassFn = (ctx: HostApi, raw: unknown, cfg: Cfg, reservedMs?: number) => Promise<Effect[]>;

export async function handle(handler: string, input: unknown, ctx: HostApi, onPass?: PassFn): Promise<Effect[]> {
  const raw = z.object({ events: z.array(z.unknown()) }).safeParse(input);
  const events = (raw.success ? raw.data.events : []).flatMap((v) => {
    const p = z.object({ position: z.string(), kind: z.string().optional() }).loose().safeParse(v);
    return p.success ? [{ position: p.data.position, kind: p.data.kind, raw: v }] : [];
  });
  const cfg = await readConfig(ctx);
  // A replay returns what the first delivery owed, except Ship's own writes once it is paused: the kill switch holds them.
  const stored = (effects: unknown) => Stored.parse(effects).filter((x) => !(cfg.paused && x.kind === "call"));
  const last = events.at(-1)?.position;
  if (handler === "on_state") {
    // State only: DB work in one transaction, nothing owed on a replay but the wake.
    await ctx.db.tx(async ({ query: q }) => {
      for (const e of events) {
        await deliverOnce(q, e.position, stored, async () => {
          await onState(q, e.raw);
          return [];
        });
      }
    });
    return wake(ctx.db.query, last, cfg);
  }
  if (handler === "on_github" || handler === "on_task") {
    // The event handlers are database work only: one transaction. A call an event owes (or one a delivery stored before this) is recorded for the work pass, never returned.
    const out = await ctx.db.tx(async ({ query: q }) => {
      const mine: Effect[] = [];
      for (const e of events) {
        const prior = (await q("select effects from deliveries where position = $1", [e.position])).rows[0];
        const all = prior ? Stored.parse(prior.effects) : await (handler === "on_github" ? onGithub(q, e.raw, cfg) : onTask(q, e.raw));
        const rest = all.filter((x) => x.kind !== "call");
        const calls = all.filter((x) => x.kind === "call");
        for (const [i, c] of calls.entries()) await q("insert into owed_calls (position, seq, effect) values ($1, $2, $3) on conflict do nothing", [e.position, i, JSON.stringify(c)]);
        if (!prior) await q("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(rest)]);
        else if (calls.length) await q("update deliveries set effects = $2 where position = $1", [e.position, JSON.stringify(rest)]);
        mine.push(...rest);
      }
      return mine;
    });
    return [...out, ...(await wake(ctx.db.query, last, cfg))];
  }
  if (handler !== "on_ship") throw new Error(`ship has no subscriber ${handler}`);
  // The work pass (the tick, `ship.due`) and the outcomes riding its subscription. A pass runs each PR in its own transaction
  // (`workPass`); an outcome is one transaction of its own.
  Object.assign(pass, { more: false, failed: false });
  const out: Effect[] = [];
  let outcome = false;
  let dueAsked = false;
  let handled = 0;
  const batchStarted = performance.now();
  for (const e of events) {
    // Between events: the batch's own budget and the delivery's reserve decide, whether or not the last event returned anything. Each
    // event's delivery row is already stored, so the retry skips it and starts here.
    if (handled > 0 && batchYield(performance.now() - batchStarted, ctx.call.deadline(), Date.now())) {
      throw new RetryAt(`ship: the batch's budget is used up at ${e.position}: the rest runs in the next call`, Date.now());
    }
    if (e.kind === "call.outcome") {
      outcome = true;
      out.push(...(await ctx.db.tx(({ query: q }) => deliverOnce(q, e.position, stored, () => onOutcome(q, e.raw)))));
    } else if (onPass) {
      const prior = (await ctx.db.query("select effects from deliveries where position = $1", [e.position])).rows[0];
      Object.assign(pass, { more: false, failed: false });
      const mine = prior ? stored(prior.effects) : await onPass(ctx, e.raw, cfg, effectsCost(out));
      // A full page asks for the next pass directly.
      if (!prior && pass.more && !pass.failed && !dueAsked) {
        mine.push({ position: e.position, kind: "emit", event: DUE, body: {} });
        dueAsked = true;
      }
      // The calls the event path owes go out with the pass and are stored with its effects: their rows go in the transaction that keeps them.
      const owed = prior || cfg.paused ? [] : (await ctx.db.query("select position, seq, effect from owed_calls order by position::bigint, seq limit 100")).rows;
      mine.push(...owed.flatMap((r) => Stored.parse([r.effect]).map((c) => ({ ...c, position: e.position, of: [String(r.position)] }))));
      if (!prior) {
        await ctx.db.tx(async ({ query: q }) => {
          await q("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [e.position, JSON.stringify(mine)]);
          for (const r of owed) await q("delete from owed_calls where position = $1 and seq = $2", [r.position, r.seq]);
        });
      }
      out.push(...mine);
    }
    handled++;
  }
  // An outcome that made a PR due asks for a pass too.
  return outcome ? [...out, ...(await wake(ctx.db.query, last, cfg))] : out;
}
