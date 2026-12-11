import { isoZ, DAY_MS, type Cursor, type Item, type Json, type Page } from "@aidenhq/core-sdk";
import { OVERLAP_MS, sec, Yield, type Config, type Gh, type Read, type Tuning } from "./api.ts";
import { edgeWait, READ_ATTEMPTS } from "./rate.ts";
import { dig, isRec, list, str, type Row } from "./json.ts";
import { completed, previousPaths } from "./complete.ts";
import { commitRow, deploymentRow, jobRow, prRows, releaseRow, runRow, wholeLists } from "./rows.ts";

// `velocity:<repo>`: a repo's pull requests with their reviews, timeline, size, the head's checks, comments, threads and files,
// then its default-branch commits, releases and deployments (legacy velocity.ts, whose resumable 365-day baseline is the
// host's history walk now: committed page by page). A fetch reads one page; its position is the page string:
//   p|<window start>|<n>|<after>   page n of a search window of pull requests changed from that start, oldest change first
//   c|<after>                      commits of the window, newest first
//   r|<after>  d|<after>           releases, deployments (newest first, read while they are inside the window)
//   w|<page>|<from>|<to>|<upper>   the window's workflow runs created in from..to (REST, 100 a page, newest first); upper is the whole scan's end
//   j|<page>|<from>|<to>|<upper>|<branch>  the jobs of the window's completed default-branch runs from the last 30 days whose attempt the warehouse lacks (REST, 10 runs a page)
// A pull request window ends at 1000 results (what search lists), and the next starts where the last page began. A run list
// is capped at 1000 results too: a range that holds more is halved (its newer half first) and the older rest follows. A history
// walk keeps its window start and its phase in the scope's module state, committed with each page: a page cursor GitHub
// rejects restarts that phase of the window (the host drops the page), never the year.
const PAGE = 25;
const WINDOW_RESULTS = 1000;
const REFRESH_RUNS = 20;
const PART_PAGE = 50;
const RUN_DAYS = 147;
const JOBS_DAYS = 30;
const JOB_RUNS = 10;
const JOB_PAGE = 100;
// The walk's phases in order: pull requests, commits, releases, deployments, workflow runs, their jobs. Each names the phase
// after it, the head of the list it reads live, and what a live walk that ends it has read through (`through`, a coverage_repo
// column). The three GraphQL list phases name their query document, the connection in its answer, each node's time and its row.
// The head is a fixed address and the time of its newest item: a phase whose last live read found nothing in its window, with
// a head older than the window, asks it first, conditional on that head: GitHub answers 304 (free of the rate limit) while
// nothing was added or changed, and the window is still empty. Most repos are quiet, so a live pass of one costs no GraphQL points.
type Phase = {
  next?: string;
  head?: { path: string; at: (body: unknown) => unknown };
  through?: string;
  list?: { doc: string; conn: (data: unknown) => unknown; at: string; table: string; row: (repo: string, node: unknown) => Row };
};
const PHASES: Record<string, Phase> = {
  p: { next: "c", head: { path: "pulls?state=all&sort=updated&direction=desc&per_page=1", at: (b) => dig(list(b)[0], "updated_at") } },
  c: {
    next: "r",
    head: { path: "commits?per_page=1", at: (b) => dig(list(b)[0], "commit", "committer", "date") },
    through: "commits_through",
    list: { doc: "commits", conn: (d) => dig(d, "repository", "defaultBranchRef", "target", "history"), at: "committedDate", table: "repo_commit", row: commitRow },
  },
  r: { next: "d", head: { path: "releases?per_page=1", at: (b) => dig(list(b)[0], "created_at") }, through: "releases_through", list: { doc: "releases", conn: (d) => dig(d, "repository", "releases"), at: "createdAt", table: "gh_release", row: releaseRow } },
  d: { next: "w", head: { path: "deployments?per_page=1", at: (b) => dig(list(b)[0], "created_at") }, through: "deployments_through", list: { doc: "deployments", conn: (d) => dig(d, "repository", "deployments"), at: "createdAt", table: "deployment", row: deploymentRow } },
  w: { next: "j", head: { path: "actions/runs?per_page=1", at: (b) => dig(list(dig(b, "workflow_runs"))[0], "created_at") }, through: "runs_through" },
  j: {},
};

const when = (v: unknown, orElse: string) => (typeof v === "string" && v ? v : orElse);

export async function velocityFetch(scope: string, read: Read, tuning: Tuning = {}, jobsRead?: Config["jobsRead"]): Promise<{ page: Page }> {
  const { gh, from, mode, state, now } = read;
  // GitHub answers a repo in any case; the rows name it one way (lowercase), whatever case the scope was declared in.
  const repo = scope.toLowerCase();
  if (!("since" in from)) throw new Error("a velocity scope reads time cursors");
  const [owner = "", name = ""] = repo.split("/");
  const windowEnd = "until" in from ? sec(from.until) : undefined;
  const since = sec(from.since);
  const high = mode === "live" ? isoZ(Date.parse(from.since) + OVERLAP_MS) : (windowEnd ?? since);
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
  const through = windowEnd ?? isoZ(now);
  // Whether a pull request of this history walk was read partly (a list at its page limit): the walk's details are then not
  // done. Kept in state until the walk ends.
  let gap = mode === "history" && dig(state, "details_gap") === true;
  // Ranges this history walk could not read after its retries (an unread pull request page, or a run whose jobs stayed
  // unread): each is answered as `lost`, so the host keeps a window_expired and a source.resync_needed for its exact bounds
  // and reads it again, instead of the walk failing the same page forever. A lost range never lets its phase claim completion.
  const lost: { from: string; to: string; why: string }[] = [];
  let lostP = mode === "history" && dig(state, "lost_p") === true;
  let lostJ = mode === "history" && dig(state, "lost_j") === true;
  // Whether the baseline's pull request and commit phases landed any rows: what prs_read and commits_read say ("rows" or "empty").
  const rows = { p: mode === "history" && dig(state, "rows_p") === true, c: mode === "history" && dig(state, "rows_c") === true };
  // The live phases whose last read found their window empty, with the list head's ETag seen just before it ("" before the
  // first probe). Kept across walks; a phase that finds anything leaves it.
  const quiet: Record<string, string> = mode === "live" && isRec(state["quiet"]) ? Object.fromEntries(Object.entries(state["quiet"]).map(([k, v]) => [k, str(v)])) : {};
  let quietSet = false;
  // A phase's first live page: whether its window, from `start`, is still empty (skip it), and the head's ETag to keep if it
  // reads empty. A head inside the window (an item the read may not list yet: search lags, or it came after the read's end)
  // is not kept, so the next walk reads the window again.
  const probe = async (phase: string, start: string): Promise<{ skip: boolean; tag: string }> => {
    const head = PHASES[phase]?.head;
    if (!(phase in quiet) || !head) return { skip: false, tag: "" };
    const got = await gh.read(`/repos/${repo}/${head.path}`, quiet[phase] || undefined);
    if (got.status === 304) return { skip: true, tag: quiet[phase] ?? "" };
    // The GraphQL read that follows is no longer the page's first request, which is where the floor is checked.
    const wait = phase === "w" ? undefined : gh.held("/graphql", true);
    if (wait !== undefined) throw new Yield(now + wait);
    const at = head.at(got.body);
    return { skip: false, tag: got.status < 300 && !(typeof at === "string" && at >= start) ? got.etag : "" };
  };
  const settle = (phase: string, empty: boolean, tag: string) => {
    if (mode !== "live" || (empty ? quiet[phase] === tag : !(phase in quiet))) return;
    if (empty) quiet[phase] = tag;
    else delete quiet[phase];
    quietSet = true;
  };
  // A history walk writes what it finished; only the live walk says how far it has read, so a history window at an older end
  // never moves the watermark back. `upper` is the run cursor's frozen upper bound.
  const covered = (phase: string, upper: string): Record<string, Json> => {
    if (mode === "history") return phase === "p" ? { prs_from: since, ...(lostP ? {} : { prs_done: true }), prs_read: rows.p ? "rows" : "empty", ...(gap || lostP ? {} : { details_done: true }) } : phase === "c" ? { commits_read: rows.c ? "rows" : "empty" } : phase === "j" ? (lostP || lostJ ? {} : { baselined: true }) : {};
    const column = PHASES[phase]?.through;
    return column ? { [column]: phase === "w" ? upper : through } : {};
  };
  const out = (items: Item[], next: Cursor | undefined, done: boolean, at: Where = { phase: "p" }, o: { ended?: string; upper?: string; set?: Record<string, Json> } = {}): { page: Page } => {
    // The reserve is read after the page's requests: only then has the client seen GitHub's headers.
    const pause = gh.pause();
    const cover = o.ended ? covered(o.ended, o.upper ?? through) : undefined;
    if (cover && Object.keys(cover).length) items.push({ at: isoZ(now), table: "coverage_repo", row: { repo, ...cover } });
    const quietKept = quietSet ? { quiet: { ...quiet } } : {};
    const patch: Record<string, Json> = { ...(mode === "history" ? { phase: at.phase, ...(at.hist ? { hist: { from: at.hist } } : {}), ...(gap ? { details_gap: true } : {}), ...(rows.p ? { rows_p: true } : {}), ...(rows.c ? { rows_c: true } : {}), ...(lostP ? { lost_p: true } : {}), ...(lostJ ? { lost_j: true } : {}) } : top ? { top } : {}), ...quietKept, ...o.set };
    // Each walk clears only its own: a live walk ending must not wipe the place a history walk saved for its next page.
    const set = done ? { ...quietKept, ...o.set } : patch;
    const del = done ? (mode === "history" ? ["hist", "phase", "details_gap", "rows_p", "rows_c", "lost_p", "lost_j"] : ["top"]) : [];
    const keep = Object.keys(set).length || del.length ? { ...(Object.keys(set).length ? { set } : {}), ...(del.length ? { del } : {}) } : undefined;
    return { page: { items, ...(next ? { next } : {}), done, ...(lost.length ? { lost } : {}), ...(keep ? { state: keep } : {}), ...(pause === undefined ? {} : { yieldMs: pause }) } };
  };

  if (phase === "w" || phase === "j") {
    const n = (from.page ? Number(a) : 0) || 1;
    const floor = [since, isoZ(now - (phase === "w" ? RUN_DAYS : JOBS_DAYS) * DAY_MS)].sort().at(-1) ?? since;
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
    const before = list(dig(state, "runs_open")).map(str);
    const prior = phase === "w" ? before : [];
    const open = new Set<string>(prior.slice(REFRESH_RUNS));
    // Runs whose jobs this page could not read: a later pass reads them again by ID, so a run whose creation window is past
    // is not lost (the jobs phase only lists runs created inside its window).
    const unreadRuns = new Set<string>();
    // A run whose jobs could not be read. A live walk keeps it for a later pass. A history walk records the run's own time as
    // lost (the host keeps a window_expired and a source.resync_needed for it) and goes on: one run's jobs endpoint must not
    // stall the baseline forever, and a lost range never lets the walk claim `baselined`.
    const unreadJobs = (row: Row): void => {
      if (mode === "history") {
        lostJ = true;
        const at = str(row["created_at_src"]);
        if (at && !lost.some((l) => l.from === at)) lost.push({ from: at, to: isoZ(Date.parse(at) + 1000), why: `GitHub left the jobs of ${repo}'s run ${str(row["run_id"])} unread` });
        return;
      }
      unreadRuns.add(str(row["run_id"]));
    };
    if (phase === "w") {
      const oldest = isoZ(now - RUN_DAYS * DAY_MS);
      const refreshed: { id: string; row: Row | undefined }[] = [];
      for (const id of prior.slice(0, REFRESH_RUNS)) {
        open.add(id);
        const got = await gh.read(`/repos/${repo}/actions/runs/${id}`);
        if (got.status >= 300 && got.status !== 403 && got.status !== 404) throw new Error(`GitHub GET /repos/${repo}/actions/runs/${id}: ${got.status}`);
        const row = got.status >= 300 ? undefined : runRow(repo, got.body);
        if (row) items.push({ at: str(row["created_at_src"]), table: "wf_run", row });
        refreshed.push({ id, row });
      }
      // A run that finished outside the creation window is out of the jobs phase's reach: its jobs are read here.
      const finished = refreshed.flatMap((r) => (r.row && r.row["status"] === "completed" && str(r.row["created_at_src"]) >= isoZ(now - JOBS_DAYS * DAY_MS) ? [r.row] : []));
      const defaultBranch = finished.length ? str(dig((await gh.get(`/repos/${repo}`)).body, "default_branch")) : "";
      const unread = new Set<string>();
      for (const row of await unstored(jobsRead, repo, finished.filter((r) => r["head_branch"] === defaultBranch))) {
        const jobs = await runJobs(gh, repo, row);
        items.push(...jobs.items);
        if (jobs.unread) {
          unread.add(str(row["run_id"]));
          unreadJobs(row);
        }
      }
      // An unfinished run waits for its next refresh; a completed one leaves once its jobs were read (a run whose jobs
      // went unread keeps its place, so a later pass reads it again by ID).
      for (const { id, row } of refreshed) if (!row || str(row["created_at_src"]) < oldest || (row["status"] === "completed" && !unread.has(id))) open.delete(id);
    }
    const kept = () => {
      // The runs to read again: the unfinished ones, and the ones whose jobs this page could not read.
      const ids = [...new Set([...open, ...unreadRuns, ...(phase === "j" ? before : [])])];
      return (phase === "w" || phase === "j") && (ids.length || before.length) ? { set: { runs_open: ids } } : {};
    };
    let more = false;
    let listable = false;
    // The window's runs as the first page of the scan lists them: none, and the scan ends with the sequence (the jobs phase
    // lists a part of the same range).
    const first = mode === "live" && phase === "w" && from.page === "w|";
    const head = first ? await probe("w", lo) : { skip: false, tag: "" };
    if (head.skip) return out(items, cursor(undefined, top), true, { phase, hist: committed }, { ended: phase, upper, ...kept() });
    let found = 0;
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
        const mid = isoZ(Date.parse(hi) - Math.floor(span / 2000) * 1000);
        if (first) settle("w", false, "");
        return out(items, cursor(`${phase}|1|${mid}|${hi}${tail}`), false, { phase, hist: committed }, kept());
      }
      const runs = listed.status >= 300 ? [] : list(dig(listed.body, "workflow_runs"));
      found = runs.length;
      const listedRuns = runs.map((run) => runRow(repo, run));
      if (phase === "w") {
        for (const row of listedRuns) {
          items.push({ at: str(row["created_at_src"]), table: "wf_run", row });
          if (row["status"] === "completed") open.delete(str(row["run_id"]));
          else open.add(str(row["run_id"]));
        }
      } else {
        for (const row of await unstored(jobsRead, repo, listedRuns)) {
          const jobs = await runJobs(gh, repo, row);
          items.push(...jobs.items);
          if (jobs.unread) unreadJobs(row);
        }
      }
      more = runs.length === size;
    }
    const empty = first && listable && !found && !more && !(lo > floor);
    if (first) settle("w", empty, head.tag);
    if (empty) return out(items, cursor(undefined, top), true, { phase, hist: committed }, { ended: phase, upper, ...kept() });
    if (more) return out(items, cursor(`${phase}|${n + 1}|${lo}|${hi}${tail}`), false, { phase, hist: committed }, kept());
    // A range that was halved goes on with the older rest of it.
    if (lo > floor) return out(items, cursor(`${phase}|1|${floor}|${isoZ(Date.parse(lo) - 1000)}${tail}`), false, { phase, hist: committed }, kept());
    const next = PHASES[phase]?.next;
    // The runs of a repo whose Actions can't be listed are not read: its run coverage doesn't advance.
    return out(items, cursor(next ? `${next}|` : undefined, top), !next, { phase: next ?? phase, hist: committed }, { ...(phase === "w" && !listable ? {} : { ended: phase, upper }), ...kept() });
  }

  if (phase !== "p") {
    const first = tuning.page ?? PART_PAGE;
    const part = PHASES[phase]?.list;
    if (!part) throw new Error(`velocity scope: no page ${from.page ?? phase}`);
    const { doc } = part;
    const next = PHASES[phase]?.next;
    const after = from.page ? a : "";
    const opening = mode === "live" && !after;
    const lower = phase === "d" ? isoZ(Date.parse(since) - DAY_MS) : since;
    const head = opening ? await probe(phase, lower) : { skip: false, tag: "" };
    if (head.skip) return out([], cursor(`${next}|`), false, { phase: next ?? phase, hist: committed }, { ended: phase });
    const vars: Record<string, unknown> = { owner, name, first, after: after || null, ...(phase === "c" ? { since, until: windowEnd ?? null } : {}) };
    const r = await gh.graphql(doc, vars);
    const conn = part.conn(r.data);
    // A repo with no default branch (empty) has no commits.
    if (!conn && !(phase === "c" && dig(r.data, "repository") !== undefined && dig(r.data, "repository") !== null)) throw new Error(`GitHub answered no ${doc} connection for ${repo}`);
    const items: Item[] = [];
    let oldest = "";
    for (const node of list(dig(conn, "nodes"))) {
      const at = when(dig(node, part.at), isoZ(now));
      oldest = oldest && oldest < at ? oldest : at;
      // Newest-first lists run past the window's end (history): what is newer is read by the live walk.
      if (phase !== "c" && windowEnd !== undefined && at > windowEnd) continue;
      if (phase !== "c" && at < lower) continue;
      items.push({ at, table: part.table, row: part.row(repo, node) });
    }
    if (phase === "c" && items.length) rows.c = true;
    const more = dig(conn, "pageInfo", "hasNextPage") === true && (phase === "c" || oldest >= lower);
    if (opening) settle(phase, !more && !items.length, head.tag);
    if (more) return out(items, cursor(`${phase}|${str(dig(conn, "pageInfo", "endCursor"))}`), false, { phase, hist: committed });
    if (next) return out(items, cursor(`${next}|`), false, { phase: next, hist: committed }, { ended: phase });
    return out(items, cursor(undefined, top), true);
  }

  const size = tuning.page ?? PAGE;
  const chain = Math.max(1, Math.floor((tuning.window ?? WINDOW_RESULTS) / size));
  const start = (from.page ? a : "") || committed || since;
  const n = Number(b) || 1;
  const first = mode === "live" && !from.page;
  const head = first ? await probe("p", start) : { skip: false, tag: "" };
  if (head.skip) {
    top = isoZ(now);
    return out([], cursor("c|"), false, { phase: "c", hist: start }, { ended: "p" });
  }
  const q = `repo:${repo} is:pr updated:${windowEnd ? `${start}..${windowEnd}` : `>=${start}`} sort:updated-asc`;
  const ask = () => gh.graphql("pr_window", { q, first: size, after: c || null }, { partial: true });
  const look = (a: { data: unknown; errors: unknown[] }) => {
    const c = dig(a.data, "search");
    return { conn: c, unread: !c || a.errors.length > 0 || list(dig(c, "nodes")).some((x) => !isRec(x)) };
  };
  let r = await ask();
  let { conn, unread } = look(r);
  // A page GitHub left unread (a null search connection, a node it could not answer) is read again a bounded number of times,
  // with the edge backoff between: a transient error must not cost a page.
  for (let attempt = 1; unread && attempt < READ_ATTEMPTS; attempt++) {
    await edgeWait(attempt);
    r = await ask();
    ({ conn, unread } = look(r));
  }
  // A page still unread after its retries. A live walk keeps its watermark at this window, so its next read lists the window
  // again. A history walk records the window as lost -- a visible window_expired and a source.resync_needed for its exact
  // bounds, so the host reads the range again -- and goes on keeping what it could read, so one page the vendor will not
  // serve never stalls the baseline forever. The pull request phase then never claims its completion.
  if (unread && mode === "history" && !lostP) {
    lostP = true;
    lost.push({ from: start, to: windowEnd ?? through, why: `GitHub left a page of ${repo}'s pull requests unread` });
  }
  const items: Item[] = [];
  // With no page to read the rest of the window through, the rest of the window is lost with it.
  if (first) settle("p", !unread && !list(dig(conn, "nodes")).length && dig(conn, "pageInfo", "hasNextPage") !== true && !(Number(dig(conn, "issueCount")) > 0), head.tag);
  if (unread && !conn) {
    if (mode === "live") top = start;
    return out(items, cursor("c|"), false, { phase: "c", hist: start }, { ended: "p" });
  }
  let newest = start;
  for (const first of list(dig(conn, "nodes")).filter((x) => dig(x, "__typename") === "PullRequest")) {
    // The lists GitHub paged are read to their end, so the rows below are the pull request's whole state.
    const node = await completed(gh, repo, first);
    const updated = when(dig(node, "updatedAt"), isoZ(now));
    if (updated > newest) newest = updated;
    const prs = prRows(repo, node);
    if (prs.some((x) => x.table === "pr_stat")) rows.p = true;
    await previousPaths(gh, repo, Number(dig(node, "number")), prs);
    for (const x of prs) items.push({ at: updated, table: x.table, row: x.row });
    // Removed from the PR since it was last read: a file, comment or thread GitHub no longer lists, but only where that list was read whole.
    const whole = wholeLists(node);
    if (mode === "history" && !(whole.files && whole.comments)) gap = true;
    const number = Number(dig(node, "number"));
    const keys = (table: string, cols: string[]) => prs.filter((x) => x.table === table).map((x) => Object.fromEntries(cols.map((col) => [col, x.row[col] ?? null])));
    if (whole.files) items.push({ at: updated, replace: { table: "pr_file", where: { repo, pr_number: number }, keys: keys("pr_file", ["repo", "pr_number", "path"]) } });
    if (whole.comments) {
      items.push({ at: updated, replace: { table: "pr_comment", where: { repo, pr_number: number }, keys: keys("pr_comment", ["repo", "comment_id"]) } });
      items.push({ at: updated, replace: { table: "pr_thread", where: { repo, pr_number: number }, keys: keys("pr_thread", ["repo", "thread_id"]) } });
    }
  }
  const nodes = list(dig(conn, "nodes"));
  const more = dig(conn, "pageInfo", "hasNextPage") === true;
  // Search lists 1000 results at most and then says there are no more: its count tells a window that ended from one that was cut.
  const total = dig(conn, "issueCount");
  const cut = more ? n >= chain : typeof total === "number" && total > (n - 1) * size + nodes.length;
  if (more && !cut) return out(items, cursor(`p|${start}|${n + 1}|${str(dig(conn, "pageInfo", "endCursor"))}`), false, { phase: "p", hist: start });
  if (cut) {
    // The next window starts where this one ended, so what is updated meanwhile, which moves up the order, is read again. One
    // that cannot move (everything changed in one second) fails loudly, unless the page itself was unread: then its rest is lost.
    if (!(newest > start)) {
      if (unread && mode === "history") return out(items, cursor("c|"), false, { phase: "c", hist: start }, { ended: "p" });
      throw new Error(`GitHub search lists ${(n - 1) * size + nodes.length} pull requests of ${repo} all updated at ${start}: the window cannot move`);
    }
    return out(items, cursor(`p|${newest}|1|`), false, { phase: "p", hist: newest });
  }
  // The live walk's next read starts from here (two hours behind it), whether or not any pull request changed; from this
  // window's start again when a node in it went unread.
  top = unread ? start : isoZ(now);
  return out(items, cursor("c|"), false, { phase: "c", hist: start }, { ended: "p" });
}

// The runs whose latest attempt's jobs the warehouse does not hold yet (a rerun's new attempt among them): the overlap and
// a walk read again never list a stored attempt's jobs twice. Without the read (a test), every run is read.
async function unstored(jobsRead: Config["jobsRead"], repo: string, runs: Row[]): Promise<Row[]> {
  if (!jobsRead || !runs.length) return runs;
  const held = new Map((await jobsRead(repo, runs.map((r) => str(r["run_id"])))).map((x) => [x.run_id, x.jobs_attempt]));
  return runs.filter((r) => (held.get(str(r["run_id"])) ?? 0) < Number(r["run_attempt"]));
}

// The jobs of a run's latest attempt, and the bookkeeping row that says which attempt wf_job holds (the workflow_jobs view
// joins on it). A failed read leaves the run unread: the rows of its complete pages are kept but its bookkeeping row is not,
// so the view never treats partial jobs as complete. A deleted run has no jobs and is no gap.
async function runJobs(gh: Gh, repo: string, run: Row): Promise<{ items: Item[]; unread: boolean }> {
  const at = str(run["created_at_src"]);
  const attempt = Number(run["run_attempt"]);
  const id = str(run["run_id"]);
  const items: Item[] = [];
  // A run deleted since it was listed has no jobs to read.
  for (let page = 1; page <= 5; page++) {
    const got = await gh.read(`/repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=${JOB_PAGE}&page=${page}`);
    if (got.status === 404) break;
    if (got.status >= 300) return { items, unread: true };
    const jobs = list(dig(got.body, "jobs"));
    for (const job of jobs) if (dig(job, "id")) items.push({ at, table: "wf_job", row: jobRow(repo, { run_id: id, run_attempt: attempt }, job) });
    if (jobs.length < JOB_PAGE) break;
  }
  items.push({ at, table: "wf_run", row: { repo, run_id: id, jobs_attempt: attempt } });
  return { items, unread: false };
}
