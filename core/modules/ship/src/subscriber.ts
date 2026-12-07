// Ship's subscriber on the GitHub change feed. One event is handled once, by its position (`deliveries`): the rows it
// changes and the effects it owes commit together, so a re-delivery returns exactly what the first one did.
//   hand-off   a member's `ship` label or `/ship` comment adopts a PR (a new generation); the stop label, a draft or a close
//              stops it; the fleet's own task PRs and Dependabot's (by the repo's setting) are adopted when opened.
//   round      an adopted PR's facts decide: a fix is a keyed task for the Engineer (code_session work), a green PR is
//              merged through the code host's `pr_merge`, a cap holds it for a person.
//   quiet      a person's open PR is tracked for the quiet-PR duty (tools.ts `ship_quiet`).
import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { AGENT, isMember, MERGE, readFacts, type Facts } from "./codehost.ts";
import { parseEvent, prsOf, type Ev } from "./events.ts";
import { decide, wanted, type Book, type Fix } from "./round.ts";
import { effective, type Settings } from "./settings.ts";

type Query = HostApi["db"]["query"];
export const ENGINEER = "engineer";

export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };
const Stored = z.array(z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string(), title: z.string(), body: z.string(), markers: z.array(z.string()) }));

const Value = z.object({ value: z.unknown(), rev: z.number().optional() }).optional();
/** Ship's settings from one read: the values, and the revisions they are at (a change computed from them is pinned to those). */
export async function readConfig(ctx: HostApi): Promise<{ raw: unknown; paused: boolean; fleet: string[]; revs: Record<string, number> }> {
  const got = z.record(z.string(), Value).parse(await ctx.host("settings.read", { keys: ["ship", "ship_paused", "ship_fleet"] }));
  return { raw: got.ship?.value, paused: got.ship_paused?.value === true, fleet: z.array(z.string()).catch([]).parse(got.ship_fleet?.value), revs: Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v?.rev ?? 0])) };
}

type Row = { state: Book["state"]; via: string; head: string; generation: number; wakes: number; rounds: number; merge_asked: string | null; merge_recent: boolean; fork: boolean };
// A merge asked this recently is waited for; after it the ask is made again at the same head (a refusal such as a pending gate is
// definite and must not skip the PR for good, and the code host's merge is bound to the head, so a repeat after a merge does nothing).
const MERGE_WAIT = "10 minutes";
async function adoption(q: Query, repo: string, number: number): Promise<Row | undefined> {
  const r = (await q(`select state, via, head, generation, wakes, rounds, merge_asked, coalesce(merge_asked_at > now() - interval '${MERGE_WAIT}', false) as merge_recent, fork from adoptions where repo = $1 and number = $2`, [repo, number])).rows[0];
  if (!r) return undefined;
  return z.object({ state: z.enum(["active", "stopped", "held", "closed"]), via: z.string(), head: z.string(), generation: z.number(), wakes: z.number(), rounds: z.number(), merge_asked: z.string().nullable(), merge_recent: z.boolean(), fork: z.boolean() }).parse(r);
}

/** One fix per head, kind and hand-off generation: a new hand-off may ask again. */
const markerOf = (repo: string, n: number, at: { head: string; generation: number }, fix: Fix) => `ship:fix:${repo.toLowerCase()}#${n}:${at.head}:g${at.generation}:${fix}`;
const url = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const WORDS: Record<Fix, string> = {
  conflicts: "it conflicts with its base branch: merge the base in and resolve the conflicts",
  ci: "its checks are failing: read the failing runs, fix the cause and push",
  review: "members' review comments or code review's findings are unanswered: address each and reply",
};

function fixTask(e: Ev, n: number, at: { head: string; generation: number }, fix: Fix, s: Settings): Effect {
  const { head, generation } = at;
  const guard = s.protected.length ? ` Do not change these paths: ${s.protected.join(", ")}.` : "";
  return {
    position: e.position,
    kind: "create_task",
    agent: ENGINEER,
    title: `Ship: fix ${fix} on ${e.repo}#${n}`,
    body: `Ship works ${url(e.repo, n)} (head ${head.slice(0, 12)}): ${WORDS[fix]}. Check the branch out and publish to that same branch with code_session; do not open a new PR. Follow your ship skill.${guard}`,
    markers: [markerOf(e.repo, n, at, fix)],
  };
}

/** The merge of one head, asked of Ship's agent: it calls the code host's merge, which re-checks everything at that head. */
function mergeTask(e: Ev, n: number, at: { head: string; generation: number }, tries: number): Effect {
  return {
    position: e.position,
    kind: "create_task",
    agent: AGENT,
    title: `Ship: merge ${e.repo}#${n}`,
    body: `Ship found ${url(e.repo, n)} ready to merge at head ${at.head}. Call ${MERGE.tool} once with repo ${e.repo}, number ${n} and head ${at.head}, exactly, and finish with its answer in one line.`,
    markers: [`ship:merge:${e.repo.toLowerCase()}#${n}:${at.head}:g${at.generation}:${tries}`],
  };
}

/** Hand a PR to Ship: a new generation, with its counters reset. */
async function adopt(q: Query, e: Ev, n: number, via: string, by: string | null): Promise<void> {
  // A fork's head is another account's repository: Ship files no repair work for it, so it adopts nothing.
  if (e.data.fork === true) return;
  await q(
    `insert into adoptions (repo, number, state, via, head, handed_by) values ($1, $2, 'active', $3, $4, $5)
     on conflict (repo, number) do update set state = 'active', via = excluded.via, handed_by = excluded.handed_by, generation = adoptions.generation + 1,
       wakes = 0, rounds = 0, merge_asked = null, held_why = null, at = now()`,
    [e.repo.toLowerCase(), n, via, e.data.head ?? "", by],
  );
}

// Dependabot by its login and GitHub's bot mark; a person's login can't end in `[bot]`.
const isDependabot = (e: Ev) => e.bot && e.author.toLowerCase().startsWith("dependabot");
const AUTHORED = new Set(["pull_request.synchronize", "issue_comment.created", "pull_request_review_comment.created"]);

/** The quiet-PR bookkeeping: a person's open PR (no bot's, no fleet task's), and when its author last did anything. */
async function watch(q: Query, e: Ev, n: number, fleet: boolean): Promise<void> {
  const repo = e.repo.toLowerCase();
  if (e.kind === "pull_request.closed") return void (await q("delete from watched where repo = $1 and number = $2", [repo, n]));
  // A reopened PR starts a fresh quiet period (its row went when it closed).
  if ((e.kind === "pull_request.opened" || e.kind === "pull_request.reopened") && !e.bot && !fleet) {
    await q("insert into watched (repo, number, author, draft, activity) values ($1, $2, $3, $4, now()) on conflict do nothing", [repo, n, e.author.toLowerCase(), e.data.draft === true]);
  } else if (e.kind === "pull_request.converted_to_draft" || e.kind === "pull_request.ready_for_review") {
    await q("update watched set draft = $3 where repo = $1 and number = $2", [repo, n, e.kind === "pull_request.converted_to_draft"]);
  } else if (AUTHORED.has(e.kind)) {
    await q("update watched set activity = now(), nudged_at = null where repo = $1 and number = $2 and author = $3", [repo, n, e.author.toLowerCase()]);
  }
}

type Cfg = Awaited<ReturnType<typeof readConfig>>;

async function onPr(q: Query, ctx: HostApi, e: Ev, n: number, cfg: Cfg): Promise<Effect[]> {
  // A fleet task PR is the one the code host recorded a task opening (never the feed's footer-based author_kind).
  const task = e.kind === "pull_request.opened" || e.kind === "pull_request.reopened" ? (await readFacts(ctx, e.repo, n)).task : null;
  await watch(q, e, n, task !== null);
  // Paused, nothing is adopted and no round runs, but stops, drafts, closes and reopens still land, so a resume starts from the PR as it is.
  const adopting = !cfg.paused;
  const s = effective(cfg.raw, e.repo, cfg.fleet);
  // A repo Ship is off for records nothing and files nothing (the quiet-PR watch above still runs).
  if (!s?.enabled) return [];
  const repo = e.repo.toLowerCase();
  const out: Effect[] = [];
  if (e.data.fork === true) await q("update adoptions set fork = true where repo = $1 and number = $2", [repo, n]);
  let row = await adoption(q, repo, n);
  const stopLabel = s.stop_label;
  switch (e.kind) {
    case "pull_request.opened":
      if (!adopting) break;
      if (task !== null) await adopt(q, e, n, "task", null);
      else if (isDependabot(e) && s.dependabot !== "off") {
        await adopt(q, e, n, "dependabot", null);
        if (s.dependabot === "all") {
          // Kept with the fixes, so the task filed under it is one the push gate lets push to the PR.
          const marker = `ship:dependabot:${repo}#${n}`;
          const g = (await adoption(q, repo, n))?.generation ?? 1;
          if ((await q("insert into fixes (marker, repo, number, head, generation) values ($1, $2, $3, $4, $5) on conflict do nothing returning marker", [marker, repo, n, e.data.head ?? "", g])).rowCount)
            out.push({ position: e.position, kind: "create_task", agent: ENGINEER, title: `Ship: take the Dependabot bump ${e.repo}#${n}`, body: `Dependabot opened ${url(e.repo, n)}. Follow your dependabot skill to get it green, publishing to its own branch with code_session.`, markers: [marker, `dependabot:${repo}/${n}`] });
        }
      } else if (s.handoff === "all" && !e.bot) await adopt(q, e, n, "label", e.author);
      break;
    case "pull_request.labeled": {
      const label = e.data.label ?? "";
      if (label === "ship" && adopting && s.handoff !== "none" && !(await isStopped(q, repo, n)) && (await isMember(ctx, e.repo, e.data.actor ?? ""))) await adopt(q, e, n, "label", e.data.actor ?? null);
      else if (label === stopLabel && row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    }
    case "pull_request.unlabeled":
      if (e.data.label === stopLabel && row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    case "issue_comment.created":
      // A member is a collaborator with write access, as for the label (the feed's `owner` also counts members without it).
      if (e.text.trim().startsWith("/ship") && adopting && s.handoff !== "none" && !e.bot && !(await isStopped(q, repo, n)) && (await isMember(ctx, e.repo, e.author))) await adopt(q, e, n, "comment", e.author);
      break;
    case "pull_request.converted_to_draft":
      if (row) await q("update adoptions set state = 'stopped' where repo = $1 and number = $2 and state <> 'closed'", [repo, n]);
      break;
    case "pull_request.ready_for_review":
      if (row?.state === "stopped") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    case "pull_request.closed":
      if (row) await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [repo, n]);
      return out;
    case "pull_request.reopened":
      if (row?.state === "closed") await q("update adoptions set state = 'active' where repo = $1 and number = $2", [repo, n]);
      break;
    default:
  }
  row = await adoption(q, repo, n);
  if (cfg.paused || !row || row.state === "closed") return out;
  return [...out, ...(await round(q, ctx, e, n, s, cfg, row))];
}

// A stop label that is on the PR keeps a `ship` label from adopting it: the stop wins until someone removes it.
async function isStopped(q: Query, repo: string, n: number): Promise<boolean> {
  return (await q("select 1 from adoptions where repo = $1 and number = $2 and state = 'stopped'", [repo, n])).rowCount > 0;
}

async function round(q: Query, ctx: HostApi, e: Ev, n: number, s: Settings, cfg: Cfg, row: Row): Promise<Effect[]> {
  const repo = e.repo.toLowerCase();
  const f: Facts = await readFacts(ctx, e.repo, n);
  let r = row;
  // A fork's head is another account's repository: remembered on the row, so later events keep it, and never repaired by Ship.
  if (f.fork && !r.fork) {
    await q("update adoptions set fork = true where repo = $1 and number = $2", [repo, n]);
    r = { ...r, fork: true };
  }
  // The branch the PR is on and the task that opened it, for the push gate's `codehost:facts` question (asked by branch).
  await q("update adoptions set head_ref = $3, task = coalesce($4, task) where repo = $1 and number = $2 and (head_ref is distinct from $3 or task is distinct from coalesce($4, task))", [repo, n, f.headRef, f.task]);
  // A new head starts its own counters.
  if (f.head !== r.head) {
    await q("update adoptions set head = $3, wakes = 0, merge_asked = null, merge_asked_at = null where repo = $1 and number = $2", [repo, n, f.head]);
    r = { ...r, head: f.head, wakes: 0, merge_asked: null, merge_recent: false };
  }
  if (r.fork) {
    if (f.state !== "open") await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [repo, n]);
    return [];
  }
  const at = { head: f.head, generation: r.generation };
  // A fix already asked at this head and generation is waited for: the caps judge new requests only.
  const wantedFix = f.state === "open" ? wanted(s, f) : undefined;
  if (wantedFix && (await q("select 1 from fixes where marker = $1", [markerOf(e.repo, n, at, wantedFix)])).rowCount) return [];
  const ci = (await q("select count(*)::int as n from fixes where repo = $1 and number = $2 and generation = $3 and marker like '%:ci'", [repo, n, r.generation])).rows[0];
  const book: Book = { state: r.state, head: r.head, wakes: r.wakes, rounds: r.rounds, mergeAsked: r.merge_recent ? r.merge_asked : null, ciRounds: z.number().catch(0).parse(ci?.n) };
  const d = decide(s, book, f, cfg.paused);
  if (d.kind === "done") {
    await q("update adoptions set state = 'closed' where repo = $1 and number = $2", [repo, n]);
    return [];
  }
  if (d.kind === "hold") {
    await q("update adoptions set state = 'held', held_why = $3 where repo = $1 and number = $2", [repo, n, d.why]);
    return [];
  }
  if (d.kind === "merge") {
    // A merge is destructive, so it is an attempt's (where it is reviewed): a task for Ship's own agent, bound to this head.
    const tries = z.number().parse((await q("update adoptions set merge_asked = $3, merge_asked_at = now(), merge_tries = merge_tries + 1 where repo = $1 and number = $2 returning merge_tries", [repo, n, f.head])).rows[0]?.merge_tries);
    return [mergeTask(e, n, at, tries)];
  }
  if (d.kind === "fix") {
    const task = fixTask(e, n, at, d.fix, s);
    const first = await q("insert into fixes (marker, repo, number, head, generation) values ($1, $2, $3, $4, $5) on conflict do nothing returning marker", [task.markers[0], repo, n, f.head, r.generation]);
    if (!first.rowCount) return [];
    await q("update adoptions set wakes = wakes + 1, rounds = rounds + 1 where repo = $1 and number = $2", [repo, n]);
    return [task];
  }
  return [];
}

const Created = z.object({ events: z.array(z.object({ kind: z.string(), taskId: z.string().optional(), body: z.object({ markers: z.array(z.string()).default([]) }).loose() })) });

/** The core's `task.created`: a task carrying one of Ship's markers is that fix's task (what the push gate reads as the adoption's own work). */
async function onTask(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const parsed = Created.safeParse(input);
  if (!parsed.success) return [];
  await ctx.db.tx(async ({ query: q }) => {
    for (const e of parsed.data.events) {
      if (e.kind !== "task.created" || !e.taskId) continue;
      for (const m of e.body.markers) if (m.startsWith("ship:fix:") || m.startsWith("ship:dependabot:")) await q("update fixes set task = $2 where marker = $1 and task is null", [m, e.taskId]);
    }
  });
  return [];
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler === "on_task") return onTask(input, ctx);
  if (handler !== "on_github") throw new Error(`ship has no subscriber ${handler}`);
  const raw = z.object({ events: z.array(z.unknown()) }).safeParse(input);
  const events = (raw.success ? raw.data.events : []).flatMap((v) => parseEvent(v) ?? []);
  const cfg = await readConfig(ctx);
  return ctx.db.tx(async ({ query: q }) => {
    const all: Effect[] = [];
    for (const e of events) {
      const prior = (await q("select effects from deliveries where position = $1", [e.position])).rows[0];
      let out: Effect[];
      if (prior) out = Stored.parse(prior.effects);
      else {
        out = [];
        for (const n of prsOf(e)) out.push(...(await onPr(q, ctx, e, n, cfg)));
        await q("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(out)]);
      }
      all.push(...out);
    }
    return all;
  });
}
