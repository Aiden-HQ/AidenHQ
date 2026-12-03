// The one engine's pass for every PR the loop reads except a failing Dependabot PR or the Engineer's: hand-off intake, then (once adopted) its round (handoff.ts, rounds.ts). A task's PR (opened by the code host for that task) is adopted at first sight and follows its task: closed with its branch when the task is cancelled, superseded by a newer PR of the same task, or done with no merge in flight. This file turns the loop's GitHub reads into PrView and facts and supplies the GitHub effects through github's /internal/ship/* routes; where a PR waits only on an approval it judges the App's approval (safe.ts).
import { discovered } from "./actions.ts";
import { withFooter } from "@aidenhq/sdk/attribution";
import { latestChecks, namedChecks } from "@aidenhq/sdk/checks";
import type { Recovery } from "./ci-recover.ts";
import { UPDATED } from "./report.ts";
import { closeHeld, handBack, intake, recordTask, tasksOf, type HandoffDeps, type Kept, type PrView, type TriggerEvent } from "./handoff.ts";
import { current, fileWrite, report, retryReport, round, tell, type Decision, type RoundDeps } from "./rounds.ts";
import { canApprove, judge, sameChange, riskOf, type ChangedFile, type Judged, type Risk, type Verdict } from "./safe.ts";
import type { ShipSettings } from "./settings.ts";
import type { State } from "./state.ts";

type Json = any;
const HALF_HOUR = 30 * 60_000;
type Gh = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
export type AdoptedOptions = {
  gh: Gh; state: State;
  settings(repo: string): ShipSettings | null; paused(): boolean;
  kernel: { call(method: string, path: string, body?: unknown): Promise<any> };
  /** github's round decision for an adopted PR (merges.ts): decide's answer, required checks red on the head, DIRTY, merge-queue branch, required checks red on the latest merge_group run, and whether only an approval of the head is awaited. */
  decision(repo: string, number: number, head: string, view: { pr: Json; main: { name: string; oid?: string; rollup?: Json }; stackedOn?: number; /** Ask for members' unanswered review comments (member-comments.ts): `since` is the hand-off's time, `author` the member whose own comments on their PR ask nothing (not a task's PR: the code host authors those as the owner), `ignore` the repo's automation accounts (`ignore_authors`). */ comments?: { since: string; author?: string; ignore?: string[] } }): Promise<Decision & { memberComments?: { id: string; kind: string; author: string; path?: string; line?: number }[]; failing?: string[]; redChecks?: string[]; dirty?: boolean; queue?: boolean; groupFailing?: string[]; approval?: boolean; findingsKey?: string }>;
  effects: { comment: RoundDeps["comment"]; askReview: HandoffDeps["askReview"]; askFresh: RoundDeps["askFresh"]; verdict(repo: string, number: number, head: string, live?: { base?: string; association?: string }): Promise<Verdict> };
  log(msg: string, f?: Record<string, unknown>): void;
};

function eventOf(n: Json): TriggerEvent | undefined {
  const who = n.actor ?? n.author;
  const base = { id: String(n.id), actor: String(who?.login ?? ""), bot: who?.__typename !== "User", at: String(n.createdAt) };
  if (n.__typename === "LabeledEvent") return { ...base, kind: "labeled", label: String(n.label?.name ?? "") };
  if (n.__typename === "UnlabeledEvent") return { ...base, kind: "unlabeled", label: String(n.label?.name ?? "") };
  if (n.__typename === "IssueComment") return { ...base, kind: "comment", body: String(n.body ?? "").slice(0, 200) };
  return undefined;
}

export function viewOf(repo: string, defaultBranch: string, pr: Json, extra: { baseOid?: string; headSeen?: string } = {}): PrView {
  return {
    ...(extra.baseOid && pr.baseRefName === defaultBranch ? { baseOid: extra.baseOid } : {}), ...(extra.headSeen ? { headSeen: extra.headSeen } : {}),
    repo, number: pr.number, url: pr.url, head: pr.headRefOid, base: pr.baseRefName, defaultBranch, ...(pr.title === undefined ? {} : { title: String(pr.title) }),
    author: String(pr.author?.login ?? ""), authorBot: pr.author?.__typename !== "User",
    fork: pr.isCrossRepository === true, canModify: pr.maintainerCanModify === true, ...(pr.headRepository?.nameWithOwner ? { headRepo: String(pr.headRepository.nameWithOwner) } : {}), draft: pr.isDraft === true, state: "open",
    labels: (pr.labels?.nodes ?? []).map((l: Json) => String(l.name)), assignees: (pr.assignees?.nodes ?? []).map((a: Json) => String(a.login)),
    events: (pr.timelineItems?.nodes ?? []).map(eventOf).filter((e: TriggerEvent | undefined): e is TriggerEvent => !!e).sort((a: TriggerEvent, b: TriggerEvent) => a.at.localeCompare(b.at)),
  };
}

export const ended = (a: Pick<Kept, "counters" | "reportStale">) => a.counters?.lastRound === "closed" || (!!a.counters?.lastRound?.endsWith(":done") && !a.reportStale);

export function adoptedPass(o: AdoptedOptions) {
  /** A PR stopped by its own hand: a draft or the stop label. No hold is set for it. */
  const isStopped = (repo: string, view: PrView, a: Kept | undefined) =>
    view.draft || view.labels.includes(o.settings(repo)?.stop_label ?? "ship:stop");
  /** Per repo, the PRs this scan runs a round on toward the default branch and nobody stopped (see(), kept current by open()): the only ones front() ranks. */
  const eligible = new Map<string, Set<number>>();
  /** Whether the PR is first in the repo's merge order: the earliest hand-off among the repo's open, eligible, unheld adoptions. Under `rebase: conflict` only that one is brought up to date. */
  const front = (repo: string, number: number, open: Set<number>) => {
    const live = eligible.get(repo.toLowerCase());
    const order = (o.state.all() as Kept[])
      .filter((a) => a.repo.toLowerCase() === repo.toLowerCase() && open.has(a.number) && !a.hold && !a.kept && !a.stack && !!live?.has(a.number))
      .sort((x, y) => String(x.trigger.at ?? "").localeCompare(String(y.trigger.at ?? "")) || x.number - y.number);
    return order[0]?.number === number;
  };
  const must = async (method: string, path: string, body?: unknown) => {
    const r = await o.gh(method, path, body);
    if (r.status >= 300) throw new Error(`GitHub ${method} ${path}: ${r.status} ${String(r.body?.message ?? "").slice(0, 200)}`);
    return r.body;
  };
  const roles = new Map<string, string | null>(); // `<repo>:<login>` -> role, for one pass
  const seen = new Map<string, { head: string; at: string }>(); // `<repo>#<n>` -> its head, and when this process first saw it
  const handoff: HandoffDeps = {
    state: o.state, settings: o.settings, paused: o.paused, kernel: o.kernel, askReview: o.effects.askReview, comment: o.effects.comment, log: o.log,
    async permission(repo, login) {
      const k = `${repo.toLowerCase()}:${login.toLowerCase()}`;
      if (!roles.has(k)) {
        const r = await o.gh("GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
        roles.set(k, r.status < 300 ? String(r.body?.role_name ?? r.body?.permission ?? "") || null : null);
      }
      return roles.get(k)!;
    },
    unassign: async (repo, n, logins) => void (await must("DELETE", `/repos/${repo}/issues/${n}/assignees`, { assignees: logins })),
    // The kernel records the commit each write made (/v1/objects); the write must be on this adoption's tasks, of this generation,
    // and start from `from`: a push the Engineer made on top of the author's new commit is not one ship made from the hand-off.
    async madeFrom(a, pr, from) {
      if (!pr.headRepo) return undefined;
      const tasks = [a.task, a.holder].filter((t): t is string => Boolean(t));
      if (!tasks.length) return undefined;
      const records = (await Promise.all(tasks.map((t) => o.kernel.call("GET", `/v1/work?task=${encodeURIComponent(t)}`)))).flatMap((w: Json) => (w?.records ?? []) as Json[])
        // The kernel files `aidenhq ship push` (codehost.push) as its host's kind: github.push, as /v1/work lists it.
        .filter((r: Json) => ["github.push", "github.repair"].includes(r.kind) && r.args?.generation === a.generation && (r.args?.expected ?? r.args?.head) === from);
      if (records.some((r: Json) => r.state === "claimed")) return "writing";
      const made = await o.kernel.call("GET", `/v1/objects?ref=${encodeURIComponent(`github:${pr.headRepo.toLowerCase()}@${pr.head}`)}`);
      return made?.ours && records.some((r: Json) => r.state === "done" && String(r.id) === String(made.record)) ? "ours" : undefined;
    },
    // Strict: every path counts (generated ones too), and a head that can't be compared (the author rewrote it away) is a change.
    async sameChange(pr, from) {
      if (!pr.baseOid) return false;
      const read = async (h: string) => {
        const r = await o.gh("GET", `/repos/${pr.repo}/compare/${pr.baseOid}...${h}`);
        if (r.status === 404 || r.status === 422) return undefined;
        if (r.status >= 300) throw new Error(`GitHub GET compare: ${r.status}`);
        return (r.body?.files ?? []) as ChangedFile[];
      };
      const [was, now] = await Promise.all([read(from), read(pr.head)]);
      if (!was || !now || !sameChange(was, now)) return false;
      // A compare's patches carry no file mode: each changed path's mode is read from both heads' trees (a tree GitHub cut short, or
      // one it can't read, is a change).
      const modes = async (h: string) => {
        const r = await o.gh("GET", `/repos/${pr.repo}/git/trees/${h}?recursive=1`);
        // A transient failure is retried next pass (the loop's error path), never read as a change.
        if (r.status >= 500 || r.status === 429 || r.status === 403) throw new Error(`GitHub GET tree: ${r.status}`);
        if (r.status >= 300 || r.body?.truncated !== false) return undefined;
        return new Map(((r.body?.tree ?? []) as { path: string; mode: string }[]).map((e) => [e.path, e.mode]));
      };
      const [a, b] = await Promise.all([modes(from), modes(pr.head)]);
      return !!a && !!b && now.every((f) => [f.filename, f.previous_filename].every((p) => p === undefined || a.get(p) === b.get(p)));
    },
  };
  const rounds: RoundDeps = {
    state: o.state, settings: o.settings, paused: o.paused, kernel: o.kernel, comment: o.effects.comment, askFresh: o.effects.askFresh, log: o.log, gh: o.gh,
    policyJob: async (repo, head) => {
      // The `policy` job's newest run at the head, and its steps: the title step's own failure is the one a title edit clears.
      const runs = await o.gh("GET", `/repos/${repo}/commits/${head}/check-runs?per_page=100`);
      const run = (Array.isArray(runs.body?.check_runs) ? runs.body.check_runs : []).find((c: Json) => c.name === "policy" && /actions\/runs\/\d+\/job\/\d+/.test(String(c.details_url ?? "")));
      const jobId = String(run?.details_url ?? "").match(/\/job\/(\d+)/)?.[1];
      if (!jobId) return undefined;
      const job = await o.gh("GET", `/repos/${repo}/actions/jobs/${jobId}`);
      // A job whose steps can't be read (a timed-out or deleted attempt): `unknown`, so the round asks for a re-run rather than
      // guessing a title. Its id is still handed back: that is what a re-run names.
      if (job.status >= 300 || !Array.isArray(job.body?.steps)) return { job: jobId, step: "unknown" };
      const failed = job.body.steps.filter((s: Json) => s.conclusion === "failure");
      if (!failed.length) return { job: jobId, step: "unknown" };
      return { job: jobId, step: failed.length === 1 && /conventional commit title/i.test(String(failed[0].name ?? "")) ? "title" : "other" };
    },
    policyRerun: async (repo, head, job) => {
      try {
        const r = await o.gh("POST", `/repos/${repo}/actions/jobs/${job}/rerun`);
        return r.status < 300 ? "accepted" : "refused";
      } catch (e) {
        o.log("policy re-run failed", { repo, head, job, err: String((e as Error).message).slice(0, 200) });
        return "refused";
      }
    },
    updateBranch: async (repo, n, head) => void (await must("PUT", `/repos/${repo}/pulls/${n}/update-branch`, { expected_head_sha: head })),
    assign: async (repo, n, logins) => void (await must("POST", `/repos/${repo}/issues/${n}/assignees`, { assignees: logins })),
    unassign: async (repo, n, logins) => void (await must("DELETE", `/repos/${repo}/issues/${n}/assignees`, { assignees: logins })),
  };
  const changed = async (repo: string, base: string, head: string) => ((await must("GET", `/repos/${repo}/compare/${base}...${head}`))?.files ?? []) as ChangedFile[];
  const approvalOf = async (s: ShipSettings, view: PrView, base: string, verdict: Verdict): Promise<Judged> => {
    // The PR's own change is read only where a pass stands on an earlier head (carries): a completed or absent one needs none.
    const files = verdict.verdict === "pass" && verdict.kind !== "completed" && verdict.kind !== "none" ? await changed(view.repo, base, view.head) : [];
    // The reviewed head may be gone (a force-push): its change can't be read, so nothing carries and a fresh review is asked for.
    const reviewedChange = async (h: string) => { const r = await o.gh("GET", `/repos/${view.repo}/compare/${base}...${h}`); if (r.status === 404 || r.status === 422) return undefined; if (r.status >= 300) throw new Error(`GitHub GET compare: ${r.status}`); return (r.body?.files ?? []) as ChangedFile[]; };
    const reviewedFiles = verdict.verdict === "pass" && verdict.kind !== "completed" && verdict.reviewed ? await reviewedChange(verdict.reviewed) : undefined;
    // The generated paths: the repo's setting, else discovery on the target branch (as the repair's plan reads them).
    const generated = s.generated?.globs ?? (await discovered(o.gh, view.repo, view.base)).globs;
    return judge(s, { files, generated, verdict, ...(reviewedFiles ? { reviewedFiles } : {}) });
  };
  /** A task's PR follows its task (`task`: its identifier in pr-tasks.json). Cancelled: PR and branch stay open for a successor, noted once, nothing else runs. Superseded by a newer PR of the same task into the same base, or done with this head half an hour old (no merge in flight): closed, its branch deleted only while at this head with no other open PR. True when the round is skipped. */
  const lifecycle = async (a: Kept, view: PrView, pr: Json, work: Json, task: string, newer: string | undefined, stopped: boolean): Promise<boolean> => {
    if (work.status === "cancelled") {
      if (a.kept === task) return true;
      const text = `Left open by the code host: ${task}, the task this PR was for, is cancelled. The PR and its branch \`${pr.headRefName}\` are left as they are for a successor task to finish, and this PR is not closed or deleted while it waits. A successor takes it over by checking \`${pr.headRefName}\` out and publishing to it (\`aidenhq publish\` with that branch): that records the successor as the PR's task and the PR is worked for it again.`;
      const c = await o.gh("POST", `/repos/${view.repo}/issues/${view.number}/comments`, { body: withFooter(text, "Ship") }).catch(() => undefined);
      if (!c || c.status >= 300) { o.log("cancelled task's PR left open: note not posted, retried next pass", { pr: view.url, task }); return true; }
      o.state.put({ ...a, kept: task } as Kept);
      o.log("cancelled task's PR left open", { pr: view.url, task });
      return true;
    }
    if (a.kept) { const { kept: _, ...rest } = a; a = rest as Kept; o.state.put(a); }
    // A merge or an enqueue of it in flight, or the PR in GitHub's merge queue: nothing is retired under it.
    const ours = (r: Json) => (r.args?.prs ?? [r.args ?? {}]).some((p: Json) => String(p.repo).toLowerCase() === view.repo.toLowerCase() && p.number === view.number);
    const merging = pr.isInMergeQueue === true || (work.records ?? []).some((r: Json) => ["github.merge", "github.enqueue"].includes(r.kind) && ["review", "owner", "approved", "claimed"].includes(r.state) && ours(r));
    if (a.seen?.head !== view.head) { a = { ...a, seen: { head: view.head, at: new Date().toISOString() } }; o.state.put(a); }
    // Only a known task status retires a PR (a read without one says nothing about cancellation).
    const why = merging || stopped || !work.status ? undefined
      : newer ? `Closing: superseded by ${newer}, the newer PR ${task} published for the same task.`
      : work.status === "done" && Date.now() - Date.parse(a.seen!.at) >= HALF_HOUR ? `Closing: its task ${task} is done; its change landed elsewhere or isn't needed.` : undefined;
    if (!why) return false;
    // The close names the task it was decided for: github re-reads the PR's ownership under the branch lock and skips a PR a
    // successor took over meanwhile.
    const c = await o.gh("PATCH", `/repos/${view.repo}/pulls/${view.number}`, { state: "closed", expectTask: task });
    if (c.status >= 300) { o.log("task's PR not closed: retried next pass", { pr: view.url, task, status: c.status }); return true; }
    o.state.put({ ...a, hold: { kind: "stopped", reason: why, at: new Date().toISOString() } });
    await o.gh("POST", `/repos/${view.repo}/issues/${view.number}/comments`, { body: withFooter(why, "Ship") });
    // Its branch is the daily sweep's (loop.ts sweepDaily, github's branch-sweep.ts): never deleted here.
    o.log("task's PR closed", { pr: view.url, task });
    return true;
  };
  /** The PR this one stood on has left the open list: if merged, this PR is retargeted onto the default branch (github's `retarget`, once per head; GitHub does it itself only when the merged branch is deleted). True when asked this pass. */
  const retargeted = async (a: Kept, view: PrView, to: string): Promise<boolean> => {
    if (a.retarget?.head === view.head) {
      // Filed at this head: a record that ended without it (a refusal, a veto) holds the PR with its reason; a moved head or a stale
      // record the kernel couldn't file again is filed again below against the PR as read now.
      const read = await current(o.kernel, a.retarget.record).catch(() => undefined);
      if (!read) return false;
      const { id, r } = read;
      if (id !== a.retarget.record) { a = { ...a, retarget: { ...a.retarget, record: id } }; o.state.put(a); }
      const again = r.state === "stale" || /^ship-head-moved/.test(String(r.outcome?.text ?? ""));
      if (!again && !["failed", "rejected"].includes(String(r.state))) return false;
      // round()'s own hold: bound to this head, its owner told (a task's asker, a member's report and assignment).
      if (!again) { await round(rounds, view, { do: "stall", why: `the retarget onto \`${to}\` ended ${r.state}: ${String(r.outcome?.text ?? r.reason ?? "").slice(0, 200)}` }); return true; }
    }
    const under = await o.gh("GET", `/repos/${view.repo}/pulls/${a.stack!.number}`);
    // Only a parent merged into the default branch moves its child there; one merged elsewhere leaves the child waiting.
    if (under.status >= 300 || !under.body?.merged_at || under.body?.base?.ref !== to) return false;
    const holder = a.task || a.holder ? undefined : await recordTask(o.kernel, view, a);
    if (holder) a = { ...a, holder };
    const r = await fileWrite(o.kernel, { kind: "github.retarget", task: a.task ?? a.holder, args: { repo: view.repo, number: view.number, head: view.head, generation: a.generation, base: view.base, to } });
    if ("wait" in r) return false;
    if ("refused" in r) { await round(rounds, view, { do: "stall", why: `the retarget onto \`${to}\` couldn't be filed: ${r.refused}` }); return true; }
    o.state.put({ ...a, retarget: { head: view.head, record: r.id }, did: [...(a.did ?? []), `retargeted onto \`${to}\`: #${a.stack!.number} merged`] } as Kept);
    o.log("stacked PR retargeted", { pr: view.url, from: view.base, to });
    return true;
  };
  const settle = async (a: Kept, url: string, why: string): Promise<void> => {
    const queued: Kept = a.closing?.length ? a : { ...a, closing: tasksOf(a) };
    if (!queued.closing?.length) { o.state.put({ ...a, tasksClosed: true }); return; }
    o.state.put(queued);
    const next = await closeHeld(handoff, { url }, queued, why);
    if (!next.closing?.length) o.state.put({ ...next, tasksClosed: true });
  };
  return {
    /** A new pass of `repo` (of every repo, without one): its roles are read again; another repo's pass in flight keeps its own. */
    begin(repo?: string) { for (const k of [...roles.keys()]) if (!repo || k.startsWith(`${repo.toLowerCase()}:`)) roles.delete(k); },
    /** A repo's scan, before any of its PRs runs: `prs` are the ones it will run a round on; those into the default branch that nobody stopped are the merge order's candidates (front()). */
    see(repo: string, defaultBranch: string, prs: Json[]) {
      eligible.set(repo.toLowerCase(), new Set(prs.filter((pr) => pr.baseRefName === defaultBranch && !isStopped(repo, viewOf(repo, defaultBranch, pr), o.state.get(repo, pr.number) as Kept | undefined)).map((pr) => Number(pr.number))));
    },
    /** One open PR: intake, then a round once adopted. `ctx.opener`: the task the code host opened it for; `ctx.newer`: a newer open PR of that task; `ctx.recover`: its CI recoveries (ci-recover.ts), run once the task's lifecycle has kept it (a PR about to be closed or left for a successor spends no CI). */
    async open(repo: string, main: { name: string; oid?: string; rollup: Json }, pr: Json, open: Set<number> = new Set([pr.number]), ctx: { opener?: string; newer?: string; stackedOn?: { number: number; base: string }; recover?: () => Promise<Recovery>; rerunRed?: () => Promise<boolean>; bump?: boolean } = {}) {
      // When this process first saw the PR's head: a fork's hand-off counts only for a head already there when it was made.
      const k = `${repo.toLowerCase()}#${pr.number}`;
      if (seen.get(k)?.head !== pr.headRefOid) seen.set(k, { head: String(pr.headRefOid), at: new Date().toISOString() });
      const view = viewOf(repo, main.name, pr, { baseOid: main.oid, headSeen: seen.get(k)!.at });
      const work = ctx.opener ? await o.kernel.call("GET", `/v1/work?task=${encodeURIComponent(ctx.opener)}`).catch((e: Error) => (o.log("task read failed", { pr: view.url, err: String(e.message).slice(0, 200) }), undefined)) : undefined;
      const taskId = ctx.opener && work ? String(work.jobs?.find((j: Json) => typeof j.task === "string" && j.task)?.task ?? ctx.opener) : undefined;
      // A task's PR whose task couldn't be read waits a pass: never taken in as a member's meanwhile (the loop reads it again).
      if (ctx.opener && !work) throw new Error(`its task ${ctx.opener} couldn't be read`);
      let a = await intake(handoff, view, taskId, ctx.bump) as Kept | undefined;
      // The PR is open: a "closed" end from before it was reopened no longer holds; its settled marker goes with it.
      if (a?.counters?.lastRound === "closed") { const { tasksClosed: _, ...rest } = a; a = { ...rest, counters: { ...a.counters, lastRound: undefined } }; o.state.put(a); }
      // A stopped PR gets no CI re-run either: recovery runs only for one nobody stopped.
      const recover = (x: Kept | undefined) => isStopped(repo, view, x) ? Promise.resolve(undefined) : ctx.recover?.();
      if (!a) { await recover(a); return; }
      if (a.owner?.kind === "task") {
        if (a.hold?.kind === "stopped") return;
        // A stopped PR is never closed for its task (lifecycle keeps its bookkeeping all the same).
        if (work && await lifecycle(a, view, pr, work, ctx.opener!, ctx.newer, isStopped(repo, view, a))) return;
        // A done task starts nothing new (its leftover PR waits for its close); a merge of it its task filed itself is left to run.
        if (work?.status === "done") return;
        const own = new Set([a.merge?.record, (a as Kept & { queue?: { record: string } }).queue?.record].filter(Boolean).map(String));
        const live = (work?.records ?? []).filter((r: Json) => ["github.merge", "github.enqueue"].includes(r.kind) && ["review", "owner", "approved", "claimed"].includes(r.state) && (r.args?.prs ?? [r.args ?? {}]).some((p: Json) => String(p.repo).toLowerCase() === repo.toLowerCase() && p.number === view.number));
        // Ship's own record the kernel filed again (a stale close) is still Ship's: its successor is no one else's merge.
        if (live.some((r: Json) => !own.has(String(r.id)))) for (const id of [...own]) own.add((await current(o.kernel, id).catch(() => ({ id }))).id);
        if (live.some((r: Json) => !own.has(String(r.id)))) return;
      } else if (a.task && !a.hold) {
        // A ship task cancelled outside a wake ends the adoption (a hold): never a close of the PR or a touch of its ref.
        const w = await o.kernel.call("GET", `/v1/work?task=${encodeURIComponent(a.task)}`).catch(() => undefined);
        if (w?.status === "cancelled") { handBack(o.state, repo, pr.number, "its task was cancelled"); return; }
      }
      const recovery = await recover(a);
      a = o.state.get(repo, pr.number) as Kept;
      // A parent recorded before stays the parent while the branch now only feeds another base (a backport): once it merged into
      // the default branch, the child follows it there.
      if (ctx.stackedOn && a.stack && a.stack.number !== ctx.stackedOn.number && ctx.stackedOn.base !== main.name) ctx = { ...ctx, stackedOn: undefined };
      // A stack waits on the PR whose branch is its base (decide says so); once that merged it is retargeted onto the default branch, brought up to date, and takes the normal path. The relation is kept whatever holds the PR.
      if (ctx.stackedOn && (a.stack?.number !== ctx.stackedOn.number || a.stack.branch !== view.base)) { a = { ...a, stack: { number: ctx.stackedOn.number, branch: view.base } }; o.state.put(a); }
      // A stalled hold is round()'s to clear: on a new head, or, for one the gate's decision made, once it decides otherwise (this
      // pass's decision is read below). Any other hold, or a pause, only retries a report that failed.
      const resumes = a.hold?.kind === "stalled" && !!a.counters && (a.counters.head !== view.head || a.hold.onChange === true);
      if ((a.hold && !resumes) || o.paused()) { await retryReport(rounds, a, view); return; }
      const stopped = isStopped(repo, view, a);
      if (stopped) eligible.get(repo.toLowerCase())?.delete(pr.number);
      if (!stopped && !ctx.stackedOn && a.stack && a.stack.branch === view.base && view.base !== main.name && await retargeted(a, view, main.name)) return;
      // A stack that reached the default branch (ship's retarget, or GitHub's own once the parent's branch was deleted): its base
      // is merged in first, a new head code review reviews whole; nothing moves on the old head. A conflict goes to the repair.
      if (!stopped && a.stack && view.base === main.name) {
        if (a.stack.landed === undefined) {
          try { await rounds.updateBranch(repo, view.number, view.head); }
          catch (e) {
            const why = String((e as Error).message);
            // A conflict goes to the repair; nothing new to bring in means it already has the base: either way the normal path runs.
            if (/: 422\b/.test(why) && /conflict|no new commits|up to date/i.test(why)) { const { stack: _, ...rest } = a; a = rest as Kept; o.state.put(a); }
            else { await round(rounds, view, { do: "stall", why: `GitHub refused to bring \`${main.name}\` into it after its retarget: ${why.slice(0, 200)}` }); return; }
          }
          if (a.stack) { a = await report(rounds, a, view, { kind: "active", text: UPDATED.stacked(main.name) }); o.state.put({ ...a, stack: { ...a.stack, landed: view.head } }); return; }
        // The new head is being made: nothing moves on the old one. A report the landing asked for that failed to post is retried
        // here, so the update is still explained after the awaiting passes that skip the round.
        } else if (a.stack.landed === view.head) { if (a.reportStale) await retryReport(rounds, a, view); return; }
        else { const { stack: _, ...rest } = a; a = rest as Kept; o.state.put(a); }
      }
      const cs = o.settings(repo);
      const commentsFor = cs?.fix.includes("review") ? { since: a.trigger.at, ...(a.owner?.kind === "task" || view.authorBot ? {} : { author: view.author }) } : undefined;
      // Kept for github's recheck right before ship's approve, enqueue or merge executes (/v1/generation).
      if (JSON.stringify(a.commentsFor) !== JSON.stringify(commentsFor)) { const { commentsFor: _, ...rest } = a; a = (commentsFor ? { ...rest, commentsFor } : rest) as Kept; o.state.put(a); }
      const v = await o.decision(repo, pr.number, view.head, { pr, main, ...(ctx.stackedOn ? { stackedOn: ctx.stackedOn.number } : {}), ...(commentsFor ? { comments: { ...commentsFor, ...(cs!.ignore_authors.length ? { ignore: cs!.ignore_authors } : {}) } } : {}) });
      // Red checks whose jobs never started are being re-run (ci-recover.ts): no fix is asked for a failure CI never ran.
      if (v.do === "fix_ci" && recovery?.envRed) Object.assign(v, { do: "wait", why: "re-running required checks whose jobs never started" });
      // A required job red at this head is re-run once before the task is woken to fix it (ci-recover.ts rerunRed): a flake is no fix.
      else if (v.do === "fix_ci" && recovery && o.settings(repo)?.fix.includes("ci") && await ctx.rerunRed?.()) Object.assign(v, { do: "wait", why: "re-running a red required check once before asking for a fix" });
      // A check run still pending well after its job finished and was re-run: no push fixes it, so its owner is told once per head.
      if (recovery?.wedgedDue && v.do === "wait" && /still running on its head/.test(v.why ?? "") && a.wedgedTold !== view.head) {
        const how = recovery.wedgedDue === "accepted" ? "after its Actions job completed and the job had been re-run" : "after its Actions job completed, and the request to re-run the job was refused";
        await tell(rounds, a, view, `${view.url}'s check run is still \`in_progress\` at \`${view.head}\` ${how}, and the merge gate is held by it: this head cannot merge. A push does not fix it. Leave the head alone and report the wedged check run to the owner, or wait for a re-run to repost it; \`gh pr checks ${view.url}\` names it.`, `wedged.${view.head.slice(0, 12)}`);
        o.log("wedged check run reported", { pr: view.url, head: view.head });
        a = { ...a, wedgedTold: view.head };
        o.state.put(a);
      }
      // The head's risk tier, read for every PR (the merge is per tier): a head not classified yet waits at approve, enqueue and merge alike; never guessed.
      const s = o.settings(repo);
      // A verdict that can't be read (code review down) is a head not classified: this PR waits, the others' rounds go on.
      const verdict = s ? await o.effects.verdict(repo, pr.number, view.head, { base: view.base, association: String(pr.authorAssociation ?? "") }).catch((e: Error) => { o.log("code review's verdict unreadable", { pr: view.url, err: String(e.message).slice(0, 200) }); return { verdict: "wait", reasons: [], tier: { state: "pending" } } as Verdict; }) : undefined;
      const risk: Risk | undefined = s && verdict ? riskOf(s, verdict) : undefined;
      if (risk?.state === "pending" && ["approve", "enqueue", "merge"].includes(v.do)) Object.assign(v, { do: "wait", why: risk.why });
      const approval = v.approval && s && verdict && risk && risk.approve !== "off" && main.oid ? await approvalOf(s, view, main.oid, verdict) : undefined;
      if (canApprove(approval)) Object.assign(v, { do: "approve", why: "ready, and no approval on its head yet" });
      // Red on the base too: the same check names red on the default branch's head, judged as the gate reads a head (a run an edit superseded is not red).
      const onBase = new Set(latestChecks(namedChecks(main.rollup)).filter((c) => !c.ok && !c.pending).map((c) => c.name));
      // Every name red on the head, the aggregate's roll-up included: a repo requiring only `ci-required` would otherwise hand an advisory base-red name to the title-only test unmatched.
      const red = [...new Set([...(v.failing ?? []), ...(v.redChecks ?? []), ...(v.groupFailing ?? [])])];
      // Every red name on this head, required or not: a code check red beside `ci-required` keeps the commit instruction, base-red or not.
      const redAtHead = [...new Set([...(v.failing ?? []), ...(v.redChecks ?? [])])];
      // Red while behind a green base: round() has GitHub update the branch once at this head before asking for a fix.
      const behindGreen = v.do === "fix_ci" && main.rollup?.state === "SUCCESS" && main.oid && a.counters?.updated !== view.head
        ? Number((await o.gh("GET", `/repos/${repo}/compare/${main.oid}...${view.head}`)).body?.behind_by) > 0 : false;
      await round(rounds, view, { do: v.do, ...(v.why ? { why: v.why } : {}) }, { decided: true, dirty: !!v.dirty, front: front(repo, pr.number, open), queue: !!v.queue, failing: v.failing ?? [], ...(redAtHead.length ? { redChecks: redAtHead } : {}), groupFailing: v.groupFailing ?? [], onBase: red.filter((n) => onBase.has(n)), ...(approval ? { approval } : {}), ...(risk ? { risk } : {}), ...(v.findingsKey ? { findingsKey: v.findingsKey } : {}), ...(v.memberComments?.length ? { memberComments: v.memberComments } : {}), ...(behindGreen ? { behindGreen } : {}) });
    },
    async gone(repo: string, defaultBranch: string, open: Set<number>) {
      for (const a of o.state.all() as Kept[]) {
        if (a.repo.toLowerCase() !== repo.toLowerCase() || open.has(a.number) || (ended(a) && a.tasksClosed)) continue;
        // An adoption that ended before its tasks were settled: its `holder` says which tasks to close, so no PR read is needed; `lastRound` says merged or closed.
        if (ended(a)) {
          const url = `https://github.com/${repo}/pull/${a.number}`;
          // A queued merge's base is only known from the PR: one into another base is a person's to judge.
          if (a.queue) {
            const q = await o.gh("GET", `/repos/${repo}/pulls/${a.number}`);
            if (q.status >= 300) continue;
            if (q.body?.merged_at && q.body?.base?.ref !== a.queue.base) { o.state.put({ ...a, tasksClosed: true }); continue; }
          }
          await settle(a, url, a.counters?.lastRound === "closed"
            ? `${url} was closed, so ship stopped working on it.`
            : `${url} is merged.`);
          continue;
        }
        const r = await o.gh("GET", `/repos/${repo}/pulls/${a.number}`);
        if (r.status >= 300) continue;
        // A held adoption is still finished when someone merges its PR (round closes the hand-off's task). A closed one is handed
        // back (when it isn't held already) and never read again: `lastRound` "closed" ends it, whatever its hold.
        if (!r.body?.merged_at) {
          if (r.body?.state !== "closed") continue;
          if (!a.hold) handBack(o.state, repo, a.number, "its PR was closed");
          const b = o.state.get(repo, a.number) as Kept;
          const url = String(r.body.html_url ?? `https://github.com/${repo}/pull/${a.number}`);
          // The tasks a close leaves are queued the way a hand-back does, and closed now (a refusal is kept for the next pass,
          // which `gone` reads again although the record has ended).
          const endedRecord: Kept = { ...b, counters: { ...(b.counters ?? { head: "", wakes: 0, rounds: 0, ci: 0, review: 0, red: {} }), lastRound: "closed" } };
          o.state.put(endedRecord);
          await settle(endedRecord, url, `${url} was closed, so ship stopped working on it.`);
          continue;
        }
        const view: PrView = { repo, number: a.number, url: String(r.body.html_url), head: String(r.body.head?.sha), base: String(r.body.base?.ref), defaultBranch, author: String(r.body.user?.login ?? ""), authorBot: r.body.user?.type !== "User", fork: false, canModify: false, draft: false, state: "merged", labels: [], assignees: [], events: [] };
        await round(rounds, view, { do: "done" }).catch((e) => o.log("landed round failed", { pr: view.url, err: String((e as Error).message).slice(0, 200) }));
      }
    },
  };
}
