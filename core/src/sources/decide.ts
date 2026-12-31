import { HISTORY_ALL_DAYS, type AuthNeed, type Cursor, type FetchFrom, type Item, type Json, type Row, type SourceEvent, type Table } from "../../sdk/src/source.ts";
import { backoff as doubling } from "../../sdk/src/backoff.ts";
import type { IngestFailure } from "../kinds/telemetry.ts";

// The source runner's pure rules: news or history, derived events, which cursor a pass reads and from where, backoff,
// which streams bulk-off keeps, and the scope lifecycle (S1-S11). The shells load rows, call these and apply the result.

export type Up = "new" | "changed" | "same" | "none";
export type Walk = "live" | "history";
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Whether a scope walks history: a positive window, or every record with no date window. */
export const hasHistory = (historyDays: number): boolean => historyDays !== 0;
/** Where a scope's history starts: the epoch for all history, else `since` less its days. */
export const historyStart = (historyDays: number, since: Date): Date => (historyDays === HISTORY_ALL_DAYS ? new Date(0) : new Date(since.getTime() - historyDays * DAY));

// A recovery walk's frozen range: every item in it is owed an announcement, before activation too (only an explicit replay
// owes that far back).
export type Owed = { from: Date; to: Date };

// A silent page (a re-baseline walk) announces nothing and writes baseline. Otherwise an item is news iff its vendor time is
// at or after `liveSince`; an owed recovery walk announces every item in its range, but a historical item it re-reads stays
// baseline so `source_new` does not present history as news. A recovered item's news is dated from the account's activation
// (`activation`), because a scope discovered later owes items from its creation, which can predate the scope's `liveSince`
// and are still news. News announces its explicit transitions always (two of them can map to identical row columns), a
// derived event only when its row moved, and inside an owed range every item: the receipt (`events.keys`) decides, so
// whichever walk commits an item first, it is announced once.
// `late`: the item is a feature-required row on a live read (not a first backfill or a replay): a row first seen then is
// news even when its vendor time is before `liveSince` (a thread reply whose thread became relevant after it was posted).
export function classify(item: Pick<Item, "at" | "events">, up: Up, liveSince: Date, o: { silent: boolean; owed?: Owed | undefined; late?: boolean; activation?: Date | undefined }): { baseline: boolean; announce: boolean; recovered: boolean } {
  if (o.silent) return { baseline: true, announce: false, recovered: false };
  const at = Date.parse(item.at);
  const recovered = o.owed !== undefined && at >= o.owed.from.getTime() && at <= o.owed.to.getTime();
  const news = at >= (recovered && o.activation !== undefined ? o.activation.getTime() : liveSince.getTime()) || (o.late === true && up === "new");
  return { baseline: !news, announce: recovered || (news && ((item.events?.length ?? 0) > 0 || up === "new" || up === "changed")), recovered };
}

// One event per news row of a table that declares `announce`: a new row by its id, a changed one by its id and the item's
// time. A recovery re-read of an unchanged row keys as its first announcement did, so the receipt dedupes it.
export function deriveEvent(table: Table, row: Row, at: string, up: Up): SourceEvent | undefined {
  if (!table.announce) return undefined;
  // Each key part is escaped, so no two keys share an id.
  const id = `${table.name}:${table.key.map((k) => encodeURIComponent(String(row[k] ?? ""))).join("/")}`;
  const resource = row[table.announce.resource];
  return {
    id,
    kind: table.announce.kind,
    object: table.name,
    ...(resource == null ? {} : { resource: String(resource) }),
    ...(up === "changed" ? { revision: at } : {}),
    data: row,
  };
}

/** The reserved `requiredBy` entry that follows consumers' declared demand (a manifest's `feeds`): `@feeds` is the item's own stream (a table name, or a scope's name before `:`), `@feeds:<stream>` a named one. */
export const FEEDS = "@feeds";

// A stream is written with bulk ingest off only when an enabled feature needs it, an enabled app declares its source, or a loaded
// module's `feeds` names it (`fed`: the stream names of this source's connection; `stream`: the item's own).
export function required(requiredBy: readonly string[] | undefined, o: { bulk: boolean; features: ReadonlySet<string>; appSource: boolean; fed?: ReadonlySet<string> | undefined }, stream?: string): boolean {
  const demanded = (f: string) => (f === FEEDS ? stream !== undefined && o.fed?.has(stream) === true : f.startsWith(`${FEEDS}:`) ? o.fed?.has(f.slice(FEEDS.length + 1)) === true : o.features.has(f));
  return o.bulk || o.appSource || (requiredBy ?? []).some(demanded);
}

/** The streams of `connection` that `fed` (`<connection>.<stream>` entries) names. */
export const fedOf = (fed: readonly string[] | undefined, connection: string): Set<string> => new Set((fed ?? []).filter((f) => f.startsWith(`${connection}.`)).map((f) => f.slice(connection.length + 1)));

/** The shortest wait after a rate limit, whatever the vendor said. */
export const RATE_LIMIT_MIN_MS = 1000;

/** The account's wait after a limit whose vendor named none: 30 s, doubling per limit in a row, to an hour. */
const LIMIT_BACKOFF_MS = 30_000;
/** The most passes an account has in flight; a rate limit narrows it until good pages widen it back. Per account, never shared, so one
 * account's backlog cannot hold up another's. */
export const OPEN_PASSES = 8;

// `limitedUntil`: the end of the vendor's pause, whichever answer asked for it (a refused read or a good page's Retry-After).
type AccountPace = { pausedUntil: Date | null; limitedUntil: Date | null; limits: number; maxPasses: number | null };

// A vendor's rate limit (or a pause it asked for on a good page, `slow` false) on an account: when its passes may start again
// and how many may run at once. The first limit of a pause counts and halves the passes in flight (`running`, the account's
// passes now, this one included); a limit met by a pass already in flight when the pause began only extends the wait, so a
// burst of answers to one limit is one decrease. The vendor's Retry-After is honoured; without one, the wait backs off.
export function accountLimit(a: AccountPace, o: { now: Date; retryAfterMs: number | undefined; slow: boolean; running: number }): AccountPace {
  const fresh = !a.limitedUntil || a.limitedUntil <= o.now;
  // A good page's Retry-After sets the same wait without being a counted limit, so `limits === 0` still lets the first real
  // limit inside it count and narrow the bound.
  const counts = o.slow && (a.limits === 0 || fresh);
  const limits = counts ? a.limits + 1 : a.limits;
  // Without the vendor's word, only the limit that counts sets a wait; one met inside the pause leaves it as it is.
  const wait = o.retryAfterMs ?? (counts ? doubling(Math.max(0, limits - 1), { firstMs: LIMIT_BACKOFF_MS, maxMs: HOUR }) : 0);
  const until = new Date(o.now.getTime() + Math.max(wait, RATE_LIMIT_MIN_MS));
  const pausedUntil = a.pausedUntil && a.pausedUntil > until ? a.pausedUntil : until;
  // Never above half the open bound, so reopening always takes good pages.
  const maxPasses = counts ? Math.max(1, Math.min(Math.floor(Math.min(a.maxPasses ?? o.running, o.running) / 2), OPEN_PASSES / 2)) : a.maxPasses;
  // The latest vendor window stands: a limit met inside it extends it when longer, and a shorter answer never shortens it.
  const limitedUntil = a.limitedUntil && a.limitedUntil > until ? a.limitedUntil : until;
  return { pausedUntil, limitedUntil, limits, maxPasses };
}

export function backoff(fails: number, everyMs: number, retryAfterMs?: number): number {
  const exp = doubling(Math.max(0, fails - 1), { firstMs: Math.max(everyMs, 1000), maxMs: HOUR });
  return Math.max(retryAfterMs ?? 0, exp);
}

// A scope whose only outcome is an authorization refusal (a sign-in that expired or was revoked, an org's SAML SSO, an OAuth
// app an org restricts, a GitHub App not installed) cannot recover by polling: after this many refusals in a row, with no
// successful pass between, it stops running at its normal cadence and retries on a backoff that doubles to a day. One owner
// connection action (a reconnect or an explicit reset) clears it at once.
export const AUTH_FAILS = 3;
const AUTH_BACKOFF_MS = 30 * 60_000;
const AUTH_MAX_BACKOFF_MS = 24 * HOUR;
function authBackoff(fails: number): number {
  return fails < AUTH_FAILS ? 0 : doubling(fails - AUTH_FAILS, { firstMs: AUTH_BACKOFF_MS, maxMs: AUTH_MAX_BACKOFF_MS });
}

// What a scope holds while the vendor refuses it for authorization: the provider's own words and the page that fixes it, with
// how many refusals in a row led here and which walk was refused. Under `AUTH_FAILS` the scope still polls at its normal
// cadence; from it on it is backed off and its state is `needs_authorization`.
type AuthState = AuthNeed & { fails: number; walk: Walk };

// A page token a walk's listing already restarted from page 1 after, and how many times it has been refused (a repeated
// refusal backs off instead of restarting again).
type PageRefusal = { walk: Walk; page: string; refusals: number };

/** The most distinct refused page tokens a walk's listing restarts from page 1 for before it backs off. */
export const PAGE_RESTARTS = 4;

// A history walk's frozen range. With `owed`, a recovery walk: it announces, its claim is fenced by `id`, it keeps the
// ranges its reads could not serve (`lost`) and its own retry clock (`retryAt`, `fails`), so a failing walk never holds up
// live intake. Without it, the silent re-baseline of a retired or empty scope (or the first-connect history window).
type WalkRange = { from: string; to: string; id?: string | undefined; owed?: true | undefined; lost?: { from: string; to: string }[] | undefined; startedAt?: string | undefined; retryAt?: string | undefined; fails?: number | undefined };

export type ScopeState = {
  state: "starting" | "history" | "live" | "needs_authorization" | "retired";
  retire: "keep" | "purge";
  // Activation: news starts here; a reconnect never moves it.
  liveSince: Date | null;
  live: Cursor | null;
  history: Cursor | null;
  highCommitted: Date | null;
  // Verified coverage (C1): where a complete, read live page sequence began, the last time one committed.
  coveredTo: Date | null;
  // Where the live page sequence under way began, committed with its paged cursor.
  seqFrom: Date | null;
  // When the live walk last committed a page and the doorbell count that read saw: live keeps its cadence while a history walk waits.
  liveAt: Date | null;
  liveWakes: number;
  // When a baseline history walk next runs after yielding, so live keeps its own cadence meanwhile.
  historyRetryAt: Date | null;
  // Owed (C1): the earliest unproven point not yet claimed by a walk; one merged range to now.
  owedFrom: Date | null;
  historyDays: number;
  // The page cursors each walk's listing already restarted from page 1 after, with how many times each was refused.
  pageRefusals: PageRefusal[];
  // Where the baseline walk started (1970 for all history); kept after the walk ends.
  baselineFrom: Date | null;
  // A silent baseline's last page, kept while its scope is retired, so a reconnect resumes the walk instead of losing it.
  baselineCursor: Cursor | null;
  everyMs: number;
  resync: WalkRange | null;
  nextAt: Date | null;
  liveRun: string | null;
  fails: number;
  lastError: string | null;
  auth: AuthState | null;
  retiredAt: Date | null;
  // The doorbell's count (`sources.wake`), read only: the wake itself writes it, never a transition.
  wakes?: number;
};

type SourceShape = { cursor: "time" | "token"; overlapMs: number };

// While a history walk is pending, live is due on its own cadence, an unfinished live sequence, or a doorbell ring.
const liveDue = (s: Pick<ScopeState, "state" | "everyMs" | "liveAt" | "liveWakes" | "seqFrom" | "wakes">, now: Date): boolean =>
  s.state !== "history" || s.liveAt === null || s.seqFrom !== null
    || (s.everyMs > 0 && now.getTime() - s.liveAt.getTime() >= s.everyMs) || (s.wakes ?? 0) > s.liveWakes;

// Which walk a pass step reads. Live and a pending history walk take turns (`last` is the walk the previous step read), so
// neither a busy live feed nor a long walk starves the other; while a history walk is pending, live runs only when its own
// cadence is due, an earlier live sequence is unfinished, or the doorbell rang. `held` are the walks that yielded and wait on
// their own clock inside this pass: the other walk goes on.
export function walkOf(s: Pick<ScopeState, "state" | "resync" | "everyMs" | "liveAt" | "liveWakes" | "seqFrom" | "wakes" | "historyRetryAt">, o: { liveDone: boolean; last?: Walk | undefined; now: Date; held?: readonly Walk[] | undefined }): Walk | undefined {
  const held = o.held ?? [];
  const live = !o.liveDone && liveDue(s, o.now) && !held.includes("live");
  const retry = s.resync?.retryAt !== undefined ? Date.parse(s.resync.retryAt) : s.historyRetryAt?.getTime();
  const history = s.state === "history" && !(retry !== undefined && retry > o.now.getTime()) && !held.includes("history");
  if (history && (!live || o.last === "live")) return "history";
  return live ? "live" : undefined;
}

export function fetchFrom(s: ScopeState, src: SourceShape, walk: Walk): FetchFrom {
  if (walk === "history") {
    const page = s.history?.page;
    const range = s.resync ?? { from: historyStart(s.historyDays, s.liveSince ?? new Date(0)).toISOString(), to: (s.liveSince ?? new Date(0)).toISOString() };
    return { since: range.from, until: range.to, ...(page === undefined ? {} : { page }) };
  }
  const c = s.live;
  if (!c) throw new Error("a live walk needs a live cursor");
  if (c.kind === "time") return { since: new Date(Date.parse(c.high) - src.overlapMs).toISOString(), ...(c.page === undefined ? {} : { page: c.page }) };
  return { token: c.token, ...(c.page === undefined ? {} : { page: c.page }) };
}

// Where a gap starts: the last proven boundary, else activation.
// Where a gap's debt starts: the last proven boundary less the source's overlap, the same margin a live read re-reads.
/** The mark a replaced live cursor carries until a live page proves it: refused again before that, the pass backs off. */
export const RELIVED = "the live cursor was refused and replaced from now";

export const gapFrom = (s: Pick<ScopeState, "coveredTo" | "liveSince">, overlapMs: number): Date | null => {
  const at = s.coveredTo ?? s.liveSince;
  return at ? new Date(at.getTime() - overlapMs) : null;
};

// The owed range a committed history page of `s` belongs to, when it is a recovery walk.
export const owedOf = (s: Pick<ScopeState, "resync">): Owed | undefined => (s.resync?.owed ? { from: new Date(s.resync.from), to: new Date(s.resync.to) } : undefined);

export type Disposition = { outcome: "window_expired" | "repaired" | "retired" | "resynced"; why: string; detail: Record<string, Json> };
export type ScopeEffect =
  | { kind: "disposition"; d: Disposition }
  | { kind: "event"; event: "source.resync_needed" | "source.resynced"; body: Record<string, Json> }
  // `failure`: why a pass failed, as decided here (product telemetry counts it; the error text stays local).
  // `run`: the pass whose start marker this effect finishes; `drop`: the pass was released before reading anything, so its
  // start marker is removed instead of finished; `keepRunning`: a nonterminal failure is recorded without finishing it.
  | { kind: "ingest_run"; status: "gap" | "retired" | null; detail?: string; error?: string; failure?: IngestFailure; finished?: boolean; drop?: true; keepRunning?: true; run?: string }
  | { kind: "purge" }
  // Resolves the scope's open `window_expired` rows inside `from`..`to` that overlap none of `except` (what the walk could not serve).
  | { kind: "resolve_window"; from: string; to: string; except: { from: string; to: string }[] };

export type ScopeEvent =
  // S1 / S11: `scopes()` declares it (a retired scope restarts). `owe`: where a new scope's reading starts owed (a scope the
  // vendor created after the account's activation, or the account's day 0).
  | { kind: "declared"; retire: "keep" | "purge"; historyDays: number; everyMs: number; owe?: Date | undefined }
  // S2: the pass's first step took the live cursor (and the history cursor when history is wanted).
  | { kind: "started"; run: string; live: Cursor; history: Cursor | null; liveSince: Date }
  // S3 (+ S6b): a page of `walk` committed. `fetchedAt` is when the page's fetch began; `seqFrom` when the live page sequence
  // it ends began (unknown when the sequence started in an earlier pass); `wakes` the doorbell count the live read began at.
  // `unread`: the module read nothing from the vendor.
  | { kind: "committed"; run: string; walk: Walk; next: Cursor | undefined; done: boolean; high: Date | null; fetchedAt: Date; seqFrom?: Date | undefined; wakes?: number; lost?: { from: string; to: string; why?: string | undefined }[]; unread?: true }
  // S4: the history listing was refused; its page restarts inside the same frozen range.
  | { kind: "repaired"; run: string; cursor: Cursor }
  // S4: a walk's page cursor was refused; its listing restarts from page 1 with the same head and no gap.
  | { kind: "restarted"; run: string; walk: Walk; page: string }
  // S4: the same page cursor was refused again after its restart; the listing backs off without failing the scope.
  | { kind: "pageRefused"; run: string; walk: Walk; page: string }
  // S4: the live cursor was refused; `live` is a fresh one from now, and everything since the last proven boundary is owed.
  | { kind: "relived"; run: string; live: Cursor; gap: Date | null }
  // A gap (C1): a reconnect, a pause, a connector's signal, an owner's or agent's replay "from T". Widens the owed range.
  | { kind: "owe"; from: Date }
  // The fetch decision: a live scope that owes claims its debt into a recovery walk, before any vendor call.
  | { kind: "claim"; run: string; id: string; to: Date }
  // A recovery walk's page failed: only the walk backs off; live intake goes on.
  | { kind: "walkFailed"; run: string; error: string; retryAfterMs?: number | undefined }
  // S5: an error, a rate limit or a deadline. A rate limit is the vendor's pacing, not a fault: it waits exactly what the vendor asked
  // and is not a failure in a row (`fails`), so a first backfill over thousands of scopes is not backed off for hours by its own pace.
  | { kind: "failed"; run: string; error: string; retryAfterMs?: number; rateLimited?: true; overran?: true }
  // S5b: the vendor refused for authorization only; `url` is where the owner fixes it (the provider's page, or the board's
  // connect page the kernel fills in when the provider names none), and `walk` which read it refused.
  | { kind: "auth"; run: string; need: AuthNeed & { url: string }; walk: Walk }
  // The owner reconnected the account or explicitly reset the scope: an authorization backoff clears at once.
  | { kind: "resume" }
  // S6: the vendor can list the first-connect history window only from later: what it cannot list is recorded.
  | { kind: "expired"; run: string; from: string; to: string; why: string }
  // A retired or empty scope's re-baseline: its own live cursor when it has one (else a fresh one now), and (when the source
  // keeps history) a silent walk over its window. `kept` says the live cursor is the scope's own, so its checkpoints stay.
  | { kind: "rebuild"; live: Cursor; history: Cursor | null; liveSince: Date; from: string; to: string; kept: boolean }
  // S8: no longer declared, or the account disconnected; `purge` only when the source asked for it. A disconnect keeps the
  // scope's activation, coverage and debt for its return.
  | { kind: "retired"; purge: boolean; why?: string; bulk?: boolean; gap?: Date | null }
  // S9: the pass ended; `unfinished` when a walk stopped before `done`.
  // `walkYieldMs`: a recovery walk yielded for its own clock, leaving live polling on its cadence.
  // `liveWaitMs`/`historyWaitMs`: how long a yielded walk of that kind is held; `delayMs`: the account's own wait.
  // `detail`: a non-error note recorded on the pass's ingest row (a vendor refusal the scope backed off from).
  | { kind: "ended"; run: string; unfinished: boolean; delayMs?: number; walkYieldMs?: number; liveWaitMs?: number; historyWaitMs?: number; detail?: string }
  // S10: the run died without ending the pass.
  | { kind: "lost"; run: string }
  // A run that found its account paused before reading anything gives the scope back: no pass happened, so none is recorded,
  // and the scheduler starts it again once the pause ends.
  | { kind: "released"; run: string };

export type Step = { state: ScopeState; effects: ScopeEffect[] } | { refused: string };

// Whether a scope event can append to the event log (a walk's completion, a lost range): its shell takes the workspace's
// event head before the scope row, the order every page takes them in. A finished history walk counts whether or not it was
// a recovery, because that is known only once the scope is read.
export function emitsEvents(e: Pick<ScopeEvent, "kind"> & { walk?: Walk; done?: boolean; lost?: readonly unknown[] | undefined }): boolean {
  if (e.kind === "expired") return true;
  return e.kind === "committed" && ((e.lost?.length ?? 0) > 0 || (e.walk === "history" && e.done === true));
}

const running = (s: ScopeState) => s.state === "starting" || s.state === "history" || s.state === "live" || s.state === "needs_authorization";
// A scope past the bound: it waits on the owner and retries only on the backoff (or when they reconnect or reset it).
const backedOff = (s: Pick<ScopeState, "auth">) => (s.auth?.fails ?? 0) >= AUTH_FAILS;
const livePageRefusing = (s: Pick<ScopeState, "pageRefusals">) => s.pageRefusals.some((r) => r.walk === "live" && r.refusals >= 2);
const minDate = (...ds: (Date | null | undefined)[]): Date | null => ds.reduce<Date | null>((m, d) => (d && (!m || d < m) ? d : m), null);
// The debt a dropped walk owes back, folded into the owed range.
const foldWalk = (s: Pick<ScopeState, "owedFrom" | "resync">): Date | null => minDate(s.owedFrom, s.resync?.owed ? new Date(s.resync.from) : null);

export function scopeStep(s: ScopeState | undefined, e: ScopeEvent, now: Date): Step {
  if (e.kind === "declared") {
    if (s && s.state !== "retired") {
      // A faster cadence (or a one-time scope made recurring) holds from now: a healthy idle scope waiting out the old, longer
      // wait is due by the new one. A failing or refused scope keeps its backoff.
      const due = new Date(now.getTime() + e.everyMs);
      const pageWait = s.nextAt !== null && s.nextAt > now && livePageRefusing(s);
      const sooner = e.everyMs > 0 && (s.everyMs === 0 || e.everyMs < s.everyMs) && (s.state === "live" || s.state === "history") && s.liveRun === null && s.fails === 0 && s.auth === null && !pageWait && (s.nextAt === null || s.nextAt > due);
      // A first connect whose scopes an ordinary listing declared first still owes its Day-0 window: fold the debt in and
      // make a healthy idle scope walk it now.
      const owed = e.owe ? { owedFrom: minDate(s.owedFrom, e.owe), baselineFrom: s.baselineFrom ?? e.owe, ...(s.liveRun === null && s.fails === 0 && s.auth === null && !pageWait ? { nextAt: minDate(s.nextAt, now) } : {}) } : {};
      return { state: { ...s, retire: e.retire, historyDays: e.historyDays, everyMs: e.everyMs, ...(sooner ? { nextAt: due } : {}), ...owed }, effects: [] };
    }
    // A scope back from a disconnect keeps its activation, coverage and debt; any other restart is a fresh activation.
    const back = s && s.owedFrom !== null;
    return {
      state: {
        state: "starting", retire: e.retire, liveSince: back ? s.liveSince : null, live: null, history: null, highCommitted: null, coveredTo: back ? s.coveredTo : null, seqFrom: null, liveAt: null, liveWakes: 0, historyRetryAt: null,
        owedFrom: minDate(back ? s.owedFrom : null, e.owe), historyDays: e.historyDays, pageRefusals: [], baselineFrom: back ? s.baselineFrom : (e.owe ?? null), baselineCursor: back ? s.baselineCursor : null, everyMs: e.everyMs, resync: null, nextAt: now, liveRun: null, fails: 0,
        lastError: null, auth: null, retiredAt: null,
      },
      effects: [],
    };
  }
  if (!s) return { refused: "no such scope" };
  const mine = "run" in e && s.liveRun === e.run;
  switch (e.kind) {
    case "started": {
      if (!mine || s.state !== "starting") return { refused: "the scope is not starting under this run" };
      // A scope back from a disconnect keeps its activation and reads its gap as owed. A first start walks the silent history
      // window, unless the scope starts owed (Day 0, or a scope the vendor created during a gap): its walk reads that range.
      // An all-history baseline a disconnect interrupted resumes from its last page, so the records it had not reached are
      // still read; the gap that came meanwhile is owed afterwards, as its own walk.
      const start = s.liveSince ?? e.liveSince;
      const resume = hasHistory(s.historyDays) && s.baselineFrom?.getTime() === historyStart(s.historyDays, start).getTime() ? s.baselineCursor : null;
      const history = resume ?? (hasHistory(s.historyDays) && s.liveSince === null && s.owedFrom === null ? e.history : null);
      // `liveSince` is the instant before the live cursor was taken, so anything the cursor reads forward is news.
      return { state: { ...s, state: history ? "history" : "live", live: e.live, seqFrom: null, history, pageRefusals: [], baselineCursor: null, baselineFrom: resume ? s.baselineFrom : history ? historyStart(s.historyDays, s.liveSince ?? e.liveSince) : s.baselineFrom, liveSince: s.liveSince ?? e.liveSince, fails: 0, lastError: null, auth: null }, effects: [] };
    }
    case "committed": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const effects: ScopeEffect[] = [];
      // A page the vendor answered for the refused walk is the proof that authorization works again: the scope returns to its
      // normal cadence. A live page that commits first does not clear a refusal of the history walk (it is a different read),
      // and a page the module read nothing for is no answer at all.
      const clear = s.auth === null || (s.auth.walk === e.walk && !e.unread);
      // Only a live page proves a replaced live cursor; a walk's page leaves that mark.
      let next: ScopeState = { ...s, fails: 0, lastError: e.walk === "history" && s.lastError === RELIVED ? RELIVED : null, pageRefusals: e.done ? withoutRefusal(s.pageRefusals, e.walk) : s.pageRefusals, ...(clear ? { auth: null } : {}), ...(s.state === "needs_authorization" && clear ? { state: "live" as const } : {}) };
      const lost = e.lost ?? [];
      if (e.walk === "live") {
        const cursor = e.next ?? (s.live && e.done ? dropPage(s.live) : s.live);
        // Coverage moves only when a read sequence finished, to where it began.
        const covered = e.done && !e.unread && e.seqFrom ? maxDate(s.coveredTo, e.seqFrom) : s.coveredTo;
        next = { ...next, live: cursor, highCommitted: maxDate(s.highCommitted, e.high), coveredTo: covered, seqFrom: e.done ? null : (e.seqFrom ?? s.seqFrom), liveAt: now, ...(e.wakes === undefined ? {} : { liveWakes: e.wakes }) };
      } else if (e.done) {
        // A walk that read nothing cannot claim the range was resynced; it ends the walk and leaves any open gap for Resync.
        if (s.resync && !e.unread) {
          const except = [...(s.resync.lost ?? []), ...lost];
          effects.push({ kind: "event", event: "source.resynced", body: { from: s.resync.from, to: s.resync.to } }, { kind: "resolve_window", from: s.resync.from, to: s.resync.to, except });
          effects.push({ kind: "disposition", d: { outcome: "resynced", why: `resynced ${s.resync.from} to ${s.resync.to}`, detail: { from: s.resync.from, to: s.resync.to } } });
        }
        next = { ...next, state: "live", history: null, resync: null, historyRetryAt: null };
      } else {
        const { retryAt: _r, fails: _f, ...walk } = s.resync ?? { from: "", to: "" };
        next = { ...next, history: e.next ?? s.history, historyRetryAt: null, resync: s.resync ? { ...walk, ...(lost.length && s.resync.owed ? { lost: [...(s.resync.lost ?? []), ...lost.map(({ from, to }) => ({ from, to }))] } : {}) } : null };
      }
      for (const l of lost) {
        effects.push({ kind: "disposition", d: { outcome: "window_expired", why: l.why ?? `the vendor can no longer list ${l.from} to ${l.to}`, detail: { from: l.from, to: l.to } } });
        effects.push({ kind: "event", event: "source.resync_needed", body: { from: l.from, to: l.to } });
      }
      return { state: next, effects };
    }
    case "repaired": {
      if (!mine || s.state !== "history") return { refused: "superseded" };
      // The walk keeps its id and frozen range; only its page restarts.
      return {
        state: { ...s, history: e.cursor, pageRefusals: withoutRefusal(s.pageRefusals, "history") },
        effects: [
          { kind: "disposition", d: { outcome: "repaired", why: "the history cursor was refused; its walk restarts its page", detail: { walk: "history" } } },
          { kind: "ingest_run", status: "gap", detail: "history cursor refused; re-reading the walk's range from its start" },
        ],
      };
    }
    case "restarted": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const cursor = e.walk === "live" ? s.live : s.history;
      if (!cursor) return { refused: "no cursor to restart" };
      // A pagination cursor is not the head: the head keeps its position and the listing restarts from page 1 in place.
      return {
        state: {
          ...s,
          [e.walk === "live" ? "live" : "history"]: dropPage(cursor),
          pageRefusals: [...s.pageRefusals.filter((r) => !(r.walk === e.walk && r.page === e.page)), { walk: e.walk, page: e.page, refusals: 1 }],
        },
        effects: [{ kind: "disposition", d: { outcome: "repaired", why: `the ${e.walk} page cursor was refused; its listing restarts from its first page`, detail: { walk: e.walk, page: e.page } } }],
      };
    }
    case "pageRefused": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const cursor = e.walk === "live" ? s.live : s.history;
      if (!cursor) return { refused: "no cursor to restart" };
      const walkRefusals = s.pageRefusals.filter((r) => r.walk === e.walk);
      const prior = walkRefusals.find((r) => r.page === e.page);
      const refusals = prior ? prior.refusals + 1 : Math.max(2, ...walkRefusals.map((r) => r.refusals + 1));
      // The same page token was refused after its restart, or the listing hit its restart bound with a fresh token: drop
      // the page so a later pass tries page 1 again, keep the refusal bounded, and back the scope off without a failure.
      let pageRefusals: PageRefusal[];
      if (prior !== undefined) {
        pageRefusals = s.pageRefusals.map((r) => (r.walk === e.walk && r.page === e.page ? { ...r, refusals } : r));
      } else if (walkRefusals.length < PAGE_RESTARTS) {
        pageRefusals = [...s.pageRefusals, { walk: e.walk, page: e.page, refusals }];
      } else {
        const victim = walkRefusals.reduce((a, b) => (b.refusals < a.refusals ? b : a));
        pageRefusals = s.pageRefusals.map((r) => (r.walk === victim.walk && r.page === victim.page ? { walk: e.walk, page: e.page, refusals } : r));
      }
      const retryAt = new Date(now.getTime() + backoff(refusals, s.everyMs));
      return {
        state: {
          ...s,
          [e.walk === "live" ? "live" : "history"]: dropPage(cursor),
          pageRefusals,
          ...(e.walk === "live"
            ? { nextAt: retryAt }
            : s.resync
              ? { resync: { ...s.resync, retryAt: retryAt.toISOString() } }
              : { historyRetryAt: retryAt }),
        },
        effects: [],
      };
    }
    case "relived": {
      if (!mine || !running(s)) return { refused: "superseded" };
      // The replacement reads forward from now; what the dead cursor had not proven is owed and read back by a walk.
      return {
        state: { ...s, live: e.live, seqFrom: null, owedFrom: minDate(s.owedFrom, e.gap), lastError: RELIVED, pageRefusals: withoutRefusal(s.pageRefusals, "live") },
        effects: [
          { kind: "disposition", d: { outcome: "repaired", why: "the live cursor was refused and replaced; its gap is owed", detail: { walk: "live" } } },
          { kind: "ingest_run", status: "gap", detail: "live cursor refused; reading on from now and recovering the gap" },
        ],
      };
    }
    case "owe": {
      const owedFrom = minDate(s.owedFrom, e.from);
      // A retired scope keeps the debt for its return; a running pass ends into it; an idle scope is due now unless a backoff holds.
      if (s.state === "retired" || s.liveRun !== null) return { state: { ...s, owedFrom }, effects: [] };
      const waiting = backedOff(s) || s.state === "needs_authorization" || (s.nextAt !== null && s.nextAt > now && (s.fails > 0 || livePageRefusing(s)));
      return { state: { ...s, owedFrom, nextAt: waiting ? s.nextAt : minDate(s.nextAt, now) }, effects: [] };
    }
    case "claim": {
      if (!mine || s.state !== "live" || s.owedFrom === null || s.resync !== null) return { refused: "nothing to claim" };
      const from = s.owedFrom.toISOString();
      return { state: { ...s, state: "history", history: { kind: "time", high: from }, historyRetryAt: null, resync: { from, to: e.to.toISOString(), id: e.id, owed: true, lost: [], startedAt: now.toISOString() }, owedFrom: null }, effects: [] };
    }
    case "walkFailed": {
      if (!mine || s.state !== "history" || !s.resync) return { refused: "superseded" };
      const fails = (s.resync.fails ?? 0) + 1;
      const retryAt = new Date(now.getTime() + backoff(fails, s.everyMs, e.retryAfterMs)).toISOString();
      return { state: { ...s, resync: { ...s.resync, fails, retryAt }, lastError: e.error.slice(0, 500) }, effects: [{ kind: "ingest_run", status: null, error: `history walk: ${e.error.slice(0, 480)}`, failure: "walk", keepRunning: true }] };
    }
    case "failed": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const fails = e.rateLimited ? s.fails : s.fails + 1;
      const effects: ScopeEffect[] = [{ kind: "ingest_run", status: null, error: e.error.slice(0, 500), failure: e.rateLimited ? "rate_limited" : e.overran ? "overran" : "error", run: e.run }];
      // A transient failure (a timeout, a 5xx, a rate limit) never starts or deepens an authorization backoff: a scope already
      // waiting for the owner keeps that state and its next try, and one that is healthy backs off as it always has.
      const retry = new Date(now.getTime() + (e.rateLimited ? Math.max(e.retryAfterMs ?? 0, RATE_LIMIT_MIN_MS) : backoff(fails, s.everyMs, e.retryAfterMs)));
      // A scope past the bound never shortens its wait on a transient failure: the last authorization delay is a floor, so a
      // 502 on the retry does not drop it back to the ordinary cadence. A due one keeps that same delay for its next try.
      if (s.state === "needs_authorization" || backedOff(s)) {
        const floor = s.nextAt && s.nextAt > now ? s.nextAt : new Date(now.getTime() + authBackoff(s.auth?.fails ?? 0));
        return { state: { ...s, fails, lastError: e.error.slice(0, 500), liveRun: null, nextAt: floor > retry ? floor : retry }, effects };
      }
      return { state: { ...s, fails, lastError: e.error.slice(0, 500), liveRun: null, nextAt: retry }, effects };
    }
    case "auth": {
      if (!mine || !running(s)) return { refused: "superseded" };
      // Counted from the scope's own run of refusals, never from `fails` (which counts every failure): one successful pass
      // between two refusals starts the run over, and the state itself is what readers see until it does.
      const fails = (s.auth?.fails ?? 0) + 1;
      const wait = authBackoff(fails);
      const message = e.need.message.slice(0, 500);
      // Under the bound the scope keeps its normal cadence (the streak is stored so it can reach the bound, but the state
      // stays `live` and readers do not surface it until it does); from the bound on it waits, on a backoff doubling to a
      // day. A scope partway through a history walk keeps that walk (the state's constraint), so it still says `history`
      // but is backed off. A scope still `starting` has no cursor to hold, so it stays `starting`, backed off by its `nextAt`.
      const state = wait > 0 && s.state !== "starting" ? (s.history !== null ? "history" : "needs_authorization") : s.state;
      return {
        state: { ...s, state, liveRun: null, fails: s.fails + 1, lastError: message, auth: { ...e.need, message, fails, walk: e.walk }, nextAt: new Date(now.getTime() + (wait || s.everyMs)) },
        effects: [{ kind: "ingest_run", status: null, error: message, failure: "auth", run: e.run }],
      };
    }
    case "resume": {
      // An owner's reconnect or explicit reset clears the run of refusals whether or not it reached the bound: a fresh sign-in
      // after two refusals must not count the next one as the third. A scope with only a failure backoff polls at once too.
      // A scope waiting on the owner's resync, a retired one or one with a pass in flight keeps what it has.
      if (s.auth === null) {
        if (s.fails === 0 || s.liveRun !== null || s.state === "retired") return { state: s, effects: [] };
        return { state: { ...s, fails: 0, lastError: null, nextAt: now }, effects: [] };
      }
      // The scope polls at its normal cadence now. A history walk it was partway through is dropped (the live cursor is still
      // good, so no range is lost).
      const state = s.state === "needs_authorization" ? "live" : s.state;
      return { state: { ...s, state, auth: null, fails: 0, lastError: null, history: state === "history" ? s.history : null, resync: state === "history" ? s.resync : null, pageRefusals: state === "history" ? s.pageRefusals : withoutRefusal(s.pageRefusals, "history"), nextAt: now }, effects: [] };
    }
    case "expired": {
      if (!mine || !running(s) || !s.live) return { refused: "superseded" };
      // What the vendor no longer lists is recorded with its bounds; the scope reads on.
      return {
        state: { ...s, state: s.state === "history" ? "live" : s.state, liveRun: null, nextAt: now, history: null, resync: null, pageRefusals: withoutRefusal(s.pageRefusals, "history") },
        effects: [
          { kind: "disposition", d: { outcome: "window_expired", why: e.why, detail: { from: e.from, to: e.to } } },
          { kind: "event", event: "source.resync_needed", body: { from: e.from, to: e.to } },
        ],
      };
    }
    case "rebuild": {
      // A retired scope or one whose source tables hold no rows: keep its live position (a fresh one from now when it has
      // none) and walk history when the source keeps one. A source with no history (a feed) just reads forward from it.
      // A kept cursor keeps its checkpoints.
      // A starting scope keeps any range it already owes (Day 0, or created after activation): its rebuild is a silent
      // baseline, and the recovery walk reads the debt afterward.
      return { state: { ...s, state: e.history ? "history" : "live", liveSince: e.liveSince, live: e.live, seqFrom: e.kept ? s.seqFrom : null, liveAt: null, liveWakes: 0, historyRetryAt: null, history: e.history, pageRefusals: [], baselineCursor: null, baselineFrom: e.history ? new Date(e.from) : s.baselineFrom, resync: e.history ? { from: e.from, to: e.to, startedAt: now.toISOString() } : null, nextAt: now, liveRun: null, highCommitted: e.kept ? s.highCommitted : null, coveredTo: e.kept ? s.coveredTo : null, owedFrom: e.kept || s.state === "starting" ? s.owedFrom : null, fails: 0, lastError: null, auth: null, retiredAt: null }, effects: [] };
    }
    case "retired": {
      if (s.state === "retired") return { refused: "already retired" };
      const effects: ScopeEffect[] = [
        { kind: "disposition", d: { outcome: "retired", why: e.why ?? (e.purge ? "no longer declared; its rows were removed" : "no longer declared"), detail: { purge: e.purge, ...(e.bulk ? { bulk: true } : {}) } } },
        { kind: "ingest_run", status: "retired" },
      ];
      if (e.purge) effects.push({ kind: "purge" });
      // A disconnect owes everything since the last proven boundary (and the walk it drops) for when the account is back.
      const owedFrom = e.gap !== undefined ? minDate(foldWalk(s), e.gap) : null;
      // A silent baseline in flight (no owed walk) keeps its cursor while the scope is retired: its return resumes the
      // walk, so the records it had not reached are still read. A purge forgets it with the rows.
      const baselineCursor = e.gap !== undefined && !e.purge && s.resync === null ? s.history : null;
      return { state: { ...s, state: "retired", retiredAt: now, liveRun: null, nextAt: null, history: null, historyRetryAt: null, resync: null, pageRefusals: [], baselineCursor, auth: null, owedFrom }, effects };
    }
    case "ended": {
      if (!mine) return { refused: "superseded" };
      // A history walk that yielded waits on its own clock; live keeps its cadence meanwhile.
      const until = s.state === "history" && e.walkYieldMs !== undefined ? new Date(now.getTime() + e.walkYieldMs) : undefined;
      const pendingWake = (s.wakes ?? 0) > s.liveWakes;
      const cadence = s.everyMs > 0 && s.liveAt !== null ? new Date(s.liveAt.getTime() + s.everyMs) : null;
      const liveNext = s.state === "history"
        ? liveDue(s, now)
          ? new Date(now.getTime() + (e.liveWaitMs ?? 0))
          : cadence
        : e.unfinished || pendingWake ? new Date(now.getTime() + (e.liveWaitMs ?? 0))
        : s.everyMs === 0 ? null : new Date(now.getTime() + s.everyMs);
      // A recovery walk keeps its retry clock in `resync`; a baseline walk keeps it in `historyRetryAt`.
      const saved = s.state === "history" ? s.resync?.retryAt ?? s.historyRetryAt?.toISOString() : undefined;
      const retryAt = until ?? (saved !== undefined ? new Date(saved) : null);
      const historyNext = s.state !== "history" ? null
        : e.historyWaitMs !== undefined ? new Date(now.getTime() + Math.max(1, e.historyWaitMs))
        : retryAt !== null && retryAt > now ? retryAt : now;
      // Owed work with no walk in flight is due now (a walk to claim); a walk waiting out its own retry is due when that ends,
      // and debt that came meanwhile waits for it (the walk's end claims it).
      const owed = s.state === "live" && s.owedFrom !== null && s.resync === null ? now : null;
      const next = minDate(liveNext, historyNext, owed);
      // A vendor that asked for a pause on a good page, or a rate limit this scope met, is not called again before it.
      const held = s.nextAt && s.nextAt > now ? s.nextAt.getTime() : 0;
      const nextAt = next ? new Date(Math.max(next.getTime(), held, e.delayMs ? now.getTime() + e.delayMs : 0)) : next;
      const resync = until !== undefined && s.resync !== null ? { ...s.resync, retryAt: until.toISOString() } : s.resync;
      const historyRetryAt = until !== undefined && s.resync === null ? until : s.historyRetryAt;
      return { state: { ...s, resync, historyRetryAt, liveRun: null, nextAt }, effects: [{ kind: "ingest_run", status: null, ...(e.detail === undefined ? {} : { detail: e.detail }), finished: !e.unfinished, run: e.run }] };
    }
    case "released": {
      if (!mine) return { refused: "superseded" };
      return { state: { ...s, liveRun: null }, effects: [{ kind: "ingest_run", status: null, drop: true, run: e.run }] };
    }
    case "lost": {
      if (!mine) return { refused: "superseded" };
      const fails = s.fails + 1;
      const retry = new Date(now.getTime() + backoff(fails, s.everyMs));
      // A run that died is not an authorization answer: a scope waiting for the owner keeps its state and its authorization delay.
      const floor = s.state === "needs_authorization" || backedOff(s) ? new Date(now.getTime() + authBackoff(s.auth?.fails ?? 0)) : retry;
      const nextAt = s.nextAt && s.nextAt > floor ? s.nextAt : floor > retry ? floor : retry;
      // The interrupted pass's start marker is finished as failed, so no run is left looking alive after its claim was released.
      return { state: { ...s, liveRun: null, fails, lastError: "the pass's run ended without finishing", nextAt }, effects: [{ kind: "ingest_run", status: null, error: "the pass's run ended without finishing", failure: "error", run: e.run }] };
    }
  }
}

const dropPage = (c: Cursor): Cursor => {
  const { page: _page, ...rest } = c;
  return rest;
};
const withoutRefusal = (refusals: readonly PageRefusal[], walk: Walk): PageRefusal[] => refusals.filter((r) => r.walk !== walk);
const maxDate = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : (a ?? b));
