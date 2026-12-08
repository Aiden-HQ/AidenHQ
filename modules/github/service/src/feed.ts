// The change feed (modules/github/README.md, "The change feed"): the one timer-driven reader of GitHub.
// Each watched repo (the managed repos, and every routine's and module's subscribed resources) is read with conditional requests
// (a 304 is free), diffed against its saved snapshot, and what changed becomes typed events: saved to an outbox in the same atomic
// write as the new snapshots (cache/feed.json), then sent to the kernel's event log (POST /v1/events, in batches) oldest first. What the
// kernel didn't answer for stays in the outbox for the next pass; an event it refused (per event) is dropped and recorded as a loss.
//
// The same events reach this process's own consumers in-process (`hooks`: Flow's facts and the release
// train), after they are saved.
//
// One scheduler runs every job, oldest due first: each repo's pass (15 s after a change or while a head's CI runs, doubling while
// quiet, at most 60 s), the
// watched set (every minute), the health runs (every 5 minutes, src_meta.ingest_run `github_feed`, `repo:<r>`), and the
// background jobs (the src_github sync and Flow's churn and backfill, every 15 minutes), which never hold up a repo's pass. A
// secondary rate limit pauses the whole scheduler until GitHub's time.
//
// A repo's first read (newly watched, or its state lost) is a baseline: snapshots recorded, nothing emitted but `github.resync`.
// A lost state file (missing where the feed ran before, its feed.started marker, or unreadable) is also recorded as a loss.
//
// This process's own writes are announced at once, not when a pass reads them back: `wrote` (each REST write with GitHub's answer:
// a PR opened or closed, a review, a comment, a status), `moved` (a branch it pushed, or GitHub moved for it) and `merged` (a PR
// its merge queue merged). Each event is built as the pass builds it and goes under the id the pass would give it, so the pass's
// later read of the same change is a duplicate the kernel drops. A merged PR's close is keyed by its merge commit, which both
// know. A head move's id is a counter: the ids own moves went under, and the last head they announced, are kept per PR (`own`)
// for the passes that read them, until a pass's snapshot reaches that head. Own events go to the kernel only; the hooks get the pass's.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { gateJudged, judgedChecks, latestChecks, namedChecks } from "./aidenhq-sdk/checks.ts";
import { sendEvents, type EventPost } from "@aidenhq/sdk/event-send";
import { isLocal } from "./plan.ts";
import type { Kind } from "./flow.ts";

type Json = any;
/** GitHub as the owner (the process's one client, background reads). */
type FeedGh = (method: string, path: string, body?: unknown, o?: { background?: boolean; etag?: string; caller?: string; deadline?: number }) => Promise<{ status: number; body: any; headers?: Headers }>;
/** JSON drops an undefined value: what the kernel validates is the rest. */
type FeedData = Record<string, string | number | boolean | null | undefined | (string | number)[]>;
/** An event as the kernel takes it (kernel/src/events.ts SourceEvent), connection "github". */
export type FeedEvent = { resource: string; id: string; kind: string; author?: string; text?: string; truncated?: boolean; labels?: string[]; bot?: boolean; url?: string; data?: FeedData };
/** What the hooks get beside an event: the closed PR as GitHub returned it (`pull_request.closed`). */
type FeedContext = { pr?: Json };
export type Hook = (e: FeedEvent, ctx: FeedContext) => void | Promise<void>;

type Pr = { n: number; head: string; base: string; base_ref: string; head_ref: string; draft: boolean; fork: boolean; title: string; body: string; author: string; association: string; labels: string[]; created_at: string; url: string; author_kind?: Kind };
/** `node`, `details` and `app` are what ship's recovery reads (checkRuns); a page kept from before they were recorded lacks them. */
type Run = { id: number; name: string; suite: number; status: string; conclusion: string | null; started: string | null; completed: string | null; node?: string; details?: string; app?: string };
type Status = { id: number; context: string; state: string; at: string };
type Review = { id: number; n: number; state: string; commit: string; at: string; author: string; url: string };
/** `oldest`: a creation-ordered page's oldest creation (scan), so a page answered 304 still says whether to read on. */
type Page = { etag: string; items: Json[]; full: boolean; oldest?: string };
type Head = { first: number; read: number; settled: boolean; started?: boolean; runs: Record<string, Run>; statuses: Record<string, Status>; reviews: Record<string, Review>; pages: Record<string, Page> };
type RepoState = {
  base: number; every: number; due: number;
  pages: Record<string, Page>; prs: Record<string, Pr>; closed: number[];
  sent: Record<string, number>; branch?: string; tip?: string; heads: Record<string, Head>;
  /** The last pass that completed; when the repo's metadata was last read. */
  okAt?: number; metaAt?: number;
};
type State = { gen: string; k: Record<string, number>; outbox: (FeedEvent & { at: number })[]; repos: Record<string, RepoState>; own: Record<string, { head: string; ids: Record<string, string>; at: number }> };
type Window = { passes: number; ok: number; sent: number; loss?: string; err?: string };

const QUICK_MS = 15_000, QUIET_MAX_MS = 60_000, SETTLED_MS = 5 * 60_000, YOUNG_MS = 10 * 60_000;
export const PAGES_MAX = 10;
/** How recent a pass (or a head's read) must be for its snapshot to stand in for a read of GitHub (openPrs, checkRuns). */
const SNAPSHOT_MS = 2 * QUIET_MAX_MS;
/** A head whose CI is still running keeps its repo read every QUICK_MS, for this long after the head was first seen (a wedged run doesn't). */
const RUNNING_MS = 30 * 60_000;
/** How late GitHub may list an item after its creation and the feed still announce it (seen: over an hour for a new issue). */
const VISIBLE_MS = 2 * 3600_000;
const KEEP_SENT_MS = 2 * 86_400_000, HEALTH_MS = 5 * 60_000, STALL_MS = 10 * 60_000, BACKGROUND_MS = 15 * 60_000, WATCH_MS = 60_000;
const TEXT_MAX = 2000;
const clip = (t: string) => (t.length > TEXT_MAX ? { text: t.slice(0, TEXT_MAX), truncated: true } : { text: t });
const short = (v: unknown) => String(v ?? "").slice(0, 200);
const bot = (login: string) => /\[bot\]$/i.test(login);

type FeedOptions = {
  gh: FeedGh; cacheDir: string;
  /** The kernel with this module's token: GET /v1/events/sources. */
  kernel: { call(method: string, path: string, body?: unknown): Promise<any> };
  /** The kernel's event calls (the shared sender, @aidenhq/sdk/event-send): POST /v1/events and the watched repos as the scope. */
  events: { post: EventPost; scope(resources: string[] | "*"): Promise<boolean> };
  /** The repos the code host manages (always watched); empty while GitHub isn't connected. */
  managed: () => Promise<string[]>;
  /** Who an author is (flow.ts kindOf). */
  kindOf: (who: string, association: string, repo: string, seen?: { number?: number; body?: string }) => Promise<Kind>;
  /** Whether GitHub says the author belongs to the repo (flow.ts isMember): identity only, never the text's marks. */
  member: (who: string, association: string, repo: string) => Promise<boolean>;
  hooks?: Hook[];
  /** A head's CI is seen started (its earliest check start), once per head: Flow's fact, while the checks still run. */
  started?: (repo: string, prs: number[], head: string, at: string) => void;
  /** One src_meta.ingest_run (SourceStore.run): `fn` answers the rows or throws the run's failure. */
  record?: (scope: string, fn: () => Promise<number>) => Promise<unknown>;
  /** Background jobs on the same scheduler, each every 15 minutes after `first` ms: never awaited by a repo's pass. A job that answers true is due again at once. */
  background?: { name: string; first: number; run: () => Promise<boolean | void> }[];
  now?: () => number; log?: (msg: string, f?: Record<string, unknown>) => void;
};

export function createFeed(o: FeedOptions) {
  const now = o.now ?? Date.now, log = o.log ?? (() => {});
  const file = join(o.cacheDir, "feed.json"), marker = join(o.cacheDir, "feed.started");
  let lost = false;
  const load = (): State => {
    try { if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")); } catch (e) { lost = true; log("feed: state unreadable, every repo starts afresh", { err: String((e as Error).message).slice(0, 200) }); }
    // A cache dir the feed already ran in (its marker) whose state file is missing: lost, not new.
    if (existsSync(marker)) lost = true;
    return { gen: randomUUID().slice(0, 8), k: {}, outbox: [], repos: {}, own: {} };
  };
  const state = load();
  state.own ??= {};
  if (!existsSync(marker)) writeFileSync(marker, new Date(now()).toISOString());
  /** A pass between installing its snapshot and queueing its events: what is saved for that repo meanwhile is the state it started from. */
  const pending = new Map<string, RepoState | undefined>();
  /** The state as saved: a repo whose pass is committing keeps its old snapshot until that pass's events are in the outbox beside it. */
  const save = () => {
    const repos = { ...state.repos };
    for (const [r, old] of pending) if (old) repos[r] = old; else delete repos[r];
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...state, repos }));
    renameSync(`${file}.tmp`, file);
  };
  const windows = new Map<string, Window>();
  const win = (repo: string) => { let w = windows.get(repo); if (!w) windows.set(repo, (w = { passes: 0, ok: 0, sent: 0 })); return w; };
  const loss = (repo: string, why: string) => { win(repo).loss ??= why; log("feed: loss", { repo, why }); };
  let watched: string[] = [];
  /** The id an in-flight pass gave a head move it read (`<repo>#<n>:<sha>`): an own move of the same head is announced under it. */
  const reading = new Map<string, string>();
  const forget = (repo: string) => { for (const k of [...reading.keys()]) if (k.startsWith(`${repo}#`)) reading.delete(k); };
  /** Writes this process made, per repo (true: they unsettle its heads), kept until a pass's new state carries them. */
  const touched = new Map<string, boolean[]>();
  const applyTouch = (rs: RepoState, heads: boolean) => {
    rs.every = QUICK_MS;
    rs.due = Math.min(rs.due, now() + QUICK_MS);
    if (heads) for (const h of Object.values(rs.heads)) h.settled = false;
  };
  let pausedUntil = 0;

  /** The next id of an inferred transition of `key` (`<repo>#<n>:head`…): unique per state file and occurrence. */
  const nextId = (key: string) => `${key}:${state.gen}.${(state.k[key] = (state.k[key] ?? 0) + 1)}`;
  /** A closed PR's id: a merge by its merge commit (what an own merge and a pass both know), any other close by GitHub's time. */
  const closedId = (repo: string, n: number, g: Json) => (g.merged_at && g.merge_commit_sha ? `${repo}#${n}:merged:${String(g.merge_commit_sha)}` : `${repo}#${n}:closed:${String(g.closed_at)}`);
  /** GitHub's canonical close time, to the second: a `PATCH …/pulls/N` answers its own `closed_at`, and the issue-events scan has the
   *  event's time. Both paths record a close under this same string, so one occurrence has one fact identity. */
  const closeStamp = (at: unknown, fallback: string) => { const s = String(at ?? ""); return /^\d{4}-\d\d-\d\dT/.test(s) ? new Date(s).toISOString().replace(/\.\d{3}Z$/, "Z") : fallback; };
  /** GitHub stamps one close twice, a second or so apart: a PR's `closed_at` and the issue event that reports it. They are one
   *  occurrence, so a close within CLOSE_SLACK of one already announced for that number is the same close, not a second one. */
  const CLOSE_SLACK = 5_000;
  const closeSeen = (rs: RepoState, n: number, at: string) => {
    const t = Date.parse(at);
    for (const k of Object.keys(rs.sent)) {
      const m = /^close:(\d+):(.+)$/.exec(k);
      if (!m || Number(m[1]) !== n) continue;
      const seen = Date.parse(m[2]!);
      if (Number.isFinite(seen) && Math.abs(seen - t) <= CLOSE_SLACK) return true;
    }
    return false;
  };

  /** One conditional GET: a 304 answers undefined. Never sleeps on a limit: a rate-limited refusal throws (the scheduler pauses). */
  async function get(path: string, etag?: string): Promise<{ body: any; etag: string } | undefined> {
    // The feed's reads skip the reserve down to a small floor (client.ts): any rate-limited refusal pauses the whole scheduler.
    const r = await o.gh("GET", path, undefined, { background: true, caller: "feed", deadline: now(), ...(etag ? { etag } : {}) });
    if (r.status === 304) return undefined;
    // A feature the repo has turned off (Issues: 410 Gone) is an empty list, not a failed pass.
    if (r.status === 410) return { body: [], etag: "" };
    if (r.status >= 300) throw new Error(`GitHub GET ${path.split("?")[0]}: ${r.status} ${String(r.body?.message ?? "").slice(0, 120)}`.trim());
    return { body: r.body, etag: r.headers?.get("etag") ?? "" };
  }
  /** A snapshot list, every page conditional on its own ETag; pages kept in `pages` (each page's items as `map` keeps them). */
  async function snapshot<T>(pages: Record<string, Page>, path: string, map: (x: Json) => T, pick: (b: Json) => Json[] = (b) => b, used?: Set<string>): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const url = `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
      used?.add(url);
      const saved = pages[url];
      const r = await get(url, saved?.etag);
      if (r) { const raw = pick(r.body) ?? []; pages[url] = { etag: r.etag, items: raw.map(map), full: raw.length >= 100 }; }
      const p = pages[url]!;
      out.push(...(p.items as T[]));
      if (!p.full) return out;
    }
  }
  /**
   * A list in creation order, newest first (no `since`: it filters on update time), from page one down to the first page whose
   * oldest creation is before `floor`, each page conditional on its own ETag: an item GitHub lists late lands on a deeper page and
   * leaves page one unchanged. Answers the items of the pages that changed (oldest first; `fresh` dedupes them) and `cut` when
   * PAGES_MAX pages ended the scan above the floor.
   */
  async function scan(rs: RepoState, used: Set<string>, path: string, floor: number): Promise<{ items: Json[]; cut: boolean }> {
    const items: Json[] = [];
    for (let page = 1; page <= PAGES_MAX; page++) {
      const url = `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
      used.add(url);
      const r = await get(url, rs.pages[url]?.etag);
      if (r) { const rows: Json[] = Array.isArray(r.body) ? r.body : []; items.push(...rows); rs.pages[url] = { etag: r.etag, items: [], full: rows.length >= 100, oldest: String(rows.at(-1)?.created_at ?? "") }; }
      const p = rs.pages[url]!;
      if (!p.full || Date.parse(p.oldest ?? "") < floor) return { items: items.reverse(), cut: false };
    }
    return { items: items.reverse(), cut: true };
  }
  /** Created at or after the repo's baseline second (GitHub's times have no milliseconds), inside the 2-day window, and never sent: a creation to announce (its key remembered). */
  const fresh = (rs: RepoState, key: string, created: string) => {
    const at = Date.parse(created);
    if (!(at >= rs.base - (rs.base % 1000) && now() - at < KEEP_SENT_MS) || rs.sent[key]) return false;
    rs.sent[key] = now();
    return true;
  };

  const prOf = (repo: string) => (p: Json): Pr => ({
    n: Number(p.number), head: String(p.head?.sha ?? ""), base: String(p.base?.sha ?? ""), base_ref: short(p.base?.ref), head_ref: short(p.head?.ref), draft: Boolean(p.draft),
    fork: String(p.head?.repo?.full_name ?? "").toLowerCase() !== repo, title: String(p.title ?? ""), body: String(p.body ?? "").slice(0, TEXT_MAX + 1),
    author: String(p.user?.login ?? "ghost"), association: String(p.author_association ?? ""), labels: (p.labels ?? []).map((l: Json) => short(l.name)).slice(0, 10), created_at: String(p.created_at ?? ""), url: String(p.html_url ?? ""),
  });
  const record = (p: Pr): FeedData => ({ number: p.n, head: p.head, base: p.base, base_ref: p.base_ref, head_ref: p.head_ref, draft: p.draft, fork: p.fork, author_kind: p.author_kind ?? "outside" });
  const reviewOf = (n: number) => (v: Json): Review => ({ id: v.id, n, state: String(v.state), commit: String(v.commit_id ?? ""), at: String(v.submitted_at ?? ""), author: String(v.user?.login ?? "ghost"), url: String(v.html_url ?? "") });
  const statusOf = (s: Json): Status => ({ id: s.id, context: short(s.context), state: String(s.state), at: String(s.created_at ?? "") });

  // Each event as a pass and an own write both build it.
  const pull = (repo: string, p: Pr) => ({ resource: repo, author: p.author, bot: bot(p.author), url: p.url, ...clip(p.title) });
  const opened = (repo: string, p: Pr): FeedEvent => ({ ...pull(repo, p), ...clip(`${p.title}\n\n${p.body}`), id: `${repo}#${p.n}:opened`, kind: "pull_request.opened", data: record(p), ...(p.labels.length ? { labels: p.labels } : {}) });
  const synchronized = (repo: string, p: Pr, before: string, id: string): FeedEvent => ({ ...pull(repo, p), id, kind: "pull_request.synchronize", data: { ...record(p), before } });
  /** `g`: the closed PR as GitHub has it (its head, merged_at, merge_commit_sha, closed_at). */
  const closed = (repo: string, p: Pr, g: Json, id: string): FeedEvent => ({ ...pull(repo, p), id, kind: "pull_request.closed", data: { ...record({ ...p, head: String(g.head?.sha ?? p.head) }), merged: Boolean(g.merged_at), merge_sha: g.merge_commit_sha ? String(g.merge_commit_sha) : null, closed_at: String(g.closed_at) } });
  const reviewed = (repo: string, v: Review): FeedEvent => ({ resource: repo, id: `review:${v.id}`, kind: "pull_request_review.submitted", author: v.author, bot: bot(v.author), url: v.url, data: { number: v.n, state: v.state, head: v.commit } });
  /** A status on `sha`, with the open PRs at that head (as `rs` has them) and the default branch when it is its tip. */
  const statused = (repo: string, rs: RepoState, sha: string, s: Status): FeedEvent => ({ resource: repo, id: `status:${s.id}`, kind: "status", data: { head: sha, context: s.context, state: s.state, prs: prsAt(rs, sha), ...tipBranch(rs, sha) } });
  const prsAt = (rs: RepoState, sha: string) => Object.values(rs.prs).filter((p) => p.head === sha).map((p) => p.n);
  const tipBranch = (rs: RepoState, sha: string) => (sha === rs.tip && rs.branch ? { branch: short(rs.branch) } : {});
  async function commented(repo: string, c: Json): Promise<FeedEvent> {
    const author = String(c.user?.login ?? "ghost"), url = String(c.html_url ?? "");
    return { resource: repo, id: `comment:${c.id}`, kind: "issue_comment.created", author, bot: bot(author), url, ...clip(String(c.body ?? "")), data: { number: Number(String(c.issue_url ?? "").split("/").pop()), pr: url.includes("/pull/"), author_kind: await o.kindOf(author, String(c.author_association ?? ""), repo, { body: c.body }), created_at: String(c.created_at) } };
  }
  async function reviewCommented(repo: string, c: Json): Promise<FeedEvent> {
    const author = String(c.user?.login ?? "ghost");
    return { resource: repo, id: `review_comment:${c.id}`, kind: "pull_request_review_comment.created", author, bot: bot(author), url: String(c.html_url ?? ""), ...clip(String(c.body ?? "")), data: { number: Number(String(c.pull_request_url ?? "").split("/").pop()), in_reply_to: c.in_reply_to_id ?? null, author_kind: await o.kindOf(author, String(c.author_association ?? ""), repo, { body: c.body }) } };
  }

  /** One repo's pass: read, diff, save (snapshots and outbox together), then the hooks see what's new. */
  async function pass(repo: string): Promise<FeedEvent[]> {
    const first = !state.repos[repo];
    // Touches made before now are in the state this pass starts from.
    touched.delete(repo);
    const t = now(), iso = new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
    // A working copy: nothing is kept unless the whole pass succeeds.
    const rs: RepoState = first
      ? { base: t, every: QUICK_MS, due: t, pages: {}, prs: {}, closed: [], sent: {}, heads: {} }
      : structuredClone(state.repos[repo]!);
    // A state from before the creation scans: its cursors go, the repo is not baselined again.
    for (const k of ["cursors", "cursorTags", "top"]) delete (rs as unknown as Record<string, unknown>)[k];
    const out: { ev: FeedEvent; ctx: FeedContext }[] = [];
    const emit = (ev: Omit<FeedEvent, "resource">, ctx: FeedContext = {}) => { if (!first) out.push({ ev: { ...ev, resource: repo }, ctx }); };
    const used = new Set<string>();
    const starts: { prs: number[]; sha: string; at: string }[] = [];

    // 1. Open PRs: new, moved, flipped, retitled, closed, reopened.
    const open = await snapshot(rs.pages, `/repos/${repo}/pulls?state=open`, prOf(repo), undefined, used);
    const was = rs.prs, now_: Record<string, Pr> = {};
    const emitClosed = (p: Pr, g: Json) => {
      const at = closeStamp(g.closed_at, iso);
      rs.sent[`close:${p.n}:${at}`] = now();
      emit(closed(repo, p, { ...g, closed_at: at }, closedId(repo, p.n, { ...g, closed_at: at })), { pr: g });
      rs.closed = [...rs.closed, p.n].slice(-200);
    };
    for (const p of open) {
      const before = was[p.n];
      p.author_kind = before?.author_kind ?? (await o.kindOf(p.author, p.association, repo, { number: p.n, body: p.body }));
      now_[p.n] = p;
      const base = pull(repo, p);
      if (!before) {
        const reopened = rs.closed.includes(p.n);
        if (reopened) emit({ ...base, id: nextId(`${repo}#${p.n}:reopened`), kind: "pull_request.reopened", data: record(p) });
        else emit(opened(repo, p));
        rs.closed = rs.closed.filter((n) => n !== p.n);
        continue;
      }
      if (before.head !== p.head) {
        const id = state.own[`${repo}#${p.n}`]?.ids[p.head] ?? nextId(`${repo}#${p.n}:head`);
        reading.set(`${repo}#${p.n}:${p.head}`, id);
        emit(synchronized(repo, p, before.head, id));
      }
      if (before.draft !== p.draft) emit({ ...base, id: nextId(`${repo}#${p.n}:draft`), kind: p.draft ? "pull_request.converted_to_draft" : "pull_request.ready_for_review", data: record(p) });
      if (before.title !== p.title || before.base_ref !== p.base_ref) emit({ ...base, id: nextId(`${repo}#${p.n}:${before.title !== p.title ? "title" : "base"}`), kind: "pull_request.edited", data: record(p) });
    }
    for (const [n, p] of Object.entries(was)) {
      if (now_[n]) continue;
      const g = await get(`/repos/${repo}/pulls/${n}`);
      // Missing from the open list but still open (the list shifted between pages): kept, never a false close.
      if (g?.body?.state !== "closed") { now_[n] = p; continue; }
      emitClosed(p, g.body);
    }
    rs.prs = now_;

    // 2-5. Creations, read back to the last completed pass minus VISIBLE_MS (a baseline: page one only), never past the 2-day window.
    const lookback = (rs.okAt ?? rs.base) - VISIBLE_MS;
    if (!first && lookback < t - KEEP_SENT_MS) loss(repo, "no pass completed for over 2 days: creations older than that were not announced");
    const floor = Math.max(rs.base - (rs.base % 1000), lookback, t - KEEP_SENT_MS);
    const creations = async (what: string, path: string) => {
      const r = await scan(rs, used, path, floor);
      if (r.cut) loss(repo, `over ${PAGES_MAX} pages of ${what} since the last pass: older ones may not have been announced`);
      return r.items;
    };

    // 2. Issues opened (the list holds PRs too; they come from the snapshot above). The state is GitHub's now: one closed before it was listed is not new work.
    for (const i of await creations("issues", `/repos/${repo}/issues?state=all&sort=created&direction=desc`)) {
      if (i.pull_request || !fresh(rs, `issue:${i.id}`, i.created_at)) continue;
      const author = String(i.user?.login ?? "ghost"), labels = (i.labels ?? []).map((l: Json) => short(l.name)).slice(0, 10);
      const author_kind = await o.kindOf(author, String(i.author_association ?? ""), repo, { number: i.number, body: i.body });
      const member = await o.member(author, String(i.author_association ?? ""), repo);
      emit({ id: `${repo}#${i.number}:opened`, kind: "issues.opened", author, bot: bot(author), url: String(i.html_url ?? ""), ...clip(`${i.title ?? ""}\n\n${i.body ?? ""}`), ...(labels.length ? { labels } : {}), data: { number: i.number, author_kind, member, created_at: String(i.created_at), labels, state: short(i.state) } });
    }

    // 3. Issue events (newest first by nature).
    for (const e of await creations("issue events", `/repos/${repo}/issues/events`)) {
      if (!fresh(rs, `ev:${e.id}`, String(e.created_at))) continue;
      const pr = Boolean(e.issue?.pull_request), n = Number(e.issue?.number), actor = String(e.actor?.login ?? "ghost");
      const base = { id: `ev:${e.id}`, author: actor, bot: bot(actor), url: String(e.issue?.html_url ?? "") };
      if (e.event === "labeled" || e.event === "unlabeled") emit({ ...base, kind: `${pr ? "pull_request" : "issues"}.${e.event}`, data: { number: n, label: short(e.label?.name), actor } }, { pr: e });
      else if (e.event === "closed" && pr) {
        // Every close event is its own occurrence, and the event's `created_at` is the close's canonical time: a PR closed,
        // reopened and closed again between two polls is two closes, and one now open again still closed once. The open-list diff
        // above announces a close that ended the PR's open stretch; `rs.sent` keyed by that same time is how the two paths agree on
        // one occurrence without duplicating it. Read the PR once for its head (and the opening, for one opened and closed unseen).
        const g = await get(`/repos/${repo}/pulls/${n}`);
        const at = closeStamp(e.created_at, String(g?.body?.closed_at ?? iso));
        const seenKey = `close:${n}:${at}`;
        const body = g?.body ?? {};
        // The snapshot describes the PR now, which may be a later state (reopened, or merged after this close): it answers this
        // event only when its own close time is this event's, within GitHub's own few-second skew between the PR's `closed_at` and
        // the issue event's `created_at`. Otherwise this is a historical close, which was not a merge.
        const body_at = closeStamp(body.closed_at, "");
        const same = !!body_at && Math.abs(Date.parse(body_at) - Date.parse(at)) <= CLOSE_SLACK;
        if (!rs.sent[seenKey] && !closeSeen(rs, n, at) && (g || rs.prs[n])) {
          rs.sent[seenKey] = now();
          const p = g ? prOf(repo)(body) : rs.prs[n]!;
          p.author_kind = p.author_kind ?? (await o.kindOf(p.author, p.association, repo, { number: n, body: p.body }));
          if (g && fresh(rs, `pr:${n}`, String(body.created_at))) emit(opened(repo, p));
          // The occurrence's own close data, to the event and to its context alike: Flow reads `ctx.pr.merged_at` to decide merge vs
          // close, so a historical unmerged close must not carry the current (later) merge's fields, or Flow records the merge again.
          const occ = { ...body, ...(same ? {} : { merged_at: null, merge_commit_sha: null }), closed_at: at };
          emit(closed(repo, p, occ, closedId(repo, p.n, { closed_at: at, merged_at: same ? body.merged_at : null, merge_commit_sha: same ? body.merge_commit_sha : null })), { pr: occ });
          rs.closed = [...rs.closed, p.n].slice(-200);
        }
      } else if ((e.event === "closed" || e.event === "reopened") && !pr) emit({ ...base, kind: `issues.${e.event}`, data: { number: n, actor, state_reason: e.state_reason ? short(e.state_reason) : null, ...(e.event === "closed" ? { closed_at: String(e.created_at) } : {}) } });
    }

    // 4, 5. Comments: conversation and inline review comments (an edit emits nothing).
    for (const c of await creations("comments", `/repos/${repo}/issues/comments?sort=created&direction=desc`)) {
      if (fresh(rs, `comment:${c.id}`, c.created_at)) emit(await commented(repo, c));
    }
    for (const c of await creations("review comments", `/repos/${repo}/pulls/comments?sort=created&direction=desc`)) {
      if (fresh(rs, `review_comment:${c.id}`, c.created_at)) emit(await reviewCommented(repo, c));
    }

    // 6. The default branch.
    // The repo itself (its default branch), conditional, every 5 minutes: a renamed or switched default is followed.
    used.add(`repo:${repo}`);
    if (!rs.branch || t - (rs.metaAt ?? 0) >= SETTLED_MS) {
      const m = await get(`/repos/${repo}`, rs.pages[`repo:${repo}`]?.etag);
      if (m) { rs.pages[`repo:${repo}`] = { etag: m.etag, items: [], full: false }; const b = String(m.body?.default_branch ?? ""); if (b !== rs.branch) { rs.branch = b; delete rs.pages[`branch:${repo}`]; } }
      rs.metaAt = t;
    }
    if (rs.branch) {
      const key = `branch:${repo}`;
      used.add(key);
      const r = await get(`/repos/${repo}/branches/${encodeURIComponent(rs.branch)}`, rs.pages[key]?.etag);
      const sha = r ? String(r.body?.commit?.sha ?? "") : rs.tip;
      if (r) rs.pages[key] = { etag: r.etag, items: [], full: false };
      if (sha && rs.tip && sha !== rs.tip) emit({ id: nextId(`${repo}:push`), kind: "push", data: { ref: `refs/heads/${rs.branch}`.slice(0, 200), before: rs.tip, after: sha } });
      if (sha) rs.tip = sha;
    }

    // 7-9. Heads: each open PR's and the default branch's, every pass while unsettled, every 5 minutes once settled.
    const shas = new Set([...Object.values(rs.prs).map((p) => p.head), ...(rs.tip ? [rs.tip] : [])].filter(Boolean));
    for (const sha of Object.keys(rs.heads)) if (!shas.has(sha)) delete rs.heads[sha];
    for (const sha of shas) {
      const known = rs.heads[sha];
      const h: Head = known ?? { first: t, read: 0, settled: false, runs: {}, statuses: {}, reviews: {}, pages: {} };
      rs.heads[sha] = h;
      if (known && h.settled && t - h.read < SETTLED_MS) continue;
      const prs = Object.values(rs.prs).filter((p) => p.head === sha).map((p) => p.n);
      const branch = tipBranch(rs, sha);
      const runs = await snapshot(h.pages, `/repos/${repo}/commits/${sha}/check-runs?filter=all`, (r): Run => ({ id: r.id, name: short(r.name), suite: Number(r.check_suite?.id ?? 0), status: String(r.status), conclusion: r.conclusion ?? null, started: r.started_at ?? null, completed: r.completed_at ?? null, node: String(r.node_id ?? ""), details: String(r.details_url ?? "").slice(0, 500), app: short(r.app?.slug) }), (b) => b?.check_runs);
      const begun = runs.map((r) => Date.parse(r.started ?? "")).filter(Number.isFinite);
      if (!h.started && begun.length) { h.started = true; starts.push({ prs, sha, at: new Date(Math.min(...begun)).toISOString().replace(/\.\d{3}Z$/, "Z") }); }
      for (const r of runs) {
        if (r.status === "completed" && h.runs[r.id]?.status !== "completed") emit({ id: `check:${r.id}`, kind: "check_run.completed", data: { head: sha, name: r.name, conclusion: r.conclusion, prs, ...branch } });
        h.runs[r.id] = r;
      }
      const statuses = await snapshot(h.pages, `/repos/${repo}/commits/${sha}/statuses`, statusOf);
      for (const s of statuses) {
        if (!h.statuses[s.id]) emit(statused(repo, rs, sha, s));
        h.statuses[s.id] = s;
      }
      for (const n of prs) {
        const reviews = await snapshot(h.pages, `/repos/${repo}/pulls/${n}/reviews`, reviewOf(n));
        for (const v of reviews) {
          // Once per review (its key remembered, the 2-day window): a new head reads the PR's earlier reviews again.
          if (v.state !== "PENDING" && fresh(rs, `review:${v.id}`, v.at)) emit(reviewed(repo, v));
          h.reviews[v.id] = v;
        }
      }
      h.read = t;
      const latest = latestStatuses(h);
      h.settled = Object.values(h.runs).every((r) => r.status === "completed") && latest.every((s) => s.state !== "pending") && t - h.first >= YOUNG_MS;
    }
    for (const k of Object.keys(rs.pages)) if (!used.has(k)) delete rs.pages[k];
    for (const [k, at] of Object.entries(rs.sent)) if (t - at > KEEP_SENT_MS) delete rs.sent[k];

    if (first) emitAlways(out, { resource: repo, id: `${repo}:resync:${iso}`, kind: "github.resync" });
    // A head whose CI runs is read every QUICK_MS: its lists answer 304 until a run changes, and its end is seen within seconds.
    const running = Object.values(rs.heads).some((h) => t - h.first < RUNNING_MS && (Object.values(h.runs).some((r) => r.status !== "completed") || latestStatuses(h).some((s) => s.state === "pending")));
    rs.every = out.length || running ? QUICK_MS : Math.min((rs.every || QUICK_MS) * 2, QUIET_MAX_MS);
    rs.due = now() + rs.every;
    // The in-process consumers first, on the new snapshot (each is idempotent: Flow's fact ids, the sweep, a re-read), so a crash
    // before the save repeats this diff and its hooks, never loses them.
    rs.okAt = now();
    pending.set(repo, state.repos[repo]);
    try {
      state.repos[repo] = rs;
      // Writes made while this pass ran touched the old state: applied again to the new one.
      for (const heads of touched.get(repo) ?? []) applyTouch(rs, heads);
      touched.delete(repo);
      for (const { ev, ctx } of out) for (const h of o.hooks ?? []) {
        try { await h(ev, ctx); } catch (e) { log("feed: a hook failed", { kind: ev.kind, id: ev.id, err: String((e as Error).message).slice(0, 200) }); }
      }
      for (const s of starts) o.started?.(repo, s.prs, s.sha, s.at);
      state.outbox.push(...out.map(({ ev }) => ({ ...ev, at: t })));
      // An own move's record: an id is used once (the head this pass moved to); the record ends once the snapshot reaches the head it
      // last announced (the rest are moot), its PR closed, or the pass saw a head none of its moves made (another writer's).
      for (const [k, x] of Object.entries(state.own)) {
        const [r, n] = k.split("#"), head = rs.prs[n!]?.head;
        if (r !== repo) { if (t - x.at > KEEP_SENT_MS) delete state.own[k]; continue; }
        const moved = head !== undefined && head !== was[n!]?.head;
        if (!head || head === x.head || (moved && !x.ids[head])) delete state.own[k];
        else if (moved) delete x.ids[head];
      }
      pending.delete(repo);
      save();
    } finally { pending.delete(repo); forget(repo); }
    return out.map((x) => x.ev);
  }
  const emitAlways = (out: { ev: FeedEvent; ctx: FeedContext }[], ev: FeedEvent) => void out.push({ ev, ctx: {} });

  /** Own events: saved to the outbox and sent now. Never to the hooks: the pass that reads the same change feeds them. */
  function announce(evs: FeedEvent[]) {
    if (!evs.length) return;
    state.outbox.push(...evs.map((e) => ({ ...e, at: now() })));
    // The write already landed on GitHub: a state file that can't be written is the feed's problem, never the write's.
    try { save(); } catch (e) { log("feed: own events not saved; sending them anyway", { err: String((e as Error).message).slice(0, 200) }); }
    void send().catch((e) => log("feed: send failed", { err: String((e as Error).message).slice(0, 200) }));
  }
  /** A write this process made to `repo`: read again within 15 s (`heads`: its heads too, as after a status or a re-run). */
  function touch(repo: string, heads = false) {
    const key = repo.toLowerCase(), rs = state.repos[key];
    if (!rs) return;
    applyTouch(rs, heads);
    touched.set(key, [...(touched.get(key) ?? []), heads]);
  }

  /** One send at a time (a pass's, the outbox's retry, an own write's): one asked for while another runs follows it. */
  let sending: Promise<void> | undefined, again = false;
  function send(): Promise<void> {
    if (sending) { again = true; return sending; }
    sending = (async () => { try { do { again = false; await sendOnce(); } while (again); } finally { sending = undefined; } })();
    return sending;
  }
  /**
   * The kernel's last whole-batch refusal of the outbox: `status` (0: the post threw, so there is no answer), the batch it
   * posted and its `{ error }` body. `health()` names it while the outbox stalls, so the row says 403, 413, 422, 429 or 503,
   * never only "not accepting". Cleared by a 200 (and by a batch the kernel answered for event by event).
   */
  let lastRefusal: { status: number; json?: unknown; ids: string[]; at: number } | undefined;
  /** A request the kernel refuses on its shape (413/422): the same bytes never fit, but a smaller batch may. */
  const UNFIXABLE = new Set([413, 422]);
  /** A batch's refusal as the health row says it: the status, the kernel's own body (clipped), and the batch's size and age. */
  const refusalText = (x: { status: number; json?: unknown; ids: string[]; at: number }) => {
    const batch = `(${x.ids.length} ${x.ids.length === 1 ? "event" : "events"}, oldest ${Math.round((now() - x.at) / 1000)}s)`;
    return x.status ? `kernel answered ${x.status} ${short(JSON.stringify(x.json ?? null))} ${batch}` : `no answer ${batch}`;
  };
  /** The outbox to the kernel, oldest first, in batches: only what the kernel answered for leaves it (sent, or refused and reported); no answer, 429 or 5xx keeps the rest for the next send. */
  let retryUntil = 0;
  /**
   * The send the shared sender takes: the module's own post, with the last whole-batch answer recorded (`lastRefusal`) for
   * `health()`. A 413/422 is a refusal of the request's shape, not of its events: the batch is split in half and posted again
   * (recursively) so the events a smaller batch can carry still go; only an event the kernel refuses on its own is a loss.
   */
  const posted: EventPost = async (body) => {
    const r = await o.events.post(body).catch(() => ({ status: 0, json: undefined, retryAfterS: undefined }));
    const ids = body.events.map((e) => e.id);
    if (r.status === 200) { lastRefusal = undefined; return r; }
    // A batch refused on its shape: split it, keeping each half's answers at the original batch's indexes.
    if (UNFIXABLE.has(r.status) && body.events.length > 1) {
      const mid = Math.ceil(body.events.length / 2), halves = [body.events.slice(0, mid), body.events.slice(mid)];
      log("feed: the kernel refused the batch as a request; splitting it", { status: r.status, json: short(JSON.stringify(r.json ?? null)), events: ids.length });
      const results: Json[] = [];
      for (const [k, half] of halves.entries()) {
        const sub = await posted({ events: half });
        const subResults = (sub.json as { results?: Json[] } | undefined)?.results;
        // Anything but a complete answer for the half leaves the whole batch unanswered, so the caller keeps every event.
        // A half the kernel pushed back or failed: its own answer (and Retry-After) stands, so the caller holds and backs off.
        if (sub.status !== 200 || !Array.isArray(subResults) || subResults.length !== half.length) return { status: sub.status, json: sub.json, retryAfterS: sub.retryAfterS };
        const offset = k === 0 ? 0 : mid;
        for (const x of subResults) results.push(x && typeof x.index === "number" ? { ...x, index: x.index + offset } : x);
      }
      lastRefusal = undefined;
      return { status: 200, json: { results } };
    }
    // One event refused on its own shape: permanent, so it is answered as a per-event refusal (the caller records the loss and
    // drops it), never queued for a retry that would meet the same answer.
    if (UNFIXABLE.has(r.status)) {
      log("feed: the kernel refused an event as a request", { status: r.status, json: short(JSON.stringify(r.json ?? null)), id: ids[0] });
      return { status: 200, json: { results: [{ index: 0, refused: `${r.status} ${short(JSON.stringify(r.json ?? null))}` }] } };
    }
    const oldest = state.outbox.find((e) => e.id === ids[0])?.at ?? now();
    lastRefusal = { status: r.status, json: r.json, ids, at: oldest };
    log("feed: the kernel refused the outbox batch", { status: r.status, json: short(JSON.stringify(r.json ?? null)), events: ids.length });
    return r;
  };
  async function sendOnce() {
    // The kernel's Retry-After holds every send, whichever repo's pass calls it.
    if (!state.outbox.length || now() < retryUntil) return;
    const held = state.outbox.map(({ at: _at, ...ev }) => ({ connection: "github", ...ev }));
    const r = await sendEvents(posted, held);
    const byId = new Map(state.outbox.map((e) => [e.id, e]));
    for (const x of r.refused) {
      const ev = byId.get(x.id)!;
      loss(ev.resource, `the kernel refused ${ev.kind} ${ev.id}: ${x.why}`);
      log("feed: the kernel refused an event, dropped", { id: ev.id, kind: ev.kind, why: x.why.slice(0, 200) });
    }
    for (const id of r.sent) { const ev = byId.get(id); if (ev) win(ev.resource).sent++; }
    if (r.retryAfterMs !== undefined) { retryUntil = now() + r.retryAfterMs; timers.send = now() + Math.max(QUICK_MS, r.retryAfterMs); }
    const gone = new Set([...r.sent, ...r.refused.map((x) => x.id)]);
    if (gone.size) { state.outbox = state.outbox.filter((e) => !gone.has(e.id)); save(); }
  }

  /** The watched set: the managed repos and every subscribed resource ("*": the managed ones), lower case. */
  async function watch() {
    // Only a set read whole replaces the last one: a failed read keeps watching (and keeps the state of) what was watched.
    let managed: string[], wanted: string[];
    try {
      managed = (await o.managed()).map((r) => r.toLowerCase());
      wanted = (await o.kernel.call("GET", "/v1/events/sources?connection=github")).resources ?? [];
    } catch (e) { log("feed: the watched set couldn't be read; kept", { err: String((e as Error).message).slice(0, 200) }); return; }
    // A repo on this server (codehost-local's org) is never a GitHub one: a module subscribing one can't put it back in the set,
    // and the next watch drops the state a local entry left behind.
    const next = [...new Set([...managed, ...wanted.filter((r) => r !== "*" && /^[\w.-]+\/[\w.-]+$/.test(r)).map((r) => r.toLowerCase())])].filter((r) => !isLocal(r));
    // What the feed covers is the scope the owner approved for this source. A new set is watched only once the kernel holds it:
    // a new repo's first events (its resync) would otherwise be filtered out under the old scope. A failure keeps the old set.
    if (!(await o.events.scope(next))) { log("feed: the watched set's scope wasn't stated; kept the old set", {}); return; }
    watched = next;
    for (const r of Object.keys(state.repos)) if (!watched.includes(r)) delete state.repos[r];
  }

  /** Each repo's window as one ingest_run: a loss fails it, else ok when any pass completed, else GitHub's last error. */
  async function health() {
    const stalled = state.outbox[0] && now() - state.outbox[0].at > STALL_MS;
    for (const repo of watched) {
      const w = win(repo);
      windows.delete(repo);
      await o.record?.(`repo:${repo}`, async () => {
        // The kernel's own answer while it refuses the outbox; the generic line only when nothing recorded one.
        if (stalled) throw new Error(lastRefusal ? `outbox stalled: ${refusalText(lastRefusal)}` : "outbox stalled: kernel not accepting");
        if (w.loss) throw new Error(w.loss);
        if (!w.ok) throw new Error(w.err ?? (pausedUntil > now() ? `paused for GitHub's rate limit until ${new Date(pausedUntil).toISOString()}` : "no pass completed in this window"));
        return w.sent;
      // ignore: the outcome is recorded by record() itself; a failed window is already told there
      }).catch(() => undefined);
    }
  }

  async function runRepo(repo: string) {
    const w = win(repo);
    w.passes++;
    if (lost && !state.repos[repo]) loss(repo, "baseline: the feed's state was lost");
    try {
      await pass(repo);
      w.ok++;
    } catch (e) {
      const need = (e as { need?: { cause?: string; until?: string } }).need;
      const until = need?.cause === "rate_limited" && need.until ? Date.parse(need.until) : 0;
      if (until) { pausedUntil = Math.max(pausedUntil, until); log("feed: paused for GitHub's rate limit", { until: need!.until }); }
      w.err = String((e as Error).message).slice(0, 300);
      forget(repo);
      const rs = state.repos[repo];
      if (rs) rs.due = Math.max(now() + QUIET_MAX_MS, until);
      log("feed: pass failed", { repo, err: w.err });
      if (!rs) failedFirst.set(repo, Math.max(now() + QUIET_MAX_MS, until));
    }
    await send();
  }
  const failedFirst = new Map<string, number>();

  let stopped = false;
  const timers = { watch: 0, send: 0, health: now() + HEALTH_MS, bg: new Map((o.background ?? []).map((b) => [b.name, now() + b.first])) };
  const running = new Set<string>();
  /** One step of the scheduler: the job due first, if any is due. Answers how long until the next one. */
  async function step(): Promise<number> {
    const t = now();
    // The outbox has its own retry, whether or not a repo is due or GitHub has paused the reads.
    if (state.outbox.length && timers.send <= t) { timers.send = t + QUICK_MS; await send(); }
    // A pause still records its health row (an error naming the limit), so it never reads as a silent stall.
    if (pausedUntil > t) {
      if (timers.health <= t) { timers.health = t + HEALTH_MS; await health(); }
      return Math.min(pausedUntil - t, QUICK_MS);
    }
    for (const b of o.background ?? []) {
      if ((timers.bg.get(b.name) ?? 0) <= t && !running.has(b.name)) {
        running.add(b.name);
        timers.bg.set(b.name, t + BACKGROUND_MS);
        void b.run().then((again) => { if (again === true) timers.bg.set(b.name, now()); }, (e) => log(`feed: ${b.name} failed`, { err: String((e as Error).message ?? e).slice(0, 300) })).finally(() => running.delete(b.name));
      }
    }
    // The watched set lists the fleet org through the reserve: it never holds up a repo's pass.
    if (timers.watch <= t && !running.has("watch")) { timers.watch = t + WATCH_MS; running.add("watch"); void watch().finally(() => running.delete("watch")); }
    if (timers.health <= t) { timers.health = t + HEALTH_MS; await health(); }
    const due = watched.map((r) => [r, state.repos[r]?.due ?? failedFirst.get(r) ?? 0] as const).sort((a, b) => a[1] - b[1]);
    if (due[0] && due[0][1] <= t) { await runRepo(due[0][0]); return 0; }
    return Math.min(1000, ...due.map(([, d]) => d - t));
  }

  return {
    pass, send, watch, health, step,
    /** Runs the scheduler until stopped. */
    start() {
      void (async () => {
        if (state.outbox.length) await send();
        while (!stopped) {
          const wait = await step().catch((e) => { log("feed: scheduler step failed", { err: String((e as Error).message).slice(0, 300) }); return 5000; });
          if (wait > 0) await new Promise((r) => setTimeout(r, Math.max(50, wait)).unref?.());
        }
      })();
      return () => { stopped = true; };
    },
    /**
     * A REST write this process made (any identity), with GitHub's answer: its repo is read again soon (a status, a re-run, an
     * update-branch or a merge also unsettles its heads), and what it made is announced at once: a PR opened or closed, a review
     * submitted, a comment, a status on an open PR's head. Nothing for a repo before its baseline, as a pass would.
     */
    async wrote(method: string, path: string, status: number, body: Json) {
      const m = /^\/repos\/([^/]+\/[^/?]+)(\/[^?]*)?/.exec(path);
      if (!m) return;
      const repo = m[1]!.toLowerCase(), rest = m[2] ?? "";
      touch(repo, /\/(statuses|rerun|rerequest|update-branch|merge)\b/.test(rest));
      const rs = state.repos[repo];
      if (!rs || status >= 300 || !body || typeof body !== "object" || method === "GET") return;
      let x: RegExpExecArray | null;
      if (method === "POST" && rest === "/pulls") {
        const p = prOf(repo)(body);
        p.author_kind = await o.kindOf(p.author, p.association, repo, { number: p.n, body: p.body });
        announce([opened(repo, p)]);
      } else if (method === "PATCH" && (x = /^\/pulls\/(\d+)$/.exec(rest)) && body.state === "closed" && body.closed_at) {
        const p = rs.prs[Number(x[1])];
        if (p) announce([closed(repo, p, body, closedId(repo, p.n, body))]);
      } else if (method === "POST" && (x = /^\/pulls\/(\d+)\/reviews(\/\d+\/events)?$/.exec(rest)) && body.state !== "PENDING") {
        announce([reviewed(repo, reviewOf(Number(x[1]))(body))]);
      } else if (method === "POST" && /^\/issues\/\d+\/comments$/.test(rest)) {
        announce([await commented(repo, body)]);
      } else if (method === "POST" && /^\/pulls\/\d+\/comments(\/\d+\/replies)?$/.test(rest)) {
        announce([await reviewCommented(repo, body)]);
      } else if (method === "POST" && (x = /^\/statuses\/([0-9a-f]{40})$/.exec(rest)) && prsAt(rs, x[1]!).length) {
        // Only on a head the snapshot has as an open PR's: its `prs` must be complete, since the pass's copy is then the duplicate.
        announce([statused(repo, rs, x[1]!, statusOf(body))]);
      }
    },
    /** A branch this process moved (a git push, or a commit or ref update GitHub made for it): each open PR on it is announced as moved. */
    moved(repo: string, branch: string, sha: string) {
      const key = repo.toLowerCase(), rs = state.repos[key];
      if (!rs) return;
      touch(key);
      // From the head this process last announced, where a pass hasn't read it yet: two moves between passes are two events.
      announce(Object.values(rs.prs).filter((p) => !p.fork && p.head_ref === branch).flatMap((p) => {
        const own = (state.own[`${key}#${p.n}`] ??= { head: p.head, ids: {}, at: now() }), before = own.head;
        if (before === sha) return [];
        // A pass in flight that already read this head gave it an id: the same one, so its copy is the duplicate.
        const read = `${key}#${p.n}:${sha}`, id = reading.get(read) ?? nextId(`${key}#${p.n}:head`);
        reading.delete(read);
        Object.assign(own, { head: sha, at: now() }).ids[sha] = id;
        return [synchronized(key, { ...p, head: sha }, before, id)];
      }));
    },
    /** A PR this process's merge queue saw merged (`at`: GitHub's merge time where it has it): announced as closed. */
    merged(repo: string, n: number, head: string, sha: string, at: string) {
      const key = repo.toLowerCase(), p = state.repos[key]?.prs[n];
      touch(key);
      if (!p || !sha) return;
      const g = { head: { sha: head }, merged_at: at, merge_commit_sha: sha, closed_at: at };
      announce([closed(key, p, g, closedId(key, n, g))]);
    },
    /** The default branch's head and whether every check on it passed (undefined until the repo is read). */
    tip(repo: string): { tip?: string; green: boolean } | undefined {
      const rs = state.repos[repo.toLowerCase()];
      // Only a recent read is evidence (the settled head itself is read every 5 minutes).
      const h = rs?.tip ? rs.heads[rs.tip] : undefined;
      if (!rs?.tip || !h || now() - (rs.okAt ?? 0) > SETTLED_MS || now() - h.read > SETTLED_MS + QUIET_MAX_MS) return undefined;
      // Each name's newest judgement, as the merge gate reads a head (checks.ts latestChecks): a run an edit superseded on the
      // tip is not this tip's verdict.
      const all = h ? namedChecks(rollup(h)) : [];
      const checks = latestChecks(judgedChecks(all));
      // An aggregate whose only run was cancelled or skipped judged nothing: the tip is not green on it.
      return { tip: rs.tip, green: checks.length > 0 && gateJudged(all) && checks.every((c) => c.ok && !c.pending) };
    },
    /** An open PR as the merge gate's GraphQL shape reads it (state, head, its head's rollup), from the snapshot; undefined if not open. */
    pr(repo: string, n: number): Json | undefined {
      const rs = state.repos[repo.toLowerCase()], p = rs?.prs[n];
      if (!p) return undefined;
      const h = rs.heads[p.head];
      return { state: "OPEN", headRefOid: p.head, commits: { nodes: [{ commit: { statusCheckRollup: h ? rollup(h) : { contexts: { nodes: [] } } } }] } };
    },
    /** A head's check runs and statuses as a rollup (the newest of each): for Flow's checks facts. */
    rollup(repo: string, sha: string) {
      const h = state.repos[repo.toLowerCase()]?.heads[sha];
      return h ? rollup(h) : { contexts: { nodes: [] } };
    },
    /** A head's check runs, newest per (suite, name): for Flow's checks facts. */
    runs(repo: string, sha: string): Run[] {
      const h = state.repos[repo.toLowerCase()]?.heads[sha];
      return h ? latestRuns(h) : [];
    },
    /**
     * A repo's open PRs as the last pass read them, for code review's open list instead of reading GitHub again; undefined unless a
     * pass completed within SNAPSHOT_MS (a paused or failing feed is no evidence). Every event the feed sent came from this
     * snapshot or an older one, so a consumer of its events never sees it behind them.
     */
    openPrs(repo: string): Pr[] | undefined {
      const rs = state.repos[repo.toLowerCase()];
      return rs && now() - (rs.okAt ?? 0) <= SNAPSHOT_MS ? Object.values(rs.prs) : undefined;
    },
    /**
     * A head's latest check runs (newest per suite and name, as REST's `filter=latest` lists them) in REST's shape, for ship's
     * recovery instead of reading GitHub again; undefined unless the head was read within SNAPSHOT_MS and every run carries what
     * the recovery reads (a page kept from before `node`, `details` and `app` were recorded doesn't, until it changes).
     */
    checkRuns(repo: string, sha: string): Json[] | undefined {
      const h = state.repos[repo.toLowerCase()]?.heads[sha];
      if (!h || now() - h.read > SNAPSHOT_MS) return undefined;
      const runs = latestRuns(h);
      if (runs.some((r) => !r.node || r.details === undefined || r.app === undefined)) return undefined;
      return runs.map((r) => ({ id: r.id, node_id: r.node, name: r.name, head_sha: sha, status: r.status, conclusion: r.conclusion, started_at: r.started, completed_at: r.completed, details_url: r.details || null, app: { slug: r.app }, check_suite: { id: r.suite } }));
    },
  };
}
export type Feed = ReturnType<typeof createFeed>;

/** Re-runs share their suite and name: the newest (highest id) is the one that counts. */
function latestRuns(h: Head): Run[] {
  const by = new Map<string, Run>();
  for (const r of Object.values(h.runs)) { const k = `${r.suite} ${r.name}`; if (!by.has(k) || by.get(k)!.id < r.id) by.set(k, r); }
  return [...by.values()];
}
function latestStatuses(h: Head): Status[] {
  const by = new Map<string, Status>();
  for (const s of Object.values(h.statuses)) if (!by.has(s.context) || by.get(s.context)!.id < s.id) by.set(s.context, s);
  return [...by.values()];
}
/** A head as GraphQL's statusCheckRollup (checks.ts reads it): newest runs and statuses. */
function rollup(h: Head) {
  return { contexts: { nodes: [
    ...latestRuns(h).map((r) => ({ __typename: "CheckRun", databaseId: r.id, name: r.name, status: r.status.toUpperCase(), conclusion: r.conclusion ? r.conclusion.toUpperCase() : null, startedAt: r.started, completedAt: r.completed })),
    ...latestStatuses(h).map((s) => ({ __typename: "StatusContext", context: s.context, state: s.state.toUpperCase(), createdAt: s.at })),
  ] } };
}
