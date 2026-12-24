import { isPassCut, PASS_RESERVE_MS, passRead, passRoom, readTool, RepoInput, z, type HostApi } from "@aidenhq/core-sdk";
import { noInstanceDetails, withoutInstanceDetails } from "@aidenhq/core-sdk/official";
import { errorDetail, HttpError, Refused, request, SHA, splitRepo, writtenBy, type GitHub } from "./client.ts";
import { parse } from "./json.ts";
import { publishable } from "./codehost.ts";
import { publicTerms, signedClean } from "./product.ts";
import { publicText } from "./scrub.ts";
import { passTx, stashEffects } from "./pass.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// A PR's upkeep writes, made by a module's own code (Ship) as well as by agents. The destructive ones are gated
// (`tools.gated`): each is bound to the head it was decided at and checked again right before sending, so a module that lists
// it under its own `calls` makes it with no agent and no review. The note and the assignment are reversible.

const repoArg = RepoInput.describe("owner/repo, or the repository's GitHub address");
const number = z.number().int().min(1).max(9_999_999_999);
const head = z.string().regex(SHA).describe("The head commit it is for (40 hex): nothing is sent once the PR has moved past it");
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// A note's marker: one hidden first line, so code review never reads the note as an answer and a check can find it.
const MARKER = /^aidenhq-[a-z][a-z0-9-]{0,60}$/;

const NoteRow = z.looseObject({ id: z.number(), body: z.string().nullish(), issue_url: z.string().optional(), user: z.looseObject({ login: z.string() }).nullish(), performed_via_github_app: z.looseObject({ id: z.number() }).nullish() });
const NOTE_PAGES = 10;
/**
 * The comment to rewrite for a note: `hint` when it is still on this PR and this connection's, else the newest comment of this
 * connection's that opens with the marker (written by its App or by its sign-in, whichever identity the read went as); none: post.
 */
async function ownNote(gh: GitHub, { owner, name, n, marker, hint, starts }: { owner: string; name: string; n: number; marker: string; hint?: number | undefined; starts?: string | undefined }): Promise<number | undefined> {
  // Only a comment this connection wrote: its App's bot or its sign-in, whichever identity this read went as (an App read
  // GitHub refuses on a PR is retried as the sign-in and names no App).
  const cache: { login?: string } = {};
  if (hint) {
    const got = await gh.raw(`/repos/${owner}/${name}/issues/comments/${hint}`);
    const c = got.status < 300 ? NoteRow.safeParse(parse(got.body)) : undefined;
    // Only a note: one already carrying the marker, or one opening as the caller says its earlier notes did (`starts`).
    const body = c?.success ? (c.data.body ?? "") : "";
    const note = body.startsWith(`<!-- ${marker} -->`) || (!!starts && body.startsWith(starts));
    if (c?.success && note && c.data.issue_url?.endsWith(`/issues/${n}`) && (await writtenBy(gh, c.data, cache))) return c.data.id;
  }
  const mark = `<!-- ${marker} -->`;
  let found: number | undefined;
  for (let page = 1; page <= NOTE_PAGES; page++) {
    const path = `/repos/${owner}/${name}/issues/${n}/comments`;
    const got = await gh.raw(path, { per_page: 100, page });
    if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET ${path}: ${errorDetail(parse(got.body))}`, got.app !== undefined);
    const rows = z.array(NoteRow).parse(parse(got.body));
    for (const c of rows) if ((c.body ?? "").startsWith(mark) && (await writtenBy(gh, c, cache))) found = c.id;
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
// A run that ended red with jobs to re-run. A cancelled run is superseded, not red; a run whose jobs never started
// (startup_failure) has none, and GitHub answers its re-run with 403 "This workflow run cannot be retried", which failed the whole call.
const RED = new Set(["failure", "timed_out"]);
/** Every run at the head of any workflow and trigger, among which the PR's own are told by `prRun`; a head with more than a page is read on. */
async function runsAt(gh: GitHub, owner: string, name: string, at: string): Promise<z.infer<typeof Run>[]> {
  const path = `/repos/${owner}/${name}/actions/runs`;
  const out: z.infer<typeof Run>[] = [];
  for (let page = 1; page <= RUN_PAGES; page++) {
    const got = await gh.raw(path, { head_sha: at, per_page: 100, page });
    const body = parse(got.body);
    // As the App where its installation claims the permission but the token lacks it: the identity that must be granted it is named.
    if (got.status === 403 && /Resource not accessible by integration/.test(got.body)) throw new Refused(`GitHub refused ${owner}/${name}'s Actions runs as the ${got.app ? "install's App" : "GitHub sign-in"} (403: that token lacks the Actions permission): ${got.app ? "grant the App's installation the Actions permission in GitHub" : "reconnect GitHub with the workflow scope"}; nothing was re-run`);
    if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET ${path}${got.status === 404 ? " (not found, or the account has no access)" : ""}: ${errorDetail(body)}`, got.app !== undefined);
    const rows = z.object({ workflow_runs: z.array(Run) }).parse(body).workflow_runs;
    out.push(...rows.filter((r) => r.head_sha === at));
    if (rows.length < 100) return out;
    // A full last page means runs past it: a silently cut list could hide the PR's own stuck run.
    if (page === RUN_PAGES) throw new Refused(`${owner}/${name} has more than ${RUN_PAGES * 100} Actions runs at \`${at.slice(0, 12)}\`: the runs cannot all be read, so nothing was re-run`);
  }
  return out;
}
/** Whether GitHub ties a run to this PR: it names the PR, or it is a pull_request run naming none (a fork's). */
const prRun = (r: z.infer<typeof Run>, n: number) => r.pull_requests.some((p) => p.number === n) || (r.event.startsWith("pull_request") && r.pull_requests.length === 0);
/** Whether GitHub names this PR in the run: a whole-run cancel is never sent for an ambiguous fork run that names none. */
const namedBy = (r: z.infer<typeof Run>, n: number) => r.pull_requests.some((p) => p.number === n);
/** The PR's red runs: the newest red run of each workflow and trigger at the head that GitHub ties to the PR, never another PR's. */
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
  // The module's work pass reads the cancelled run before re-running it, as the module's own identity (a subscriber carries no credential).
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
const RUN_PAGES = 5;
const JOB_PAGES = 10;
const MAX_CANCELS = 1;
const MAX_ATTEMPT = 3;
/** Every job of a run (up to a cap), or undefined when GitHub holds more, so a whole-run cancel never risks a job it could not see. */
async function runJobs(gh: GitHub, owner: string, name: string, id: number): Promise<z.infer<typeof Job>[] | undefined> {
  const out: z.infer<typeof Job>[] = [];
  for (let page = 1; page <= JOB_PAGES; page++) {
    const got = z.object({ jobs: z.array(Job) }).parse(await gh.get(`/repos/${owner}/${name}/actions/runs/${id}/jobs`, { per_page: 100, page })).jobs;
    out.push(...got);
    if (got.length < 100) return out;
  }
  return undefined;
}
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
/** A PR run of #`n` still going (not completed, nor held pending or waiting). */
const activePrRun = (x: z.infer<typeof Run>, n: number) => x.event.startsWith("pull_request") && namedBy(x, n) && x.status !== "completed" && x.status !== "pending" && x.status !== "waiting";
/** A run idle-stuck: no job running or held for an approval (a whole-run cancel would destroy that work), and one queued past `STALLED_MS` (a job's own `created_at` is its attempt's, so a job queued by an earlier attempt never makes a fresh attempt look stuck). */
const idleStuck = (jobs: z.infer<typeof Job>[]) => !jobs.some((j) => j.status === "in_progress" || j.status === "waiting") && jobs.some((j) => j.status === "queued" && Date.now() - Date.parse(j.created_at ?? "") >= STALLED_MS);
/** The PR's runs at the head whose job has sat queued past `STALLED_MS`: each is cancelled and the work pass re-runs it once GitHub finished cancelling it; a run with a job `waiting` for approval or `in_progress` is left alone, its work not destroyed. */
async function stalledRuns(ctx: HostApi, gh: GitHub, owner: string, name: string, n: number, at: string, all: z.infer<typeof Run>[]): Promise<{ cancel: { run: number; attempt: number }[]; more: boolean; failure?: unknown; capped?: number[] }> {
  const active = all.filter((x) => activePrRun(x, n)).sort((a, b) => a.id - b.id);
  if (!active.length) return { cancel: [], more: false };
  // The window rotates on every intent, so a head with more active runs than `PROBES` still reaches the rest on a later call.
  const { rows } = await ctx.db.query("insert into rerun_probe (repo, head, next) values ($1, $2, 1) on conflict (repo, head) do update set next = rerun_probe.next + 1, updated_at = now() returning next", [`${owner}/${name}`.toLowerCase(), at]);
  const skip = (Number(rows[0]?.next ?? 1) - 1) % active.length;
  const out: { run: number; attempt: number }[] = [];
  const capped: number[] = [];
  let failure: unknown;
  for (const r of [...active.slice(skip), ...active.slice(0, skip)].slice(0, PROBES)) {
    let jobs: z.infer<typeof Job>[] | undefined;
    // One run's jobs read failing (deleted between the listing and the read, a rate limit) never hides the red runs of another.
    try {
      jobs = await runJobs(gh, owner, name, r.id);
    } catch (err) {
      failure ??= err;
      continue;
    }
    if (!jobs || !idleStuck(jobs)) continue;
    // After two re-runs (attempt 3), a job still never picked up is the repository's runner problem, not this tick's to keep cycling.
    if (r.run_attempt >= MAX_ATTEMPT) capped.push(r.id);
    else out.push({ run: r.id, attempt: r.run_attempt });
  }
  // One cancel a plan: a cancel is the plan's last request and can only end delivered or unknown, never behind another cancel that landed.
  return { cancel: out.sort((a, b) => a.run - b.run).slice(0, MAX_CANCELS), more: active.length > PROBES || out.length > MAX_CANCELS || failure !== undefined, ...(failure === undefined ? {} : { failure }), ...(capped.length ? { capped } : {}) };
}
/** Whether each run `pr_rerun` decided to cancel is still a PR run at the head with a job queued past `STALLED_MS`, at the attempt it named. */
async function stillStalled(gh: GitHub, owner: string, name: string, n: number, all: z.infer<typeof Run>[], cancel: { run: number; attempt: number }[]): Promise<boolean> {
  for (const c of cancel) {
    const r = all.find((x) => x.id === c.run);
    if (!r || r.run_attempt !== c.attempt || !activePrRun(r, n)) return false;
    const jobs = await runJobs(gh, owner, name, r.id);
    if (!jobs || !idleStuck(jobs)) return false;
  }
  return true;
}
const same = (a: number[] | undefined, b: number[]) => (a ?? []).length === b.length && b.every((x, i) => x === a?.[i]);

const deny = (why: string): never => {
  throw new Refused(why);
};

/** A note's arguments as they will be sent: the marker opens it, and the product repo's public text holds no owner data. */
async function noteArgs(a: { repo: string; number: number; marker: string; body: string }, ctx: HostApi) {
  const { owner, name } = splitRepo(a.repo);
  const repo = `${owner}/${name}`;
  const mark = `<!-- ${a.marker} -->`;
  const text = withoutInstanceDetails(a.body.startsWith(mark) ? a.body.slice(mark.length).trimStart() : a.body);
  const p = await publicTerms(ctx);
  const clean = p.repo === repo.toLowerCase() ? publicText(text, p.terms, "note") : text;
  return { repo, number: a.number, marker: a.marker, body: `${mark}\n${clean}` };
}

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
    "Re-run a pull request's CI at the head you name: the failed jobs of its red GitHub Actions runs (the newest run of each workflow; a run whose jobs never started has none to re-run), and any job that finished while its check still reads as running. A run whose job stayed queued past five minutes is cancelled here, and the module's next work pass re-runs it at the same head once GitHub finished cancelling it. Only while the PR is still at that head and those runs and jobs are still the same.",
    z.object({
      repo: repoArg,
      number,
      head,
      runs: z.array(z.number().int().positive()).max(20).optional().describe("Set by the code host"),
      jobs: z.array(z.number().int().positive()).max(20).optional().describe("Set by the code host"),
      cancel: z.array(z.object({ run: z.number().int().positive(), attempt: z.number().int().positive() })).max(MAX_CANCELS).describe("Set by the code host: queued runs to cancel, with their attempt; the work pass re-runs each").optional(),
      more: z.boolean().optional().describe("Set by the code host: whether the probe left runs unexamined or cancellations beyond this batch"),
    }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.runs?.length && !a.jobs?.length && !a.cancel?.length) throw new Refused("the re-run was not checked: ask for it again");
      return {
        requests: [
          ...(a.runs ?? []).map((id) => request("POST", `/repos/${owner}/${name}/actions/runs/${id}/rerun-failed-jobs`)),
          ...(a.jobs ?? []).map((id) => request("POST", `/repos/${owner}/${name}/actions/jobs/${id}/rerun`)),
          // Cancels last: a refusal from any earlier request stops the plan before a cancel that would need a queue row.
          ...(a.cancel ?? []).map((c) => request("POST", `/repos/${owner}/${name}/actions/runs/${c.run}/cancel`)),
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
      // Right before sending, exactly the runs and jobs decided on must still be the ones to re-run, and each cancellation still a stuck run: one GitHub re-ran since is not re-run twice.
      if (recheck && !(same(a.runs, red) && same(a.jobs, wedged) && (await stillStalled(gh, owner, name, a.number, all, a.cancel ?? [])))) throw new Refused(`${owner}/${name}#${a.number}'s red runs, wedged jobs or queued runs changed since the re-run was decided: nothing was sent`);
      const stalled = recheck ? undefined : await stalledRuns(ctx, gh, owner, name, a.number, a.head, all);
      const cancel = stalled?.cancel ?? a.cancel ?? [];
      const more = stalled?.more ?? a.more ?? false;
      if (!red.length && !wedged.length && !cancel.length) {
        // Nothing else is re-runnable, so a probe that could not be read, or a run already re-run twice, is the answer.
        if (stalled?.failure) throw stalled.failure;
        if (stalled?.capped?.length) throw new Refused(`${owner}/${name}#${a.number}'s run ${stalled.capped.join(", ")} has been re-run twice at \`${a.head.slice(0, 12)}\` already: not cancelled and re-run again`);
        throw new Refused(`${owner}/${name}#${a.number} has no red Actions run, wedged job or queued job at \`${a.head.slice(0, 12)}\` to re-run`);
      }
      // The queued runs are recorded only once GitHub confirms the cancel (`recordRerunQueued`), never before it is sent.
      return { ...a, repo: `${owner}/${name}`, runs: red, jobs: wedged, cancel, more };
    },
  ),
  github_rerun_run: write(
    "Re-run one run of a pull request at its head, once GitHub finished cancelling it. The module's own work pass calls it after `pr_rerun` cancelled a run whose job stayed queued; a run that is not this PR's own, or is not the cancelled attempt at that head, is refused.",
    z.object({ repo: repoArg, number, head, run: z.number().int().positive(), attempt: z.number().int().positive() }),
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
      if (!run.event.startsWith("pull_request") || !namedBy(run, a.number)) throw new Refused(`run ${a.run} is not this pull request's own run: nothing was sent`);
      if (run.run_attempt !== a.attempt) throw new Refused(`run ${a.run} is attempt ${run.run_attempt}, not the cancelled attempt ${a.attempt}: nothing was sent`);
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
    async (a, { ctx }) => noteArgs(a, ctx),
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
    async (a, { ctx }) => ({ ...(await noteArgs(a, ctx)), ...(a.comment ? { comment: a.comment } : {}), ...(a.starts ? { starts: a.starts } : {}) }),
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

const QueuedCancels = z.object({ repo: z.string(), number: z.number().int(), head: z.string(), cancel: z.array(z.object({ run: z.number().int().positive(), attempt: z.number().int().positive() })).default([]), more: z.boolean().default(false) });
/** One cancellation queued for the work pass to re-run once GitHub finished it. */
async function queueRerun(ctx: HostApi, repo: string, number: number, head: string, run: number, attempt: number, more: boolean): Promise<void> {
  await ctx.db.query("insert into rerun_queue (repo, number, head, run, attempt, more) values ($1, $2, $3, $4, $5, $6) on conflict (repo, run) do update set number = excluded.number, head = excluded.head, attempt = excluded.attempt, more = excluded.more, queued_at = excluded.queued_at, tries = 0, retry_at = excluded.retry_at", [repo, number, head, run, attempt, more]);
}
/** `pr_rerun` delivered: each cancellation it sent is queued for the work pass to re-run once GitHub finished it. */
export async function recordRerunQueued(args: unknown, ctx: HostApi): Promise<void> {
  const a = QueuedCancels.safeParse(args);
  if (!a.success) return;
  const more = a.data.more;
  for (const c of a.data.cancel) await queueRerun(ctx, a.data.repo.toLowerCase(), a.data.number, a.data.head, c.run, c.attempt, more);
}
/** A `pr_rerun` whose answer was lost: each cancellation it may have sent and GitHub shows finished/cancelled at its attempt is queued too, whatever happened to the plan's other requests. */
export async function reconcileRerunQueue(args: unknown, { gh, ctx }: Ctx): Promise<void> {
  const a = QueuedCancels.safeParse(args);
  if (!a.success) return;
  const { owner, name } = splitRepo(a.data.repo);
  const more = a.data.more;
  for (const c of a.data.cancel) {
    let run: z.infer<typeof Run> | undefined;
    try {
      run = Run.parse(await gh.get(`/repos/${owner}/${name}/actions/runs/${c.run}`));
    } catch {
      // Unread: the cancel may have landed, so the work pass checks what GitHub reports later.
    }
    if (run && (run.head_sha !== a.data.head || run.run_attempt !== c.attempt || (run.status === "completed" && run.conclusion !== "cancelled"))) continue;
    await queueRerun(ctx, a.data.repo.toLowerCase(), a.data.number, a.data.head, c.run, c.attempt, more);
  }
}

const RERUN_MAX = 5;
/** The work pass's re-run queue: a run `pr_rerun` cancelled to clear a stuck queued job is re-run once GitHub finished cancelling
 *  it; a later attempt (or one that ended any other way) drops the row, a run still going waits a minute, and a call that did
 *  not land is tried again in ten minutes. The row's change and its call effect commit together; unfinished rows continue
 *  through `github.due`. */
export async function rerunWork(ctx: HostApi, position: string, o: { by: number }): Promise<{ more: boolean }> {
  if (!passRoom(ctx) || Date.now() >= o.by) return { more: true };
  try {
    await passTx(ctx, "clearing stale rerun rows", async (q) => {
      await q("delete from rerun_queue where queued_at < now() - interval '1 hour'");
      await q("delete from rerun_probe where updated_at < now() - interval '30 days'");
    });
  } catch (err) {
    if (isPassCut(err)) return { more: true };
    throw err;
  }
  let rows: Record<string, unknown>[];
  try {
    // Ready longest first, so a row whose cancel is slow never starves rows queued after it.
    rows = (await passRead(ctx, "reading rerun's queue", () =>
      ctx.db.query("select repo, number, head, run, attempt, more from rerun_queue where retry_at <= now() order by retry_at, queued_at limit $1", [RERUN_MAX]))).rows;
  } catch (err) {
    if (isPassCut(err)) return { more: true };
    throw err;
  }
  let more = rows.length === RERUN_MAX;
  const carried = new Set<string>();
  // Bound this phase's reads by its share of the pass, so a slow run leaves churn its turn.
  const readBy = <T>(what: string, read: () => Promise<T>): Promise<T> => {
    const by = Math.min(ctx.call.deadline(), o.by + PASS_RESERVE_MS);
    return passRead({ call: { ...ctx.call, deadline: () => by } }, what, read);
  };
  for (const r of rows) {
    if (!passRoom(ctx) || Date.now() >= o.by) {
      more = true;
      break;
    }
    const repo = String(r.repo);
    const number = Number(r.number);
    const head = String(r.head);
    const run = Number(r.run);
    const attempt = Number(r.attempt);
    const headKey = `${repo}|${head}`;
    const hasMore = r.more === true || carried.has(headKey);
    let at: { head: string; status: string; conclusion?: string | null | undefined; attempt: number };
    try {
      at = z
        .object({ head: z.string(), status: z.string(), conclusion: z.string().nullish(), attempt: z.number() })
        .parse(await readBy(`reading ${repo}'s run ${run}`, () => readTool(ctx, "github", "github_rerun_state", { repo, run })));
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        // Let the rows behind this one have their turn on the next pass; this one tries again after a minute.
        try {
          await passTx(
            ctx,
            `deferring cut rerun for ${repo}'s run ${run}`,
            (q) => q("update rerun_queue set tries = tries + 1, retry_at = now() + interval '1 minute' where repo = $1 and run = $2", [repo, run]),
            { reserve: 1_000 },
          );
        } catch (e) {
          if (!isPassCut(e)) throw e;
        }
        break;
      }
      // An unread run waits for the next try; one that is gone is dropped by the hour-old cleanup.
      console.error(`github: run ${repo}#${number}@${head} was not read before its re-run: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      try {
        await passTx(ctx, `deferring rerun for ${repo}'s run ${run}`, (q) => q("update rerun_queue set tries = tries + 1, retry_at = now() + interval '10 minutes' where repo = $1 and run = $2", [repo, run]));
      } catch (e) {
        if (isPassCut(e)) {
          more = true;
          break;
        }
        throw e;
      }
      continue;
    }
    try {
      await passTx(ctx, `recording rerun for ${repo}'s run ${run}`, async (q) => {
        const drop = async () => {
          await q("delete from rerun_queue where repo = $1 and run = $2", [repo, run]);
          if (!hasMore) return;
          const left = await q("select 1 from rerun_queue where repo = $1 and head = $2 limit 1", [repo, head]);
          if (!left.rowCount) await stashEffects(q, position, `rerun|${repo}|${run}`, [{ position, kind: "call", connection: "github", tool: "pr_rerun", args: { repo, number, head } }]);
          else await q("update rerun_queue set more = true where repo = $1 and head = $2", [repo, head]);
        };
        if (at.head !== head || at.attempt !== attempt) return drop();
        // A cancel is accepted at once but GitHub takes a moment to finish it: a run still going is never re-run (403 "already running").
        if (at.status !== "completed") {
          await q("update rerun_queue set tries = tries + 1, retry_at = now() + interval '1 minute' where repo = $1 and run = $2", [repo, run]);
          return;
        }
        // It finished some other way (the cancel lost its race): a red run is the red-run path's, never a re-run here.
        if (at.conclusion !== "cancelled") return drop();
        await q("update rerun_queue set tries = tries + 1, retry_at = now() + interval '10 minutes' where repo = $1 and run = $2", [repo, run]);
        await stashEffects(q, position, `rerun|${repo}|${run}`, [{ position, kind: "call", connection: "github", tool: "github_rerun_run", args: { repo, number, head, run, attempt } }]);
      });
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
    if (hasMore) carried.add(headKey);
  }
  if (!more && passRoom(ctx) && Date.now() < o.by) {
    try {
      const left = await passRead(ctx, "checking rerun's queue", () => ctx.db.query("select 1 from rerun_queue where retry_at <= now() limit 1"));
      more = left.rowCount > 0;
    } catch (err) {
      if (isPassCut(err)) more = true;
      else throw err;
    }
  }
  return { more };
}