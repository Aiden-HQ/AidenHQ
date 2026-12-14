import { z, isoZ, SourceEvent, type Json } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import type { Echo, Gh } from "./api.ts";
import { MEMBERS } from "./client.ts";
import { dig, list, str } from "./json.ts";
import { signer } from "./signed.ts";

// The change feed as a source scope `feed:<repo>`: one conditional read of
// the repo's lists per fetch, diffed against the snapshot kept in the scope's module state, and what changed becomes typed
// events. Every page of every list is conditional on its own ETag (a 304 replays the cached page), so a transition is
// still seen across a 304. The first read is a baseline: snapshots, and nothing announced but `github.resync`.

const Kind = z.enum(["agent", "owner", "outside"]);
type Kind = z.infer<typeof Kind>;
type Receipt = Awaited<ReturnType<Echo>>;
const Pr = z.object({
  n: z.number(), head: z.string(), base: z.string(), base_ref: z.string(), head_ref: z.string(), draft: z.boolean(), fork: z.boolean(), title: z.string(), body: z.string(),
  author: z.string(), association: z.string(), labels: z.array(z.string()), created_at: z.string(), url: z.string(), author_kind: Kind.optional(),
  // Whether `author_kind` rests on answers GitHub gave (false: a permission read failed; absent: judged before this was kept).
  kind_sure: z.boolean().optional(),
  // Whether the full body (not the clip kept in `body`) carries an AidenHQ signature; absent: read before this was kept.
  signed: z.boolean().optional(),
  // The full body's hash (an edit is judged again; absent: read before this was kept), and what the kernel's write receipts
  // answered for it once settled (`own`: the fleet's own write).
  sum: z.string().optional(),
  receipt: z.enum(["own", "none"]).optional(),
  // Tracked (its head, the resync) but its opening not yet announced: its author could not be told when it was first read.
  unannounced: z.boolean().optional(),
});
type Pr = z.infer<typeof Pr>;
const Run = z.object({ id: z.number(), name: z.string(), suite: z.number(), status: z.string(), conclusion: z.string().nullable(), started: z.string().nullable(), completed: z.string().nullable() });
type Run = z.infer<typeof Run>;
const Status = z.object({ id: z.number(), context: z.string(), state: z.string(), at: z.string() });
type Status = z.infer<typeof Status>;
const Review = z.object({ id: z.number(), n: z.number(), state: z.string(), commit: z.string(), at: z.string(), author: z.string(), url: z.string() });
type Review = z.infer<typeof Review>;
// `oldest`: a creation-ordered page's oldest creation (scan), so a page answered 304 still says whether to read on.
const Page = z.object({ etag: z.string(), items: z.array(z.unknown()), full: z.boolean(), oldest: z.string().optional() });
type Page = z.infer<typeof Page>;
const Head = z.object({ first: z.number(), read: z.number(), settled: z.boolean(), runs: z.record(z.string(), Run), statuses: z.record(z.string(), Status), reviews: z.record(z.string(), Review), pages: z.record(z.string(), Page) });
type Head = z.infer<typeof Head>;
// `gen`: names this state's counters (the time of the first read), so ids from a state that was lost never repeat.
// `reviews`: each review of an open PR as last read (per repo, not per head: a head change forgets the head's own reviews, and a
// dismissal that came with a push must still be seen once). `groups`: the merge-queue commits last read, by commit.
// `snap`: the last `github.pr_state` appended (its fingerprint and time). `lossOpen`: a loss episode already reported.
const RepoState = z.object({
  reviews: z.record(z.string(), z.object({ n: z.number(), state: z.string() })).default({}),
  groups: z.record(z.string(), z.object({ base_ref: z.string() })).default({}),
  gen: z.string(), base: z.number(), pages: z.record(z.string(), Page), prs: z.record(z.string(), Pr), closed: z.array(z.number()), sent: z.record(z.string(), z.number()),
  k: z.record(z.string(), z.number()), branch: z.string().optional(), tip: z.string().optional(), heads: z.record(z.string(), Head),
  okAt: z.number().optional(), metaAt: z.number().optional(), self: z.string().optional(), deferred: z.string().optional(), writers: z.record(z.string(), z.object({ write: z.boolean(), at: z.number(), sure: z.boolean().optional(), slow: z.boolean().optional() })),
  snap: z.object({ fp: z.string(), at: z.number() }).optional(), lossOpen: z.boolean().optional(),
  // Every workspace signature template the feed has read under, kept so text signed before a change still reads as signed
  // (absent: read before it was kept).
  sigs: z.array(z.string()).optional(),
});
type RepoState = z.infer<typeof RepoState>;

const SETTLED_MS = 5 * 60_000;
// The most open PRs a resync names (a few dozen bytes each).
const RESYNC_OPEN = 1_000;
const YOUNG_MS = 10 * 60_000;
const PAGES_MAX = 10;
// How late GitHub may list an item after its creation and the feed still announce it (seen: over an hour for a new issue).
const VISIBLE_MS = 2 * 3600_000;
const KEEP_SENT_MS = 2 * 86_400_000;
const WRITER_MS = 3_600_000;
// A permission read that failed is asked again after this long (not every pass, and not never).
const UNSURE_MS = 5 * 60_000;
// The longest a repo goes without a `github.pr_state`.
const SNAPSHOT_EVERY_MS = 15 * 60_000;
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const TEXT_MAX = 2000;
const WRITERS = new Set(["admin", "maintain", "write"]);
// Text Postgres stores (jsonb holds no NUL and no lone surrogate, which a cut mid-emoji leaves), made so where it is read, so a
// fresh read and the cached state compare equal and one unstorable string never drops the pass's single item.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const sane = (t: string) => t.replace(LONE, "\uFFFD").replaceAll("\u0000", "");
const clip = (t: string) => (t.length > TEXT_MAX ? { text: sane(t.slice(0, TEXT_MAX)), truncated: true } : { text: sane(t) });
const short = (v: unknown) => sane(str(v).slice(0, 200));
const bot = (login: string) => /\[bot\]$/i.test(login);

type FeedData = Record<string, Json | undefined>;
// JSON drops an undefined member, so `data` is cleaned of them.
type FeedEvent = { resource: string; id: string; kind: string; author?: string; text?: string; truncated?: boolean; labels?: string[]; bot?: boolean; url?: string; data?: FeedData };
const defined = (d: FeedData): Record<string, Json> => Object.fromEntries(Object.entries(d).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));
// Every string of an event or the state as Postgres stores it (the backstop for text not read through `short`/`clip`).
export const storable = (v: Json): Json => (typeof v === "string" ? sane(v) : Array.isArray(v) ? v.map(storable) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, storable(x)])) : v);
/** The event as the host stores it; one the host would refuse throws, so the pass fails loudly instead of dropping its item. */
export function eventOf(e: FeedEvent): SourceEvent {
  const { data, ...rest } = e;
  const parsed = SourceEvent.safeParse(storable(JSON.parse(JSON.stringify({ ...rest, ...(data ? { data: defined(data) } : {}) }))));
  if (!parsed.success) throw new Error(`the feed built an event the host refuses (${e.kind} ${e.id}): ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return parsed.data;
}

export const emptyState = (t: number): RepoState => ({ reviews: {}, groups: {}, gen: t.toString(36), base: t, pages: {}, prs: {}, closed: [], sent: {}, k: {}, heads: {}, writers: {} });
export const parseState = (v: unknown): RepoState | undefined => {
  const r = RepoState.safeParse(v);
  return r.success ? r.data : undefined;
};

type Pass = { state: RepoState; events: FeedEvent[]; first: boolean; loss?: string };

// `queue`: where approval-carry is on, a key (null where it is off): the default branch's merge queue is read. A repo it is
// off for forgets its groups, so turning it on announces what is queued then.
// `template`: the workspace's agent signature (`agent_signature`), read as AidenHQ's besides the default and the generated-by footer.
// `echo`: whether text at a GitHub node is the echo of one of the fleet's own writes (the kernel's `writes.echo`).
export async function feedPass(gh: Gh, repo: string, saved: RepoState | undefined, t: number, queue: string | null, appLogin: () => Promise<string | undefined> = async () => undefined, template: string | undefined = undefined, echo: Echo = async () => "none"): Promise<Pass> {
  const first = saved === undefined;
  // A working copy: nothing is kept unless the whole pass succeeds.
  const rs: RepoState = saved ? structuredClone(saved) : emptyState(t);
  const out: FeedEvent[] = [];
  // A template not read under before (or none kept yet), or a PR kept without its body's hash, reads every open PR's full body
  // again: the cached pages hold only clips.
  const resign = rs.sigs === undefined || (template !== undefined && !rs.sigs.includes(template)) || Object.values(rs.prs).some((p) => p.sum === undefined);
  rs.sigs = [...new Set([...(rs.sigs ?? []), ...(template ? [template] : [])])];
  const signed = signer(rs.sigs, "anywhere");
  const emit = (ev: Omit<FeedEvent, "resource">) => {
    if (!first) out.push({ ...ev, resource: repo });
  };
  let loss: string | undefined;
  const used = new Set<string>();

  /** The next id of an inferred transition of `key` (`<repo>#<n>:head`…): unique per state and occurrence. */
  const nextId = (key: string) => `${key}:${rs.gen}.${(rs.k[key] = (rs.k[key] ?? 0) + 1)}`;
  /** A closed PR's id: a merge by its merge commit, any other close by GitHub's time. */
  const closedId = (n: number, g: { merged_at?: unknown; merge_commit_sha?: unknown; closed_at?: unknown }) =>
    g.merged_at && g.merge_commit_sha ? `${repo}#${n}:merged:${str(g.merge_commit_sha)}` : `${repo}#${n}:closed:${str(g.closed_at)}`;
  /** GitHub's canonical close time, to the second: the PR's `closed_at` and the issue event that reports it record one close under one string. */
  const closeStamp = (at: unknown, orElse: string) => {
    const s = str(at);
    return /^\d{4}-\d\d-\d\dT/.test(s) ? isoZ(Date.parse(s)) : orElse;
  };
  /** GitHub stamps one close twice, a second or so apart: a close within CLOSE_SLACK of one already announced for that number is the same close. */
  const CLOSE_SLACK = 5_000;
  /** When each PR was reopened (the issue events this pass reads, and the reopens announced earlier): two closes with a reopen between them are two closes. */
  const reopenAt = new Map<number, number[]>();
  const noteReopen = (n: number, at: number) => reopenAt.set(n, [...(reopenAt.get(n) ?? []), at]);
  for (const k of Object.keys(rs.sent)) {
    const m = /^reopen:(\d+):(.+)$/.exec(k);
    if (m && Number.isFinite(Date.parse(m[2] ?? ""))) noteReopen(Number(m[1]), Date.parse(m[2] ?? ""));
  }
  const reopenedBetween = (n: number, a: number, b: number) => a !== b && (reopenAt.get(n) ?? []).some((r) => r >= Math.min(a, b) && r <= Math.max(a, b));
  const closeSeen = (n: number, at: string) => {
    const when = Date.parse(at);
    for (const k of Object.keys(rs.sent)) {
      const m = /^close:(\d+):(.+)$/.exec(k);
      if (!m || Number(m[1]) !== n) continue;
      const seen = Date.parse(m[2] ?? "");
      if (Number.isFinite(seen) && Math.abs(seen - when) <= CLOSE_SLACK && !reopenedBetween(n, seen, when)) return true;
    }
    return false;
  };

  /** One conditional GET: a 304 answers undefined; a feature the repo has turned off (410) is an empty list. */
  async function get(path: string, etag?: string): Promise<{ body: unknown; etag: string } | undefined> {
    const r = await gh.get(path, etag);
    if (r.status === 304) return undefined;
    if (r.status === 410) return { body: [], etag: "" };
    return { body: r.body, etag: r.etag };
  }
  /** A snapshot list, every page conditional on its own ETag; the pages kept in `pages` (each page's items as `map` keeps them). */
  async function snapshot<T>(pages: Record<string, Page>, path: string, shape: { map: (x: unknown) => T; schema: z.ZodType<T>; pick?: (b: unknown) => unknown[] }, mark = used): Promise<T[]> {
    const { map, schema, pick = list } = shape;
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const url = `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
      mark.add(url);
      const r = await get(url, pages[url]?.etag);
      if (r) {
        const raw = pick(r.body);
        pages[url] = { etag: r.etag, items: raw.map(map), full: raw.length >= 100 };
      }
      const p = pages[url];
      if (!p) throw new Error(`GitHub answered 304 for ${path.split("?")[0]} with nothing cached`);
      items.push(...p.items.map((x) => schema.parse(x)));
      if (!p.full) return items;
    }
  }
  /**
   * A list in creation order, newest first (no `since`: it filters on update time), from page one down to the first page whose
   * oldest creation is before `floor`, each page conditional on its own ETag: an item GitHub lists late lands on a deeper page and
   * leaves page one unchanged. Answers the items of the pages that changed (oldest first) and `cut` when PAGES_MAX pages ended the
   * scan above the floor.
   */
  async function scan(path: string, floor: number): Promise<{ items: unknown[]; cut: boolean }> {
    const items: unknown[] = [];
    for (let page = 1; page <= PAGES_MAX; page++) {
      const url = `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
      used.add(url);
      const r = await get(url, rs.pages[url]?.etag);
      if (r) {
        const rows = list(r.body);
        items.push(...rows);
        rs.pages[url] = { etag: r.etag, items: [], full: rows.length >= 100, oldest: str(dig(rows.at(-1), "created_at")) };
      }
      const p = rs.pages[url];
      if (!p) throw new Error(`GitHub answered 304 for ${path.split("?")[0]} with nothing cached`);
      if (!p.full || Date.parse(p.oldest ?? "") < floor) return { items: items.reverse(), cut: false };
    }
    return { items: items.reverse(), cut: true };
  }
  /** Created at or after the repo's baseline second, inside the 2-day window, and never sent: a creation to announce. */
  const due = (key: string, created: unknown) => {
    const at = Date.parse(str(created));
    return at >= rs.base - (rs.base % 1000) && t - at < KEEP_SENT_MS && !rs.sent[key];
  };
  /** A creation to announce, its key remembered. */
  const fresh = (key: string, created: unknown) => {
    if (!due(key, created)) return false;
    rs.sent[key] = t;
    return true;
  };

  // Who an author is (owner, 2026-12-11: uncertain text never gets owner authority): agent when the author is the install's own
  // App (its bot login, which the sign-in's `/user` never names), or when the sign-in's text is, by the kernel's write receipts, the
  // fleet's own write at that very node with that very text. Any other signed text is outside: the fleet may have posted it
  // through the owner's sign-in, or anyone may have typed it, and nothing tells which. Else owner when GitHub says the author
  // belongs to the repo (its association, the sign-in itself, or write access), else outside.
  async function self(): Promise<string> {
    if (rs.self === undefined) {
      const r = await gh.read("/user");
      rs.self = r.status < 300 ? str(dig(r.body, "login")).toLowerCase() : "";
    }
    return rs.self;
  }
  // `sure: false`: the read failed (no access to see collaborators, a deleted account): it reads as none, and is asked again
  // after UNSURE_MS, so a first failure never sticks to a PR for its life.
  async function canWrite(who: string): Promise<{ write: boolean; sure: boolean }> {
    const k = who.toLowerCase();
    const known = rs.writers[k];
    if (known && t - known.at <= (known.sure === false && !known.slow ? UNSURE_MS : WRITER_MS)) return { write: known.write, sure: known.sure !== false };
    const r = await gh.read(`/repos/${repo}/collaborators/${encodeURIComponent(who)}/permission`);
    if (r.status >= 300) {
      // A refusal (403: the sign-in may not see collaborators; 404) lasts: asked again hourly, an outage after 5 minutes.
      rs.writers[k] = { write: false, at: t, sure: false, ...(r.status === 403 || r.status === 404 ? { slow: true } : {}) };
      return { write: false, sure: false };
    }
    const write = WRITERS.has(str(dig(r.body, "permission")));
    rs.writers[k] = { write, at: t };
    return { write, sure: true };
  }
  async function membership(who: string, association: string): Promise<{ member: boolean; sure: boolean }> {
    if (who && who.toLowerCase() === (await self())) return { member: true, sure: true };
    if (MEMBERS.has(association.toUpperCase())) return { member: true, sure: true };
    if (who === "") return { member: false, sure: true };
    const w = await canWrite(who);
    return { member: w.write, sure: w.sure };
  }
  const isMember = async (who: string, association: string) => (await membership(who, association)).member;
  // An App identity GitHub won't give is unknown, not a failed pass: a bot is judged again at the next one.
  let app: Promise<string | undefined | "unknown"> | undefined;
  // The install's own App bot: only that exact login is the fleet's identity, never another bot or an agent's pasted footer.
  // `unknown` when GitHub won't say now: its comment waits for a pass that can tell instead of being sent unmarked.
  async function appBotOf(who: string): Promise<boolean | "unknown"> {
    if (!bot(who)) return false;
    const login = await (app ??= appLogin().then((l) => l, () => "unknown" as const));
    return login === "unknown" ? "unknown" : who.toLowerCase() === login?.toLowerCase();
  }
  // `pending`: the bot's App identity can't be read now, or a write with this text is still being sent (its target is not known
  // yet): outside for now, judged again later. Uncertain text never gets the owner's authority.
  async function judge(who: string, association: string, isSigned: boolean, receipt: () => Promise<Receipt>): Promise<{ kind: Kind; sure: boolean; pending?: true }> {
    const appBot = await appBotOf(who);
    if (appBot === true) return { kind: "agent", sure: true };
    if (appBot === "unknown") return { kind: "outside", sure: false, pending: true };
    const mine = who !== "" && who.toLowerCase() === (await self());
    if (isSigned) {
      // The fleet's echo is written through the sign-in itself: a receipt never makes someone else's PR, issue or comment the agent's.
      if (!mine) return { kind: "outside", sure: true };
      const r = await receipt();
      return r === "pending" ? { kind: "outside", sure: false, pending: true } : { kind: r === "own" ? "agent" : "outside", sure: true };
    }
    // Unsigned text from the sign-in itself is the fleet's where a receipt matches it: a repo the owner listed (github_human_repos)
    // takes agent writes as his sign-in, unsigned.
    if (mine) {
      const r = await receipt();
      if (r === "pending") return { kind: "outside", sure: false, pending: true };
      if (r === "own") return { kind: "agent", sure: true };
    }
    const m = await membership(who, association);
    return { kind: m.member ? "owner" : "outside", sure: m.sure };
  }
  // A node id the kernel can't take (an old-format one) matches no write.
  const receiptOf = async (item: unknown): Promise<Receipt> => {
    const node = str(dig(item, "node_id"));
    const body = str(dig(item, "body"));
    return /^[\w:.-]{1,200}$/.test(node) && body.trim() ? echo(node, body) : "none";
  };
  // An open PR's full text, as this pass read it (a 304 replays only the clip); a receipt still pending reads the list again next pass.
  const texts = new Map<number, unknown>();
  let rereadOpen = false;
  const prReceipt = (p: Pr) => async (): Promise<Receipt> => {
    if (p.receipt) return p.receipt;
    const item = texts.get(p.n);
    const r = item === undefined ? "pending" : await receiptOf(item);
    if (r === "pending") rereadOpen = true;
    else p.receipt = r;
    return r;
  };

  const prOf = (p: unknown): Pr => {
    texts.set(Number(dig(p, "number")), p);
    return {
    n: Number(dig(p, "number")), head: str(dig(p, "head", "sha")), base: str(dig(p, "base", "sha")), base_ref: short(dig(p, "base", "ref")), head_ref: short(dig(p, "head", "ref")), draft: dig(p, "draft") === true,
    fork: str(dig(p, "head", "repo", "full_name")).toLowerCase() !== repo, title: sane(str(dig(p, "title"))), body: sane(str(dig(p, "body")).slice(0, TEXT_MAX + 1)), signed: signed(str(dig(p, "body"))), sum: digest([str(dig(p, "body"))], 16),
    author: str(dig(p, "user", "login")) || "ghost", association: str(dig(p, "author_association")), labels: list(dig(p, "labels")).map((l) => short(dig(l, "name"))).slice(0, 100),
    created_at: str(dig(p, "created_at")), url: str(dig(p, "html_url")),
  };
  };
  const record = (p: Pr): FeedData => ({ number: p.n, head: p.head, base: p.base, base_ref: p.base_ref, head_ref: p.head_ref, draft: p.draft, fork: p.fork, author_kind: p.author_kind ?? "outside" });
  const reviewOf = (n: number) => (v: unknown): Review => ({ id: Number(dig(v, "id")), n, state: str(dig(v, "state")), commit: str(dig(v, "commit_id")), at: str(dig(v, "submitted_at")), author: str(dig(v, "user", "login")) || "ghost", url: str(dig(v, "html_url")) });
  const statusOf = (s: unknown): Status => ({ id: Number(dig(s, "id")), context: short(dig(s, "context")), state: str(dig(s, "state")), at: str(dig(s, "created_at")) });
  const runOf = (r: unknown): Run => ({
    id: Number(dig(r, "id")), name: short(dig(r, "name")), suite: Number(dig(r, "check_suite", "id") ?? 0), status: str(dig(r, "status")), conclusion: typeof dig(r, "conclusion") === "string" ? str(dig(r, "conclusion")) : null,
    started: typeof dig(r, "started_at") === "string" ? str(dig(r, "started_at")) : null, completed: typeof dig(r, "completed_at") === "string" ? str(dig(r, "completed_at")) : null,
  });

  // Each event as the pass builds it.
  const pull = (p: Pr) => ({ author: p.author, bot: bot(p.author), url: p.url, ...clip(p.title) });
  const opened = (p: Pr): Omit<FeedEvent, "resource"> => ({ ...pull(p), ...clip(`${p.title}\n\n${p.body}`), id: `${repo}#${p.n}:opened`, kind: "pull_request.opened", data: record(p), ...(p.labels.length ? { labels: p.labels } : {}) });
  const synchronized = (p: Pr, before: string, id: string): Omit<FeedEvent, "resource"> => ({ ...pull(p), id, kind: "pull_request.synchronize", data: { ...record(p), before } });
  const closed = (p: Pr, g: unknown, id: string): Omit<FeedEvent, "resource"> => ({
    ...pull(p), id, kind: "pull_request.closed",
    data: { ...record({ ...p, head: str(dig(g, "head", "sha")) || p.head }), merged: Boolean(dig(g, "merged_at")), merge_sha: dig(g, "merge_commit_sha") ? str(dig(g, "merge_commit_sha")) : null, closed_at: str(dig(g, "closed_at")) },
  });
  const tipBranch = (sha: string) => (sha === rs.tip && rs.branch ? { branch: short(rs.branch) } : {});
  const prsAt = (sha: string) => Object.values(rs.prs).filter((p) => p.head === sha).map((p) => p.n);

  // 1. Open PRs: new, moved, flipped, retitled, closed, reopened.
  if (resign) for (const url of Object.keys(rs.pages)) if (url.startsWith(`/repos/${repo}/pulls?state=open&`)) delete rs.pages[url];
  const open = await snapshot(rs.pages, `/repos/${repo}/pulls?state=open`, { map: prOf, schema: Pr });
  const was = rs.prs;
  const now_: Record<string, Pr> = {};
  const final = new Map<number, () => void>();
  const emitClosed = (p: Pr, g: unknown) => {
    const at = closeStamp(dig(g, "closed_at"), isoZ(t));
    // One close an issue event announced first (its list page was stale) is not announced again.
    const seen = rs.sent[`close:${p.n}:${at}`] !== undefined || closeSeen(p.n, at);
    rs.sent[`close:${p.n}:${at}`] = t;
    rs.closed = [...rs.closed, p.n].slice(-200);
    if (seen) return;
    const gg = { merged_at: dig(g, "merged_at"), merge_commit_sha: dig(g, "merge_commit_sha"), closed_at: at };
    // Said after the issue events below, which may hold earlier closes of the same PR: the final close is the last word.
    final.set(p.n, () => emit(closed(p, { ...(typeof g === "object" && g !== null ? g : {}), closed_at: at }, closedId(p.n, gg))));
  };
  for (const p of open) {
    const before = was[String(p.n)];
    // A new PR whose author can't be told yet is tracked, but its opening (and the claims a subscriber reads off it) waits for
    // the pass that can tell, rather than going out as an outsider's and being corrected by an edit.
    const announce = !before || before.unannounced === true;
    // A bot is judged again each pass: the install's App may have been unknown when it was first read, or replaced since. So
    // is a person whose judgement rests on a failed permission read (or was made before that was recorded), or on a write
    // receipt still pending, and an edited body (or one read under a new template). A settled receipt holds while the text does.
    if (before?.receipt && before.sum === p.sum) p.receipt = before.receipt;
    if (before?.author_kind && !bot(p.author) && before.kind_sure === true && !resign && before.sum === p.sum) {
      p.author_kind = before.author_kind;
      p.kind_sure = true;
    } else {
      const j = await judge(p.author, p.association, p.signed === true, prReceipt(p));
      p.author_kind = j.kind;
      p.kind_sure = j.sure;
      if (announce && j.pending && !first) {
        p.unannounced = true;
        now_[String(p.n)] = p;
        continue;
      }
    }
    const kindBefore = before?.author_kind ?? "outside";
    now_[String(p.n)] = p;
    const base = pull(p);
    if (announce || !before) {
      const reopened = rs.closed.includes(p.n);
      if (reopened) emit({ ...base, id: nextId(`${repo}#${p.n}:reopened`), kind: "pull_request.reopened", data: record(p) });
      else emit(opened(p));
      rs.closed = rs.closed.filter((n) => n !== p.n);
      continue;
    }
    if (before.head !== p.head) emit(synchronized(p, before.head, nextId(`${repo}#${p.n}:head`)));
    if (before.draft !== p.draft) emit({ ...base, id: nextId(`${repo}#${p.n}:draft`), kind: p.draft ? "pull_request.converted_to_draft" : "pull_request.ready_for_review", data: record(p) });
    // A retitle and a retarget are each their own event: a base change is never hidden behind a title change.
    if (before.title !== p.title) emit({ ...base, id: nextId(`${repo}#${p.n}:title`), kind: "pull_request.edited", data: { ...record(p), changed: "title" } });
    if (before.base_ref !== p.base_ref) emit({ ...base, id: nextId(`${repo}#${p.n}:base`), kind: "pull_request.edited", data: { ...record(p), changed: "base", base_ref_before: before.base_ref } });
    // A re-judged author is its own event: a subscriber caching facts keyed on events re-reads it at this same head.
    if (kindBefore !== p.author_kind) emit({ ...base, id: nextId(`${repo}#${p.n}:author`), kind: "pull_request.edited", data: { ...record(p), changed: "author", author_kind_before: kindBefore } });
  }
  for (const [n, p] of Object.entries(was)) {
    if (now_[n]) continue;
    const g = await get(`/repos/${repo}/pulls/${n}`);
    // Missing from the open list but still open (the list shifted between pages): kept, never a false close.
    if (str(dig(g?.body, "state")) !== "closed") {
      now_[n] = p;
      continue;
    }
    emitClosed(p, g?.body);
  }
  rs.prs = now_;
  if (rereadOpen) for (const url of Object.keys(rs.pages)) if (url.startsWith(`/repos/${repo}/pulls?state=open&`)) delete rs.pages[url];

  // 2-5. Creations, read back to the last completed pass minus VISIBLE_MS (a baseline: page one only), never past the 2-day window.
  const lookback = (rs.okAt ?? rs.base) - VISIBLE_MS;
  // A loss is one episode: a burst keeps the scan cut for the ~2 h the lookback spans, and only its first pass reports it.
  if (!first && lookback < t - KEEP_SENT_MS) loss ??= "no pass completed for over 2 days: creations older than that were not announced";
  // The scan returns oldest first: keep the earliest deferred time this pass finds, so a newer deferral never replaces an older one.
  let deferredAt = rs.deferred === undefined ? undefined : Date.parse(rs.deferred);
  const floor = Math.max(rs.base - (rs.base % 1000), Math.min(lookback, deferredAt ?? lookback), t - KEEP_SENT_MS);
  const creations = async (what: string, path: string) => {
    const r = await scan(path, floor);
    if (r.cut) loss ??= `over ${PAGES_MAX} pages of ${what} since the last pass: older ones may not have been announced`;
    return r.items;
  };
  /** The next pass re-reads this list: an item it could not judge is not left behind a page's ETag. */
  const reread = (path: string) => {
    for (const key of Object.keys(rs.pages)) if (key.startsWith(`${path}${path.includes("?") ? "&" : "?"}`)) delete rs.pages[key];
  };
  /** An item created at `at` that can't be judged yet: the next pass reads `path` back to it (never past the 2-day window). */
  let held = false;
  const hold = (at: string, path: string) => {
    if (deferredAt === undefined || Date.parse(at) < deferredAt) {
      deferredAt = Date.parse(at);
      rs.deferred = at;
    }
    held = true;
    reread(path);
  };

  // 2. Issues opened (the list holds PRs too; they come from the snapshot above). The state is GitHub's now: one closed before it was listed is not new work.
  const issuesPath = `/repos/${repo}/issues?state=all&sort=created&direction=desc`;
  for (const i of await creations("issues", issuesPath)) {
    const key = `issue:${str(dig(i, "id"))}`;
    if (dig(i, "pull_request") || !due(key, dig(i, "created_at"))) continue;
    const author = str(dig(i, "user", "login")) || "ghost";
    const labels = list(dig(i, "labels")).map((l) => short(dig(l, "name"))).slice(0, 10);
    const association = str(dig(i, "author_association"));
    const j = await judge(author, association, signed(str(dig(i, "body"))), () => receiptOf(i));
    if (j.pending) {
      hold(str(dig(i, "created_at")), issuesPath);
      continue;
    }
    rs.sent[key] = t;
    const author_kind = j.kind;
    const member = await isMember(author, association);
    emit({
      id: `${repo}#${str(dig(i, "number"))}:opened`, kind: "issues.opened", author, bot: bot(author), url: str(dig(i, "html_url")), ...clip(`${str(dig(i, "title"))}\n\n${str(dig(i, "body"))}`),
      ...(labels.length ? { labels } : {}), data: { number: Number(dig(i, "number")), author_kind, member, created_at: str(dig(i, "created_at")), labels, state: short(dig(i, "state")) },
    });
  }

  // 3. Issue events (newest first by nature).
  const eventsPath = `/repos/${repo}/issues/events`;
  const issueEvents = await creations("issue events", eventsPath);
  for (const e of issueEvents) if (str(dig(e, "event")) === "reopened" && dig(e, "issue", "pull_request")) noteReopen(Number(dig(e, "issue", "number")), Date.parse(closeStamp(dig(e, "created_at"), "")));
  for (const e of issueEvents) {
    const id = str(dig(e, "id"));
    if (!fresh(`ev:${id}`, dig(e, "created_at"))) continue;
    const pr = Boolean(dig(e, "issue", "pull_request"));
    const n = Number(dig(e, "issue", "number"));
    const actor = str(dig(e, "actor", "login")) || "ghost";
    const event = str(dig(e, "event"));
    const base = { id: `ev:${id}`, author: actor, bot: bot(actor), url: str(dig(e, "issue", "html_url")) };
    if (event === "labeled" || event === "unlabeled") emit({ ...base, kind: `${pr ? "pull_request" : "issues"}.${event}`, data: { number: n, label: short(dig(e, "label", "name")), actor } });
    else if (event === "closed" && pr) {
      // Every close event is its own occurrence, and the event's `created_at` is the close's canonical time: a PR closed,
      // reopened and closed again between two polls is two closes. The open-list diff above announces a close that ended the
      // PR's open stretch; `rs.sent` keyed by that same time is how the two paths agree on one occurrence. Read the PR once
      // for its head (and the opening, for one opened and closed unseen).
      const g = await get(`/repos/${repo}/pulls/${n}`);
      const at = closeStamp(dig(e, "created_at"), str(dig(g?.body, "closed_at")) || isoZ(t));
      const seenKey = `close:${n}:${at}`;
      const body = g?.body;
      // The snapshot describes the PR now, which may be a later state (reopened, or merged after this close): it answers this
      // event only when its own close time is this event's, within GitHub's few-second skew. Otherwise this is a historical
      // close, which was not a merge.
      const bodyAt = closeStamp(dig(body, "closed_at"), "");
      const same = !!bodyAt && Math.abs(Date.parse(bodyAt) - Date.parse(at)) <= CLOSE_SLACK && !reopenedBetween(n, Date.parse(bodyAt), Date.parse(at));
      const known = rs.prs[String(n)];
      if (!rs.sent[seenKey] && !closeSeen(n, at) && (g || known)) {
        const p = g ? prOf(body) : known;
        const j = p && !p.author_kind ? await judge(p.author, p.association, p.signed === true, prReceipt(p)) : undefined;
        // A PR opened and closed unseen whose write is still being sent: the close waits for a pass that can tell.
        if (j?.pending) {
          delete rs.sent[`ev:${id}`];
          hold(str(dig(e, "created_at")), eventsPath);
          continue;
        }
        rs.sent[seenKey] = t;
        if (p) {
          if (j) p.author_kind = j.kind;
          if (g && fresh(`pr:${n}`, dig(body, "created_at"))) emit(opened(p));
          const merged = same ? dig(body, "merged_at") : null;
          const sha = same ? dig(body, "merge_commit_sha") : null;
          emit(closed(p, { head: dig(body, "head"), merged_at: merged, merge_commit_sha: sha, closed_at: at }, closedId(p.n, { closed_at: at, merged_at: merged, merge_commit_sha: sha })));
          rs.closed = [...rs.closed, p.n].slice(-200);
        }
      }
    } else if (event === "reopened" && pr) {
      // A PR closed and reopened between two polls stays in the open list, so the diff above never sees the reopen: this event is
      // the only word of it. Announced only while the feed holds the PR as closed (the diff announces one it saw come back).
      const at = closeStamp(dig(e, "created_at"), isoZ(t));
      const seenKey = `reopen:${n}:${at}`;
      if (!rs.sent[seenKey] && !rs.closed.includes(n)) rs.sent[seenKey] = t;
      else if (!rs.sent[seenKey]) {
        const g = await get(`/repos/${repo}/pulls/${n}`);
        const p = g ? prOf(g.body) : undefined;
        const j = p && !p.author_kind ? await judge(p.author, p.association, p.signed === true, prReceipt(p)) : undefined;
        if (j?.pending) {
          delete rs.sent[`ev:${id}`];
          hold(str(dig(e, "created_at")), eventsPath);
          continue;
        }
        rs.sent[seenKey] = t;
        // Announced only while the PR is open now: one closed again since has its final close announced already, and a reopen
        // arriving after it would put the PR back in a state it has left.
        if (p && str(dig(g?.body, "state")) === "open") {
          if (j) {
            p.author_kind = j.kind;
            p.kind_sure = j.sure;
          }
          // A close the list showed earlier in this pass comes before a reopen the events show after it.
          final.get(n)?.();
          final.delete(n);
          emit({ ...pull(p), id: `${repo}#${n}:reopened:${at}`, kind: "pull_request.reopened", data: record(p) });
          rs.closed = rs.closed.filter((x) => x !== n);
          rs.prs[String(n)] = p;
        }
      }
    } else if (!pr && (event === "closed" || event === "reopened")) {
      // A pull request's close and reopen are `pull_request.*` events (the open-list diff and the branch above): an `issues.*` one for
      // its number would be read as an issue's, which the issue reads refuse for ever.
      emit({ ...base, kind: `issues.${event}`, data: { number: n, actor, state_reason: dig(e, "state_reason") ? short(dig(e, "state_reason")) : null, ...(event === "closed" ? { closed_at: str(dig(e, "created_at")) } : {}) } });
    }
  }

  for (const say of final.values()) say();

  // 4, 5. Comments: conversation and inline review comments (an edit emits nothing).
  const numberIn = (url: unknown) => Number(str(url).split("/").pop());
  const commentKinds = [
    { what: "comments", path: `/repos/${repo}/issues/comments?sort=created&direction=desc`, id: "comment", kind: "issue_comment.created", data: (c: unknown) => ({ number: numberIn(dig(c, "issue_url")), pr: str(dig(c, "html_url")).includes("/pull/") }), tail: (c: unknown) => ({ created_at: str(dig(c, "created_at")) }) },
    { what: "review comments", path: `/repos/${repo}/pulls/comments?sort=created&direction=desc`, id: "review_comment", kind: "pull_request_review_comment.created", data: (c: unknown) => ({ number: numberIn(dig(c, "pull_request_url")), in_reply_to: typeof dig(c, "in_reply_to_id") === "number" ? Number(dig(c, "in_reply_to_id")) : null }), tail: () => ({}) },
  ];
  for (const k of commentKinds)
    for (const c of await creations(k.what, k.path)) {
      const author = str(dig(c, "user", "login")) || "ghost";
      const appBot = await appBotOf(author);
      // GitHub won't say which login the App is, or the write it echoes is still being sent: the comment is read again next
      // pass, never sent misjudged.
      if (appBot === "unknown") {
        hold(str(dig(c, "created_at")), k.path);
        continue;
      }
      const key = `${k.id}:${str(dig(c, "id"))}`;
      if (!due(key, dig(c, "created_at"))) continue;
      const j = await judge(author, str(dig(c, "author_association")), signed(str(dig(c, "body"))), () => receiptOf(c));
      if (j.pending) {
        hold(str(dig(c, "created_at")), k.path);
        continue;
      }
      rs.sent[key] = t;
      emit({
        id: key, kind: k.kind, author, bot: bot(author), url: str(dig(c, "html_url")), ...clip(str(dig(c, "body"))),
        data: { ...k.data(c), author_kind: j.kind, ...(appBot ? { app_bot: true } : {}), ...k.tail(c) },
      });
    }
  if (!held) rs.deferred = undefined;

  // 6. The default branch: the repo itself (its default branch), conditional, every 5 minutes: a renamed or switched default is followed.
  used.add(`repo:${repo}`);
  if (!rs.branch || t - (rs.metaAt ?? 0) >= SETTLED_MS) {
    const m = await get(`/repos/${repo}`, rs.pages[`repo:${repo}`]?.etag);
    if (m) {
      rs.pages[`repo:${repo}`] = { etag: m.etag, items: [], full: false };
      const b = str(dig(m.body, "default_branch"));
      if (b !== rs.branch) {
        rs.branch = b;
        delete rs.pages[`branch:${repo}`];
      }
    }
    rs.metaAt = t;
  }
  if (rs.branch) {
    const key = `branch:${repo}`;
    used.add(key);
    const r = await get(`/repos/${repo}/branches/${encodeURIComponent(rs.branch)}`, rs.pages[key]?.etag);
    const sha = r ? str(dig(r.body, "commit", "sha")) : (rs.tip ?? "");
    if (r) rs.pages[key] = { etag: r.etag, items: [], full: false };
    if (sha && rs.tip && sha !== rs.tip) {
      // The commits the move brought (GitHub's compare, oldest first, page by page): a commit wait ends on any of them, not
      // only the tip this pass saw. An old tip GitHub no longer has (a force-push) leaves the list empty; any other failure
      // fails the pass, which reads the move again from the same tip.
      const commits: string[] = [];
      for (let page = 1; ; page++) {
        const moved = await gh.read(`/repos/${repo}/compare/${rs.tip}...${sha}?per_page=100&page=${page}`);
        if (moved.status === 404 || moved.status === 422) break;
        if (moved.status >= 300) throw new Error(`GitHub answered ${moved.status} comparing ${repo}'s default branch`);
        const got = list(dig(moved.body, "commits")).map((c) => str(dig(c, "sha"))).filter(Boolean);
        commits.push(...got);
        if (got.length < 100 || commits.length >= Number(dig(moved.body, "total_commits") ?? 0)) break;
      }
      emit({ id: nextId(`${repo}:push`), kind: "push", data: { ref: `refs/heads/${rs.branch}`.slice(0, 200), before: rs.tip, after: sha, commits } });
    }
    if (sha) rs.tip = sha;
  }

  // 6b. The default branch's merge queue (GraphQL, the owner's sign-in): each queue entry's group commit is announced once with
  // every PR up to it, and a group commit the queue no longer lists is closed. Read in full (every page), and announced at the
  // baseline too: a group already queued still needs its check, and the source ids keep a repeat from doubling it.
  if (queue === null) rs.groups = {};
  if (queue !== null && rs.branch) {
    const [owner = "", name = ""] = repo.split("/");
    const entries: { oid: string; number: number; head: string }[] = [];
    for (let after: string | undefined; ; ) {
      const q = await gh.graphql("merge_queue", { owner, name, branch: rs.branch, ...(after ? { after } : {}) });
      const page = dig(q.data, "repository", "mergeQueue", "entries");
      for (const e of list(dig(page, "nodes"))) {
        const oid = str(dig(e, "headCommit", "oid"));
        const number = Number(dig(e, "pullRequest", "number"));
        if (oid && Number.isInteger(number)) entries.push({ oid, number, head: str(dig(e, "pullRequest", "headRefOid")) });
      }
      const next = dig(page, "pageInfo", "hasNextPage") === true ? str(dig(page, "pageInfo", "endCursor")) : "";
      if (!next) break;
      after = next;
    }
    const live = new Set(entries.map((e) => e.oid));
    entries.forEach((e, i) => {
      if (rs.groups[e.oid]) return;
      rs.groups[e.oid] = { base_ref: rs.branch ?? "" };
      out.push({ resource: repo, id: `merge_group:${e.oid}`, kind: "merge_group.checks_requested", data: { head: e.oid, base_ref: rs.branch ?? "", prs: entries.slice(0, i + 1).map((x) => ({ number: x.number, head: x.head })) } });
    });
    for (const oid of Object.keys(rs.groups)) {
      if (live.has(oid)) continue;
      delete rs.groups[oid];
      out.push({ resource: repo, id: `merge_group_closed:${oid}`, kind: "merge_group.closed", data: { head: oid } });
    }
  }

  // 7-9. Heads: each open PR's and the default branch's, every pass while unsettled, every 5 minutes once settled.
  const shas = new Set([...Object.values(rs.prs).map((p) => p.head), ...(rs.tip ? [rs.tip] : [])].filter(Boolean));
  for (const sha of Object.keys(rs.heads)) if (!shas.has(sha)) delete rs.heads[sha];
  for (const sha of shas) {
    const known = rs.heads[sha];
    const h: Head = known ?? { first: t, read: 0, settled: false, runs: {}, statuses: {}, reviews: {}, pages: {} };
    rs.heads[sha] = h;
    if (known && h.settled && t - h.read < SETTLED_MS) continue;
    const prs = prsAt(sha);
    const branch = tipBranch(sha);
    const headUsed = new Set<string>();
    const runs = await snapshot(h.pages, `/repos/${repo}/commits/${sha}/check-runs?filter=all`, { map: runOf, schema: Run, pick: (b) => list(dig(b, "check_runs")) }, headUsed);
    for (const r of runs) {
      if (r.status === "completed" && h.runs[String(r.id)]?.status !== "completed") emit({ id: `check:${r.id}`, kind: "check_run.completed", data: { head: sha, name: r.name, conclusion: r.conclusion, prs, ...branch } });
      h.runs[String(r.id)] = r;
    }
    const statuses = await snapshot(h.pages, `/repos/${repo}/commits/${sha}/statuses`, { map: statusOf, schema: Status }, headUsed);
    for (const s of statuses) {
      if (!h.statuses[String(s.id)]) emit({ id: `status:${s.id}`, kind: "status", data: { head: sha, context: s.context, state: s.state, prs: prsAt(sha), ...tipBranch(sha) } });
      h.statuses[String(s.id)] = s;
    }
    for (const n of prs) {
      const reviews = await snapshot(h.pages, `/repos/${repo}/pulls/${n}/reviews`, { map: reviewOf(n), schema: Review }, headUsed);
      for (const v of reviews) {
        // Once per review (its key remembered, the 2-day window): a new head reads the PR's earlier reviews again.
        if (v.state !== "PENDING" && fresh(`review:${v.id}`, v.at)) emit({ id: `review:${v.id}`, kind: "pull_request_review.submitted", author: v.author, bot: bot(v.author), url: v.url, data: { number: v.n, state: v.state, head: v.commit } });
        // A review turning DISMISSED, seen once whatever head it is read at: the repo's record holds the state a head change drops.
        if (v.state === "DISMISSED" && rs.reviews[String(v.id)]?.state !== "DISMISSED") emit({ id: `review_dismissed:${v.id}`, kind: "pull_request_review.dismissed", author: v.author, bot: bot(v.author), url: v.url, data: { number: v.n, review_id: v.id, reviewer: v.author, head: sha } });
        if (v.state !== "PENDING") rs.reviews[String(v.id)] = { n: v.n, state: v.state };
        h.reviews[String(v.id)] = v;
      }
    }
    for (const u of Object.keys(h.pages)) if (!headUsed.has(u)) delete h.pages[u];
    h.read = t;
    const latest = latestStatuses(h);
    h.settled = Object.values(h.runs).every((r) => r.status === "completed") && latest.every((s) => s.state !== "pending") && t - h.first >= YOUNG_MS;
  }
  for (const [id, r] of Object.entries(rs.reviews)) if (!rs.prs[String(r.n)]) delete rs.reviews[id];
  for (const k of Object.keys(rs.pages)) if (!used.has(k)) delete rs.pages[k];
  for (const [k, at] of Object.entries(rs.sent)) if (t - at > KEEP_SENT_MS) delete rs.sent[k];

  const reported = loss !== undefined && !rs.lossOpen;
  rs.lossOpen = loss !== undefined ? true : undefined;
  // The baseline's open PRs ride on the resync (none is announced as opened), so a reader starts what each needs from now; a
  // loss asks every reader to judge the repo again the same way.
  if (first || reported) out.push({ resource: repo, id: `${repo}:resync:${isoZ(t)}`, kind: "github.resync", data: { open: Object.values(rs.prs).slice(0, RESYNC_OPEN).map((p) => ({ number: p.n, author: p.author, draft: p.draft, head: p.head, base: p.base, base_ref: p.base_ref, fork: p.fork, author_kind: p.author_kind ?? "outside" })) } });
  // The idle state's clocks move together (every SETTLED_MS): the heartbeat waits for that tick, so an idle pass between
  // ticks leaves the saved state as it was.
  const tick = rs.okAt === undefined || t - rs.okAt >= SETTLED_MS;
  const level = prState(rs);
  const reason = first ? "baseline" : reported ? "loss" : level.fingerprint !== rs.snap?.fp ? "change" : tick && t - (rs.snap?.at ?? 0) >= SNAPSHOT_EVERY_MS ? "heartbeat" : undefined;
  // Last in the pass, so it follows every edge the pass saw (the contract: factory consumers mark drift due from it).
  if (reason) {
    out.push({ resource: repo, id: nextId(`${repo}:pr_state`), kind: "github.pr_state", data: { v: 1, reason, fingerprint: level.fingerprint, at: isoZ(t), ...level.body } });
    rs.snap = { fp: level.fingerprint, at: t };
  }
  // The lookback's anchor moves with the other clocks (every SETTLED_MS), so an idle pass leaves the saved state as it was; the lookback only reaches that much further back.
  if (tick) rs.okAt = t;
  return { state: rs, events: out, first, ...(reported && loss !== undefined ? { loss } : {}) };
}

const digest = (v: unknown, n: number) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, n);

/** Every open PR of the repo as `github.pr_state` carries it, and the fingerprint of exactly that: stable fields only, so an
 * idle repo emits just the heartbeat and a check still pending does not emit again each pass. */
export function prState(rs: RepoState): { fingerprint: string; body: Record<string, Json> } {
  const reviews = new Map<number, string[]>();
  for (const [id, r] of Object.entries(rs.reviews)) reviews.set(r.n, [...(reviews.get(r.n) ?? []), `${id}:${r.state}`]);
  const prs = Object.values(rs.prs).sort((a, b) => a.n - b.n).map((p) => {
    const h = rs.heads[p.head];
    const latest = new Map<string, Run>();
    for (const r of Object.values(h?.runs ?? {})) if ((latest.get(r.name)?.id ?? -1) < r.id) latest.set(r.name, r);
    const runs = [...latest.values()];
    const failed = runs.filter((r) => r.status === "completed" && FAILED.has(r.conclusion ?? "")).map((r) => r.name).sort();
    const state = !runs.length ? "none" : failed.length ? "failure" : runs.some((r) => r.status !== "completed") ? "pending" : "success";
    const statuses = Object.fromEntries((h ? latestStatuses(h) : []).sort((a, b) => a.context.localeCompare(b.context)).map((s) => [s.context, s.state]));
    const seen = reviews.get(p.n)?.sort() ?? [];
    return { number: p.n, head: p.head, base_ref: p.base_ref, draft: p.draft, fork: p.fork, author: p.author, author_kind: p.author_kind ?? "outside", labels: [...p.labels].sort(), reviews: seen.length ? digest(seen, 16) : "", checks: { state, failed }, statuses };
  });
  const body = { default_branch: rs.branch ?? "", default_tip: rs.tip ?? "", prs };
  return { fingerprint: digest(body, 32), body };
}

function latestStatuses(h: Head): Status[] {
  const by = new Map<string, Status>();
  for (const s of Object.values(h.statuses)) {
    const had = by.get(s.context);
    if (!had || had.id < s.id) by.set(s.context, s);
  }
  return [...by.values()];
}

// A digest of what the repo's pages said last: the token cursor changes only when some page did.
export function tokenOf(rs: RepoState): string {
  const parts = Object.entries(rs.pages).map(([u, p]) => `${u}\n${p.etag}`);
  for (const h of Object.values(rs.heads)) for (const [u, p] of Object.entries(h.pages)) parts.push(`${u}\n${p.etag}`);
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex").slice(0, 32);
}
