// Ship's event intake: the change feed's events, the core's task events and the feed's snapshots, each turned into Ship's rows. Database
// work only, no settings read: a PR Ship holds and any event that could adopt one are kept as intents in `pending` in log order, and
// the PR is made due for the work pass (work.ts), which reads the settings and GitHub.
//   hand-off   a member's `ship` label or `/ship` comment adopts a PR (a new generation); the stop label, a draft or a close
//              stops it; the fleet's own task PRs and Dependabot's (by the repo's setting) are adopted when opened. A fork's
//              PR is adopted only where its author lets maintainers push.
//   re-round   a fix task's push, run end or close, the code host's own PR change, or the feed's snapshot showing the PR changed
//              or gone (`onState`) makes the PR due now.
import { createHash } from "node:crypto";
import { z, type HostApi } from "@aidenhq/core-sdk";
import { NOTE, type Facts } from "./codehost.ts";
import { parseEvent, prsOf, type Ev } from "./events.ts";
import { isStopLabel, type Cfg, type Settings } from "./settings.ts";

export type Query = HostApi["db"]["query"];
/** The status note's marker: code review never reads a note carrying it as an answer. */
export const STATUS_MARKER = "aidenhq-ship";
/** The quiet-PR notes: the nudge, and the closing words once the close is confirmed. */
export const QUIET_MARKER = "aidenhq-ship-quiet";
export const CLOSED_MARKER = "aidenhq-ship-closed";
/** The start of the kernel's refusal when a run hits its task's own spend cap (core/src/policy/spend.ts `CAP_REFUSAL`): that task
 *  parks and resumes by itself once there is room, so Ship keeps it rather than ending it and filing a fix with a fresh budget. */
const CAP_REFUSAL = "Task spend cap reached";
const SHIP_COMMAND = /^\/ship\s*$/;

export type Effect =
  | { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] }
  | { position: string; kind: "call"; connection: string; tool: string; args: Record<string, unknown>; ref?: string | undefined; of?: string[] | undefined }
  | { position: string; kind: "comment"; task: string; body: string }
  | { position: string; kind: "notify"; notice: { kind: "decision"; text: string } }
  | { position: string; kind: "close_marked"; markers: string[]; body: string; unarmed_item?: string | undefined }
  | { position: string; kind: "emit"; event: string; body: Record<string, never> };
const Stored = z.array(z.union([
  z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string(), title: z.string(), body: z.string(), markers: z.array(z.string()) }),
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional(), of: z.array(z.string()).optional() }),
  z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }),
  z.object({ position: z.string(), kind: z.literal("notify"), notice: z.object({ kind: z.literal("decision"), text: z.string() }) }),
  z.object({ position: z.string(), kind: z.literal("close_marked"), markers: z.array(z.string()), body: z.string(), unarmed_item: z.string().optional() }),
  // A pass's ask for the next one (a full page), kept with the pass so a replay asks it too.
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.string(), body: z.object({}).strict().transform((): Record<string, never> => ({})) }),
]));
/** Effects as a delivery stored them. */
export const storedEffects = (effects: unknown): Effect[] => Stored.parse(effects);
export const call = (position: string, t: { connection: string; tool: string }, args: Record<string, unknown>, ref?: string): Effect => ({ position, kind: "call", connection: t.connection, tool: t.tool, args, ...(ref ? { ref } : {}) });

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
  owner_told: z.string().nullable(),
  head_age: z.number(),
  handed_at: z.string(),
  base: z.string().nullable(),
  intent_broken: z.string().nullable(),
  intent_head: z.string().nullable(),
  intent: z.unknown(),
  intent_unverified: z.string().nullable(),
});
export type Row = z.infer<typeof RowSchema>;
// A status note sent and not yet heard delivered holds back a repeat of itself this long; after it the next round sends it again.
export const NOTE_WAIT = "10 minutes";
export async function adoption(q: Query, repo: string, number: number): Promise<Row | undefined> {
  const r = (await q(`select state, via, head, generation, wakes, rounds, merge_asked, (extract(epoch from now() - merge_asked_at) * 1000)::float8 as merge_ago, stack_head, merge_asks, fork, can_modify, task, author, said, case when saying_at > now() - interval '${NOTE_WAIT}' then saying end as saying, retargeted, carry_head, regen, refused, (extract(epoch from now() - refused_at) * 1000)::float8 as refused_ago, handed_back, needs_handoff, told, owner_told, (extract(epoch from now() - head_at) * 1000)::float8 as head_age, to_json(at) #>> '{}' as handed_at, base, intent_broken, intent_head, intent, intent_unverified from adoptions where repo = $1 and number = $2`, [repo, number])).rows[0];
  return r ? RowSchema.parse(r) : undefined;
}

export const url = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;

/** Hand a PR to Ship: a new generation, with its counters, asks and waits reset. `pr`: the PR as the code host read it (its author,
 *  and a fork's head); without it the author is the opening event's own. `at`: when the hand-off happened (its comment window). */
async function adopt(q: Query, e: Ev, n: number, via: string, pr?: Facts, at?: string): Promise<void> {
  const author = pr ? pr.author || null : e.kind === "pull_request.opened" && e.author ? e.author : null;
  await q(
    `insert into adoptions (repo, number, state, via, head, author, fork, can_modify, head_repo, task, at) values ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()))
     on conflict (repo, number) do update set state = 'active', via = excluded.via, generation = adoptions.generation + 1, head = excluded.head, regen = false, carry_head = null, intent_broken = null, intent_head = null, intent = null, intent_unverified = null,
       wakes = 0, rounds = 0, merge_asked = null, refused = null, refused_at = null, handed_back = false, needs_handoff = null, told = null, wait_code = null, wait_why = null, wait_key = null, wait_since = null,
       said = null, saying = null, saying_ref = null, saying_at = null, at = excluded.at, fork = excluded.fork or adoptions.fork,
       can_modify = excluded.can_modify, head_repo = coalesce(excluded.head_repo, adoptions.head_repo), author = coalesce(excluded.author, adoptions.author), task = coalesce(excluded.task, adoptions.task)`,
    [e.repo.toLowerCase(), n, via, e.data.head ?? "", author, pr?.fork === true, pr?.fork === true && pr.canModify, pr?.fork ? pr.headRepo : null, pr?.task ?? null, at ?? null],
  );
  await q("insert into due (repo, number, next_at) values ($1, $2, now()) on conflict (repo, number) do update set next_at = now(), tries = 0, err = null", [e.repo.toLowerCase(), n]);
  // A new hand-off tries again each code-made write a wait may have come from; the head's one re-run stays spent, and so does a
  // landed fork review (the head has been reviewed).
  await q("delete from asks where repo = $1 and number = $2 and kind <> 'rerun' and not (kind = 'fork_review' and landed)", [e.repo.toLowerCase(), n]);
  await setClosed(q, e.repo.toLowerCase(), n, false);
}

/** A member's hand-off, judged on the PR as the code host reads it (a label or comment event says nothing of a fork, and its author
 *  is the member who handed it over): a fork's PR is adopted only where its author lets maintainers push; else a note says why. */
async function handOff(q: Query, e: Ev, n: number, via: string, f: Facts, at?: string): Promise<Effect[]> {
  if (!f.fork || f.canModify) {
    await adopt(q, e, n, via, f, at);
    return [];
  }
  return [call(e.position, NOTE, { repo: e.repo, number: n, marker: STATUS_MARKER, body: "Ship can't work on this pull request: its branch is in a fork whose author doesn't let maintainers push to it. Turn on \"Allow edits by maintainers\" and hand it over again." })];
}

// Dependabot by its login and GitHub's bot mark; a person's login can't end in `[bot]`.
const isDependabot = (e: Ev) => e.bot && e.author.toLowerCase().startsWith("dependabot");
const AUTHORED = new Set(["pull_request.synchronize", "issue_comment.created", "pull_request_review_comment.created"]);

/** The quiet-PR bookkeeping: a person's open PR (no bot's, no fleet task's), and when its author last did anything. */
async function watch(q: Query, e: Ev, n: number, fleet: boolean): Promise<void> {
  const repo = e.repo.toLowerCase();
  // Either word of the close (the code host's own, or the feed's) ends the watch. The closing words follow the quiet close's own outcome (`onOutcome`).
  if (e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && e.data.change === "closed")) {
    await q("delete from watched where repo = $1 and number = $2", [repo, n]);
    return;
  }
  // A reopened PR starts a fresh quiet period (its row went when it closed).
  if ((e.kind === "pull_request.opened" || e.kind === "pull_request.reopened") && !e.bot && !fleet) {
    await q("insert into watched (repo, number, author, draft, activity) values ($1, $2, $3, $4, now()) on conflict do nothing", [repo, n, e.author.toLowerCase(), e.data.draft === true]);
  } else if (e.kind === "pull_request.converted_to_draft" || e.kind === "pull_request.ready_for_review") {
    await q("update watched set draft = $3 where repo = $1 and number = $2", [repo, n, e.kind === "pull_request.converted_to_draft"]);
  } else if (AUTHORED.has(e.kind)) {
    await q("update watched set activity = now(), nudged_at = null, nudge_head = null, closing_at = null, close_by = null where repo = $1 and number = $2 and author = $3", [repo, n, e.author.toLowerCase()]);
  }
}

/** A PR's rows become prunable 90 days after its adoption closes (`closed_at`, manifest `retention`), unless it was handed back; an adopted or reopened PR keeps them. */
export async function setClosed(q: Query, repo: string, n: number, closed: boolean): Promise<void> {
  for (const table of ["adoptions", "fixes", "repairs", "asks"]) await q(`update ${table} set closed_at = ${closed ? "coalesce(closed_at, now())" : "null"} where repo = $1 and number = $2`, [repo, n]);
}

type CloseHow = "merged" | "closed" | "handed back";
const CLOSE_WORDS: Record<CloseHow, string> = { merged: "merged", closed: "closed without being merged", "handed back": "handed back" };

/** A closed PR's open fix tasks end in code (the kernel closes the tasks Ship filed and stops their computers): an agent is
 *  never woken to close its own. By marker, so a fix whose task Ship has not heard of yet ends too. The task that opened the
 *  PR is told what the close means (no effect closes another agent's task). */
export async function closeFixes(q: Query, e: Ev, repo: string, n: number, how: CloseHow): Promise<Effect[]> {
  if (how !== "handed back" && !(await q("select 1 from adoptions where repo = $1 and number = $2 and handed_back", [repo, n])).rowCount) await setClosed(q, repo, n, true);
  await q("update adoptions set wait_code = null, wait_why = null, wait_key = null, wait_since = null where repo = $1 and number = $2", [repo, n]);
  await q("update due set next_at = null where repo = $1 and number = $2", [repo, n]);
  const { rows } = await q("update fixes set run = 'ended', ended_at = now() where repo = $1 and number = $2 and run <> 'ended' returning marker", [repo, n]);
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

/** The reads a PR's intents make in the work pass (work.ts `readsOf`); the event path makes none. */
export type Reads = { facts: () => Promise<Facts>; member: (login: string) => Promise<boolean> };

/** One PR's part of a change-feed event. Its own changes are made here; its round is the work pass's (the PR is made due). */
export async function onPr(q: Query, rd: Reads, e: Ev, n: number, cfg: Cfg, at?: string): Promise<Effect[]> {
  // A fleet task PR is the one the code host recorded a task opening (never the feed's footer-based author_kind).
  // So is a PR the kernel opened for the owner's own app code (its publication, recorded before the PR opened): the install's own, with no task.
  const opening = e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" || (e.kind === "codehost.pr_changed" && e.data.change === "opened") ? await rd.facts() : undefined;
  const ours = opening !== undefined && (opening.task !== null || opening.published);
  await watch(q, e, n, ours);
  // Paused, nothing is adopted and no round runs, but stops, drafts, closes and reopens still land, so a resume starts from the PR as it is.
  const adopting = !cfg.paused;
  const s = cfg.of(e.repo);
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [];
  let row = await adoption(q, repo, n);
  // A PR that closed ends its adoption whatever its state, and whatever the repo's settings now (one Ship is off for included).
  const closed = e.kind === "pull_request.closed" || (e.kind === "codehost.pr_changed" && (e.data.change === "merged" || e.data.change === "closed"));
  if (closed) {
    if (row && row.state !== "closed") await q("update adoptions set state = 'closed', refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
    return [...out, ...(await closeFixes(q, e, repo, n, e.data.merged === true || e.data.change === "merged" ? "merged" : "closed"))];
  }
  // A repo Ship is off for records nothing else and files nothing (the quiet-PR watch above still runs).
  if (!s?.enabled) return out;
  switch (e.kind) {
    case "pull_request.opened":
      if (!adopting) break;
      if (ours) {
        // Adopted already by the code host's word that it opened (below): its opening adds nothing.
        if (!row) await adopt(q, e, n, "task", opening);
      } else if (isDependabot(e) && s.dependabot !== "off") {
        await adopt(q, e, n, "dependabot");
        if (s.dependabot === "all") {
          // Kept with the fixes, so the task filed under it is one the push gate lets push to the PR.
          const marker = `ship:dependabot:${repo}#${n}`;
          const g = (await adoption(q, repo, n))?.generation ?? 1;
          if ((await q("insert into fixes (marker, repo, number, head, generation) values ($1, $2, $3, $4, $5) on conflict do nothing returning marker", [marker, repo, n, e.data.head ?? "", g])).rowCount)
            out.push({ position: e.position, kind: "create_task", agent: cfg.codeAgent, title: `Ship: take the Dependabot bump ${e.repo}#${n}`, body: `Dependabot opened ${url(e.repo, n)}. Check its head out with \`aidenhq ship checkout ${url(e.repo, n)} ${e.data.head ?? ""}\` (it lands on \`ship-pr-${n}\`), then check out the PR's head branch from it (\`git checkout -B <head branch> ship-pr-${n}\`, unless your workspace already has that branch containing the head: keep it with its unpublished commits and switch to it with \`git checkout <head branch>\`). Read the failing checks, fix what the bump broke and nothing else, commit, and publish to that same branch with \`aidenhq publish ${e.repo} <head branch>\`. Do not open a new PR for this fix. A major-version jump is a planned migration: change nothing there and say so in one line. If you hold the \`dependabot\` skill, it covers replacement PRs and the age rules.`, markers: [marker, `dependabot:${repo}/${n}`] });
        }
      } else if (s.handoff === "all" && !e.bot && e.data.fork !== true) await adopt(q, e, n, "label");
      break;
    case "codehost.pr_changed":
      // The code host's word that the kernel opened this PR for the owner's app code: adopted now, whether or not the feed's own opening comes.
      if (e.data.change === "opened" && adopting && ours && !row) await adopt(q, e, n, "task", opening);
      break;
    case "pull_request.labeled": {
      const label = e.data.label ?? "";
      if (label === "ship" && adopting && s.handoff !== "none" && !(await isStopped(q, repo, n)) && (await rd.member(e.data.actor ?? ""))) out.push(...(await handOff(q, e, n, "label", await rd.facts(), at)));
      else if (isStopLabel(label, s) && row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    }
    case "pull_request.unlabeled":
      if (isStopLabel(e.data.label ?? "", s) && row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      // A member taking `ship` off hands the PR back: the adoption ends and its fix tasks are told, until a fresh hand-off
      // adopts it again as a new generation. A task's own PR stays its task's.
      else if (e.data.label === "ship" && row && row.state !== "closed" && row.via !== "task" && row.task === null && !e.bot && (await rd.member(e.data.actor ?? ""))) {
        await q("update adoptions set state = 'closed', handed_back = true, refused = null, refused_at = null where repo = $1 and number = $2", [repo, n]);
        return [...out, ...(await closeFixes(q, e, repo, n, "handed back"))];
      }
      break;
    case "issue_comment.created":
      // A member is a collaborator with write access, as for the label (the feed's `owner` also counts members without it).
      // `/ship` alone on the comment's first line: a sentence that starts with it hands nothing over.
      if (SHIP_COMMAND.test(e.text.split("\n")[0] ?? "") && adopting && s.handoff !== "none" && !e.bot && !(await isStopped(q, repo, n)) && (await rd.member(e.author))) out.push(...(await handOff(q, e, n, "comment", await rd.facts(), at)));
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

/** The PR is due now (the work pass takes it in due order; a handler's `ship.due` asks for that pass): an adopted one, or any with an
 *  intent waiting (`intent`). One backing off after a failed or cut round waits it out whole. */
export const due = (q: Query, repo: string, n: number, intent = false) =>
  q(
    `insert into due (repo, number, next_at) select $1, $2, now() where $3 or exists (select 1 from adoptions where repo = $1 and number = $2 and state <> 'closed')
     on conflict (repo, number) do update set next_at = case when (due.tries > 0 or due.cuts > 0) and due.next_at > now() then due.next_at else now() end`,
    [repo.toLowerCase(), n, intent],
  );

// A stop label that is on the PR keeps a `ship` label from adopting it: the stop wins until someone removes it.
async function isStopped(q: Query, repo: string, n: number): Promise<boolean> {
  return (await q("select 1 from adoptions where repo = $1 and number = $2 and state = 'stopped'", [repo, n])).rowCount > 0;
}

const CoreEv = z.object({ position: z.string(), kind: z.string(), taskId: z.string().optional(), body: z.object({ markers: z.array(z.string()).default([]) }).loose().nullish().transform((v) => v ?? { markers: [] }) });
const Pushed = z.object({ repo: z.string(), branch: z.string(), head: z.string() }).loose();
const Refused = z.object({ repo: z.string(), branch: z.string(), before: z.string().nullable().optional(), head: z.string(), code: z.string(), reason: z.string() }).loose();

/** The core's task events: a task carrying one of Ship's markers is that fix's task; its push, its run's start and end, its close and
 *  the kernel's word that it has nothing left to wake it (`task.unarmed`) make its PR due now. */
export async function onTask(q: Query, raw: unknown): Promise<Effect[]> {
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
    await q("update due d set next_at = now() from adoptions a where a.repo = d.repo and a.number = d.number and a.state <> 'closed'");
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
    // A later push that landed supersedes any earlier refusal on the same fix.
    const { rows } = await q("update fixes f set pushed = $2, refused = null, refused_code = null, refused_at = null, refused_head = null from adoptions a where f.task = $1 and f.run <> 'ended' and a.repo = f.repo and a.number = f.number and a.repo = lower($3) and a.head_ref = $4 returning f.repo, f.number", [id, p.data.head, p.data.repo, p.data.branch]);
    return dueAll(q, rows);
  }
  // A fix task's publish the remote refused on a repository rule: recorded on the fix, so the round holds the PR for a person
  // at this head instead of asking the Engineer again.
  if (e.data.kind === "code.publish_refused") {
    const p = Refused.safeParse(e.data.body);
    if (!p.success) return [];
    const { rows } = await q(
      "update fixes f set refused = $2, refused_code = $3, refused_head = $4, refused_at = $5 from adoptions a where f.task = $1 and a.repo = f.repo and a.number = f.number and f.repo = lower($6) and a.head_ref = $7 returning f.repo, f.number",
      [id, p.data.reason, p.data.code, p.data.head, p.data.before ?? null, p.data.repo, p.data.branch],
    );
    return dueAll(q, rows);
  }
  // A reopened task is at work again: its fix no longer ended, so the PR waits for it rather than merging or filing a second one.
  if (e.data.kind === "task.reopened") {
    // Only when no newer fix is at work on the same PR: the push gate admits one task at a time, so an older reopened task stays ended.
    // A newer row filed but not yet linked is at work too: the round waits for it in its first minutes.
    const { rows } = await q("update fixes set run = 'idle', ended_at = null, at = now(), unarmed_item = null where task = $1 and run = 'ended' and not exists (select 1 from fixes o where o.repo = fixes.repo and o.number = fixes.number and o.run <> 'ended' and (o.task <> $1 or o.task is null and o.at > now() - interval '10 minutes')) returning repo, number", [id]);
    return dueAll(q, rows);
  }
  // A run started: the task is at work. Its PR is due, so one closed meanwhile (the close not yet heard) ends the task before it works.
  if (e.data.kind === "attempt.started") {
    const { rows } = await q("update fixes set run = 'working', unarmed_item = null, at = now() where task = $1 and run <> 'ended' returning repo, number", [id]);
    const closed = (await q("select f.marker, f.repo, f.number from fixes f join adoptions a on a.repo = f.repo and a.number = f.number where f.task = $1 and a.state = 'closed'", [id])).rows;
    const out: Effect[] = [];
    for (const r of closed) {
      await q("update fixes set run = 'ended', ended_at = now() where marker = $1", [r.marker]);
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
    const { rows } = await q("update fixes set run = case when $2 then 'capped' when run = 'queued' then 'queued' else 'idle' end, at = now() where task = $1 and run <> 'ended' returning repo, number", [id, capped]);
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
      const { rows } = await q("update fixes set run = 'capped', unarmed_item = null where task = $1 and run <> 'ended' returning repo, number", [id]);
      return dueAll(q, rows);
    }
    const { rows } = await q("update fixes set unarmed_item = $2, run = case when run = 'working' then 'idle' else run end where task = $1 and run not in ('ended', 'capped') returning repo, number", [id, item.data]);
    return dueAll(q, rows);
  }
  if (e.data.kind !== "task.done" && e.data.kind !== "task.cancelled") return [];
  // A fix whose push landed is ended by the PR's round (`settleFixes`), which first checks its merge kept the PR's own change.
  const { rows } = await q("update fixes set run = case when pushed is null then 'ended' when run = 'working' then 'idle' else run end, ended_at = case when pushed is null then now() end where task = $1 and run <> 'ended' returning repo, number", [id]);
  return dueAll(q, rows);
}

/** Each PR the task events named is due now. */
async function dueAll(q: Query, rows: Record<string, unknown>[]): Promise<Effect[]> {
  for (const pr of new Map(rows.map((x) => [`${x.repo}#${x.number}`, { repo: String(x.repo), number: Number(x.number) }])).values()) await due(q, pr.repo, pr.number);
  return [];
}

/** Whether an event can adopt or hand off a PR Ship does not hold yet; every such event waits for the work pass's settings. */
function mayAdopt(e: Ev): boolean {
  if (e.kind === "pull_request.opened" || e.kind === "pull_request.reopened") return true;
  if (e.kind === "codehost.pr_changed" && e.data.change === "opened") return true;
  if (e.kind === "pull_request.labeled") return e.data.label === "ship";
  return e.kind === "issue_comment.created" && SHIP_COMMAND.test(e.text.split("\n")[0] ?? "");
}

/** Whether an event waits for Ship to resume while it is paused: an adoption, a hand-off or a hand-back. Stops, drafts,
 *  closes and reopens still land while paused, so a resume starts from the PR as it is. */
export function holdsWhilePaused(e: Ev): boolean {
  if (e.kind === "pull_request.opened" || e.kind === "pull_request.reopened") return true;
  if (e.kind === "codehost.pr_changed" && e.data.change === "opened") return true;
  if ((e.kind === "pull_request.labeled" || e.kind === "pull_request.unlabeled") && e.data.label === "ship") return true;
  return e.kind === "issue_comment.created" && SHIP_COMMAND.test(e.text.split("\n")[0] ?? "");
}

/** The change feed's PR events: database work only, no settings read. A PR Ship holds, and any event that could adopt one, is kept
 *  in `pending` and made due for the work pass, which reads the settings before acting; other events only update the quiet watch. */
export async function onGithub(q: Query, raw: unknown): Promise<Effect[]> {
  const e = parseEvent(raw);
  if (!e) return [];
  // The default branch moved (the feed's push: a merge, anyone's push): GitHub's refusal of the repo's longest-waiting PR may have
  // lifted, or its stale merge state been worked out (the merge it collided with landed), so it is asked or read again now. One PR a
  // move, no read per PR; never one whose merge ask is in flight.
  if (e.kind === "push") {
    const { rows } = await q(
      `update adoptions set refused_at = case when refused_at is null then null else 'epoch'::timestamptz end where (repo, number) = (
         select repo, number from adoptions where repo = $1 and state = 'active' and (refused_at is not null or wait_code = 'settling')
         order by coalesce(refused_at, wait_since), number limit 1) returning repo, number, head`,
      [e.repo.toLowerCase()],
    );
    for (const r of rows) {
      await q("update due set next_at = now() where repo = $1 and number = $2", [r.repo, r.number]);
      await q("delete from asks where repo = $1 and number = $2 and head = $3 and kind = 'settle'", [r.repo, r.number, r.head]);
    }
    return [];
  }
  const repo = e.repo.toLowerCase();
  const numbers = prsOf(e);
  if (!numbers.length) return [];
  const adopted = new Set((await q("select number from adoptions where repo = $1 and number = any($2::int[]) union select number from pending where repo = $1 and number = any($2::int[])", [repo, numbers])).rows.map((r) => Number(r.number)));
  const waits = mayAdopt(e);
  for (const n of numbers) {
    if (adopted.has(n) || waits) {
      // The event is an intent for the PR's work, so each PR's events keep their order in the work pass.
      await q("insert into pending (position, repo, number, body, held) values ($1, $2, $3, $4, $5) on conflict do nothing", [e.position, repo, n, JSON.stringify(raw), holdsWhilePaused(e)]);
      await due(q, repo, n, true);
      continue;
    }
    await watch(q, e, n, false);
  }
  return [];
}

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
export async function onState(q: Query, raw: unknown): Promise<void> {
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
    const people = s.prs.filter((pr) => !/\[bot\]$/i.test(pr.author));
    if (people.length) {
      await q(
        `insert into watched (repo, number, author, draft, activity)
         select $1, p.number, p.author, p.draft, now() from unnest($2::int[], $3::text[], $4::boolean[]) as p(number, author, draft)
         on conflict do nothing`,
        [repo, people.map((pr) => pr.number), people.map((pr) => pr.author.toLowerCase()), people.map((pr) => pr.draft)],
      );
    }
  }
  const open = s.prs.map((pr) => pr.number);
  // Only the PRs Ship holds are fingerprinted: no other is ever made due.
  const held = new Set((await q("select number from adoptions where repo = $1 and state <> 'closed'", [repo])).rows.map((r) => Number(r.number)));
  const was = new Map((await q("select number, fp from seen where repo = $1", [repo])).rows.map((r) => [Number(r.number), String(r.fp)]));
  const prints = new Map<number, string>();
  for (const pr of s.prs) {
    if (!held.has(pr.number)) continue;
    const fp = createHash("sha256").update(JSON.stringify([pr.head, pr.draft, pr.base_ref, pr.labels, pr.reviews, pr.checks, pr.statuses])).digest("hex").slice(0, 32);
    if (was.get(pr.number) === fp) continue;
    prints.set(pr.number, fp);
  }
  if (prints.size) {
    await q(
      `insert into seen (repo, number, fp)
       select $1, x.number, x.fp from unnest($2::int[], $3::text[]) as x(number, fp)
       on conflict (repo, number) do update set fp = excluded.fp`,
      [repo, [...prints.keys()], [...prints.values()]],
    );
  }
  const changed = [...prints.keys()];
  await q("delete from seen where repo = $1 and not (number = any($2))", [repo, open.filter((n) => held.has(n))]);
  const moved = prior && String(prior.tip) !== s.default_tip ? s.prs.filter((pr) => pr.base_ref === s.default_branch).map((pr) => pr.number) : [];
  const { rows } = await q(
    `update due d set next_at = now() from adoptions a where a.repo = d.repo and a.number = d.number and a.state <> 'closed' and d.repo = $1
       and (d.next_at is null or d.next_at > now()) and d.tries = 0 and d.cuts = 0 and ($4 or not (d.number = any($2)) or d.number = any($3)) returning d.number`,
    [repo, open, [...changed, ...moved], s.reason === "loss"],
  );
  // Each mark is said, so a feed whose edges keep missing what its snapshot shows is visible.
  for (const r of rows) {
    const n = Number(r.number);
    console.log(`ship: github.pr_state made ${repo}#${n} due: ${!open.includes(n) ? "no longer open" : changed.includes(n) ? "its entry changed" : moved.includes(n) ? "the default branch moved" : "the feed lost events"}`);
  }
}
