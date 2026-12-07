// The module's subscriber on the GitHub PR events of the watched repos: it keeps each PR's row, classifies the head's risk
// tier (no model call), and queues the review runs the tier names for this moment, each as keyed work for the PR reviewer.
// One review per head, moment and combo: the run id and the delivery position make a replay file nothing twice.
import type { HostApi } from "@aidenhq/core-sdk";
import { authorKind, classify, factsOf, tooMany, TOO_MANY_FILES, type FileChange } from "../recipe/tiers.ts";
import { label, readConfig, tierOf, type Combo, type TierCfg, type Entry, type Moment } from "./config.ts";
import { capped } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { isCall, statusCall, type CallEffect } from "./status.ts";
import { reservedRounds, runId, type Ref, type Tx } from "./state.ts";

const AGENT = "reviewer-manager";
/** The core's subject key for this module's setting, as `settings.changed` names it. */
const SETTING = "setting:code_review";
const HEAD_CHANGED = "code_review.head_changed";
type Emit = { position: string; kind: "emit"; event: string; body: unknown };
const OPENS = new Set(["pull_request.opened", "pull_request.ready_for_review", "pull_request.reopened"]);
const KINDS = new Set([...OPENS, "pull_request.synchronize", "pull_request.edited", "pull_request.converted_to_draft", "pull_request.closed"]);

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };
type Delivered = { position: string; kind: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

type Pr = { repo: string; number: number; head: string; base_ref: string; draft: boolean; fork: boolean; author: string; association: string; own: boolean; open: boolean; merged: boolean };
// The GitHub source's event as it is logged: the repo is the event's `resource`, the login its `author`, and the PR's own facts are in
// `data`; `author_kind` is owner (an owner, member or collaborator), agent (a PR our agents wrote) or outside. A PR is open for every
// kind but `closed`. `agent` rests on a footer anyone can paste, so a fork carrying it is still its outside author's.
function prOf(body: unknown, kind: string): Pr | undefined {
  const d = isMap(body) && isMap(body.data) ? body.data : undefined;
  const repo = isMap(body) ? text(body.resource).toLowerCase() : "";
  if (!d || !repo || typeof d.number !== "number" || typeof d.head !== "string") return undefined;
  const closed = kind === "pull_request.closed";
  return { repo, number: d.number, head: d.head, base_ref: text(d.base_ref), draft: d.draft === true, fork: d.fork === true, author: isMap(body) ? text(body.author) : "", association: d.author_kind === "owner" ? "MEMBER" : "", own: d.author_kind === "agent" && d.fork !== true, open: !closed, merged: closed && d.merged === true };
}

/** A read tool's result: the kernel's envelope is `{ kind: "ok", result }`; anything else is a refusal or failure, and the delivery fails so it is tried again. */
async function readTool(ctx: HostApi, connection: string, tool: string, args: unknown): Promise<unknown> {
  const r = await ctx.tools.call(connection, tool, args);
  if (isMap(r) && r.kind === "ok") return r.result;
  throw new Error(`${connection}.${tool} gave no result: ${JSON.stringify(r).slice(0, 200)}`);
}

/** The PR's changed files, every page the GitHub module's reader gives (at most TOO_MANY_FILES); null when the PR has more. */
async function filesOf(ctx: HostApi, p: Pr): Promise<FileChange[] | null> {
  const out: FileChange[] = [];
  for (let offset = 0; offset <= TOO_MANY_FILES; ) {
    const page = await readTool(ctx, "github", "github_pr_files", { repo: p.repo, number: p.number, offset });
    const files = isMap(page) && Array.isArray(page.files) ? page.files : [];
    for (const f of files) if (isMap(f) && typeof f.filename === "string") out.push({ path: f.filename, additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 });
    if (!isMap(page) || typeof page.more !== "string" || !files.length) break;
    offset += files.length;
  }
  return out.length > TOO_MANY_FILES ? null : out;
}

async function classifyHead(ctx: HostApi, tx: Tx, entry: Entry, p: Pr): Promise<void> {
  const row = (await tx.query("select tier_head, tier_config, tier_base from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  if (row?.tier_head === p.head && row.tier_config === entry.hash && row.tier_base === p.base_ref) return;
  const files = await filesOf(ctx, p);
  const c = files ? classify(factsOf(files, { author: authorKind(p.author, p.association, p.own, p.fork), base: p.base_ref, repo_class: entry.repo_class }), entry.rules) : tooMany(TOO_MANY_FILES + 1);
  // Only while the row still holds the head and base the files were read for: a newer push or retarget classifies itself.
  await tx.query("update prs set tier = $3, tier_rule = $4, tier_why = $5, tier_head = $6, tier_config = $7, tier_base = $8 where repo = $1 and number = $2 and head = $6 and base_ref = $8", [p.repo, p.number, c.tier, c.rule, c.why.slice(0, 500), p.head, entry.hash, p.base_ref]);
}

/** The stored PR at `head` when its tier was read under other rules or another base: what a gate asks to have read again. */
async function staleAt(tx: Tx, entry: Entry, at: Ref, head: string): Promise<Pr | undefined> {
  const r = (await tx.query("select * from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0];
  if (!r || r.open !== true || r.head !== head || r.tier_head !== head || (r.tier_config === entry.hash && r.tier_base === r.base_ref)) return undefined;
  return { repo: at.repo, number: at.number, head, base_ref: text(r.base_ref), draft: r.draft === true, fork: r.fork === true, author: text(r.author), association: text(r.association), own: r.own === true, open: true, merged: false };
}

/** The combos this head is owed at this moment: the opening review the PR has never had, and each push round the tier allows. */
async function owed(tx: Tx, cfg: TierCfg, p: Pr, moment: Moment): Promise<{ combo: Combo; moment: Moment }[]> {
  const had = (await tx.query("select engine, model, effort, mandatory from runs where repo = $1 and number = $2 and moment = 'open' and kind <> 'oneoff'", [p.repo, p.number])).rows;
  const never = cfg.on_open.filter((c) => !had.some((h) => h.engine === c.engine && h.model === c.model && h.effort === c.effort && (h.mandatory === true || !c.mandatory)));
  const opening = never.map((combo) => ({ combo, moment: "open" as const }));
  if (moment === "open") return opening;
  // A push gets its round only while the tier has one left; the opening review a PR never had is queued regardless.
  // A round is reserved when its review is queued, so two pushes before the first settles never exceed push_rounds.
  const rounds = await reservedRounds(tx, p);
  // A head already reviewed (any moment) is never reviewed again as a push.
  const seen = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' limit 1", [p.repo, p.number, p.head])).rowCount > 0;
  const push = !seen && !capped(cfg, rounds) ? cfg.on_push.map((combo) => ({ combo, moment: "push" as const })) : [];
  return [...opening, ...push];
}

async function queue(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered): Promise<Effect[]> {
  const p = prOf(e.body, e.kind);
  if (!p || !entry) return [];
  await tx.query(
    `insert into prs (repo, number, head, base_ref, draft, fork, author, association, own, open, merged) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (repo, number) do update set head = excluded.head, base_ref = excluded.base_ref, draft = excluded.draft, fork = excluded.fork, author = excluded.author,
       association = excluded.association, own = excluded.own, open = excluded.open, merged = excluded.merged, updated_at = now()`,
    [p.repo, p.number, p.head, p.base_ref, p.draft, p.fork, p.author, p.association, p.own, p.open, p.merged],
  );
  if (e.kind === "pull_request.closed" || !p.open) return [];
  await classifyHead(ctx, tx, entry, p);
  // A new head asks for its push review and an opening for the opening one. An edit (a retarget may move the tier) asks only
  // for an opening review its tier owes and the PR never had; a draft toggle changes the row and nothing else.
  const moment: Moment | undefined = e.kind === "pull_request.synchronize" ? "push" : OPENS.has(e.kind) || e.kind === "pull_request.edited" ? "open" : undefined;
  return moment ? file(tx, entry, p, moment, e.position) : [];
}

/** The review runs the head's tier owes at this moment, each filed once as work for the PR reviewer. */
async function file(tx: Tx, entry: Entry, p: Pr, moment: Moment, position: string): Promise<Effect[]> {
  // A draft, and a fork's PR until someone with write access asks, are classified but not reviewed.
  if ((p.draft && !entry.drafts) || (p.fork && entry.forks === "manual")) return [];
  const tier = (await tx.query("select tier from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0]?.tier;
  const found = tierOf(entry, typeof tier === "string" ? tier : "");
  if (!found) return [];
  const out: Effect[] = [];
  for (const o of await owed(tx, found.cfg, p, moment)) {
    const id = runId({ repo: p.repo, number: p.number, head: p.head, moment: o.moment, kind: "auto" }, o.combo);
    const made = await tx.query(
      `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ($1, $2, $3, $4, $5, 'auto', $6, $7, $8, $9, 'queued') on conflict do nothing`,
      [id, p.repo, p.number, p.head, o.moment, o.combo.engine, o.combo.model, o.combo.effort, o.combo.mandatory],
    );
    if (!made.rowCount) continue;
    out.push({
      position, kind: "create_task", agent: AGENT, markers: [`review:${id}`],
      title: `Code review: ${p.repo}#${p.number}`.slice(0, 200),
      body: `Review ${p.repo}#${p.number} at ${p.head.slice(0, 12)} (${o.moment === "open" ? "opening review" : "push review"}, ${label(o.combo)}; run ${id}). Start the \`code-review\` check for run ${id}; its result is recorded with code_review_record, then post the findings to the pull request and record the post with code_review_posted.`,
    });
  }
  return out;
}

const asEffect = (x: unknown): (Effect | CallEffect)[] =>
  isCall(x) ? [x] : asWork(x);
const asWork = (x: unknown): Effect[] =>
  isMap(x) && x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? [{ position: x.position, kind: "create_task", agent: x.agent, title: x.title, body: x.body, markers: x.markers.filter((m): m is string => typeof m === "string") }]
    : [];

/** A head whose tier was read under other rules or another base is read again, and the opening review its tier now owes is queued (a higher tier gets its whole opening review); then the head's status. */
async function refresh(ctx: HostApi, tx: Tx, entry: Entry | undefined, at: Ref & { head: string }, position: string): Promise<(Effect | CallEffect)[]> {
  const stale = entry ? await staleAt(tx, entry, at, at.head) : undefined;
  const work: Effect[] = [];
  if (entry && stale) {
    await classifyHead(ctx, tx, entry, stale);
    work.push(...(await file(tx, entry, stale, "open", position)));
  }
  return [...work, ...(await statusCall(tx, entry, at, position))];
}

/** Each event once, by its position: a re-delivery returns what the first delivery owed. */
async function once(tx: Tx, position: string, effects: () => Promise<(Effect | CallEffect)[]>): Promise<(Effect | CallEffect)[]> {
  const prior = (await tx.query("select effects from deliveries where position = $1", [position])).rows[0];
  if (prior) return Array.isArray(prior.effects) ? prior.effects.flatMap(asEffect) : [];
  const mine = await effects();
  await tx.query("insert into deliveries (position, effects) values ($1, $2)", [position, JSON.stringify(mine)]);
  return mine;
}

/** An announced head (`code_review.head_changed`: a review recorded, posted or failed, a finding answered): its status, after its tier is current. */
export async function onHeadChanged(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => {
    const out: (Effect | CallEffect)[] = [];
    for (const e of events) {
      const d = isMap(e.body) && isMap(e.body.data) ? e.body.data : undefined;
      if (!d || typeof d.number !== "number") continue;
      const at = { repo: text(d.repo).toLowerCase(), number: d.number, head: text(d.head) };
      out.push(...(await once(tx, e.position, () => refresh(ctx, tx, cfg.repos.find((r) => r.repo === at.repo), at, e.position))));
    }
    return out;
  });
}

/**
 * A saved `code_review` setting (core `settings.changed`): every open head of a watched repo whose tier its rules no longer match
 * is announced, one event each, so each is read again on its own delivery (a failing read holds only that head).
 */
export async function onSettingsChanged(input: unknown, ctx: HostApi): Promise<Emit[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const ours = events.filter((e) => e.kind === "settings.changed" && isMap(e.body) && Array.isArray(e.body.subjects) && e.body.subjects.includes(SETTING));
  if (!ours.length) return [];
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => {
    const open = (await tx.query("select repo, number, head from prs where open order by repo, number")).rows;
    const out: Emit[] = [];
    for (const e of ours) {
      for (const r of open) {
        const at = { repo: text(r.repo), number: Number(r.number), head: text(r.head) };
        const entry = cfg.repos.find((x) => x.repo === at.repo);
        if (entry && (await staleAt(tx, entry, at, at.head))) out.push({ position: e.position, kind: "emit", event: HEAD_CHANGED, body: { resource: at.repo, data: at } });
      }
    }
    return out;
  });
}

/** The PR's rows, its owed reviews as work, and its head's status (pending while a review is to come). */
async function onEvent(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered): Promise<(Effect | CallEffect)[]> {
  const work = await queue(ctx, tx, entry, e);
  const p = prOf(e.body, e.kind);
  const status = p?.open ? await statusCall(tx, entry, p, e.position) : [];
  return [...work, ...status];
}

export async function onPullRequest(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered).filter((e) => KINDS.has(e.kind)) : [];
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => {
    const out: (Effect | CallEffect)[] = [];
    for (const e of events) {
      const prior = (await tx.query("select effects from deliveries where position = $1", [e.position])).rows[0];
      if (prior) {
        out.push(...(Array.isArray(prior.effects) ? prior.effects.flatMap(asEffect) : []));
        continue;
      }
      const repo = prOf(e.body, e.kind)?.repo;
      const mine = await onEvent(ctx, tx, cfg.repos.find((r) => r.repo === repo), e);
      await tx.query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
}
