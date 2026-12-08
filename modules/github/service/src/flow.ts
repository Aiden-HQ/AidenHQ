// Flow facts from the code host (docs/design/flow.md, module.yaml `facts:`): PRs, CI per head, merge-queue waits and merges, and the churn of merged code. Facts go to the kernel through the one fact emitter and never block or fail the action they describe; an id is type, subject and version, so a re-send, a restart or the backfill never records one twice.
// Subjects: pr:<repo>#<n>, CI per head pr:<repo>#<n>@<head>, issue:<repo>#<n> (repos lower case); `task` is the task that opened the PR (pr-tasks.ts notePrTask); every `at` is UTC with a Z.
// `author_kind`: "agent" for an object in AidenHQ's records (the kernel's /v1/objects) or, when records are gone, one whose text carries the AidenHQ footer or whose head commit carries the AidenHQ trailer (the fleet acts as the owner's login, so the login tells nothing; the markers are forgeable, which is fine: attribution carries no authority); "owner" for the owner's login without them, an OWNER, MEMBER or COLLABORATOR association, or write on the repo (a private org member shows as CONTRIBUTOR); "outside" otherwise. A push (`pr.pushed`, version = the new head) is a head change after the PR opened.
// The churn pass (every 15 minutes on the feed's scheduler, feed.ts; a cursor per repo in the data dir) reads merged commits from the cache clone, never the GitHub API. The first pass also runs the GitHub backfill once (no route, no button): managed repos' history through the API within the owner's rate budget, stopping when little is left and continuing next pass; done is recorded in the data dir.
// Live PR and issue facts come from the feed's events (feed.ts's in-process hook, `observe`) with the backfill's ids, so a repeat records once.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { churnFromGit, DEFAULT_CHURN_EXCLUDE } from "@aidenhq/sdk/churn";
import { factEmitter, kernelClient, type FactIn, type KernelError } from "@aidenhq/sdk/kernel-client";
import { hasFooter, hasTrailer } from "@aidenhq/sdk/attribution";
import type { Hook } from "./feed.ts";
import { contextChecks, gateJudged, judgedChecks, latestChecks, namedChecks } from "./aidenhq-sdk/checks.ts";

type Json = any;
type Gh = (method: string, path: string, o?: { etag?: string }) => Promise<{ status: number; body: any; headers?: Headers }>;
const WINDOW_DAYS = 30;
const DAY = 86_400_000;
/** The backfill pauses below this share of the hourly budget, before the limiter's 20% reserve holds every background call. */
const LOW_SHARE = 0.25;
/** issue.opened carries the author and title from this version on (the id is type, subject and version, so a re-run records them). */
const OPENED_VERSION = "2";
/** pr.opened's: v3 classes a private org member with write as the owner. */
const PR_OPENED_VERSION = "3";
/** The backfill runs again when this changes (v2: authors, titles, pushes, closes, CI per head; v3: owners by write access, merges since v2). */
const BACKFILL_VERSION = 3;
const WRITERS = new Set(["admin", "maintain", "write"]);
const MAX_COMMITS = 60;
export const utc = (at: string | number | Date): string => new Date(at).toISOString();
/** A GitHub login as bots appear in REST (`slug[bot]`), GraphQL (`slug`) and gh (`app/slug`): one lower-case name. */
const login = (l?: string | null) => String(l ?? "").toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
export type Kind = "agent" | "owner" | "outside";
const prSubject = (repo: string, n: number | string) => `pr:${repo.toLowerCase()}#${n}`;
const issueSubject = (repo: string, n: number) => `issue:${repo.toLowerCase()}#${n}`;
const readJson = (f: string, empty: Json): Json => { try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : empty; } catch { return empty; } };
/** A state file written whole: tmp then rename, so a crash never leaves half a file. */
const writeJson = (f: string, v: Json) => { writeFileSync(`${f}.tmp`, JSON.stringify(v)); renameSync(`${f}.tmp`, f); };
export const waitReason = (key: string): string => (key === "review" ? "code_review" : key === "retry" || key === "error" || key === "put" ? "retry" : "checks");
export function revertOf(repo: string, title: string, body: string): { of_pr?: string; of_sha?: string } | undefined {
  if (!/^Revert\b/i.test(title)) return undefined;
  const pr = /Reverts\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/i.exec(body);
  const sha = /This reverts commit ([0-9a-f]{40})/i.exec(body)?.[1];
  const r = { ...(pr ? { of_pr: `${(pr[1] ?? repo).toLowerCase()}#${pr[2]}` } : {}), ...(sha ? { of_sha: sha } : {}) };
  return Object.keys(r).length ? r : undefined;
}

type FlowDeps = {
  kernelUrl: string; key: string; cacheDir: string; log: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => Date;
  repos?: () => Promise<string[]>;
  gh?: Gh;
  self?: () => Promise<string | undefined>;
  bot?: () => Promise<string | undefined>;
  ours?: (ref: string) => Promise<boolean>;
  fetchDefault?: (repo: string) => Promise<{ dir: string; sha: string }>;
  git?: (dir: string, args: string[]) => Promise<string>;
};

export function createFlow(d: FlowDeps) {
  const now = d.now ?? (() => new Date());
  const client = kernelClient(d.kernelUrl, d.key);
  const emitter = factEmitter(client, d.log);
  const prTasks = () => readJson(join(d.cacheDir, "pr-tasks.json"), {});
  const taskOf = (repo: string, n: number | string) => (prTasks()[`https://github.com/${repo}/pull/${n}`.toLowerCase()]?.task as string | undefined) ?? null;
  // The owner's backfill sends its facts straight to the kernel in batches (it stops and says so on a failure); every other fact queues.
  const emit = (x: FactIn) => { const y = { ...x, at: utc(x.at) }; return y.source === "backfill" ? backfillSend(y) : emitter.emit(y); };
  let selfName: string | undefined;
  const writers = new Map<string, { write: boolean; at: number }>();
  /** Whether `who` has write on `repo` (one read per repo and author an hour, so a revoked grant lapses; a failed read is asked again next time). */
  async function canWrite(repo: string, who: string): Promise<boolean> {
    const k = `${repo.toLowerCase()} ${who.toLowerCase()}`;
    if (!writers.has(k) || Date.now() - writers.get(k)!.at > 60 * 60_000) {
      // ignore: a failed read reads as none
      const r = await d.gh!("GET", `/repos/${repo}/collaborators/${encodeURIComponent(who)}/permission`).catch(() => undefined);
      if (!r || r.status >= 300) return false;
      writers.set(k, { write: WRITERS.has(String(r.body?.permission)), at: Date.now() });
    }
    return writers.get(k)!.write;
  }
  /** Whether `who` is our App's bot by its REST login (`<slug>[bot]`: no person's login has brackets). A bare GraphQL login never counts: a person may hold the slug. */
  async function isBot(who?: string | null): Promise<boolean> {
    // ignore: a failed read reads as none
    const bot = String((await d.bot?.().catch(() => undefined)) ?? "").toLowerCase();
    return Boolean(bot.endsWith("[bot]") && String(who ?? "").toLowerCase() === bot);
  }
  async function isMember(who?: string | null, association?: string | null, repo?: string): Promise<boolean> {
    // A failed lookup is retried at the next author.
    // ignore: a failed read reads as none
    if (!selfName) selfName = login(await d.self?.().catch(() => undefined));
    if (login(who) && login(who) === selfName) return true;
    if (await isBot(who)) return true;
    if (["OWNER", "MEMBER", "COLLABORATOR"].includes(String(association ?? "").toUpperCase())) return true;
    return Boolean(repo && who && d.gh && (await canWrite(repo, String(who))));
  }
  /** Who an author is: agent when the object is in our records or carries our marks (`seen`: its number, text and head commit message, where known), else owner, else outside (see the header). */
  async function kindOf(who?: string | null, association?: string | null, repo?: string, seen: { number?: number; body?: string; message?: string } = {}): Promise<Kind> {
    if (repo && seen.number && (await d.ours?.(`github:${repo.toLowerCase()}#${seen.number}`).catch(() => false))) return "agent";
    if (hasFooter(String(seen.body ?? "")) || hasTrailer(String(seen.message ?? ""))) return "agent";
    if (await isBot(who)) return "agent";
    return (await isMember(who, association, repo)) ? "owner" : "outside";
  }
  const authored = async (who?: string | null, association?: string | null, repo?: string, seen?: { number?: number; body?: string; message?: string }) => ({ author: who ? String(who) : "ghost", author_kind: await kindOf(who, association, repo, seen) });

  const f = {
    emit, flush: emitter.flush, stop: emitter.stop, taskOf,
    kindOf, isMember, authored,
    opened: (repo: string, n: number, head: string, branch: string, at = now().toISOString(), task = taskOf(repo, n), source?: "backfill", extra: Json = {}) =>
      emit({ type: "pr.opened", subject: prSubject(repo, n), version: PR_OPENED_VERSION, at, task, data: { repo: repo.toLowerCase(), number: n, head, branch, ...extra }, ...(source ? { source } : {}) }),
    pushed: (repo: string, n: number, head: string, before: string, forced: boolean, author: string, at = now().toISOString(), task = taskOf(repo, n), source?: "backfill") =>
      emit({ type: "pr.pushed", subject: prSubject(repo, n), version: head, at, task, data: { head, before, forced, author }, ...(source ? { source } : {}) }),
    // Versioned by the close's own time, not the head: a PR closed unmerged, reopened without a new commit and closed again is two
    // closes, and keying both on the head would drop the second as a duplicate, so a wait armed in between saw nothing. The time is
    // GitHub's to the second (the feed's snapshot and its issue-events scan agree on it), so one occurrence is one version however it
    // was read (the same second, no milliseconds).
    closed: (repo: string, n: number, head: string, at = now().toISOString(), task = taskOf(repo, n), source?: "backfill") =>
      emit({ type: "pr.closed", subject: prSubject(repo, n), version: String(at).replace(/\.\d{3}Z$/, "Z"), at: String(at).replace(/\.\d{3}Z$/, "Z"), task, data: { merged: false, head }, ...(source ? { source } : {}) }),
    checksStarted: (repo: string, n: number, head: string, at = now().toISOString(), task = taskOf(repo, n), source?: "backfill") =>
      emit({ type: "pr.checks_started", subject: `${prSubject(repo, n)}@${head}`, version: `${head}:1`, at, task, data: { head }, ...(source ? { source } : {}) }),
    checksCompleted: (repo: string, n: number, head: string, failed: string[], at = now().toISOString(), task = taskOf(repo, n), source?: "backfill") =>
      emit({ type: "pr.checks_completed", subject: `${prSubject(repo, n)}@${head}`, version: `${head}:1`, at, task, data: { head, conclusion: failed.length ? "failure" : "success", failed }, ...(source ? { source } : {}) }),
    merged: (repo: string, n: number, head: string, sha: string, at = now().toISOString(), title = "", body = "", task = taskOf(repo, n), source?: "backfill") => {
      emit({ type: "pr.merged", subject: prSubject(repo, n), version: head, at, task, data: { sha, head }, ...(source ? { source } : {}) });
      const rv = revertOf(repo, title, body);
      if (rv) emit({ type: "pr.reverted", subject: prSubject(repo, n), version: head, at, task, data: rv, ...(source ? { source } : {}) });
    },
    issueOpened: (repo: string, i: { number: number; created_at: string; labels: string[]; state: string; author: string; author_kind: Kind }, source?: "backfill") =>
      emit({ type: "issue.opened", subject: issueSubject(repo, i.number), version: OPENED_VERSION, at: i.created_at, task: null, data: { repo: repo.toLowerCase(), number: i.number, labels: i.labels, state: i.state, author: i.author, author_kind: i.author_kind }, ...(source ? { source } : {}) }),
    issueClosed: (repo: string, n: number, at: string, stateReason: string | null, merged = false, source?: "backfill") =>
      emit({ type: "issue.closed", subject: issueSubject(repo, n), version: String(at), at, task: null, data: { repo: repo.toLowerCase(), number: n, state_reason: stateReason, merged }, ...(source ? { source } : {}) }),
    issueLabeled: (repo: string, n: number, eventId: string | number, label: string, by: string, at: string, source?: "backfill") =>
      emit({ type: "issue.labeled", subject: issueSubject(repo, n), version: `${OPENED_VERSION}:${eventId}`, at, task: null, data: { label, by }, ...(source ? { source } : {}) }),
    waiting: (repo: string, n: number, reason: string, since: string) => emit({ type: "work.waiting", subject: prSubject(repo, n), version: since, at: since, task: taskOf(repo, n), data: { reason } }),
    resumed: (repo: string, n: number, reason: string, since: string, at = now().toISOString()) => emit({ type: "work.resumed", subject: prSubject(repo, n), version: since, at, task: taskOf(repo, n), data: { reason } }),
  };

  const cursorFile = join(d.cacheDir, "churn.json");
  const exclude = DEFAULT_CHURN_EXCLUDE;
  /** One repo's churn from its default branch's merged commits (a squash or merge commit whose subject names its PR): everything on a first pass, later the last window before the cursor so lines added shortly before keep their owner. Facts only for PRs merged after the cursor, or every one with `all` (the backfill). Returns the facts emitted. */
  async function churnRepo(repo: string, { all = false, source }: { all?: boolean; source?: "backfill" } = {}): Promise<number> {
    if (!d.fetchDefault || !d.git) return 0;
    const state = readJson(cursorFile, {});
    const cursor = all ? "" : String(state[repo.toLowerCase()] ?? "");
    const { dir, sha } = await d.fetchDefault(repo);
    const slug = repo.toLowerCase();
    const num = (pr: string) => Number(pr.slice(pr.lastIndexOf("#") + 1));
    const out = await churnFromGit((args) => d.git!(dir, args), {
      rev: sha, cursor: cursor || undefined, windowDays: WINDOW_DAYS, exclude,
      prOf: (subject) => { const n = /\(#(\d+)\)\s*$/.exec(subject)?.[1] ?? /^Merge pull request #(\d+)/.exec(subject)?.[1]; return n ? `${slug}#${n}` : undefined; },
      onError: (commit, e) => d.log("churn: a commit's diff couldn't be read", { repo, commit, err: String((e as Error)?.message ?? e).slice(0, 200) }),
    });
    // Sent straight to the kernel, and the cursor moves only once it took them (a restart or a refusal must not lose them).
    const facts: FactIn[] = [];
    const put = (x: FactIn) => { const y = { ...x, at: utc(x.at), ...(source ? { source } : {}) }; facts.push(y); if (source) status.emitted++; };
    for (const [pr, lines] of Object.entries(out.added)) {
      const at = out.mergedAt.get(pr)!;
      if (lines && out.fresh(at)) put({ type: "code.added", subject: prSubject(repo, num(pr)), version: "1", at, task: taskOf(repo, num(pr)), data: { pr, lines } });
    }
    for (const r of out.rewritten) {
      const at = out.mergedAt.get(r.by_pr)!;
      if (out.fresh(at)) put({ type: "code.rewritten", subject: prSubject(repo, num(r.pr)), version: r.by_pr, at, task: taskOf(repo, num(r.pr)), data: r });
    }
    await postFacts(facts);
    if (out.last) writeJson(cursorFile, { ...readJson(cursorFile, {}), [slug]: out.last });
    return facts.length;
  }
  let churning = false;
  async function churnPass() {
    if (churning || !d.repos) return;
    churning = true;
    try {
      await backfill();
      for (const repo of await d.repos()) await churnRepo(repo).catch((e) => d.log("churn pass failed", { repo, err: String(e?.message ?? e).slice(0, 300) }));
    } finally { churning = false; }
  }

  type Status = { state: "idle" | "running" | "paused" | "done" | "failed"; repo?: string; emitted: number; message?: string };
  const progressFile = join(d.cacheDir, "backfill.json");
  // A recorded backfill of an older version starts over (its facts are idempotent: the new ones record, the old ones don't repeat).
  const savedProgress = () => { const j = readJson(progressFile, {}); return j.version === BACKFILL_VERSION ? j : {}; };
  let status: Status = savedProgress().status ?? { state: "idle", emitted: 0 };
  if (status.state === "running") status = { ...status, state: "paused", message: "the service restarted: it goes on at the next pass" };
  let buffer: FactIn[] = [];
  /** One batch to the kernel. A refusal (4xx; not a sign-in, missing route, rate limit or timeout) splits the batch to find the fact it won't take, which is dropped and logged, so one bad fact never wedges the rest; anything else throws and the caller retries later. */
  async function postBatch(batch: FactIn[]): Promise<void> {
    try {
      await client.call("POST", "/v1/facts", { facts: batch });
    } catch (e) {
      const status = (e as KernelError).status;
      if (!(status >= 400 && status < 500) || [401, 404, 408, 429].includes(status)) throw e; // those can clear on a retry; facts' ids are deterministic, so resending is harmless
      if (batch.length > 1) { const mid = batch.length >> 1; await postBatch(batch.slice(0, mid)); return postBatch(batch.slice(mid)); }
      d.log("facts: the kernel refused a fact, dropped", { status, type: batch[0]!.type, subject: batch[0]!.subject, error: String((e as Error).message).slice(0, 200) });
    }
  }
  async function postFacts(facts: FactIn[]) { for (let i = 0; i < facts.length; i += 500) await postBatch(facts.slice(i, i + 500)); }
  async function backfillFlush() {
    while (buffer.length) {
      const batch = buffer.slice(0, 500);
      await postBatch(batch);
      buffer = buffer.slice(batch.length);
    }
  }
  function backfillSend(x: FactIn) { buffer.push({ ...x, source: "backfill" }); status.emitted++; }
  class Paused extends Error {}
  let lowBudget = "";
  async function gh(repo: string, path: string): Promise<Json> {
    const r = await d.gh!("GET", path).catch((e: { need?: { cause?: string } }) => { throw e?.need?.cause === "rate_limited" ? new Paused("GitHub's rate limit") : e; });
    if (r.status === 410) return { ...r, body: [] }; // issues disabled on the repo: nothing to read
    if (r.status >= 300) throw new Error(`GitHub GET ${path.split("?")[0]}: ${r.status} ${r.body?.message ?? ""}`.trim());
    const remaining = Number(r.headers?.get("x-ratelimit-remaining")), limit = Number(r.headers?.get("x-ratelimit-limit"));
    if (limit > 0 && remaining < limit * LOW_SHARE) lowBudget = `GitHub's rate limit is nearly used (${remaining} left)`;
    return r;
  }
  /** Every page of a list (100 a page), `each` per item; stops with Paused when the budget is low. `afterPage` runs once a page's
   * facts are taken (never when the flush is refused), so a caller records its checkpoint after every accepted page. */
  async function pages(repo: string, path: string, each: (item: Json) => Promise<void> | void, afterPage?: () => void) {
    for (let page = 1; ; page++) {
      const r = await gh(repo, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = Array.isArray(r.body) ? r.body : (r.body?.check_runs ?? []);
      for (const it of items) await each(it);
      await backfillFlush();
      afterPage?.();
      if (lowBudget) throw new Paused(lowBudget);
      if (items.length < 100) return;
    }
  }
  type Head = { sha: string; at: string; forced: boolean; author: string; starts: number[]; ends: number[]; failed: string[]; settled: boolean };
  /** A PR's heads, oldest first, from its timeline: each commit GitHub still holds check runs for, each force-push and the current head, each with its CI (check runs: started with the first, ended with the last). A commit pushed together with a later one has no runs and is no head. */
  async function headsOf(repo: string, n: number, current: string, currentAt: string): Promise<Head[]> {
    const events: Json[] = [];
    await pages(repo, `/repos/${repo}/issues/${n}/timeline`, (e) => { if (e.event === "committed" || e.event === "head_ref_force_pushed") events.push(e); });
    const by = new Map<string, Head>();
    const add = (sha: string, at: string, forced: boolean, author: string) => { if (sha && !by.has(sha)) by.set(sha, { sha, at, forced, author, starts: [], ends: [], failed: [], settled: false }); };
    for (const e of events.filter((x) => x.event === "committed").slice(0, MAX_COMMITS)) add(String(e.sha), String(e.committer?.date ?? e.author?.date ?? ""), false, String(e.author?.name ?? "ghost"));
    for (const e of events.filter((x) => x.event === "head_ref_force_pushed")) { const h = by.get(String(e.commit_id)); if (h) Object.assign(h, { at: e.created_at, forced: true, author: String(e.actor?.login ?? "ghost") }); else add(String(e.commit_id), e.created_at, true, String(e.actor?.login ?? "ghost")); }
    add(current, currentAt, false, "ghost");
    const all = [...by.values()];
    for (const h of all) {
      const runs = (await gh(repo, `/repos/${repo}/commits/${h.sha}/check-runs?per_page=100`)).body?.check_runs ?? [];
      h.starts = runs.map((r: Json) => Date.parse(r.started_at)).filter(Number.isFinite);
      h.ends = runs.map((r: Json) => Date.parse(r.completed_at));
      // The backfill judges the head exactly as the live path (ciDone) does: each name by its newest run that judged it, never a
      // superseded run's CANCELLED. A bare cancelled or skipped aggregate judged nothing, so the head is not finished as failed.
      const all = contextChecks({ contexts: { nodes: runs.map((r: Json) => ({ __typename: "CheckRun", name: r.name, databaseId: r.id, status: String(r.status ?? "").toUpperCase(), conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null, startedAt: r.started_at, completedAt: r.completed_at })) } });
      h.failed = latestChecks(judgedChecks(all)).filter((c) => !c.ok && !c.pending).map((c) => String(c.name)).slice(0, 20);
      // The fact is written only for a settled head: the same gateJudged the live path waits on (a superseded aggregate is no verdict).
      h.settled = latestChecks(judgedChecks(all)).every((c) => !c.pending) && gateJudged(all);
    }
    // Heads: a commit with CI, a force-push, the current head; a push's time is when its CI began (a commit's own date predates it).
    const heads = all.filter((h) => h.starts.length || h.forced || h.sha === current);
    for (const h of heads) if (!h.forced && h.starts.length) h.at = utc(Math.min(...h.starts));
    for (const h of heads) h.at = utc(h.at || currentAt);
    return heads.sort((a, b) => a.at.localeCompare(b.at));
  }
  // A repo's `done` marker once all of it is walked: a retry after a later repo fails skips it. A number is the marker an older
  // version wrote; nothing else in the file is one (a checkpoint is a created time and number, below).
  const FINISHED = "done";
  const LEGACY_FINISHED = Number.MAX_SAFE_INTEGER;
  /** Where a paused walk stopped: the created time of the last PR it took, and that PR's number for two created in the same second. */
  type Cursor = { at: string; n: number };
  async function backfillRepo(repo: string, done: Record<string, string | number | Cursor>) {
    if (done[repo.toLowerCase()] === FINISHED || done[repo.toLowerCase()] === LEGACY_FINISHED) return;
    status.repo = repo;
    await pages(repo, `/repos/${repo}/issues?state=all&sort=created&direction=asc`, async (i) => {
      if (i.pull_request) return;
      f.issueOpened(repo, { number: i.number, created_at: i.created_at, labels: (i.labels ?? []).map((l: Json) => String(l.name ?? l)), state: i.state, ...(await authored(i.user?.login, i.author_association, repo, { number: i.number, body: i.body })) }, "backfill");
    });
    await pages(repo, `/repos/${repo}/issues/events`, (e) => {
      if (e.event !== "labeled" || !e.issue || e.issue.pull_request) return;
      f.issueLabeled(repo, e.issue.number, e.id, String(e.label?.name ?? ""), String(e.actor?.login ?? "ghost"), e.created_at, "backfill");
    });
    const key = repo.toLowerCase();
    // The checkpoint is where the last accepted page ended, by created time first: the list is sorted by created time and PR
    // numbers are not, so a number checkpoint skips a PR that sorts after the one it names but carries a lower number (two
    // created the same second, say) — even within one uninterrupted pass. The number breaks ties within a second, so a page
    // boundary splitting two same-second PRs resumes at the right one rather than re-walking or skipping it. It is advanced only
    // once the walk's facts are accepted (below): a page whose POST /v1/facts is refused must not leave the PRs it held looking
    // done, or a restart would skip them. It is written after every accepted page too, so a pass paused between pages resumes at
    // the next page instead of re-walking the PRs the budget already paid for. An older numeric checkpoint is a number, not a
    // place, so that repo starts over; the facts are idempotent.
    const saved = done[key];
    let walked: Cursor | undefined = typeof saved === "object" && saved !== null ? saved : undefined;
    const checkpoint = () => { if (walked) done[key] = walked; writeJson(progressFile, { version: BACKFILL_VERSION, done, status }); };
    await pages(repo, `/repos/${repo}/pulls?state=all&sort=created&direction=asc`, async (p) => {
      const at = String(p.created_at ?? "");
      if (walked && (at < walked.at || (at === walked.at && p.number <= walked.n))) return;
      const head = String(p.head?.sha ?? ""), task = taskOf(repo, p.number);
      const heads = await headsOf(repo, p.number, head, p.updated_at ?? p.created_at);
      // The head the PR opened at is the first of its heads; every later one is a push.
      const first = heads[0]?.sha ?? head;
      f.opened(repo, p.number, first, String(p.head?.ref ?? ""), p.created_at, task, "backfill", { title: String(p.title ?? ""), ...(await authored(p.user?.login, p.author_association, repo, { number: p.number, body: p.body })) });
      for (const [i, h] of heads.entries()) {
        if (i) f.pushed(repo, p.number, h.sha, heads[i - 1]!.sha, h.forced, h.author, h.at, task, "backfill");
        if (!h.starts.length) continue;
        f.checksStarted(repo, p.number, h.sha, utc(Math.min(...h.starts)), task, "backfill");
        // A head whose aggregate was never settled (a superseded run's cancellation, no replacement) gets no completed fact: it is not finished as failed.
        if (h.ends.every(Number.isFinite) && h.settled) f.checksCompleted(repo, p.number, h.sha, h.failed, utc(Math.max(...h.ends)), task, "backfill");
      }
      if (p.merged_at) f.merged(repo, p.number, head, String(p.merge_commit_sha ?? ""), p.merged_at, String(p.title ?? ""), String(p.body ?? ""), task, "backfill");
      else if (p.state === "closed") f.closed(repo, p.number, head, p.closed_at ?? p.updated_at, task, "backfill");
      walked = { at: at || walked?.at || "", n: p.number };
    }, checkpoint);
    await backfillFlush();
    checkpoint();
    await churnRepo(repo, { all: true, source: "backfill" }).then(backfillFlush);
    done[key] = FINISHED;
  }
  let running: Promise<void> | undefined;
  /** The GitHub backfill, once (nothing recorded done in the data dir); idempotent, resumable after a pause. */
  function backfill(): Promise<void> {
    if (running) return running;
    if (status.state === "done" || !d.repos || !d.gh) return Promise.resolve();
    status = { state: "running", emitted: 0 };
    lowBudget = "";
    const progress = savedProgress().done ?? {};
    running = (async () => {
      try {
        const repos = await d.repos!();
        for (const repo of repos) await backfillRepo(repo, progress);
        // No repos means GitHub isn't connected yet: stay pending so the first pass after connecting runs it.
        status = { ...status, state: repos.length ? "done" : "idle", repo: undefined, message: undefined };
      } catch (e) {
        status = e instanceof Paused ? { ...status, state: "paused", message: `${e.message}: it goes on at a later pass` } : { ...status, state: "failed", message: String((e as Error).message).slice(0, 300) };
        d.log("backfill stopped", { ...status });
      } finally {
        writeJson(progressFile, { version: BACKFILL_VERSION, done: status.state === "done" ? {} : progress, status });
        running = undefined;
      }
    })();
    return running;
  }
  /** The feed's events as Flow's facts (feed.ts hooks): issues opened and labelled, PRs opened, pushed, closed or merged, and a head's CI completed (start from the feed's `started` callback; check runs newest per suite and name as the feed holds them). */
  const observe = (feed: { runs(repo: string, sha: string): { completed: string | null }[]; rollup(repo: string, sha: string): unknown }): Hook => {
  /** Once none of the head's named checks (check runs and statuses; design and code reviews left out) is pending, CI completed for each PR on it, at the later of the last run's completion and the last status's time. */
  const ciDone = (repo: string, head: string, prs: number[]) => {
    // Each name's newest judgement at the head: a cancelled run a retarget superseded is settled, not a check still running.
    const all = namedChecks(feed.rollup(repo, head));
    // A bare cancelled or skipped aggregate judged nothing and nothing finished it: CI is not over until its run reports.
    const named = latestChecks(judgedChecks(all));
    if (!named.length || named.some((c) => c.pending) || !gateJudged(all)) return;
    const statuses = ((feed.rollup(repo, head) as { contexts: { nodes: { __typename: string; context?: string; createdAt?: string }[] } }).contexts.nodes).filter((n) => n.__typename === "StatusContext" && named.some((c) => c.name === n.context));
    const ends = [...feed.runs(repo, head).map((r) => r.completed ?? ""), ...statuses.map((s) => s.createdAt ?? "")].map((v) => Date.parse(v)).filter(Number.isFinite);
    for (const pr of prs) f.checksCompleted(repo, pr, head, named.filter((c) => !c.ok).map((c) => String(c.name)).slice(0, 20), ends.length ? utc(Math.max(...ends)) : now().toISOString());
  };
  return async (e, ctx) => {
    const repo = e.resource, x = e.data ?? {}, n = Number(x.number), head = String(x.head ?? "");
    const t = now().toISOString();
    if (e.kind === "issues.opened") f.issueOpened(repo, { number: n, created_at: String(x.created_at ?? t), labels: (x.labels as string[]) ?? [], state: String(x.state ?? "open"), author: e.author ?? "ghost", author_kind: x.author_kind as Kind });
    else if (e.kind === "issues.labeled") f.issueLabeled(repo, n, e.id.replace(/^ev:/, ""), String(x.label ?? ""), String(x.actor ?? "ghost"), String(ctx.pr?.created_at ?? t));
    else if (e.kind === "issues.closed") {
      // GitHub emits issues.closed for a pull request too; the feed already turns a PR's close into pr.closed/pr.merged, so this
      // fires for an issue only — the object an `on` naming an issue is looked up as.
      if (!ctx.pr) f.issueClosed(repo, n, String(x.closed_at ?? t), typeof x.state_reason === "string" && x.state_reason ? x.state_reason : null);
    } else if (e.kind === "pull_request.opened") f.opened(repo, n, head, String(x.head_ref ?? ""), t, taskOf(repo, n), undefined, { title: String(e.text ?? "").split("\n")[0], author: e.author ?? "ghost", author_kind: x.author_kind });
    else if (e.kind === "pull_request.synchronize") {
      // The feed waits on this hook: a comparison held up by the rate-limit reserve is given 10 s, then the push counts as not forced.
      // ignore: a failed read reads as none
      const cmp = d.gh ? await Promise.race([d.gh("GET", `/repos/${repo}/compare/${x.before}...${head}`).catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 10_000, undefined).unref())]) : undefined;
      f.pushed(repo, n, head, String(x.before ?? ""), cmp && cmp.status < 300 ? !["ahead", "identical"].includes(String(cmp.body?.status)) : false, e.author ?? "ghost", t);
    } else if (e.kind === "pull_request.closed") {
      const pr = ctx.pr ?? {};
      if (pr.merged_at) f.merged(repo, n, head, String(pr.merge_commit_sha ?? ""), pr.merged_at, String(pr.title ?? ""), String(pr.body ?? ""));
      else f.closed(repo, n, head, pr.closed_at ?? t);
    } else if (e.kind === "check_run.completed" || e.kind === "status") ciDone(repo, head, (x.prs as number[]) ?? []);
    // A PR opened on a head whose CI already finished (a second PR from a green branch): no check event follows.
    if (e.kind === "pull_request.opened") ciDone(repo, head, [n]);
  };
  };
  return Object.assign(f, { churnPass, churnRepo, backfill, observe });
}
export type Flow = ReturnType<typeof createFlow>;
