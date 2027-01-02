import { backoff, isPassCut, passRead, passRoom, readTool, z, type HostApi } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { DEFAULT_CHURN_EXCLUDE, WINDOW_DAYS, churnStep, diffOf, parseDiff, type ChurnCell, type ChurnFiles, type ChurnStep, type PrFile } from "./churn.ts";
import { splitRepo, type GitHub } from "./client.ts";
import { read, type Read } from "./tool.ts";

// The churn pass (docs/design/flow.md). The change feed's merge events (and the code host's own merge) only queue the PR here
// (`queueMerges`, a row each, nothing else on the delivery); the module's work pass (`churnWork`) works the queue one row at a
// time, reading the merge commit's files through the module's own `flow_churn_merge` read. A recount snapshots the window's
// merge order and replays one PR per transaction (`churnStep`), committing its cursor, per-file replay state and staged counts,
// so a pass that runs out of room leaves a resumable job that `github.due` continues. Only the final transaction publishes
// `churn_counts` and deletes the `churn_queue` row. The counts go to the module's own `churn_counts` (they outlive the event
// log), and the `flow_churn_stats` read, which the Board's Flow declares as a `board.reads` section, answers from them.

const PAGES = 30;
// A merge whose files make more than this are not kept (no churn for it, said once): no machinery for a megabyte-scale diff.
const DIFF_MAX = 4_000_000;
// Alongside the byte cap, bound one PR's diff lines and the tracked cells it touches across the files it changes.
const DIFF_LINES_MAX = 100_000;
const CELLS_MAX = 500_000;
const PER_PASS = 5;
const PRS_PER_PASS = 20;
const STAGE_BATCH = 500;
const PATH_BATCH = 10;
const PART_BATCH = 10;
const CELL_PART = 1024;
const CELL_BYTES = 256_000;
const PAGE_ROWS = 256;
const PAGE_BYTES = 4_000_000;
// The diffs outlive the window by the longest a queued merge may wait (a week), so a late retry still finds its source PRs.
const KEEP_DAYS = WINDOW_DAYS + 8;
const Pull = z.looseObject({ commits: z.number().optional(), merged_at: z.string().nullable(), merge_commit_sha: z.string().nullable(), base: z.looseObject({ ref: z.string(), repo: z.looseObject({ default_branch: z.string() }).nullable() }) });
const Commit = z.looseObject({ parents: z.array(z.unknown()).optional(), commit: z.looseObject({ message: z.string() }).optional(), files: z.array(z.looseObject({ filename: z.string(), status: z.string(), previous_filename: z.string().optional(), patch: z.string().optional() })).optional() });
const Files = z.array(z.looseObject({ filename: z.string(), status: z.string(), previous_filename: z.string().optional(), patch: z.string().optional() }));
const Merge = z.object({ kind: z.string(), body: z.object({ resource: z.string(), data: z.looseObject({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional() }).optional() }) });
// An unowned cell's text is never read: a removal keeps an owner only when the line's text matches, and a null owner stays null.
const StoredCell = z.union([z.null(), z.tuple([z.string(), z.string(), z.number()])]);
const StoredCells = z.array(StoredCell);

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

/** The delivery's side: each merge in it is queued to be counted (database work only, in the event's own transaction). */
export async function queueMerges(events: unknown[], q: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>): Promise<void> {
  for (const m of mergesIn(events)) await q("insert into churn_queue (repo, number) values ($1, $2) on conflict do nothing", [m.repo, m.number]);
}

const decodeCells = (value: unknown): ChurnCell[] => StoredCells.parse(value).map((c) => (c === null ? { text: "", owner: null } : { text: c[0], owner: { pr: c[1], at: c[2] } }));

const rowOf = (v: Record<string, unknown> | undefined) => (v ? { repo: String(v.repo), number: Number(v.number), tries: Number(v.tries ?? 0) } : undefined);

/** Lines in a diff, headers included (newlines plus one), counted without splitting it into another large array. */
function countDiffLines(diff: string): number {
  let n = 1;
  for (let i = 0; i < diff.length; i++) if (diff.charCodeAt(i) === 10) n++;
  return n;
}

/** Which cap a diff is over, if it is over the byte or line limit. */
function diffOverLimit(diff: string): string | null {
  if (diff.length > DIFF_MAX) return `over ${DIFF_MAX} bytes`;
  if (countDiffLines(diff) > DIFF_LINES_MAX) return `over ${DIFF_LINES_MAX} lines`;
  return null;
}

/** Paths a diff names, scanned from its headers so an over-limit diff need not be parsed to discard its stale file state. */
function diffPaths(diff: string): string[] {
  const paths = new Set<string>();
  const strip = (p: string) => p.replace(/^[ab]\//, "").replace(/\t.*$/, "");
  let inHunks = false;
  for (let at = 0; at <= diff.length; ) {
    const end = diff.indexOf("\n", at);
    const next = end === -1 ? diff.length : end;
    const line = diff.slice(at, next);
    if (line.startsWith("diff --git ")) inHunks = false;
    else if (line.startsWith("@@ ")) inHunks = true;
    else if (!inHunks && line.startsWith("--- ") && line !== "--- /dev/null") paths.add(strip(line.slice(4)));
    else if (!inHunks && line.startsWith("+++ ") && line !== "+++ /dev/null") paths.add(strip(line.slice(4)));
    else if (!inHunks && line.startsWith("rename from ")) paths.add(line.slice(12));
    else if (!inHunks && line.startsWith("rename to ")) paths.add(line.slice(10));
    if (end === -1) break;
    at = next + 1;
  }
  return [...paths];
}

/** One pass's share of the churn queue: a row's merge is fetched once, then its recount advances one PR per transaction, committing
 *  the cursor and staged counts; a pass that stops early leaves the job and its queue row for the `github.due` continuation. */
export async function churnWork(ctx: HostApi, o: { by: number }): Promise<{ more: boolean }> {
  if (!passRoom(ctx) || Date.now() >= o.by) return { more: true };
  try {
    await passTx(ctx, "clearing stale churn rows", async (q) => {
      await q("delete from churn_queue q where q.queued_at < now() - interval '7 days' and not exists (select 1 from churn_recount r where r.repo = q.repo and r.queue_number = q.number)");
      await q("delete from churn_recount r where not exists (select 1 from churn_queue q where q.repo = r.repo and q.number = r.queue_number)");
      await q("delete from churn_files f where not exists (select 1 from churn_recount r where r.repo = f.repo)");
      await q("delete from churn_stage s where not exists (select 1 from churn_recount r where r.repo = s.repo)");
      await q("delete from churn_recount_prs p where not exists (select 1 from churn_recount r where r.repo = p.repo)");
      await q("delete from churn_prs p where p.merged_at < now() - make_interval(days => $1) and not exists (select 1 from churn_recount_prs s where s.repo = p.repo and s.pr_number = p.number)", [KEEP_DAYS]);
      await q("delete from churn_skipped s where s.merged_at < now() - make_interval(days => $1) and not exists (select 1 from churn_recount_prs p where p.repo = s.repo and p.pr_number = s.number)", [KEEP_DAYS]);
    });
  } catch (err) {
    if (isPassCut(err)) return { more: true };
    throw err;
  }
  const pending = async (): Promise<boolean> => {
    try {
      const left = await passRead(ctx, "checking churn's queue", () => ctx.db.query("select 1 from churn_queue q where q.retry_at <= now() or exists (select 1 from churn_recount r where r.repo = q.repo) limit 1"));
      return left.rowCount > 0;
    } catch (err) {
      if (isPassCut(err)) return true;
      throw err;
    }
  };
  let more = false;
  let rows = 0;
  let steps = PRS_PER_PASS;
  for (;;) {
    if (!passRoom(ctx) || Date.now() >= o.by) {
      more = true;
      break;
    }
    if (rows >= PER_PASS || steps <= 0) {
      more = await pending();
      break;
    }
    try {
      const active = rowOf(
        (await passRead(ctx, "reading churn's active recount", () =>
          ctx.db.query(`select r.repo, r.queue_number as number, q.tries from churn_recount r join churn_queue q on q.repo = r.repo and q.number = r.queue_number order by q.queued_at limit 1`))).rows[0],
      );
      const due = active
        ? undefined
        : rowOf(
            (await passRead(ctx, "reading churn's queue", () =>
              ctx.db.query(`select q.repo, q.number, q.tries from churn_queue q where q.retry_at <= now() and not exists (select 1 from churn_recount r where r.repo = q.repo) order by q.queued_at limit 1`))).rows[0],
          );
      const row = active ?? due;
      if (!row) break;
      const { repo, number } = row;
      if (!active) {
        let recount = false;
        try {
          const result = await passRead(ctx, `reading ${repo}#${number}'s merge files`, () => readTool(ctx, "github", "flow_churn_merge", { repo, number }));
          recount = z.object({ recount: z.boolean() }).parse(result).recount;
        } catch (err) {
          if (isPassCut(err)) {
            // Let later queue rows take their turn; this one tries again after a minute.
            try {
              await passTx(ctx, `deferring cut churn for ${repo}#${number}`, (q) => q("update churn_queue set retry_at = now() + interval '1 minute' where repo = $1 and number = $2", [repo, number]), { reserve: 1_000 });
            } catch (e) {
              if (!isPassCut(e)) throw e;
            }
            throw err;
          }
          const tries = row.tries + 1;
          await passTx(ctx, `backing off churn for ${repo}#${number}`, (q) =>
            q("update churn_queue set tries = $3, retry_at = now() + make_interval(mins => $4) where repo = $1 and number = $2", [repo, number, tries, backoff(tries - 1, { firstMs: 5, maxMs: 360 })]),
          );
          console.error(`github: churn for ${repo}#${number} was not counted (try ${tries}): ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
          rows++;
          continue;
        }
        if (!recount) {
          await passTx(ctx, `dropping uncounted churn for ${repo}#${number}`, (q) => q("delete from churn_queue where repo = $1 and number = $2", [repo, number]));
          rows++;
          continue;
        }
        await passTx(ctx, `snapshotting churn's window for ${repo}`, async (q) => {
          const made = await q("insert into churn_recount (repo, queue_number) values ($1, $2) on conflict (repo) do nothing returning repo", [repo, number]);
          if (!made.rowCount) return;
          await q(
            `insert into churn_recount_prs (repo, seq, pr_number, merged_at)
             select $1, row_number() over (order by w.merged_at, w.number), w.number, w.merged_at
               from (
                 select p.number, p.merged_at from churn_prs p where p.repo = $1 and p.merged_at >= now() - make_interval(days => $2)
                 union
                 select s.number, s.merged_at from churn_skipped s where s.repo = $1 and s.merged_at >= now() - make_interval(days => $2)
               ) w`,
            [repo, KEEP_DAYS],
          );
        });
      }
      const run = await recountSteps(ctx, repo, { by: o.by, steps });
      steps -= run.steps;
      rows++;
      if (!run.done) {
        more = true;
        break;
      }
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
  }
  return { more };
}

/** Replays a repository's snapshotted window, one PR per transaction: its diff, file state and staged rows commit together
 *  with the cursor. When no PR is left, the same transaction publishes `churn_counts` and drops the queue row it served. */
async function recountSteps(ctx: HostApi, repo: string, o: { by: number; steps: number }): Promise<{ done: boolean; steps: number }> {
  let used = 0;
  for (;;) {
    if (used >= o.steps || !passRoom(ctx) || Date.now() >= o.by) return { done: false, steps: used };
    let out: { done: boolean };
    try {
      out = await passTx(ctx, `recounting churn for ${repo}`, async (q) => {
        const job = (await q("select cursor_seq, queue_number from churn_recount where repo = $1", [repo])).rows[0];
        if (!job) return { done: true };
        const cursor = Number(job.cursor_seq);
        const next = (
          await q(
            `select s.seq, s.pr_number, s.merged_at, p.diff
               from churn_recount_prs s
               left join churn_prs p on p.repo = s.repo and p.number = s.pr_number
              where s.repo = $1 and s.seq > $2
              order by s.seq
              limit 1`,
            [repo, cursor],
          )
        ).rows[0];
        if (!next) {
          await q("delete from churn_counts c using churn_recount_prs s where s.repo = $1 and c.pr = s.repo || '#' || s.pr_number", [repo]);
          // A skipped PR's snapshot row is gone already: clear its old counts here with the rest of the publish.
          await q("delete from churn_counts c using churn_stage k where k.repo = $1 and starts_with(k.key, 'skipped:') and (c.pr = k.pr or c.by_pr = k.pr)", [repo]);
          await q(
            `insert into churn_counts (key, kind, pr, by_pr, lines, days, merged_at)
             select key, kind, pr, by_pr, lines, days, merged_at from churn_stage where repo = $1 and not starts_with(key, 'skipped:')
             on conflict (key) do update set lines = excluded.lines, days = excluded.days, merged_at = excluded.merged_at`,
            [repo],
          );
          const queueNumber = Number(job.queue_number);
          await q("delete from churn_stage where repo = $1", [repo]);
          await q("delete from churn_files where repo = $1", [repo]);
          await q("delete from churn_recount_prs where repo = $1", [repo]);
          await q("delete from churn_recount where repo = $1", [repo]);
          await q("delete from churn_queue where repo = $1 and number = $2", [repo, queueNumber]);
          return { done: true };
        }
        const seq = Number(next.seq);
        const prNumber = Number(next.pr_number);
        const prId = `${repo}#${prNumber}`;
        const skip = async (why?: string, paths: string[] = []) => {
          if (why) console.error(`github: ${repo}#${prNumber}'s ${why}: its churn is not counted`);
          await q("delete from churn_recount_prs where repo = $1 and seq = $2", [repo, seq]);
          // The final publish transaction clears this PR's old counts, as the PR and as a rewriter, along with the rest.
          await q(
            `insert into churn_stage (repo, key, kind, pr, by_pr, lines, days, merged_at)
             values ($1, $2, 'added', $3, null, 0, null, now()) on conflict (repo, key) do nothing`,
            [repo, `skipped:${prId}`, prId],
          );
          if (paths.length) await q("delete from churn_files where repo = $1 and path = any($2::text[])", [repo, paths]);
          await q("update churn_recount set cursor_seq = $2 where repo = $1", [repo, seq]);
          return { done: false };
        };
        const mergedAt = next.merged_at instanceof Date ? next.merged_at.toISOString() : new Date(String(next.merged_at)).toISOString();
        if (next.diff === null || next.diff === undefined) {
          const held = (await q("select paths from churn_skipped where repo = $1 and number = $2", [repo, prNumber])).rows[0];
          return skip(undefined, z.array(z.string()).safeParse(held?.paths).data ?? []);
        }
        const diff = String(next.diff);
        const over = diffOverLimit(diff);
        if (over) {
          const paths = diffPaths(diff);
          await q(
            `insert into churn_skipped (repo, number, merged_at, paths) values ($1, $2, $3, $4)
             on conflict (repo, number) do update set merged_at = excluded.merged_at, paths = excluded.paths`,
            [repo, prNumber, mergedAt, paths],
          );
          await q("delete from churn_prs where repo = $1 and number = $2", [repo, prNumber]);
          return skip(`stored diff is ${over}`, paths);
        }
        const parsed = parseDiff(diff);
        const touched = [...new Set(parsed.flatMap((d) => [d.from, d.to].filter((p): p is string => p !== null)))];
        if (touched.length) {
          const held = Number(
            (
              await q("select coalesce(sum(jsonb_array_length(cells)), 0)::bigint as n from churn_files where repo = $1 and path = any($2::text[])", [repo, touched])
            ).rows[0]?.n ?? 0,
          );
          if (held > CELLS_MAX) return skip(`touched files hold ${held} tracked cells, over ${CELLS_MAX}`, touched);
        }
        const cells = new Map<string, ChurnCell[]>();
        for (let i = 0; i < touched.length; i += PATH_BATCH) {
          const batch = touched.slice(i, i + PATH_BATCH);
          let afterPath: string | null = null;
          let afterPart = -1;
          for (;;) {
            const got: Record<string, unknown>[] = (
              await q(
                `select path, part, cells from (
                   select path, part, cells, octet_length(cells::text) as bytes, sum(octet_length(cells::text)) over (order by path, part) as total
                     from churn_files
                    where repo = $1 and path = any($2::text[]) and ($3::text is null or (path, part) > ($3::text, $4::int))
                 ) p
                 where total - bytes < $5
                 order by path, part
                 limit $6`,
                [repo, batch, afterPath, afterPart, PAGE_BYTES, PAGE_ROWS],
              )
            ).rows;
            if (!got.length) break;
            for (const r of got) {
              const path = String(r.path);
              const list = cells.get(path) ?? [];
              list.push(...decodeCells(r.cells));
              cells.set(path, list);
              afterPath = path;
              afterPart = Number(r.part);
            }
          }
        }
        const files: ChurnFiles = {
          get: (path) => cells.get(path),
          set: (path, value) => void cells.set(path, value),
          delete: (path) => void cells.delete(path),
        };
        const step: ChurnStep = churnStep({ pr: prId, mergedAt, diff }, files, { windowDays: WINDOW_DAYS, exclude: DEFAULT_CHURN_EXCLUDE }, parsed);
        if (touched.length) {
          await q("delete from churn_files where repo = $1 and path = any($2::text[])", [repo, touched]);
          const parts: { path: string; part: number; cells: string }[] = [];
          for (const path of touched) {
            const list = cells.get(path);
            if (!list || !list.length) continue;
            let pieces: string[] = [];
            let bytes = 2;
            let part = 0;
            const flush = () => {
              if (!pieces.length) return;
              parts.push({ path, part: part++, cells: `[${pieces.join(",")}]` });
              pieces = [];
              bytes = 2;
            };
            for (const cell of list) {
              const json = cell.owner ? JSON.stringify([cell.text, cell.owner.pr, cell.owner.at]) : "null";
              if (pieces.length && (pieces.length >= CELL_PART || bytes + json.length + 1 > CELL_BYTES)) flush();
              pieces.push(json);
              bytes += json.length + 1;
            }
            flush();
          }
          for (let i = 0; i < parts.length; i += PART_BATCH) {
            const batch = parts.slice(i, i + PART_BATCH);
            await q(
              `insert into churn_files (repo, path, part, cells)
               select $1, t.path, t.part, t.cells::jsonb from unnest($2::text[], $3::int[], $4::text[]) as t(path, part, cells)`,
              [repo, batch.map((b) => b.path), batch.map((b) => b.part), batch.map((b) => b.cells)],
            );
          }
        }
        const staged: { key: string; kind: "added" | "rewritten"; pr: string; by_pr: string | null; lines: number; days: number | null }[] = [];
        if (step.added) staged.push({ key: `added:${prId}`, kind: "added", pr: prId, by_pr: null, lines: step.added, days: null });
        for (const r of step.rewritten) staged.push({ key: `rewritten:${r.pr}:${r.by_pr}`, kind: "rewritten", pr: r.pr, by_pr: r.by_pr, lines: r.lines, days: Math.round(r.sum / r.lines) });
        for (let i = 0; i < staged.length; i += STAGE_BATCH) {
          const batch = staged.slice(i, i + STAGE_BATCH);
          await q(
            `insert into churn_stage (repo, key, kind, pr, by_pr, lines, days, merged_at)
             select $1, t.key, t.kind, t.pr, t.by_pr, t.lines, t.days, $8::timestamptz
               from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[]) as t(key, kind, pr, by_pr, lines, days)
             on conflict (repo, key) do update set kind = excluded.kind, pr = excluded.pr, by_pr = excluded.by_pr, lines = excluded.lines, days = excluded.days, merged_at = excluded.merged_at`,
            [repo, batch.map((b) => b.key), batch.map((b) => b.kind), batch.map((b) => b.pr), batch.map((b) => b.by_pr), batch.map((b) => b.lines), batch.map((b) => b.days), mergedAt],
          );
        }
        await q("update churn_recount set cursor_seq = $2 where repo = $1", [repo, seq]);
        return { done: false };
      });
    } catch (err) {
      if (isPassCut(err)) return { done: false, steps: used };
      throw err;
    }
    used++;
    if (out.done) return { done: true, steps: used };
  }
}

export const flowReads: Record<string, Read> = {
  flow_churn_merge: read(
    "Keeps one merged pull request's files for Flow's churn: its merge commit's diff is read once into the churn window, which the module's own pass recounts incrementally. The module's own work pass calls it through its own grant; it is idempotent.",
    z.object({ repo: z.string().max(200), number: z.number().int().min(1) }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      return { recount: await churnMerge(`${owner}/${name}`.toLowerCase(), a.number, ctx, gh) };
    },
  ),
  flow_churn_stats: read("Flow's code churn: lines of merged pull requests added, rewritten within 30 days, the share of the mature cohort (PRs merged over 30 days ago) rewritten within 30 days, and the lines rewritten by three or more later PRs; null before anything is counted. The Board's Flow reads it.", z.object({}), async (_a, { ctx }) => {
    // Summed in SQL: a module query answers at most 10,000 rows.
    const { rows } = await ctx.db.query(
      `select (select count(*) from churn_counts) as n,
        coalesce((select sum(lines) from churn_counts where kind = 'added'), 0) as added,
        coalesce((select sum(lines) from churn_counts where kind = 'rewritten'), 0) as rewritten,
        coalesce((select sum(lines) from churn_counts where kind = 'added' and merged_at <= now() - interval '720 hours'), 0) as base,
        coalesce((select sum(w.lines) from churn_counts w where w.kind = 'rewritten' and coalesce(w.days, 0) <= 30
          and exists (select 1 from churn_counts a where a.kind = 'added' and a.pr = w.pr and a.merged_at <= now() - interval '720 hours')), 0) as re,
        coalesce((select sum(l) from (select sum(lines) as l from churn_counts where kind = 'rewritten' group by pr having count(distinct coalesce(by_pr, '')) >= 3) h), 0) as hot`,
    );
    const r = rows[0];
    if (!r || Number(r.n) === 0) return null;
    return { added: Number(r.added), rewritten: Number(r.rewritten), share30d: Number(r.base) ? Number(r.re) / Number(r.base) : null, hotLines: Number(r.hot) };
  }),
};

/** Keeps a merged PR's diff or its skipped marker, returning whether the window must be recounted now. */
async function churnMerge(repo: string, number: number, ctx: HostApi, gh: GitHub): Promise<boolean> {
  const pr = Pull.parse(await gh.get(`/repos/${repo}/pulls/${number}`));
  // Only what landed on the default branch: a PR stacked on another branch's churn arrives with that branch's merge.
  if (!pr.merged_at || !pr.merge_commit_sha || pr.base.ref !== pr.base.repo?.default_branch) return false;
  const have = await ctx.db.query(
    "select 1 from churn_prs where repo = $1 and number = $2 union all select 1 from churn_skipped where repo = $1 and number = $2 limit 1",
    [repo, number],
  );
  if (have.rowCount) return true;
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
  const over = diffOverLimit(diff);
  if (over) {
    const paths = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter((p): p is string => typeof p === "string" && p.length > 0)))];
    await ctx.db.query(
      `insert into churn_skipped (repo, number, merged_at, paths) values ($1, $2, $3, $4)
       on conflict (repo, number) do update set merged_at = excluded.merged_at, paths = excluded.paths`,
      [repo, number, new Date(pr.merged_at), paths],
    );
    console.error(`github: ${repo}#${number}'s diff is ${over}: its churn is not counted`);
    // Recount even though this PR has no churn: a later merge counted before it may carry rewrite attribution that this
    // skipped merge invalidates when the recount replays its marker in merge order.
    return true;
  }
  await ctx.db.query("insert into churn_prs (repo, number, merged_at, diff) values ($1, $2, $3, $4) on conflict do nothing", [repo, number, new Date(pr.merged_at), diff]);
  return true;
}
