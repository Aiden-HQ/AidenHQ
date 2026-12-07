import type { Cursor, Item, Json, Page } from "@aidenhq/core-sdk";
import { sec, type Read, type Tuning } from "./api.ts";
import { dig, iso, list, str } from "./json.ts";
import { completed, previousPaths } from "./complete.ts";
import { commitRow, deploymentRow, jobRow, prRows, releaseRow, runRow, wholeLists } from "./rows.ts";

// `velocity:<repo>`: a repo's pull requests with their reviews, timeline, size, the head's checks, comments, threads and files,
// then its default-branch commits, releases and deployments (legacy velocity.ts, whose resumable 365-day baseline is the
// host's history walk now: committed page by page). A fetch reads one page; its position is the page string:
//   p|<window start>|<n>|<after>   page n of a search window of pull requests changed from that start, oldest change first
//   c|<after>                      commits of the window, newest first
//   r|<after>  d|<after>           releases, deployments (newest first, read while they are inside the window)
//   w|<page>|<from>|<to>|<upper>   the window's workflow runs created in from..to (REST, 100 a page, newest first); upper is the whole scan's end
//   j|<page>|<from>|<to>|<upper>|<branch>  the jobs of the window's completed default-branch runs from the last 30 days (REST, 10 runs a page)
// A pull request window ends at 1000 results (what search lists), and the next starts where the last page began. A run list
// is capped at 1000 results too: a range that holds more is halved (its newer half first) and the older rest follows. A history
// walk keeps its window start and its phase in the scope's module state, committed with each page: a page cursor GitHub
// rejects restarts that phase of the window (the host drops the page), never the year.
const PAGE = 25;
const OVERLAP_MS = 2 * 3_600_000;
const WINDOW_RESULTS = 1000;
const REFRESH_RUNS = 20;
const PART_PAGE = 50;
const DAY = 86_400_000;
const RUN_DAYS = 147;
const JOBS_DAYS = 30;
const JOB_RUNS = 10;
const JOB_PAGE = 100;
const NEXT: Record<string, string | undefined> = { p: "c", c: "r", r: "d", d: "w", w: "j" };
const DOCUMENT: Record<string, string> = { c: "commits", r: "releases", d: "deployments" };

const when = (v: unknown, orElse: string) => (typeof v === "string" && v ? v : orElse);

export async function velocityFetch(repo: string, read: Read, tuning: Tuning = {}): Promise<{ page: Page }> {
  const { gh, from, mode, state, now } = read;
  if (!("since" in from)) throw new Error("a velocity scope reads time cursors");
  const [owner = "", name = ""] = repo.split("/");
  const windowEnd = "until" in from ? sec(from.until) : undefined;
  const since = sec(from.since);
  const high = mode === "live" ? iso(Date.parse(from.since) + OVERLAP_MS) : (windowEnd ?? since);
  const [kind = "", a = "", b = "", c = "", d = ""] = (from.page ?? "").split("|");
  // The window start a history walk committed, if it lies inside this walk's range (a stale one never steers a later resync).
  const saved = mode === "history" ? str(dig(state, "hist", "from")) : "";
  const committed = saved >= since && saved <= (windowEnd ?? "9999") ? saved : "";
  // A page-less read of a history walk resumes the phase and window its last committed page was in.
  const phase = from.page ? kind : mode === "history" && committed ? str(dig(state, "phase")) || "p" : "p";
  let top = str(dig(state, "top")) || undefined;
  const cursor = (p?: string, end?: string): Cursor => ({ kind: "time", high: end !== undefined && mode === "live" && end > high ? end : high, ...(p ? { page: p } : {}) });
  // What the next fetch needs, committed with this page and cleared when the walk ends: a history walk's phase and window
  // start; a live walk's newest pull request (it becomes the cursor's high at the end).
  type Where = { phase: string; hist?: string };
  // `ended` is the phase this page finished: its coverage_repo columns are written. `set` is state kept across walks.
  const through = windowEnd ?? iso(now);
  // Whether a pull request of this history walk was read partly (a list cut, or GitHub answered some nodes with errors): the
  // walk's details are then not done. Kept in state until the walk ends.
  let gap = mode === "history" && dig(state, "details_gap") === true;
  // A history walk writes what it finished; only the live walk says how far it has read, so a history window at an older end
  // never moves the watermark back. `upper` is the run cursor's frozen upper bound.
  const covered = (phase: string, upper: string): Record<string, Json> => {
    if (mode === "history") return phase === "p" ? { prs_from: since, prs_done: true, ...(gap ? {} : { details_done: true }) } : phase === "j" ? { baselined: true } : {};
    return phase === "c" ? { commits_through: through } : phase === "r" ? { releases_through: through } : phase === "d" ? { deployments_through: through } : phase === "w" ? { runs_through: upper } : {};
  };
  const out = (items: Item[], next: Cursor | undefined, done: boolean, at: Where = { phase: "p" }, o: { ended?: string; upper?: string; set?: Record<string, Json> } = {}): { page: Page } => {
    // The reserve is read after the page's requests: only then has the client seen GitHub's headers.
    const pause = gh.pause();
    const cover = o.ended ? covered(o.ended, o.upper ?? through) : undefined;
    if (cover && Object.keys(cover).length) items.push({ at: iso(now), table: "coverage_repo", row: { repo, ...cover } });
    const patch: Record<string, Json> = { ...(mode === "history" ? { phase: at.phase, ...(at.hist ? { hist: { from: at.hist } } : {}), ...(gap ? { details_gap: true } : {}) } : top ? { top } : {}), ...o.set };
    // Each walk clears only its own: a live walk ending must not wipe the place a history walk saved for its next page.
    const set = done ? { ...o.set } : patch;
    const del = done ? (mode === "history" ? ["hist", "phase", "details_gap"] : ["top"]) : [];
    const keep = Object.keys(set).length || del.length ? { ...(Object.keys(set).length ? { set } : {}), ...(del.length ? { del } : {}) } : undefined;
    return { page: { items, ...(next ? { next } : {}), done, ...(keep ? { state: keep } : {}), ...(pause === undefined ? {} : { retryAfterMs: pause }) } };
  };

  if (phase === "w" || phase === "j") {
    const n = (from.page ? Number(a) : 0) || 1;
    const floor = [since, iso(now - (phase === "w" ? RUN_DAYS : JOBS_DAYS) * DAY)].sort().at(-1) ?? since;
    // The runs created in lo..hi: the whole range to begin with, then the halves of one that holds more than a list shows.
    const lo = b || floor;
    const hi = c || through;
    // The range's upper bound as the walk began it: runs_through is that, not the clock of the page that ended the phase.
    const upper = d || through;
    // A branch name may hold "|": it is the cursor's whole tail. The first page reads it from the repository.
    const given = (from.page ?? "").split("|").slice(5).join("|");
    const branch = phase === "j" ? given || str(dig((await gh.get(`/repos/${repo}`)).body, "default_branch")) : "";
    const tail = `|${upper}${phase === "j" ? `|${branch}` : ""}`;
    const size = phase === "w" ? 100 : (tuning.page ?? JOB_RUNS);
    const items: Item[] = [];
    // Runs seen unfinished, read again until they complete: one that outlives the creation window never comes back through it.
    // A page reads the first REFRESH_RUNS of the list and puts those still unfinished at its end, so the rest wait their turn.
    const prior = phase === "w" ? list(dig(state, "runs_open")).map(str) : [];
    const open = new Set<string>(prior.slice(REFRESH_RUNS));
    if (phase === "w") {
      const oldest = iso(now - RUN_DAYS * DAY);
      for (const id of prior.slice(0, REFRESH_RUNS)) {
        open.add(id);
        const got = await gh.read(`/repos/${repo}/actions/runs/${id}`);
        if (got.status >= 300 && got.status !== 403 && got.status !== 404) throw new Error(`GitHub GET /repos/${repo}/actions/runs/${id}: ${got.status}`);
        const row = got.status >= 300 ? undefined : runRow(repo, got.body);
        if (!row || row["status"] === "completed" || str(row["created_at_src"]) < oldest) open.delete(id);
        if (row) items.push({ at: str(row["created_at_src"]), table: "wf_run", row });
      }
    }
    const kept = () => {
      const now_ = [...open];
      return phase === "w" && (now_.length || prior.length) ? { set: { runs_open: now_ } } : {};
    };
    let more = false;
    let listable = false;
    // A repo whose Actions the sign-in can't read has no runs here; a window past the job range has no jobs.
    if (floor <= through && (phase === "w" || branch)) {
      const filter = `created=${lo}..${hi}${phase === "j" ? `&status=completed&branch=${encodeURIComponent(branch)}` : ""}`;
      const listed = await gh.read(`/repos/${repo}/actions/runs?${filter}&per_page=${size}&page=${n}`);
      if (listed.status >= 300 && listed.status !== 403 && listed.status !== 404) throw new Error(`GitHub GET /repos/${repo}/actions/runs: ${listed.status}`);
      listable = listed.status < 300;
      const total = dig(listed.body, "total_count");
      if (n === 1 && typeof total === "number" && total > WINDOW_RESULTS) {
        const span = Date.parse(hi) - Date.parse(lo);
        if (span <= 1000) throw new Error(`GitHub lists at most ${WINDOW_RESULTS} workflow runs and ${total} were created at ${lo}: the range cannot be split`);
        const mid = iso(Date.parse(hi) - Math.floor(span / 2000) * 1000);
        return out(items, cursor(`${phase}|1|${mid}|${hi}${tail}`), false, { phase, hist: committed }, kept());
      }
      const runs = listed.status >= 300 ? [] : list(dig(listed.body, "workflow_runs"));
      for (const run of runs) {
        const row = runRow(repo, run);
        const at = str(row["created_at_src"]);
        if (phase === "w") {
          items.push({ at, table: "wf_run", row });
          if (row["status"] === "completed") open.delete(str(row["run_id"]));
          else open.add(str(row["run_id"]));
          continue;
        }
        const attempt = Number(row["run_attempt"]);
        const id = str(row["run_id"]);
        // A run deleted since it was listed has no jobs to read.
        for (let page = 1; page <= 5; page++) {
          const got = await gh.read(`/repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=${JOB_PAGE}&page=${page}`);
          if (got.status === 404) break;
          if (got.status >= 300) throw new Error(`GitHub GET /repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs: ${got.status}`);
          const jobs = list(dig(got.body, "jobs"));
          for (const job of jobs) if (dig(job, "id")) items.push({ at, table: "wf_job", row: jobRow(repo, { run_id: id, run_attempt: attempt }, job) });
          if (jobs.length < JOB_PAGE) break;
        }
        // Bookkeeping, not a change of the run: the attempt whose jobs are in wf_job (the workflow_jobs view joins on it).
        items.push({ at, table: "wf_run", row: { repo, run_id: id, jobs_attempt: attempt } });
      }
      more = runs.length === size;
    }
    if (more) return out(items, cursor(`${phase}|${n + 1}|${lo}|${hi}${tail}`), false, { phase, hist: committed }, kept());
    // A range that was halved goes on with the older rest of it.
    if (lo > floor) return out(items, cursor(`${phase}|1|${floor}|${iso(Date.parse(lo) - 1000)}${tail}`), false, { phase, hist: committed }, kept());
    const next = NEXT[phase];
    // The runs of a repo whose Actions can't be listed are not read: its run coverage doesn't advance.
    return out(items, cursor(next ? `${next}|` : undefined, top), !next, { phase: next ?? phase, hist: committed }, { ...(phase === "w" && !listable ? {} : { ended: phase, upper }), ...kept() });
  }

  if (phase !== "p") {
    const first = tuning.page ?? PART_PAGE;
    const doc = DOCUMENT[phase];
    if (!doc) throw new Error(`velocity scope: no page ${from.page ?? phase}`);
    const after = from.page ? a : "";
    const lower = phase === "d" ? iso(Date.parse(since) - DAY) : since;
    const vars: Record<string, unknown> = { owner, name, first, after: after || null, ...(phase === "c" ? { since, until: windowEnd ?? null } : {}) };
    const r = await gh.graphql(doc, vars);
    const conn = phase === "c" ? dig(r.data, "repository", "defaultBranchRef", "target", "history") : dig(r.data, "repository", phase === "r" ? "releases" : "deployments");
    // A repo with no default branch (empty) has no commits.
    if (!conn && !(phase === "c" && dig(r.data, "repository") !== undefined && dig(r.data, "repository") !== null)) throw new Error(`GitHub answered no ${doc} connection for ${repo}`);
    const items: Item[] = [];
    let oldest = "";
    for (const node of list(dig(conn, "nodes"))) {
      const at = when(dig(node, phase === "c" ? "committedDate" : "createdAt"), iso(now));
      oldest = oldest && oldest < at ? oldest : at;
      // Newest-first lists run past the window's end (history): what is newer is read by the live walk.
      if (phase !== "c" && windowEnd !== undefined && at > windowEnd) continue;
      if (phase !== "c" && at < lower) continue;
      items.push({ at, table: phase === "c" ? "repo_commit" : phase === "r" ? "gh_release" : "deployment", row: phase === "c" ? commitRow(repo, node) : phase === "r" ? releaseRow(repo, node) : deploymentRow(repo, node) });
    }
    const more = dig(conn, "pageInfo", "hasNextPage") === true && (phase === "c" || oldest >= lower);
    if (more) return out(items, cursor(`${phase}|${str(dig(conn, "pageInfo", "endCursor"))}`), false, { phase, hist: committed });
    const next = NEXT[phase];
    if (next) return out(items, cursor(`${next}|`), false, { phase: next, hist: committed }, { ended: phase });
    return out(items, cursor(undefined, top), true);
  }

  const size = tuning.page ?? PAGE;
  const chain = Math.max(1, Math.floor((tuning.window ?? WINDOW_RESULTS) / size));
  const start = (from.page ? a : "") || committed || since;
  const n = Number(b) || 1;
  const q = `repo:${repo} is:pr updated:${windowEnd ? `${start}..${windowEnd}` : `>=${start}`} sort:updated-asc`;
  const r = await gh.graphql("pr_window", { q, first: size, after: c || null }, { partial: true });
  const conn = dig(r.data, "search");
  if (!conn) throw new Error(`GitHub answered no search connection for ${repo}`);
  const items: Item[] = [];
  let newest = start;
  for (const first of list(dig(conn, "nodes")).filter((x) => dig(x, "__typename") === "PullRequest")) {
    // The lists GitHub paged are read to their end, so the rows below are the pull request's whole state.
    const node = await completed(gh, repo, first);
    const updated = when(dig(node, "updatedAt"), iso(now));
    if (updated > newest) newest = updated;
    const rows = prRows(repo, node);
    await previousPaths(gh, repo, Number(dig(node, "number")), rows);
    for (const x of rows) items.push({ at: updated, table: x.table, row: x.row });
    // Removed from the PR since it was last read: a file, comment or thread GitHub no longer lists, but only where that list was read whole.
    const whole = wholeLists(node);
    if (mode === "history" && !(whole.files && whole.comments)) gap = true;
    const number = Number(dig(node, "number"));
    const keys = (table: string, cols: string[]) => rows.filter((x) => x.table === table).map((x) => Object.fromEntries(cols.map((col) => [col, x.row[col] ?? null])));
    if (whole.files) items.push({ at: updated, replace: { table: "pr_file", where: { repo, pr_number: number }, keys: keys("pr_file", ["repo", "pr_number", "path"]) } });
    if (whole.comments) {
      items.push({ at: updated, replace: { table: "pr_comment", where: { repo, pr_number: number }, keys: keys("pr_comment", ["repo", "comment_id"]) } });
      items.push({ at: updated, replace: { table: "pr_thread", where: { repo, pr_number: number }, keys: keys("pr_thread", ["repo", "thread_id"]) } });
    }
  }
  if (mode === "history" && r.errors.length) gap = true;
  const nodes = list(dig(conn, "nodes"));
  const more = dig(conn, "pageInfo", "hasNextPage") === true;
  // Search lists 1000 results at most and then says there are no more: its count tells a window that ended from one that was cut.
  const total = dig(conn, "issueCount");
  const cut = more ? n >= chain : typeof total === "number" && total > (n - 1) * size + nodes.length;
  top = [top ?? "", newest].sort().at(-1) ?? newest;
  if (more && !cut) return out(items, cursor(`p|${start}|${n + 1}|${str(dig(conn, "pageInfo", "endCursor"))}`), false, { phase: "p", hist: start });
  if (cut) {
    // The next window starts where this one ended, so what is updated meanwhile, which moves up the order, is read again. One
    // that cannot move (everything changed in one second) fails loudly.
    if (!(newest > start)) throw new Error(`GitHub search lists ${(n - 1) * size + nodes.length} pull requests of ${repo} all updated at ${start}: the window cannot move`);
    return out(items, cursor(`p|${newest}|1|`), false, { phase: "p", hist: newest });
  }
  return out(items, cursor("c|"), false, { phase: "c", hist: start }, { ended: "p" });
}
