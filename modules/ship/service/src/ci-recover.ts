// CI recoveries for any open same-repo PR: red checks whose Actions jobs never started (billing, no runner) are re-run once at the head, never woken for; a required job red at a head the round would wake a fix for is re-run once first (`rerunRed`); a check run left not completed while its job finished is re-run once per head and check. Asks are kept in the loop's state per repo. Answer: `envRed` (the red checks are the environment's, being re-run: no fix wake) and `wedgedDue` (a check run still pending 20 minutes after its re-run: no push fixes it, its owner is told).
import { CODE_REVIEW_STATUS, GATE_CHECK } from "@aidenhq/sdk/checks";

type Json = any;
/** GitHub through github's /internal/ship/gh; `deadline` bounds a rate-limit wait; `covers`: the check runs (node ids) a list must hold for the change feed's snapshot to answer instead of GitHub (ship-routes.ts). */
type Gh = (method: string, path: string, body?: unknown, o?: { deadline?: number; covers?: string[] }) => Promise<{ status: number; body: any }>;
/** The conclusions the merge gate fails a head on (github's FAILING set): a re-run is the recovery for the transient ones. */
const FAILED_CONCLUSIONS = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** A GitHub status the credential can never get past (no permission, the resource is gone): retrying cannot help. */
const permanentRefusal = (status: number) => [401, 403, 404].includes(status);
const rollupOf = (pr: Json) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
/** A not-completed check run's finished job is re-run only once the completion is this old: a fresh job's check run can lag by seconds. */
const WEDGED_GRACE_MS = 3 * 60_000;
export const WEDGED_REPORT_MS = 20 * 60_000;
/** Actions job reads one PR may spend per pass, serially, so one busy head never holds the others. */
const PROBES_PER_PASS = 10;
const PROBE_DEADLINE_MS = 5_000;
const RECOVERY_WRITE_DEADLINE_MS = PROBE_DEADLINE_MS + 30_000;
/** A head isn't probed again within this long unless its rollup state changed: a runner outage over many PRs would otherwise spend the owner's REST quota on the same jobs. */
const PROBE_EVERY_MS = 5 * 60_000;
/** Probe reads of a PR's budget kept free for the never-started path. */
const NEVER_STARTED_RESERVE = 2;

/** `wedgedDue`: a check run on the head still pending 20 minutes after its re-run was asked: "accepted" (GitHub took the re-run),
 * "refused" (it refused it), or false. */
export type Recovery = { envRed: boolean | "unknown"; wedgedDue: "accepted" | "refused" | false; again?: true };

/** The head's latest check runs from REST (every page): `runs`, and whether `total_count` was all read (a partly read list never stands in for the head's). Null when the read failed. */
async function listRuns(gh: Gh, repo: string, pr: Json): Promise<{ runs: Json[]; complete: boolean } | null | "permanent"> {
  const head = pr.headRefOid;
  // The rollup's check runs: a snapshot the feed read before one of them appeared can't answer for this head (a whole rollup only).
  const rollup = rollupOf(pr);
  const covers = rollup?.contexts?.pageInfo?.hasNextPage ? undefined : (rollup?.contexts?.nodes ?? []).filter((n: Json) => n.__typename === "CheckRun" && n.id).map((n: Json) => String(n.id));
  const runs: Json[] = [];
  let total = 0;
  try {
    for (let page = 1; page <= 5; page++) {
      // Same read deadline as a job probe: waiting out the owner's quota would hold this serial scan.
      const listed: { status: number; body: any } = await gh("GET", `/repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=100&page=${page}`, undefined, { deadline: Date.now() + PROBE_DEADLINE_MS, ...(covers ? { covers } : {}) });
      // A permanent refusal (no Checks permission, head gone) is not this rule's: the red-head rules decide. A transient one (5xx, quota) is unjudged: the next tick reads again.
      if (permanentRefusal(listed.status)) return "permanent";
      if (listed.status >= 300 || !Array.isArray(listed.body?.check_runs)) return null;
      runs.push(...listed.body.check_runs);
      total = Number(listed.body.total_count ?? 0);
      if (runs.length >= total || listed.body.check_runs.length < 100) break;
    }
  } catch (e) {
    // The client answers a refused listing (404, 403 or a `scope` refusal) as a typed need: permanent, so not this rule's (never an unread head deferred every tick).
    const cause = (e as { need?: { cause?: string } }).need?.cause ?? (e as { cause?: string }).cause;
    return cause === "unreachable" || cause === "scope" ? "permanent" : null;
  }
  return { runs, complete: !total || runs.length >= total };
}
/** The REST check run a rollup node names: REST's `node_id` is the rollup's `id`, its numeric `id` the rollup's `databaseId`. */
const runOf = (runs: Json[], n: Json) => runs.find((c: Json) => (n.id ? c.node_id === n.id : Number(c.id) === Number(n.databaseId)));
/** The full Actions job id a check run's `details_url` names: the rollup's 32-bit `databaseId` no longer holds one. */
const jobIdOf = (run: Json) => String(run.details_url ?? "").match(/\/job\/(\d+)(?:[?#].*)?$/)?.[1];

export function ciRecover(o: { gh: Gh; log(msg: string, f?: Record<string, unknown>): void }) {
  const log = o.log;
  async function recover(repo: string, pr: Json, state: Json, save: () => void): Promise<Recovery> {
    if (pr.isCrossRepository !== false) return { envRed: false, wedgedDue: false };
    const gh = o.gh;
    let probes = 0;
    const stamps: Record<string, { head: string; seen: string; at: number; result: Recovery }> = state.probed ??= {};
    // What the answer rests on: mergeability and every check's state, so a check finishing or a PR turning mergeable is judged at once.
    const seen = `${pr.mergeable}|${rollupOf(pr)?.state}|${(rollupOf(pr)?.contexts?.nodes ?? []).map((n: Json) => `${n.id ?? n.name ?? n.context}:${n.status ?? n.state}:${n.conclusion ?? ""}`).join(",")}`;
    const stamp = stamps[pr.url.toLowerCase()];
    if (stamp && stamp.head === pr.headRefOid && stamp.seen === seen && Date.now() - stamp.at < PROBE_EVERY_MS) return stamp.result;
    let deferred = false, read = false; // a listing failed or the job budget ran out (the next pass resumes: not stamped, `again`); and whether any REST read was made (else nothing to suppress)
    state.reran ??= {}; state.wedged ??= {}; state.wedgedAt ??= {}; state.neverStartedJudged ??= {};
    const latestRuns = (pr: Json) => { read = true; return listRuns(o.gh, repo, pr); };
    /** One Actions job read, charged to this PR's budget: undefined once spent, so one head with many unfinished jobs never holds later PRs' merges. `reserve` keeps that many reads free for the never-started path. */
    async function probeJob(id: string, reserve = 0): Promise<{ status: number; body: any } | undefined> {
      if (probes >= PROBES_PER_PASS - reserve) return undefined;
      probes++;
      // A quota wait is bounded: a recovery probe is never worth stalling the pass, so one that can't run promptly is deferred.
      try { return await gh("GET", `/repos/${repo}/actions/jobs/${id}`, undefined, { deadline: Date.now() + PROBE_DEADLINE_MS }); }
      catch (e) {
        const cause = (e as { need?: { cause?: string } }).need?.cause ?? (e as { cause?: string }).cause;
        if (cause === "rate_limited") return undefined;
        // The client answers a 404 on `/repos/...` as a typed "unreachable": job or repo gone for good, reported as that 404 (a rethrow would defer this head forever).
        if (cause === "unreachable") return { status: 404, body: {} };
        // A credential without Actions read (`scope`) is the same permanent refusal: the red-head rules report it.
        if (cause === "scope") return { status: 403, body: {} };
        throw e;
      }
    }
    /** Re-run the failed jobs of red checks whose jobs never started, once per head. True: the red checks are all of that kind (or not readable yet: asked again next tick); false: a step ran, so the failure is the code's; `"unknown"`: the head couldn't be judged (the listing failed), so the red-head rules wait rather than wake a task to fix a failure CI never ran. */
    async function neverStarted(pr: Json): Promise<boolean | "unknown"> {
      const rollup = rollupOf(pr);
      const red = (rollup?.contexts?.nodes ?? []).filter((n: Json) => n.__typename === "CheckRun" ? n.status === "COMPLETED" && n.conclusion === "FAILURE" : ["FAILURE", "ERROR"].includes(n.state) && n.context !== CODE_REVIEW_STATUS);
      if (!red.length || rollup?.contexts?.pageInfo?.hasNextPage) return false;
      const own = red.filter((n: Json) => n.name !== GATE_CHECK); // the aggregate only rolls the others up
      const listed = await latestRuns(pr);
      if (listed === "permanent") return false; // the credential can never list them: not this rule's, so the red-head rules report
      if (!listed || !listed.complete) return "unknown"; // an unread list cannot say a job never started: the next tick judges it
      const unstarted: Json[] = [];
      const checks = own.length ? own : red;
      // Every check must be judged before a re-run is asked (a partly judged head would re-run a job whose sibling did run); what one pass judged is kept, so the budget reads a new slice each tick.
      const memoKey = `${pr.url.toLowerCase()}:${pr.headRefOid}`;
      const judged: Record<string, { state: "unstarted" | "started"; run?: number }> = state.neverStartedJudged[memoKey] ?? (state.neverStartedJudged[memoKey] = {});
      let spentAll = true;
      for (const n of checks) {
        if (n.__typename !== "CheckRun") return false;
        const id = String(n.id ?? `${n.name}:${n.databaseId ?? ""}`);
        if (judged[id]?.state === "started") return false; // a step ran: it judged the commit
        if (judged[id]?.state === "unstarted") { unstarted.push(n); continue; }
        const run = runOf(listed.runs, n);
        const jobId = run && jobIdOf(run);
        if (!jobId) return false; // no Actions job in REST's own answer: not this rule's
        // A read that times out or is refused leaves the check unjudged for the next tick: it must not abort the repo's other PRs (the scan's per-repo catch would skip them all).
        let job: { status: number; body: any } | undefined;
        try { job = await probeJob(jobId); }
        catch (e) {
          log("never-started check's job read failed", { pr: pr.url, head: pr.headRefOid, job: jobId, err: String((e as Error).message).slice(0, 200) });
          spentAll = false;
          continue;
        }
        if (!job) { spentAll = false; continue; } // the budget is spent: this check is judged on the next tick
        // A permanent refusal (404, 401/403) is not this rule's: the red-head rules report it. A transient read (5xx, a body without steps) can't say a step ran: unjudged, never read as "the code failed".
        if ([401, 403, 404].includes(job.status)) return false;
        if (job.status >= 300 || !Array.isArray(job.body?.steps)) { spentAll = false; continue; }
        if (job.body.steps.length) return false; // a step ran: it judged the commit
        if (job.body.head_sha !== pr.headRefOid || !String(job.body.check_run_url ?? "").endsWith(`/check-runs/${run.id}`)) return false;
        // The job's REST `run_id` is the full workflow-run id the re-run needs: the rollup's `workflowRun.databaseId` is a 32-bit Int, null or truncated past 2^31-1.
        const restRun = Number(job.body.run_id);
        if (!Number.isFinite(restRun)) { log("never-started check's job names no run", { pr: pr.url, head: pr.headRefOid, job: jobId }); spentAll = false; continue; }
        judged[id] = { state: "unstarted", run: restRun };
        unstarted.push(n);
      }
      save();
      // Not every check judged yet: the red-head rules wait rather than mistake an unprobed job for one that ran.
      if (!spentAll) return true;
      const key = `${pr.url.toLowerCase()}:${pr.headRefOid}`;
      const prior = state.reran[key];
      if (prior && (!prior.startsWith("retry:") || Date.parse(prior.slice(6)) > Date.now())) return true;
      // Each check's run id comes from the job's REST `run_id` (kept with what was judged); a check with no run id asks nothing.
      const runOfCheck = (n: Json) => judged[String(n.id ?? `${n.name}:${n.databaseId ?? ""}`)]?.run;
      const runs = new Set(unstarted.map(runOfCheck).filter((v): v is number => typeof v === "number" && Number.isFinite(v)));
      if (!runs.size) return false;
      let refused = false, permanent = false, accepted = false;
      // Per-run memory: a run GitHub already re-ran is never asked again at this head, so another run's later refusal doesn't re-post it.
      const took = state.reranRuns ??= {};
      for (const run of runs) {
        if (took[`${repo.toLowerCase()}:${pr.headRefOid}:${run}`]) { accepted = true; continue; }
        // A re-run that can't be sent (timeout, quota) backs off and asks again; it never aborts the repo's scan.
        let r: { status: number };
        try { r = await gh("POST", `/repos/${repo}/actions/runs/${run}/rerun-failed-jobs`, {}, { deadline: Date.now() + RECOVERY_WRITE_DEADLINE_MS }); }
        catch (e) {
          // A credential that may not write Actions (`scope`) can never take this re-run: the head goes to the red-head rules, which tell the task a person is needed. Anything else backs off and retries.
          const cause = (e as { need?: { cause?: string } }).need?.cause ?? (e as { cause?: string }).cause;
          log("never-started re-run failed to send", { pr: pr.url, head: pr.headRefOid, run, cause, err: String((e as Error).message).slice(0, 200) });
          if (cause === "scope" || cause === "unreachable") { permanent = true; continue; }
          refused = true;
          continue;
        }
        log(r.status < 300 ? "checks re-run" : "check re-run refused", { pr: pr.url, head: pr.headRefOid, run, status: r.status });
        if (r.status < 300) { took[`${repo.toLowerCase()}:${pr.headRefOid}:${run}`] = new Date().toISOString(); accepted = true; continue; }
        if (permanentRefusal(r.status)) { permanent = true; continue; } // 401/403/404: never clears, the red-head rules report it
        if (r.status >= 300) refused = true;
      }
      // A re-run GitHub can never accept is not this rule's: the red-head rules report the head.
      if (permanent && !refused && !accepted) return false;
      if (accepted && !refused) { state.reran[key] = new Date().toISOString(); save(); return true; }
      // Only a re-run GitHub took is recorded as done: a refused one backs off and is asked again.
      state.reran[key] = refused ? `retry:${new Date(Date.now() + 5 * 60_000).toISOString()}` : new Date().toISOString();
      save();
      return true;
    }
    /** A check run not COMPLETED while its Actions job finished: re-run that job so GitHub reposts the check run and the merge gate is no longer held. Once per head per check, with `neverStarted`'s refusal backoff (five minutes). Not on a cross-repository PR. Check runs come from REST's list (its `details_url` carries the full Actions job id); a job counts only when its `head_sha` and `check_run_url` name that check run. A re-run gives its job a new id, so asks are kept by repository, head, suite and check name: a re-run's replacement isn't re-run again and a second PR at the same head sees the ask. Returns the checks asked about at this head: the check run's node id, when the re-run was first asked and whether GitHub took it. */
    async function wedgedAfterJob(pr: Json): Promise<{ at: number; accepted: boolean; name: string; nodeId: string | undefined; key: string }[]> {
      if (pr.isCrossRepository !== false) return [];
      const url = pr.url.toLowerCase(), head = pr.headRefOid;
      // A wholly finished rollup costs no request.
      const rollup = rollupOf(pr);
      if (!rollup?.contexts?.pageInfo?.hasNextPage && (rollup?.contexts?.nodes ?? []).every((n: Json) => n.__typename !== "CheckRun" || n.status === "COMPLETED")) return [];
      const listed = await latestRuns(pr);
      if (!listed || listed === "permanent") { log("wedged check runs' read failed", { pr: pr.url, head }); deferred = !listed; return []; }
      const { runs } = listed;
      if (!listed.complete) log("wedged check runs only partly read", { pr: pr.url, head, got: runs.length });
      const out: { at: number; accepted: boolean; name: string; nodeId: string | undefined; key: string }[] = [];
      // Only GitHub Actions' own unfinished checks have a job to re-run, and only ones the head's rollup still shows (REST can list a check run the rollup replaced; re-running it would waste a run). A truncated rollup can't say, so the REST list stands in.
      const onHead = rollup?.contexts?.pageInfo?.hasNextPage ? undefined : new Set((rollup?.contexts?.nodes ?? []).filter((n: Json) => n.__typename === "CheckRun").map((n: Json) => String(n.id ?? n.databaseId)));
      const candidates = runs.filter((c: Json) => c.app?.slug === "github-actions" && c.status !== "completed" && (!onHead || onHead.has(String(c.node_id ?? c.id))));
      // The checks the last pass's budget never reached are probed first, so the head's first few don't spend every pass.
      const cursorKey = `${repo.toLowerCase()}:${head}`;
      const start = candidates.length ? Number(state.wedgedAt[cursorKey] ?? 0) % candidates.length : 0;
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[(start + i) % candidates.length];
        const name = `${repo.toLowerCase()}:${head}:${String(c.check_suite?.id)}:${String(c.name ?? "")}`;
        const asked: { at: string; accepted: boolean; job: number; run?: number; attempt?: number } | undefined = state.wedged[name];
        const jobId = jobIdOf(c);
        if (!jobId) { log("wedged check run without an Actions job", { pr: pr.url, head, check: String(c.name ?? "").slice(0, 100) }); continue; }
        // A refused or unanswered read backs off first, so an Actions outage isn't hit every tick; nothing is reported meanwhile (a report needs the job read).
        const prior: string | undefined = state.reran[`${repo.toLowerCase()}:${head}:${jobId}`];
        if (prior?.startsWith("retry:") && Date.parse(prior.slice(6)) > Date.now()) continue;
        // Actions calls are this rule's alone: a timeout must not stop the scan's other PRs.
        let job: { status: number; body: any } | undefined;
        try { job = await probeJob(jobId, NEVER_STARTED_RESERVE); }
        catch (e) {
          log("wedged check run's job read failed", { pr: pr.url, head, job: jobId, err: String((e as Error).message).slice(0, 200) });
          // A sibling PR at this head may already have had the re-run taken: a failed read never undoes that.
          if (!prior || prior.startsWith("retry:")) state.reran[`${repo.toLowerCase()}:${head}:${jobId}`] = `retry:${new Date(Date.now() + 5 * 60_000).toISOString()}`;
          save();
          continue;
        }
        if (!job) { state.wedgedAt[cursorKey] = (start + i) % candidates.length; save(); deferred = true; break; } // budget spent: resume here
        // Only a job that itself finished, on this head, for this very check run can leave it wedged. A rate limit or outage on the read backs off like an unanswered one.
        if (job.status === 429 || job.status >= 500) {
          if (!prior || prior.startsWith("retry:")) state.reran[`${repo.toLowerCase()}:${head}:${jobId}`] = `retry:${new Date(Date.now() + 5 * 60_000).toISOString()}`;
          save();
          continue;
        }
        if (job.status >= 300 || job.body?.status !== "completed" || job.body?.head_sha !== head || !String(job.body?.check_run_url ?? "").endsWith(`/check-runs/${c.id}`)) continue;
        const completedAt = Date.parse(job.body?.completed_at ?? "");
        if (!Number.isFinite(completedAt) || Date.now() - completedAt < WEDGED_GRACE_MS) continue; // a fresh job's check run can lag
        const nodeId = c.node_id ? String(c.node_id) : undefined;
        // Not asked again: a re-run this head took for this job or the job it replaced (a *later* attempt of the same workflow run), or one a sibling PR at this head asked for. A job sharing only the display name (another run, or a matrix sibling on the same attempt) is a check of its own.
        const replaced = !!asked?.accepted && !!asked.run && !!job.body && Number(job.body.run_id) === Number(asked.run)
          && Number(job.body.run_attempt ?? 1) > Math.max(1, Number(asked.attempt ?? 1));
        if ((asked?.accepted && (Number(asked.job) === Number(jobId) || replaced)) || (prior && !prior.startsWith("retry:"))) {
          const at = prior && !prior.startsWith("retry:") ? Date.parse(prior) : Date.parse(asked?.at ?? "");
          out.push({ at, accepted: true, name: String(c.name ?? ""), nodeId, key: name });
          continue;
        }
        const tell = () => {
          const now = { at: Date.parse(state.wedged[name].at), accepted: state.wedged[name].accepted, name: String(c.name ?? ""), nodeId, key: name };
          const i = out.findIndex((o) => o.key === now.key);
          if (i >= 0) out[i] = now; else out.push(now);
        };
        if (asked) tell();
        // The first ask starts the report's clock and is not moved by a refusal.
        state.wedged[name] ??= { at: new Date().toISOString(), accepted: false, job: Number(jobId), run: Number(job.body?.run_id) || undefined };
        let r: { status: number };
        try { r = await gh("POST", `/repos/${repo}/actions/jobs/${jobId}/rerun`, {}, { deadline: Date.now() + RECOVERY_WRITE_DEADLINE_MS }); }
        catch (e) {
          log("wedged check run's re-run failed to send", { pr: pr.url, head, job: jobId, err: String((e as Error).message).slice(0, 200) });
          state.reran[`${repo.toLowerCase()}:${head}:${jobId}`] = `retry:${new Date(Date.now() + 5 * 60_000).toISOString()}`;
          save();
          continue;
        }
        log(r.status < 300 ? "wedged check run's job re-run" : "wedged check run's re-run refused", { pr: pr.url, head, job: jobId, status: r.status });
        // The report's interval counts from the re-run GitHub took, not an earlier refusal; the ask is now this job of this run, so a sibling sharing the display name doesn't match.
        if (r.status < 300) { state.wedged[name].accepted = true; state.wedged[name].at = new Date().toISOString(); state.wedged[name].job = Number(jobId); state.wedged[name].run = Number(job.body?.run_id) || undefined; state.wedged[name].attempt = Number(job.body?.run_attempt ?? 1); }
        // Only a re-run GitHub took is recorded as done: a refusal backs off and is asked again.
        state.reran[`${repo.toLowerCase()}:${head}:${jobId}`] = r.status < 300 ? new Date().toISOString() : `retry:${new Date(Date.now() + 5 * 60_000).toISOString()}`;
        save();
        tell(); // this tick's answer, not the one before it
      }
      return out;
    }
    const wedged = await wedgedAfterJob(pr);
    const runs = (rollupOf(pr)?.contexts?.nodes ?? []).filter((n: Json) => n.__typename === "CheckRun");
    const pendingIds = new Set(runs.filter((n: Json) => n.status !== "COMPLETED" && n.name && n.name !== CODE_REVIEW_STATUS).map((n: Json) => String(n.id)));
    const due = wedged.filter((w) => Date.now() - w.at >= WEDGED_REPORT_MS && !!w.nodeId && pendingIds.has(w.nodeId));
    const wedgedDue = !due.length ? false : due.every((w) => w.accepted) ? "accepted" as const : "refused" as const;
    const envRed = pr.mergeable === "MERGEABLE" ? await neverStarted(pr) : false;
    const result: Recovery = { envRed, wedgedDue, ...(deferred ? { again: true as const } : {}) };
    // Only a quiet answer is stamped (nothing to re-run, report or retry): an answer with work in flight is asked again at the next pass.
    const retrying = Object.entries<string>(state.reran).some(([k, v]) => v.startsWith("retry:") && Date.parse(v.slice(6)) > Date.now() && k.split(":").includes(pr.headRefOid));
    if (envRed === false && wedgedDue === false && read && !retrying && !deferred && !wedged.length) { stamps[pr.url.toLowerCase()] = { head: pr.headRefOid, seen, at: Date.now(), result }; save(); }
    else delete stamps[pr.url.toLowerCase()];
    return result;
  }
  /** A required job red at a head is re-run once before anyone is woken to fix it (a flake rarely fails the same commit twice). Called by the round only on `fix_ci`; the one re-run per head is kept in the loop's state; the red `policy` job is left to the round's own re-run. True: asked (or still being reposted), so the round waits; false: nothing to re-run, refused, or red again after it: wake. */
  async function rerunRed(repo: string, pr: Json, state: Json, save: () => void): Promise<boolean> {
    if (pr.isCrossRepository !== false) return false;
    const rollup = rollupOf(pr);
    if (rollup?.contexts?.pageInfo?.hasNextPage) return false;
    const nodes: Json[] = rollup?.contexts?.nodes ?? [];
    // A job's red is any conclusion the merge gate fails on (github's FAILING set), not `FAILURE` alone: a timed-out or startup-failed job is exactly the transient a re-run recovers.
    const failed = (n: Json) => n.__typename === "CheckRun" ? n.status === "COMPLETED" && FAILED_CONCLUSIONS.has(String(n.conclusion ?? "")) : ["FAILURE", "ERROR"].includes(n.state) && n.context !== CODE_REVIEW_STATUS;
    // A status (no job behind it) is the code's to fix, not this rule's, and must not decide the re-run. Red check runs are re-run, optional non-required ones too (one request per run); the aggregate and `policy` are left to the round.
    const red = nodes.filter((n) => n.__typename === "CheckRun" && failed(n) && (n.name ?? n.context) !== GATE_CHECK && (n.name ?? n.context) !== "policy");
    if (!red.length || red.some((n) => n.__typename !== "CheckRun")) return false;
    const ids = red.map((n) => String(n.id ?? n.databaseId));
    const key = `${repo.toLowerCase()}:${pr.headRefOid}`;
    const kept: Record<string, { at: string; ids: string[]; asked: boolean }> = state.redReran ??= {};
    const prior = kept[key];
    // Asked at this head already: waits only while GitHub still shows the very check runs it re-ran (not yet reposted); a new red, or one still there after the grace, is red after its one re-run.
    if (prior) return prior.asked && Date.now() - Date.parse(prior.at) < WEDGED_GRACE_MS && ids.every((i) => prior.ids.includes(i));
    const listed = await listRuns(o.gh, repo, pr);
    if (listed === "permanent") return false;
    if (!listed) return true; // a read that failed for now is no verdict: the round waits and asks again next tick
    // One request per workflow run for all its failed jobs: re-running one job starts a new attempt, and GitHub refuses a sibling's request while the run is going again.
    const runIds = new Set<string>();
    for (const n of red) {
      const run = runOf(listed.runs, n);
      const id = run?.app?.slug === "github-actions" ? String(run.details_url ?? "").match(/\/actions\/runs\/(\d+)\/job\//)?.[1] : undefined;
      if (id) runIds.add(id);
    }
    let asked = false;
    for (const id of runIds) {
      try {
        const r = await o.gh("POST", `/repos/${repo}/actions/runs/${id}/rerun-failed-jobs`, {}, { deadline: Date.now() + RECOVERY_WRITE_DEADLINE_MS });
        log(r.status < 300 ? "red jobs re-run" : "red jobs re-run refused", { pr: pr.url, head: pr.headRefOid, run: id, status: r.status });
        asked ||= r.status < 300;
      } catch (e) { log("red jobs re-run failed to send", { pr: pr.url, head: pr.headRefOid, run: id, err: String((e as Error).message).slice(0, 200) }); }
    }
    // Once per head whatever GitHub answered: a refusal is not asked again, the fix is woken for.
    kept[key] = { at: new Date().toISOString(), ids, asked };
    save();
    return asked;
  }
  return Object.assign(recover, { rerunRed });
}
