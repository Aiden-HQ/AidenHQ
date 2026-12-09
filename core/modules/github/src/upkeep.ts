import { noInstanceDetails, readTool, withoutInstanceDetails, z } from "@aidenhq/core-sdk";
import { errorDetail, HttpError, parse, Refused, request, splitRepo, type GitHub } from "./client.ts";
import { publishable } from "./codehost.ts";
import { publicTerms, signedClean } from "./product.ts";
import { publicText } from "./scrub.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// A PR's upkeep writes, made by a module's own code (Ship) as well as by agents. The destructive ones are gated
// (`tools.gated`): each is bound to the head it was decided at and checked again right before sending, so a module that lists
// it under its own `calls` makes it with no agent and no review. The note and the assignment are reversible.

const SHA = /^[0-9a-f]{40}$/;
const repoArg = z.string().min(3).max(201).describe("owner/repo");
const number = z.number().int().min(1).max(9_999_999_999);
const head = z.string().regex(SHA).describe("The head commit it is for (40 hex): nothing is sent once the PR has moved past it");
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// A note's marker: one hidden first line, so code review never reads the note as an answer and a check can find it.
const MARKER = /^aidenhq-[a-z][a-z0-9-]{0,60}$/;

const NoteRow = z.looseObject({ id: z.number(), body: z.string().nullish(), issue_url: z.string().optional(), user: z.looseObject({ login: z.string() }).nullish(), performed_via_github_app: z.looseObject({ id: z.number() }).nullish() });
const NOTE_PAGES = 10;
/**
 * The comment to rewrite for a note: `hint` when it is still on this PR and this connection's, else the newest comment of this
 * connection's that opens with the marker (written as the App when the read went as it, else as its sign-in); none: post.
 */
async function ownNote(gh: GitHub, { owner, name, n, marker, hint, starts }: { owner: string; name: string; n: number; marker: string; hint?: number | undefined; starts?: string | undefined }): Promise<number | undefined> {
  // Only a comment the edit's own identity wrote: a read that went as the App means the write goes as it too (the same route).
  let me: string | undefined;
  const mine = async (c: z.infer<typeof NoteRow>, app: string | undefined) => {
    if (app !== undefined) return String(c.performed_via_github_app?.id ?? "") === app;
    me ??= z.looseObject({ login: z.string() }).parse(await gh.get("/user")).login.toLowerCase();
    return !c.performed_via_github_app && c.user?.login.toLowerCase() === me;
  };
  if (hint) {
    const got = await gh.raw(`/repos/${owner}/${name}/issues/comments/${hint}`);
    const c = got.status < 300 ? NoteRow.safeParse(parse(got.body)) : undefined;
    // Only a note: one already carrying the marker, or one opening as the caller says its earlier notes did (`starts`).
    const body = c?.success ? (c.data.body ?? "") : "";
    const note = body.startsWith(`<!-- ${marker} -->`) || (!!starts && body.startsWith(starts));
    if (c?.success && note && c.data.issue_url?.endsWith(`/issues/${n}`) && (await mine(c.data, got.app))) return c.data.id;
  }
  const mark = `<!-- ${marker} -->`;
  let found: number | undefined;
  for (let page = 1; page <= NOTE_PAGES; page++) {
    const path = `/repos/${owner}/${name}/issues/${n}/comments`;
    const got = await gh.raw(path, { per_page: 100, page });
    if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET ${path}: ${errorDetail(parse(got.body))}`);
    const rows = z.array(NoteRow).parse(parse(got.body));
    for (const c of rows) if ((c.body ?? "").startsWith(mark) && (await mine(c, got.app))) found = c.id;
    if (rows.length < 100) break;
  }
  return found;
}

const Pull = z.looseObject({
  state: z.string(),
  user: z.looseObject({ login: z.string() }).nullish(),
  maintainer_can_modify: z.boolean().optional(),
  head: z.looseObject({ sha: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
});
/** The PR, open and still at `at`: else refused, so a write decided on one head never lands on another. */
async function openAt(gh: GitHub, owner: string, name: string, n: number, at: string): Promise<z.infer<typeof Pull>> {
  const pr = Pull.parse(await gh.get(`/repos/${owner}/${name}/pulls/${n}`));
  if (pr.state !== "open") throw new Refused(`${owner}/${name}#${n} is ${pr.state}: nothing was sent`);
  if (pr.head.sha !== at) throw new Refused(`${owner}/${name}#${n} moved to \`${pr.head.sha.slice(0, 12)}\` since \`${at.slice(0, 12)}\`: nothing was sent`);
  return pr;
}

const Run = z.looseObject({
  id: z.number(),
  workflow_id: z.number(),
  event: z.string().default(""),
  status: z.string(),
  conclusion: z.string().nullish(),
  created_at: z.string(),
  head_sha: z.string(),
  run_attempt: z.number().default(1),
  path: z.string().optional(),
  pull_requests: z.array(z.looseObject({ number: z.number() })).default([]),
});
// A run that ended red, including one whose jobs never started (startup_failure); a cancelled run is superseded, not red.
const RED = new Set(["failure", "timed_out", "startup_failure"]);
/** Every run at the head of any workflow and trigger, among which the PR's own are told by `prRun`. */
async function runsAt(gh: GitHub, owner: string, name: string, at: string): Promise<z.infer<typeof Run>[]> {
  const path = `/repos/${owner}/${name}/actions/runs`;
  const got = await gh.raw(path, { head_sha: at, per_page: 100 });
  const body = parse(got.body);
  // As the App where its installation claims the permission but the token lacks it: the identity that must be granted it is named.
  if (got.status === 403 && /Resource not accessible by integration/.test(got.body)) throw new Refused(`GitHub refused ${owner}/${name}'s Actions runs as the ${got.app ? "install's App" : "GitHub sign-in"} (403: that token lacks the Actions permission): ${got.app ? "grant the App's installation the Actions permission in GitHub" : "reconnect GitHub with the workflow scope"}; nothing was re-run`);
  if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET ${path}: ${errorDetail(body)}`);
  return z.object({ workflow_runs: z.array(Run) }).parse(body).workflow_runs.filter((r) => r.head_sha === at);
}
/** Whether GitHub ties a run to this PR: it names the PR, or it is a pull_request run naming none (a fork's). */
const prRun = (r: z.infer<typeof Run>, n: number) => r.pull_requests.some((p) => p.number === n) || (r.event.startsWith("pull_request") && r.pull_requests.length === 0);
/** The PR's red runs at the head: the newest run of each workflow and trigger that ended red, among the runs GitHub ties to
 *  the PR (runs GitHub names it in, or a fork's pull_request run, which names none); another PR's or branch's run is not its. */
function redRuns(all: z.infer<typeof Run>[], n: number): number[] {
  const latest = new Map<string, z.infer<typeof Run>>();
  for (const r of all) {
    if (!prRun(r, n)) continue;
    // Keyed by trigger too: a newer green push run of the same workflow never hides the PR run that is red.
    const key = `${r.workflow_id}:${r.event}`;
    if ((latest.get(key)?.created_at ?? "") < r.created_at) latest.set(key, r);
  }
  return [...latest.values()].filter((r) => r.status === "completed" && RED.has(r.conclusion ?? "")).map((r) => r.id).sort((a, b) => a - b);
}

const WORKFLOW = /^[\w.-]{1,100}\.ya?ml$/;
export const upkeepReads: Record<string, Read> = {
  // The module's tick reads the run `pr_rerun` cancelled before re-running it (a read as the module's own identity, since a
  // subscriber carries no credential of its own).
  github_rerun_state: read(
    "One Actions run by id: its head, status, conclusion and attempt.",
    z.object({ repo: repoArg, run: z.number().int().positive() }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const run = Run.parse(await gh.get(`/repos/${owner}/${name}/actions/runs/${a.run}`));
      return { head: run.head_sha, status: run.status, conclusion: run.conclusion ?? null, attempt: run.run_attempt };
    },
  ),
  workflow_run: read(
    "The newest run at a commit of one workflow (its file name in .github/workflows): its status and conclusion, or `run: null` when it has none yet.",
    z.object({ repo: repoArg, head, workflow: z.string().regex(WORKFLOW) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const all = z.object({ workflow_runs: z.array(Run) }).parse(await gh.get(`/repos/${owner}/${name}/actions/workflows/${a.workflow}/runs`, { head_sha: a.head, per_page: 100 })).workflow_runs;
      const mine = all.filter((r) => r.head_sha === a.head).sort((x, y) => (x.created_at < y.created_at ? 1 : -1))[0];
      return { run: mine ? { id: mine.id, status: mine.status, conclusion: mine.conclusion ?? null, created_at: mine.created_at } : null };
    },
  ),
};

const CheckRun = z.looseObject({ id: z.number(), status: z.string(), details_url: z.string().nullish() });
const Job = z.looseObject({ id: z.number(), status: z.string(), head_sha: z.string(), created_at: z.string().nullish(), completed_at: z.string().nullish(), check_run_url: z.string().nullish() });
/** A job is wedged once it finished this long ago while its check run still says it is going. */
const WEDGED_MS = 3 * 60_000;
/** A queued job's own timeout never applies: with a runner pickup this slow already filtered, past this long it is stuck. */
const STALLED_MS = 5 * 60_000;
const PROBES = 10;
/** The Actions jobs at the head whose check run still reads as going though the job itself finished: re-run each. */
async function wedgedJobs(gh: GitHub, owner: string, name: string, at: string): Promise<number[]> {
  const runs = z.object({ check_runs: z.array(CheckRun) }).parse(await gh.get(`/repos/${owner}/${name}/commits/${at}/check-runs`, { filter: "latest", per_page: 100 })).check_runs;
  const out: number[] = [];
  for (const c of runs.filter((r) => r.status !== "completed").slice(0, PROBES)) {
    const job = /\/job\/(\d+)(?:[?#].*)?$/.exec(c.details_url ?? "")?.[1];
    if (!job) continue;
    const j = Job.parse(await gh.get(`/repos/${owner}/${name}/actions/jobs/${job}`));
    // Only this check run's own job, on this head, finished long enough ago that its check run should have caught up.
    if (j.head_sha === at && j.status === "completed" && (j.check_run_url ?? "").endsWith(`/check-runs/${c.id}`) && Date.now() - Date.parse(j.completed_at ?? "") >= WEDGED_MS) out.push(j.id);
  }
  return out.sort((a, b) => a - b);
}
/** The PR's runs at the head whose job has sat queued past `STALLED_MS`: each is cancelled, and the module's tick re-runs it
 *  once GitHub finished cancelling it (a rerun before that is refused as already running); a job `waiting` on an environment
 *  approval is a person's decision, not a runner queue, and is left alone. */
async function stalledRuns(gh: GitHub, owner: string, name: string, n: number, all: z.infer<typeof Run>[]): Promise<number[]> {
  const out: number[] = [];
  // Only the pull request's own runs: a push run at the same head is another trigger's, and cancelling it would not clear this
  // PR's check. A run held by its concurrency group (`pending`) or an environment's approval (`waiting`) is the config's or a
  // person's decision, not a runner queue; a job `waiting` on that approval is left alone too.
  for (const r of all.filter((x) => x.event.startsWith("pull_request") && prRun(x, n) && x.status !== "completed" && x.status !== "pending" && x.status !== "waiting").slice(0, PROBES)) {
    const jobs = z.object({ jobs: z.array(Job) }).parse(await gh.get(`/repos/${owner}/${name}/actions/runs/${r.id}/jobs`, { per_page: 100 })).jobs;
    // A job's own `created_at` is its attempt's: a job queued by an earlier attempt never makes a fresh attempt look stuck.
    if (jobs.some((j) => j.status === "queued" && Date.now() - Date.parse(j.created_at ?? "") >= STALLED_MS)) out.push(r.id);
  }
  // At most five a call: each is two requests, and a plan may hold fifty-one.
  return out.sort((a, b) => a - b).slice(0, 5);
}
const same = (a: number[] | undefined, b: number[]) => (a ?? []).length === b.length && b.every((x, i) => x === a?.[i]);

const deny = (why: string): never => {
  throw new Refused(why);
};

export const upkeepWrites: Record<string, Write> = {
  pr_update_branch: write(
    "Bring a pull request's base branch into it (GitHub's update branch: a merge commit, never a rebase), only while it is still open at the head you name.",
    z.object({ repo: repoArg, number, head }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/update-branch`, { expected_head_sha: a.head })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      // The install's publish scope, as for every write that changes a branch.
      await publishable(ctx, `${owner}/${name}`);
      const pr = await openAt(gh, owner, name, a.number, a.head);
      // A fork's branch is its author's: updated only where they let maintainers push, and GitHub writes the merge commit
      // there, so that repository must be in the install's publish scope as well.
      const headRepo = pr.head.repo?.full_name;
      if ((headRepo ?? "").toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
        if (!headRepo || pr.maintainer_can_modify !== true) throw new Refused(`${owner}/${name}#${a.number} is from a fork whose author doesn't let maintainers push: nothing was sent`);
        await publishable(ctx, headRepo);
      }
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  pr_rerun: write(
    "Re-run a pull request's CI at the head you name: the failed jobs of its red GitHub Actions runs (the newest run of each workflow; a run whose jobs never started too), and any job that finished while its check still reads as running. A run whose job stayed queued past five minutes is cancelled here, and the module's next tick re-runs it at the same head once GitHub finished cancelling it. Only while the PR is still at that head and those runs and jobs are still the same.",
    z.object({
      repo: repoArg,
      number,
      head,
      runs: z.array(z.number().int().positive()).max(20).optional().describe("Set by the code host"),
      jobs: z.array(z.number().int().positive()).max(20).optional().describe("Set by the code host"),
      cancel: z.array(z.number().int().positive()).max(5).describe("Set by the code host: queued runs to cancel; the tick re-runs each").optional(),
    }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.runs?.length && !a.jobs?.length && !a.cancel?.length) throw new Refused("the re-run was not checked: ask for it again");
      return {
        requests: [
          ...(a.cancel ?? []).map((id) => request("POST", `/repos/${owner}/${name}/actions/runs/${id}/cancel`)),
          ...(a.runs ?? []).map((id) => request("POST", `/repos/${owner}/${name}/actions/runs/${id}/rerun-failed-jobs`)),
          ...(a.jobs ?? []).map((id) => request("POST", `/repos/${owner}/${name}/actions/jobs/${id}/rerun`)),
        ],
      };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      await openAt(gh, owner, name, a.number, a.head);
      const all = await runsAt(gh, owner, name, a.head);
      const red = redRuns(all, a.number);
      const wedged = await wedgedJobs(gh, owner, name, a.head);
      const stalled = await stalledRuns(gh, owner, name, a.number, all);
      // Right before sending, exactly the runs and jobs decided on must still be the ones to re-run: one GitHub re-ran since is not re-run twice.
      if (recheck && !(same(a.runs, red) && same(a.jobs, wedged) && same(a.cancel, stalled))) throw new Refused(`${owner}/${name}#${a.number}'s red runs, wedged jobs or queued runs changed since the re-run was decided: nothing was sent`);
      if (!red.length && !wedged.length && !stalled.length) throw new Refused(`${owner}/${name}#${a.number} has no red Actions run, wedged job or queued job at \`${a.head.slice(0, 12)}\` to re-run`);
      // Queued in this same step: a cancel that lands while a later request fails still gets its re-run from the tick.
      for (const id of stalled) await ctx.db.query("insert into rerun_queue (repo, number, head, run) values ($1, $2, $3, $4) on conflict (repo, run) do nothing", [`${owner}/${name}`.toLowerCase(), a.number, a.head, id]);
      return { ...a, repo: `${owner}/${name}`, runs: red, jobs: wedged, cancel: stalled };
    },
  ),
  github_rerun_run: write(
    "Re-run one run of a pull request at its head, once GitHub finished cancelling it. The module's own tick calls it after `pr_rerun` cancelled a run whose job stayed queued; a run that is not completed and cancelled at that head is refused.",
    z.object({ repo: repoArg, number, head, run: z.number().int().positive() }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("POST", `/repos/${owner}/${name}/actions/runs/${a.run}/rerun`)] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      await openAt(gh, owner, name, a.number, a.head);
      const run = Run.parse(await gh.get(`/repos/${owner}/${name}/actions/runs/${a.run}`));
      if (run.head_sha !== a.head) throw new Refused(`run ${a.run} is not at \`${a.head.slice(0, 12)}\`: nothing was sent`);
      if (run.status !== "completed" || run.conclusion !== "cancelled") throw new Refused(`run ${a.run} is ${run.status}/${run.conclusion ?? "none"}: only a cancelled run at the head is re-run`);
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  pr_note: write(
    "Post a note of yours on a pull request, signed by you: a new comment every time, never an edit. It opens with `<!-- marker -->`, so code review never reads it as an answer and a later check can find it.",
    z.object({ repo: repoArg, number, marker: z.string().regex(MARKER), body: z.string().min(1).max(20_000) }),
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      // The signed text as it will be sent: the product repo's public text holds no owner data, and no thread gets the instance's.
      const p = await publicTerms(ctx);
      if (p.repo === `${owner}/${name}`.toLowerCase()) signedClean(a.body, p.terms, "note");
      noInstanceDetails(a.body, "note", deny);
      return { requests: [request("POST", `/repos/${owner}/${name}/issues/${a.number}/comments`, { body: a.body })] };
    },
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const mark = `<!-- ${a.marker} -->`;
      const text = withoutInstanceDetails(a.body.startsWith(mark) ? a.body.slice(mark.length).trimStart() : a.body);
      const p = await publicTerms(ctx);
      const clean = p.repo === repo.toLowerCase() ? publicText(text, p.terms, "note") : text;
      return { repo, number: a.number, marker: a.marker, body: `${mark}\n${clean}` };
    },
  ),
  pr_note_put: write(
    "Post your one note on a pull request, or edit it in place: the newest comment of yours on the PR that opens with `<!-- marker -->` (or `comment`, an earlier note of yours on this PR that opens as `starts` says) is rewritten; with none, a new one is posted. Signed by you.",
    z.object({ repo: repoArg, number, marker: z.string().regex(MARKER), body: z.string().min(1).max(20_000), comment: z.number().int().positive().optional().describe("An earlier note of yours on this PR to rewrite, when it may not carry the marker yet"), starts: z.string().min(8).max(100).optional().describe("How that earlier note opens: `comment` is rewritten only when it carries the marker or opens with this") }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const p = await publicTerms(ctx);
      if (p.repo === `${owner}/${name}`.toLowerCase()) signedClean(a.body, p.terms, "note");
      noInstanceDetails(a.body, "note", deny);
      const id = await ownNote(gh, { owner, name, n: a.number, marker: a.marker, hint: a.comment, starts: a.starts });
      return { requests: [id ? request("PATCH", `/repos/${owner}/${name}/issues/comments/${id}`, { body: a.body }) : request("POST", `/repos/${owner}/${name}/issues/${a.number}/comments`, { body: a.body })] };
    },
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const mark = `<!-- ${a.marker} -->`;
      const text = withoutInstanceDetails(a.body.startsWith(mark) ? a.body.slice(mark.length).trimStart() : a.body);
      const p = await publicTerms(ctx);
      const clean = p.repo === repo.toLowerCase() ? publicText(text, p.terms, "note") : text;
      return { repo, number: a.number, marker: a.marker, body: `${mark}\n${clean}`, ...(a.comment ? { comment: a.comment } : {}), ...(a.starts ? { starts: a.starts } : {}) };
    },
  ),
  pr_assign: write(
    "Assign a person to a pull request (GitHub login), so it shows in their own list.",
    z.object({ repo: repoArg, number, login: z.string().regex(LOGIN) }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("POST", `/repos/${owner}/${name}/issues/${a.number}/assignees`, { assignees: [a.login] })] };
    },
  ),
};

/** A tick's call to the module's own `github_rerun_run`, executed as the module's `calls.as` agent. */
type RerunEffect = { position: string; kind: "call"; connection: "github"; tool: "github_rerun_run"; args: Record<string, unknown> };
const RERUN_MAX = 5;
/** The tick side: a run `pr_rerun` cancelled to clear a stuck queued job is re-run here once GitHub finished cancelling it. A
 *  re-run keeps the run id and adds an attempt, so a later attempt (or a run that ended any other way) drops the row; a cancel
 *  GitHub still holds is looked at again next tick, and a call that did not land is tried again in ten minutes. */
export async function rerunTick({ ctx }: Ctx, position: string): Promise<RerunEffect[]> {
  await ctx.db.query("delete from rerun_queue where queued_at < now() - interval '1 hour'");
  const { rows } = await ctx.db.query("select repo, number, head, run from rerun_queue where retry_at <= now() order by queued_at limit $1", [RERUN_MAX]);
  const out: RerunEffect[] = [];
  for (const r of rows) {
    const repo = String(r.repo);
    const number = Number(r.number);
    const head = String(r.head);
    const run = Number(r.run);
    const later = () => ctx.db.query("update rerun_queue set tries = tries + 1, retry_at = now() + interval '10 minutes' where repo = $1 and run = $2", [repo, run]);
    const afterCancel = () => ctx.db.query("update rerun_queue set tries = tries + 1, retry_at = now() + interval '1 minute' where repo = $1 and run = $2", [repo, run]);
    const drop = () => ctx.db.query("delete from rerun_queue where repo = $1 and run = $2", [repo, run]);
    let at: { head: string; status: string; conclusion?: string | null | undefined; attempt: number };
    try {
      at = z.object({ head: z.string(), status: z.string(), conclusion: z.string().nullish(), attempt: z.number() }).parse(await readTool(ctx, "github", "github_rerun_state", { repo, run }));
    } catch (err) {
      // An unread run waits for the next try; one that is gone is dropped by the hour-old cleanup.
      console.error(`github: run ${repo}#${number}@${head} was not read before its re-run: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      await later();
      continue;
    }
    if (at.head !== head || at.attempt > 1) {
      await drop();
      continue;
    }
    // A cancel is accepted at once but GitHub takes a moment to finish it: a run still going is never re-run (403 "already running").
    if (at.status !== "completed") {
      await afterCancel();
      continue;
    }
    // It finished some other way (the cancel lost its race): a red run is the red-run path's, never a re-run here.
    if (at.conclusion !== "cancelled") {
      await drop();
      continue;
    }
    await later();
    out.push({ position, kind: "call", connection: "github", tool: "github_rerun_run", args: { repo, number, head, run } });
  }
  return out;
}
