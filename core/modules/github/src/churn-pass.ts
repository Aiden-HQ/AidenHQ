import { backoff, readTool, z, type HostApi } from "@aidenhq/core-sdk";
import { DEFAULT_CHURN_EXCLUDE, WINDOW_DAYS, churn, diffOf, type PrFile } from "./churn.ts";
import { splitRepo, type GitHub } from "./client.ts";
import { read, within, type Read } from "./tool.ts";

// The churn pass (docs/design/flow.md). The change feed's merge events (and the code host's own merge) only queue the PR here
// (`queueMerges`, a row each, nothing else on the delivery); the module's one-minute tick works the queue a few at a time within a time
// budget (`churnTick`). A merge is counted by the module's own `flow_churn_merge` read, which a subscriber reaches through its `calls`
// grant (`flow-churn`: a subscriber carries no credential). It reads the merge commit's files (the diff as it landed on the default
// branch), keeps them for the churn window, and recounts the whole window in merge order, so a merge delivered out of order, or a
// count a failure cut short, is put right by the next one. The counts go to the module's own `churn_counts` (they outlive the event log), and the `flow_churn_stats` read, which the Board's Flow declares as a `board.reads` section, answers from them.
// Not carried: legacy read the cache clone's first-parent log on a 15-minute poller, and so also counted merges the feed never reported.

const PAGES = 30;
// A merge whose files make more than this are not kept (no churn for it, said once): no machinery for a megabyte-scale diff.
const DIFF_MAX = 4_000_000;
const DAY = 86_400_000;
const PER_TICK = 5;
// The most rows one insert carries.
const BATCH = 5000;
// The diffs outlive the window by the longest a queued merge may wait (a week), so a late retry still finds its source PRs.
const KEEP_DAYS = WINDOW_DAYS + 8;
// One churn read gets this long; a stalled one is given up on (it is idempotent) with time left to record the failure.
const READ_MS = 12_000;
const RESERVE_MS = 15_000;
const TICK_BUDGET_MS = 8_000;
const Pull = z.looseObject({ commits: z.number().optional(), merged_at: z.string().nullable(), merge_commit_sha: z.string().nullable(), base: z.looseObject({ ref: z.string(), repo: z.looseObject({ default_branch: z.string() }).nullable() }) });
const Commit = z.looseObject({ parents: z.array(z.unknown()).optional(), commit: z.looseObject({ message: z.string() }).optional(), files: z.array(z.looseObject({ filename: z.string(), status: z.string(), previous_filename: z.string().optional(), patch: z.string().optional() })).optional() });
const Files = z.array(z.looseObject({ filename: z.string(), status: z.string(), previous_filename: z.string().optional(), patch: z.string().optional() }));
const Merge = z.object({ kind: z.string(), body: z.object({ resource: z.string(), data: z.looseObject({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional() }).optional() }) });

/** The merges among delivered events: a feed close with `merged`, or the code host's own announced merge. */
function mergesIn(events: unknown[]): { repo: string; number: number }[] {
  const seen = new Set<string>();
  return events.flatMap((v) => {
    const e = Merge.safeParse(v);
    const d = e.success ? e.data.body.data : undefined;
    if (!e.success || d?.number === undefined) return [];
    const merged = (e.data.kind === "pull_request.closed" && d.merged === true) || (e.data.kind === "codehost.pr_changed" && d.change === "merged");
    const repo = e.data.body.resource.toLowerCase();
    if (!merged || seen.has(`${repo}#${d.number}`)) return [];
    seen.add(`${repo}#${d.number}`);
    return [{ repo, number: d.number }];
  });
}

/** The delivery's side: each merge in it is queued to be counted (nothing else is done on the delivery). */
export async function queueMerges(events: unknown[], ctx: HostApi): Promise<void> {
  for (const m of mergesIn(events)) await ctx.db.query("insert into churn_queue (repo, number) values ($1, $2) on conflict do nothing", [m.repo, m.number]);
}

/** The tick's side: a few queued merges counted within the time budget. A failure is logged and the merge waits longer each time (5 minutes doubling to 6 hours: a rate limit or an outage that lasts is waited out); one queued over a week ago is dropped. The diffs kept past the churn window go, whether or not a repository still merges. */
export async function churnTick(ctx: HostApi): Promise<void> {
  const until = Date.now() + TICK_BUDGET_MS;
  await ctx.db.query("delete from churn_queue where queued_at < now() - interval '7 days'");
  await ctx.db.query("delete from churn_prs where merged_at < now() - make_interval(days => $1)", [KEEP_DAYS]);
  const { rows } = await ctx.db.query("select repo, number, tries from churn_queue where retry_at <= now() order by queued_at limit $1", [PER_TICK]);
  for (const r of rows) {
    if (Date.now() >= until || ctx.call.deadline() - Date.now() < RESERVE_MS) return;
    const repo = String(r.repo);
    const number = Number(r.number);
    try {
      await within(readTool(ctx, "github", "flow_churn_merge", { repo, number }), READ_MS);
      await ctx.db.query("delete from churn_queue where repo = $1 and number = $2", [repo, number]);
    } catch (e) {
      const tries = Number(r.tries) + 1;
      await ctx.db.query("update churn_queue set tries = $3, retry_at = now() + make_interval(mins => $4) where repo = $1 and number = $2", [repo, number, tries, backoff(tries - 1, { firstMs: 5, maxMs: 360 })]);
      console.error(`github: churn for ${repo}#${number} was not counted (try ${tries}): ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }
}

export const flowReads: Record<string, Read> = {
  flow_churn_merge: read(
    "Counts one merged pull request's code churn for Flow: its merge commit's files are read once and kept for the 30-day window, and the window is recounted. The module's own tick calls it through its own grant; it is idempotent.",
    z.object({ repo: z.string().max(200), number: z.number().int().min(1) }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      return { counted: await churnMerge(`${owner}/${name}`.toLowerCase(), a.number, ctx, gh) };
    },
  ),
  flow_churn_stats: read("Flow's code churn: lines of merged pull requests added, rewritten within 30 days, the share of the mature cohort (PRs merged over 30 days ago) rewritten within 30 days, and the lines rewritten by three or more later PRs; null before anything is counted. The Board's Flow reads it.", z.object({}), async (_a, { ctx }) => {
    // Summed in SQL: a module query answers at most 10,000 rows.
    const { rows } = await ctx.db.query(
      `select (select count(*) from churn_counts) as n,
        coalesce((select sum(lines) from churn_counts where kind = 'added'), 0) as added,
        coalesce((select sum(lines) from churn_counts where kind = 'rewritten'), 0) as rewritten,
        coalesce((select sum(lines) from churn_counts where kind = 'added' and merged_at <= now() - interval '30 days'), 0) as base,
        coalesce((select sum(w.lines) from churn_counts w where w.kind = 'rewritten' and coalesce(w.days, 0) <= 30
          and exists (select 1 from churn_counts a where a.kind = 'added' and a.pr = w.pr and a.merged_at <= now() - interval '30 days')), 0) as re,
        coalesce((select sum(l) from (select sum(lines) as l from churn_counts where kind = 'rewritten' group by pr having count(distinct coalesce(by_pr, '')) >= 3) h), 0) as hot`,
    );
    const r = rows[0];
    if (!r || Number(r.n) === 0) return null;
    return { added: Number(r.added), rewritten: Number(r.rewritten), share30d: Number(r.base) ? Number(r.re) / Number(r.base) : null, hotLines: Number(r.hot) };
  }),
};

async function churnMerge(repo: string, number: number, ctx: HostApi, gh: GitHub): Promise<boolean> {
  const pr = Pull.parse(await gh.get(`/repos/${repo}/pulls/${number}`));
  // Only what landed on the default branch: a PR stacked on another branch's churn arrives with that branch's merge.
  if (!pr.merged_at || !pr.merge_commit_sha || pr.base.ref !== pr.base.repo?.default_branch) return false;
  const have = await ctx.db.query("select 1 from churn_prs where repo = $1 and number = $2", [repo, number]);
  if (!have.rowCount) {
    // A squash or merge commit holds the whole PR; the last commit of a rebase merge (one parent, and the PR's commits kept apart, its number
    // not in the message) holds only its own part, so that merge reads the PR's files against its merge base instead.
    const first = Commit.parse(await gh.get(`/repos/${repo}/commits/${pr.merge_commit_sha}`, { per_page: 100, page: 1 }));
    const rebased = (pr.commits ?? 1) > 1 && first.parents?.length === 1 && !(first.commit?.message ?? "").includes(`#${number}`);
    const files: PrFile[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const got = rebased ? Files.parse(await gh.get(`/repos/${repo}/pulls/${number}/files`, { per_page: 100, page })) : page === 1 ? (first.files ?? []) : (Commit.parse(await gh.get(`/repos/${repo}/commits/${pr.merge_commit_sha}`, { per_page: 100, page })).files ?? []);
      files.push(...got);
      if (got.length < 100) break;
    }
    const diff = diffOf(files);
    if (diff.length > DIFF_MAX) {
      console.error(`github: ${repo}#${number}'s diff is over ${DIFF_MAX} bytes: its churn is not counted`);
      return false;
    }
    await ctx.db.query("insert into churn_prs (repo, number, merged_at, diff) values ($1, $2, $3, $4) on conflict do nothing", [repo, number, new Date(pr.merged_at), diff]);
  }
  // The window's PRs are read one diff at a time (each under the worker's frame limit, however many are kept).
  const { rows: kept } = await ctx.db.query("select number, merged_at from churn_prs where repo = $1 and merged_at >= now() - make_interval(days => $2) order by merged_at, number", [repo, KEEP_DAYS]);
  if (!kept.length) return true;
  const rows: { number: number; merged_at: string; diff: string }[] = [];
  for (const k of kept) rows.push({ number: Number(k.number), merged_at: String(k.merged_at), diff: String((await ctx.db.query("select diff from churn_prs where repo = $1 and number = $2", [repo, Number(k.number)])).rows[0]?.diff ?? "") });
  const id = (n: number) => `${repo}#${n}`;
  const at = new Map(rows.map((r) => [id(r.number), new Date(r.merged_at).toISOString()]));
  const out = churn(rows.map((r) => ({ pr: id(r.number), mergedAt: at.get(id(r.number)) ?? "", diff: r.diff })), { windowDays: WINDOW_DAYS, exclude: DEFAULT_CHURN_EXCLUDE });
  const counted: Counted[] = [
    ...Object.entries(out.added).flatMap(([pr, lines]) => (lines && at.has(pr) ? [{ kind: "added" as const, pr, lines, merged_at: at.get(pr) ?? "" }] : [])),
    ...out.rewritten.flatMap((r) => (at.has(r.by_pr) ? [{ kind: "rewritten" as const, pr: r.pr, by_pr: r.by_pr, lines: r.lines, days: r.days, merged_at: at.get(r.by_pr) ?? "" }] : [])),
  ];
  // The recount holds every kept PR's rows whole: one transaction drops the ones it no longer has (a late merge can move a removal from one PR to another)
  // and puts the rest by key, touching only a row whose values changed (rows of PRs past the window stay).
  const keyOf = (r: Counted) => (r.kind === "added" ? `added:${r.pr}` : `rewritten:${r.pr}:${r.by_pr}`);
  await ctx.db.tx(async (q) => {
    await q.query("delete from churn_counts where pr = any($1::text[]) and key <> all($2::text[])", [[...at.keys()], counted.map(keyOf)]);
    for (let i = 0; i < counted.length; i += BATCH) {
      const rs = counted.slice(i, i + BATCH);
      await q.query(
        `insert into churn_counts (key, kind, pr, by_pr, lines, days, merged_at)
         select key, kind, pr, by_pr, lines, days, merged_at from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::timestamptz[]) as t(key, kind, pr, by_pr, lines, days, merged_at)
         on conflict (key) do update set lines = excluded.lines, days = excluded.days, merged_at = excluded.merged_at
         where (churn_counts.lines, churn_counts.days, churn_counts.merged_at) is distinct from (excluded.lines, excluded.days, excluded.merged_at)`,
        [rs.map(keyOf), rs.map((r) => r.kind), rs.map((r) => r.pr), rs.map((r) => r.by_pr ?? null), rs.map((r) => r.lines), rs.map((r) => r.days ?? null), rs.map((r) => r.merged_at)],
      );
    }
  });
  return true;
}

type Counted = { kind: "added" | "rewritten"; pr: string; by_pr?: string; lines: number; days?: number; merged_at: string };
