import type { Json } from "../../sdk/src/module.ts";
import type { AuthNeed, Cursor, FetchFrom, Item, Row, SourceEvent, Table } from "../../sdk/src/source.ts";

// The source runner's pure rules: news or history, derived events, which cursor a pass reads and from where, backoff,
// which streams bulk-off keeps, and the scope lifecycle (S1-S11). The shells load rows, call these and apply the result.

export type Up = "new" | "changed" | "same" | "none";
export type Walk = "live" | "history";
const HOUR = 3_600_000;
const DAY = 86_400_000;

// A silent page (a resync walk) announces nothing and writes baseline. Otherwise an item is news iff its vendor time is
// at or after `liveSince`, and it announces only when it changed something (or is an event-only item). A history walk
// classifies exactly like the live feed, so whichever walk commits a new item first, it is announced once.
export function classify(item: Pick<Item, "at" | "events">, up: Up, liveSince: Date, silent: boolean): { baseline: boolean; announce: boolean } {
  if (silent) return { baseline: true, announce: false };
  const news = Date.parse(item.at) >= liveSince.getTime();
  const changed = up === "new" || up === "changed" || (up === "none" && (item.events?.length ?? 0) > 0);
  return { baseline: !news, announce: news && changed };
}

// One event per news row of a table that declares `announce`. A changed row carries its vendor time as the revision,
// so an edit announces again while an overlap re-read dedupes.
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

// A stream is written with bulk ingest off only when an enabled feature needs it, or an enabled app declares its source.
export function required(requiredBy: readonly string[] | undefined, o: { bulk: boolean; features: ReadonlySet<string>; appSource: boolean }): boolean {
  return o.bulk || o.appSource || (requiredBy ?? []).some((f) => o.features.has(f));
}

/** The shortest wait after a rate limit, whatever the vendor said. */
export const RATE_LIMIT_MIN_MS = 1000;

/** The account's wait after a limit whose vendor named none: 30 s, doubling per limit in a row, to an hour. */
const LIMIT_BACKOFF_MS = 30_000;
/** Once an account's bound on passes in flight grows past this, it is lifted. */
export const OPEN_PASSES = 32;

// `limitedUntil`: the end of the pause the last counted limit set (a pause asked on a good page leaves it).
type AccountPace = { pausedUntil: Date | null; limitedUntil: Date | null; limits: number; maxPasses: number | null };

// A vendor's rate limit (or a pause it asked for on a good page, `slow` false) on an account: when its passes may start again
// and how many may run at once. The first limit of a pause counts and halves the passes in flight (`running`, the account's
// passes now, this one included); a limit met by a pass already in flight when the pause began only extends the wait, so a
// burst of answers to one limit is one decrease. The vendor's Retry-After is honoured; without one, the wait backs off.
export function accountLimit(a: AccountPace, o: { now: Date; retryAfterMs: number | undefined; slow: boolean; running: number }): AccountPace {
  const fresh = !a.limitedUntil || a.limitedUntil <= o.now;
  const counts = o.slow && fresh;
  const limits = counts ? a.limits + 1 : a.limits;
  // Without the vendor's word, only the limit that counts sets a wait; one met inside the pause leaves it as it is.
  const wait = o.retryAfterMs ?? (counts ? Math.min(LIMIT_BACKOFF_MS * 2 ** Math.max(0, limits - 1), HOUR) : 0);
  const until = new Date(o.now.getTime() + Math.max(wait, RATE_LIMIT_MIN_MS));
  const pausedUntil = a.pausedUntil && a.pausedUntil > until ? a.pausedUntil : until;
  // Never above half the open bound, so reopening always takes good pages.
  const maxPasses = counts ? Math.max(1, Math.min(Math.floor(Math.min(a.maxPasses ?? o.running, o.running) / 2), OPEN_PASSES / 2)) : a.maxPasses;
  // A limit met inside the counted pause that extends the wait extends that same window: it is still one limit.
  const limitedUntil = counts ? until : o.slow && a.limitedUntil && until > a.limitedUntil ? until : a.limitedUntil;
  return { pausedUntil, limitedUntil, limits, maxPasses };
}

export function backoff(fails: number, everyMs: number, retryAfterMs?: number): number {
  const exp = Math.min(Math.max(everyMs, 1000) * 2 ** Math.max(0, fails - 1), HOUR);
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
  return fails < AUTH_FAILS ? 0 : Math.min(AUTH_BACKOFF_MS * 2 ** (fails - AUTH_FAILS), AUTH_MAX_BACKOFF_MS);
}

// What a scope holds while the vendor refuses it for authorization: the provider's own words and the page that fixes it, with
// how many refusals in a row led here and which walk was refused. Under `AUTH_FAILS` the scope still polls at its normal
// cadence; from it on it is backed off and its state is `needs_authorization`.
type AuthState = AuthNeed & { fails: number; walk: Walk };

export type ScopeState = {
  state: "starting" | "history" | "live" | "needs_resync" | "needs_authorization" | "retired";
  retire: "keep" | "purge";
  liveSince: Date | null;
  live: Cursor | null;
  history: Cursor | null;
  highCommitted: Date | null;
  polledAt: Date | null;
  repairedFrom: Cursor | null;
  historyDays: number;
  everyMs: number;
  resync: { from: string; to: string } | null;
  nextAt: Date | null;
  liveRun: string | null;
  fails: number;
  lastError: string | null;
  auth: AuthState | null;
  repairs: number;
  retiredAt: Date | null;
};

type SourceShape = { cursor: "time" | "token"; overlapMs: number };

// Which walk a pass step reads: the live cursor until its walk is done this pass, then the history cursor.
export function walkOf(s: Pick<ScopeState, "state">, liveDone: boolean): Walk | undefined {
  if (!liveDone) return "live";
  return s.state === "history" ? "history" : undefined;
}

export function fetchFrom(s: ScopeState, src: SourceShape, walk: Walk): FetchFrom {
  if (walk === "history") {
    const page = s.history?.page;
    const range = s.resync ?? { from: new Date((s.liveSince?.getTime() ?? 0) - s.historyDays * DAY).toISOString(), to: (s.liveSince ?? new Date(0)).toISOString() };
    return { since: range.from, until: range.to, ...(page === undefined ? {} : { page }) };
  }
  const c = s.live;
  if (!c) throw new Error("a live walk needs a live cursor");
  if (c.kind === "time") return { since: new Date(Date.parse(c.high) - src.overlapMs).toISOString(), ...(c.page === undefined ? {} : { page: c.page }) };
  if (c.repair) return { token: c.token, repair: { since: c.repair.since, ...(c.repair.page === undefined ? {} : { page: c.repair.page }) } };
  return { token: c.token, ...(c.page === undefined ? {} : { page: c.page }) };
}

// S4: where a dead live cursor's replacement starts. A time cursor re-reads from the newest committed time less the
// overlap; a token cursor lists everything since the last good poll less the overlap (the connect time if never polled).
export function repairSince(s: ScopeState, src: SourceShape): Date {
  const liveSince = s.liveSince?.getTime() ?? 0;
  if (src.cursor === "time") return new Date((s.highCommitted?.getTime() ?? liveSince) - src.overlapMs);
  return new Date(Math.max(liveSince, s.polledAt ? s.polledAt.getTime() - src.overlapMs : liveSince));
}

export type Disposition = { outcome: "window_expired" | "repaired" | "retired" | "resynced"; why: string; detail: Record<string, Json> };
export type ScopeEffect =
  | { kind: "disposition"; d: Disposition }
  | { kind: "event"; event: "source.resync_needed" | "source.resynced"; body: Record<string, Json> }
  | { kind: "ingest_run"; status: "gap" | "retired" | null; detail?: string; error?: string; finished?: boolean }
  | { kind: "purge" }
  | { kind: "resolve_window"; from: string; to: string };

export type ScopeEvent =
  // S1 / S11: `scopes()` declares it (a retired scope restarts).
  | { kind: "declared"; retire: "keep" | "purge"; historyDays: number; everyMs: number }
  // S2: the pass's first step took the live cursor (and the history cursor when history is wanted).
  | { kind: "started"; run: string; live: Cursor; history: Cursor | null; liveSince: Date }
  // S3 (+ S6b): a page of `walk` committed.
  // `fetchedAt` is when the page's fetch began; `repairing` when the read cursor was a repair listing.
  // `unread`: the module read nothing from the vendor for it (the page only waits).
  | { kind: "committed"; run: string; walk: Walk; next: Cursor | undefined; done: boolean; high: Date | null; fetchedAt: Date; repairing: boolean; lost?: { from: string; to: string }; unread?: true }
  // S4: a dead cursor was replaced (a live replacement from `start`, or a history listing restarted).
  | { kind: "repaired"; run: string; walk: Walk; cursor: Cursor }
  // S5: an error, a rate limit or a deadline. A rate limit is the vendor's pacing, not a fault: it waits exactly what the vendor asked
  // and is not a failure in a row (`fails`), so a first backfill over thousands of scopes is not backed off for hours by its own pace.
  | { kind: "failed"; run: string; error: string; retryAfterMs?: number; rateLimited?: true }
  // S5b: the vendor refused for authorization only; `url` is where the owner fixes it (the provider's page, or the board's
  // connect page the kernel fills in when the provider names none), and `walk` which read it refused.
  | { kind: "auth"; run: string; need: AuthNeed & { url: string }; walk: Walk }
  // The owner reconnected the account or explicitly reset the scope: an authorization backoff clears at once.
  | { kind: "resume" }
  // S6: the vendor can no longer list from where we need, or a repair failed twice.
  | { kind: "expired"; run: string; from: string; to: string; why: string }
  // S7: an owner's resync, with the cursors the shell took.
  | { kind: "resync"; live: Cursor | null; history: Cursor; from: string; to: string }
  // A retired or empty scope's re-baseline: its own live cursor when it has one (else a fresh one now), and (when the source
  // keeps history) a walk over its window. `kept` says the live cursor is the scope's own, so the checkpoints a later repair
  // starts from stay.
  | { kind: "rebuild"; live: Cursor; history: Cursor | null; liveSince: Date; from: string; to: string; kept: boolean }
  // S8: no longer declared, or the account disconnected; `purge` only when the source asked for it.
  | { kind: "retired"; purge: boolean; why?: string; bulk?: boolean }
  // S9: the pass ended; `unfinished` when a walk stopped before `done`.
  | { kind: "ended"; run: string; unfinished: boolean; delayMs?: number }
  // S10: the run died without ending the pass.
  | { kind: "lost"; run: string }
  // A run that found its account paused before reading anything gives the scope back: no pass happened, so none is recorded,
  // and the scheduler starts it again once the pause ends.
  | { kind: "released"; run: string };

export type Step = { state: ScopeState; effects: ScopeEffect[] } | { refused: string };

// Whether a scope event can append to the event log (a resync's events): its shell takes the workspace's event head before
// the scope row, the order every page takes them in. A finished history walk counts whether or not it was a resync, because
// that is known only once the scope is read.
export function emitsEvents(e: Pick<ScopeEvent, "kind"> & { walk?: Walk; done?: boolean; lost?: unknown }): boolean {
  if (e.kind === "expired") return true;
  return e.kind === "committed" && (e.lost !== undefined || (e.walk === "history" && e.done === true));
}

const running = (s: ScopeState) => s.state === "starting" || s.state === "history" || s.state === "live" || s.state === "needs_authorization";
// A scope past the bound: it waits on the owner and retries only on the backoff (or when they reconnect or reset it).
const backedOff = (s: Pick<ScopeState, "auth">) => (s.auth?.fails ?? 0) >= AUTH_FAILS;

export function scopeStep(s: ScopeState | undefined, e: ScopeEvent, now: Date): Step {
  if (e.kind === "declared") {
    if (s && s.state !== "retired") {
      // A faster cadence (or a one-time scope made recurring) holds from now: a healthy idle scope waiting out the old, longer
      // wait is due by the new one. A failing or refused scope keeps its backoff.
      const due = new Date(now.getTime() + e.everyMs);
      const sooner = e.everyMs > 0 && (s.everyMs === 0 || e.everyMs < s.everyMs) && (s.state === "live" || s.state === "history") && s.liveRun === null && s.fails === 0 && s.auth === null && (s.nextAt === null || s.nextAt > due);
      return { state: { ...s, retire: e.retire, historyDays: e.historyDays, everyMs: e.everyMs, ...(sooner ? { nextAt: due } : {}) }, effects: [] };
    }
    return {
      state: {
        state: "starting", retire: e.retire, liveSince: null, live: null, history: null, highCommitted: null, polledAt: null, repairedFrom: null,
        historyDays: e.historyDays, everyMs: e.everyMs, resync: null, nextAt: now, liveRun: null, fails: 0, lastError: null, auth: null, repairs: 0, retiredAt: null,
      },
      effects: [],
    };
  }
  if (!s) return { refused: "no such scope" };
  const mine = "run" in e && s.liveRun === e.run;
  switch (e.kind) {
    case "started": {
      if (!mine || s.state !== "starting") return { refused: "the scope is not starting under this run" };
      const history = s.historyDays > 0 ? e.history : null;
      // `liveSince` is the instant before the live cursor was taken, so anything the cursor reads forward is news.
      return { state: { ...s, state: history ? "history" : "live", live: e.live, history, liveSince: e.liveSince, fails: 0, lastError: null, auth: null }, effects: [] };
    }
    case "committed": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const effects: ScopeEffect[] = [];
      // A page the vendor answered for the refused walk is the proof that authorization works again: the scope returns to its
      // normal cadence. A live page that commits first does not clear a refusal of the history walk (it is a different read),
      // and a page the module read nothing for is no answer at all.
      const clear = s.auth === null || (s.auth.walk === e.walk && !e.unread);
      let next = { ...s, fails: 0, lastError: null, repairedFrom: null, ...(clear ? { auth: null } : {}), ...(s.state === "needs_authorization" && clear ? { state: "live" as const } : {}) };
      if (e.walk === "live") {
        const cursor = e.next ?? (s.live && e.done ? dropPage(s.live) : s.live);
        // A good poll covers from when its fetch began; a finished repair listing leaves it at the last good poll.
        next = { ...next, live: cursor, highCommitted: maxDate(s.highCommitted, e.high), ...(e.done && !e.repairing ? { polledAt: e.fetchedAt } : {}) };
      } else if (e.done) {
        if (s.resync) {
          effects.push({ kind: "event", event: "source.resynced", body: { from: s.resync.from, to: s.resync.to } }, { kind: "resolve_window", from: s.resync.from, to: s.resync.to });
          effects.push({ kind: "disposition", d: { outcome: "resynced", why: `resynced ${s.resync.from} to ${s.resync.to}`, detail: { from: s.resync.from, to: s.resync.to } } });
        }
        next = { ...next, state: "live", history: null, resync: null };
      } else {
        next = { ...next, history: e.next ?? s.history };
      }
      if (e.lost) {
        effects.push({ kind: "disposition", d: { outcome: "window_expired", why: `the vendor can no longer list ${e.lost.from} to ${e.lost.to}`, detail: { from: e.lost.from, to: e.lost.to } } });
        effects.push({ kind: "event", event: "source.resync_needed", body: { from: e.lost.from, to: e.lost.to } });
      }
      return { state: next, effects };
    }
    case "repaired": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const old = e.walk === "live" ? s.live : s.history;
      const effects: ScopeEffect[] = [
        { kind: "disposition", d: { outcome: "repaired", why: `the ${e.walk} cursor was refused and replaced`, detail: { walk: e.walk } } },
        { kind: "ingest_run", status: "gap", detail: `${e.walk} cursor refused; re-reading from the replacement` },
      ];
      // `polledAt` stays the last good poll until a normal poll after the listing, so a repair that fails again
      // still exposes everything since then.
      const patch = e.walk === "history" ? { history: e.cursor } : { live: e.cursor };
      return { state: { ...s, ...patch, repairedFrom: old, repairs: s.repairs + 1 }, effects };
    }
    case "failed": {
      if (!mine || !running(s)) return { refused: "superseded" };
      const fails = e.rateLimited ? s.fails : s.fails + 1;
      const effects: ScopeEffect[] = [{ kind: "ingest_run", status: null, error: e.error.slice(0, 500) }];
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
        effects: [{ kind: "ingest_run", status: null, error: message }],
      };
    }
    case "resume": {
      // An owner's reconnect or explicit reset clears the run of refusals whether or not it reached the bound: a fresh sign-in
      // after two refusals must not count the next one as the third. A scope with only a failure backoff polls at once too.
      // A scope waiting on the owner's resync, a retired one or one with a pass in flight keeps what it has.
      if (s.auth === null) {
        if (s.fails === 0 || s.liveRun !== null || s.state === "needs_resync" || s.state === "retired") return { state: s, effects: [] };
        return { state: { ...s, fails: 0, lastError: null, nextAt: now }, effects: [] };
      }
      // The scope polls at its normal cadence now. A history walk it was partway through is dropped (the live cursor is still
      // good, so no range is lost).
      const state = s.state === "needs_authorization" ? "live" : s.state;
      return { state: { ...s, state, auth: null, fails: 0, lastError: null, history: state === "history" ? s.history : null, resync: state === "history" ? s.resync : null, nextAt: now }, effects: [] };
    }
    case "expired": {
      if (!mine || !running(s) || !s.live) return { refused: "superseded" };
      // A cursor that can no longer be listed is its own wait (the owner's resync): the authorization streak that led here
      // is spent, so the resync replaces the cursor rather than reading the stale wait as a reconnect.
      return {
        state: { ...s, state: "needs_resync", liveRun: null, nextAt: null, history: null, auth: null, fails: 0 },
        effects: [
          { kind: "disposition", d: { outcome: "window_expired", why: e.why, detail: { from: e.from, to: e.to } } },
          { kind: "event", event: "source.resync_needed", body: { from: e.from, to: e.to } },
        ],
      };
    }
    case "resync": {
      if (s.state === "needs_resync") {
        if (!e.live) return { refused: "a resync from needs_resync takes a fresh live cursor" };
        return { state: { ...s, state: "history", live: e.live, liveSince: now, history: e.history, resync: { from: e.from, to: now.toISOString() }, nextAt: now, fails: 0, repairedFrom: null }, effects: [] };
      }
      if (!running(s) || s.state === "starting") return { refused: "nothing to resync" };
      return { state: { ...s, state: "history", history: e.history, resync: { from: e.from, to: e.to }, nextAt: now }, effects: [] };
    }
    case "rebuild": {
      // A retired scope or one whose source tables hold no rows: keep its live position (a fresh one from now when it has
      // none) and walk history when the source keeps one. A source with no history (a feed) just reads forward from it.
      // A kept cursor keeps its last-poll and high-water checkpoints, or a dead cursor after the rebuild would repair from
      // the account's start rather than its last good poll (S4).
      return { state: { ...s, state: e.history ? "history" : "live", liveSince: e.liveSince, live: e.live, history: e.history, resync: e.history ? { from: e.from, to: e.to } : null, nextAt: now, liveRun: null, highCommitted: e.kept ? s.highCommitted : null, polledAt: e.kept ? s.polledAt : null, repairedFrom: null, repairs: 0, fails: 0, lastError: null, auth: null, retiredAt: null }, effects: [] };
    }
    case "retired": {
      if (s.state === "retired") return { refused: "already retired" };
      const effects: ScopeEffect[] = [
        { kind: "disposition", d: { outcome: "retired", why: e.why ?? (e.purge ? "no longer declared; its rows were removed" : "no longer declared"), detail: { purge: e.purge, ...(e.bulk ? { bulk: true } : {}) } } },
        { kind: "ingest_run", status: "retired" },
      ];
      if (e.purge) effects.push({ kind: "purge" });
      return { state: { ...s, state: "retired", retiredAt: now, liveRun: null, nextAt: null, history: null, auth: null }, effects };
    }
    case "ended": {
      if (!mine) return { refused: "superseded" };
      const next = e.unfinished ? now : s.everyMs === 0 ? null : new Date(now.getTime() + s.everyMs);
      // A vendor that asked for a pause on a good page, or a rate limit this scope met, is not called again before it.
      const held = s.nextAt && s.nextAt > now ? s.nextAt.getTime() : 0;
      const nextAt = next ? new Date(Math.max(next.getTime(), held, e.delayMs ? now.getTime() + e.delayMs : 0)) : next;
      return { state: { ...s, liveRun: null, nextAt }, effects: [{ kind: "ingest_run", status: null, finished: !e.unfinished }] };
    }
    case "released": {
      if (!mine) return { refused: "superseded" };
      return { state: { ...s, liveRun: null }, effects: [] };
    }
    case "lost": {
      if (!mine) return { refused: "superseded" };
      const fails = s.fails + 1;
      const retry = new Date(now.getTime() + backoff(fails, s.everyMs));
      // A run that died is not an authorization answer: a scope waiting for the owner keeps its state and its authorization delay.
      const floor = s.state === "needs_authorization" || backedOff(s) ? new Date(now.getTime() + authBackoff(s.auth?.fails ?? 0)) : retry;
      const nextAt = s.nextAt && s.nextAt > floor ? s.nextAt : floor > retry ? floor : retry;
      return { state: { ...s, liveRun: null, fails, lastError: "the pass's run ended without finishing", nextAt }, effects: [] };
    }
  }
}

const dropPage = (c: Cursor): Cursor => {
  const { page: _page, ...rest } = c;
  return rest;
};
const maxDate = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : (a ?? b));

// Routing (Task 5): what the router does with one logged event, in this order (rule 0 first). The shell loads the inputs.
export type Teammate = { id: string; key: string; name: string };
export type OpenClaim = { id: string; agent: string; state: "pending" | "filed"; message: string; taskOpen: boolean };
export type RouteInput = {
  // A copy the settle run appended (its `summon_releases` row exists): a host fact, never a worker field.
  released: boolean;
  attests: boolean;
  // The event's source declares a summon reaction and the event is a person's message.
  summonable: boolean;
  // The owner's `summon` setting, read in the router's transaction: off opens no new claim (existing ones still hold their lines).
  on: boolean;
  // The agent's own reply coming back (a sent message's id, or the owner's text ending with the signature).
  echo: boolean;
  // `owner`: the logged sender is the owner as the attesting connection verified it (the actor, never the body).
  owner: boolean;
  fields: { from_owner?: unknown; to_agent?: unknown; entry?: unknown; text?: string };
  claims: OpenClaim[];
  roster: Teammate[];
};
export type Route =
  | { route: "released" }
  // `declined`: summons are off and this message would have opened a claim.
  | { route: "deliver"; strip: boolean; close: string[]; declined?: true }
  | { route: "echo"; strip: boolean }
  | { route: "pending"; strip: boolean; attach: string[]; open: Teammate[]; filed: string[]; close: string[]; declined?: true }
  | { route: "held"; strip: boolean; filed: string[]; close: string[]; declined?: true };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The teammates a message summons, by key: `cc <Name>`, `cc: <Name>`, `@<Name>` (each optionally `@AidenHQ` after the
// name) or a bare `<Name>@AidenHQ`, case-insensitive and word-bounded. A plain mention of a name never summons.
export function matchSummons(text: string, roster: readonly Pick<Teammate, "key" | "name">[]): string[] {
  const out: string[] = [];
  for (const t of roster) {
    const names = [...new Set([t.name.trim(), t.name.replace(/\s+/g, "")])].filter(Boolean).map((n) => esc(n).replace(/ +/g, "\\s+"));
    if (!names.length) continue;
    const n = `(?:${names.join("|")})`;
    const end = "(?![\\w@-]|\\.\\w)";
    const re = new RegExp(`(?:^|[^\\w@.])(?:cc(?:\\s*:\\s*|\\s+)@?${n}(?:@aidenhq)?|@${n}(?:@aidenhq)?|${n}@aidenhq)${end}`, "iu");
    if (re.test(text) && !out.includes(t.key)) out.push(t.key);
  }
  return out;
}

export function route(i: RouteInput): Route {
  if (i.released) return { route: "released" };
  const f = i.fields;
  // Owner fields from a connection that does not attest are dropped (and recorded); routing goes on without them.
  const strip = !i.attests && (f.from_owner !== undefined || f.to_agent !== undefined || f.entry !== undefined);
  const owner = i.attests && i.owner;
  const reach = i.attests && typeof f.to_agent === "string" && f.to_agent ? f.to_agent : undefined;
  if (i.echo) return { route: "echo", strip };
  if (!i.summonable) return { route: "deliver", strip, close: [] };
  // A filed claim whose task closed no longer holds its conversation.
  const close = i.claims.filter((c) => c.state === "filed" && !c.taskOpen).map((c) => c.id);
  const open = i.claims.filter((c) => !close.includes(c.id));
  const busy = new Set(open.map((c) => c.agent));
  const named = owner && !reach ? matchSummons(f.text ?? "", i.roster) : reach === "*" ? matchSummons(f.text ?? "", i.roster) : [];
  const keys = reach && reach !== "*" ? [reach] : named;
  const wanted = i.roster.filter((t) => keys.includes(t.key) && !busy.has(t.id));
  const opens = i.on ? wanted : [];
  // A line reaches every teammate holding the conversation: attached to each pending claim, a comment on each filed task.
  const pending = open.filter((c) => c.state === "pending").map((c) => c.id);
  const filed = open.filter((c) => c.state === "filed").map((c) => c.id);
  const declined = wanted.length && !i.on ? { declined: true as const } : {};
  if (opens.length || pending.length) return { route: "pending", strip, attach: pending, open: opens, filed, close, ...declined };
  if (filed.length) return { route: "held", strip, filed, close, ...declined };
  return { route: "deliver", strip, close, ...declined };
}
