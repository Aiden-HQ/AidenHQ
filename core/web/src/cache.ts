// Stale-while-revalidate for the board's pages, on TanStack Query: a view shows the last good response at once (from memory, or from
// localStorage after a reload), marks it as updating, then swaps in the fresh one. Keyed per route (with its params).
// Persisted entries belong to the signed-in account (`setAccount`: the persister's buster carries it); signing out clears them (a 401
// reaches the view's `onSignIn`, which signs out; a read nobody observes clears it here). Only display data is persisted: callers pass `persist: false` for anything a decision is made on (approvals) or private chat
// text, or a function giving the part that may be kept (the chat list without any message text).
import { QueryClient, hydrate, notifyManager, useQuery, type Query as RQuery } from "@tanstack/react-query";
import { persistQueryClientSubscribe } from "@tanstack/react-query-persist-client";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

// A 401 from api.ts (its SignInRequired, message "sign in"); matched by message so this module needs no app imports.
const signedOut = (e: unknown) => e instanceof Error && e.message === "sign in";

const PREFIX = "aidenhq.cache.";
const ACCOUNT_KEY = `${PREFIX}account`;
const DRAFT_PREFIX = "draft:";
// Outside PREFIX: an expired session drops the cache but keeps unsent drafts for the same account to come back to.
const DRAFT_OWNER = "aidenhq.drafts.account";
const DATA_KEY = `${PREFIX}data`;
/** The shape of what is kept: an entry written by a board whose responses had another shape is never painted (the persister's buster). Bump it when a cached response changes shape. */
const SCHEMA = 9;
/** Per entry: a larger response just isn't persisted (memory still holds it). */
const MAX_BYTES = 1_500_000;
/** A response the server marked stale is asked for again after this, backing off while the answers stay stale. */
const STALE_RETRY_MS = 2_000;

/** Kept on the device (true), memory only (false), or only what the function returns kept. */
export type Persist = boolean | ((data: any) => unknown);

// Views hear a landed load in the same tick (the default waits a timer), as the pages and their tests expect.
notifyManager.setScheduler(queueMicrotask);

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } },
});

const storage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};
const persistOf = (q: { meta?: Record<string, unknown> }) => (q.meta?.persist ?? true) as Persist;

let account: string | null = null;
let stopSaving = () => {};
/** `s` that stops writing once `live()` is false: the persister's throttled save may still be queued when it is detached, or another tab may have signed out since. */
const whileLive = (s: Storage, live: () => boolean): Storage => ({
  get length() {
    return s.length;
  },
  key: (i) => s.key(i),
  getItem: (k) => s.getItem(k),
  removeItem: (k) => s.removeItem(k),
  clear: () => s.clear(),
  setItem: (k, v) => void (live() && s.setItem(k, v)),
});

/** Paint what this account's storage holds, then keep it written: one blob, dropped whole when its schema or account differs. */
function attach() {
  stopSaving();
  stopSaving = () => {};
  const s = storage();
  if (!s || !account) return;
  let live = true;
  const acct = account;
  try {
    // The per-key entries an older board wrote.
    for (let i = s.length - 1; i >= 0; i--) if (s.key(i)?.startsWith(PREFIX) && ![ACCOUNT_KEY, DATA_KEY].includes(s.key(i)!)) s.removeItem(s.key(i)!);
  // ignore: storage went away: nothing to tidy
  } catch {}
  const buster = `${SCHEMA}:${account}`;
  const persister = createSyncStoragePersister({
    storage: whileLive(s, () => live && s.getItem(ACCOUNT_KEY) === acct),
    key: DATA_KEY,
    serialize: (client) => {
      // Memory-only entries and oversized ones stay out; a function keeps only the part it returns.
      const queries = client.clientState.queries.flatMap((q) => {
        const persist = persistOf(q);
        if (persist === false) return [];
        // A failed refresh keeps its last good data on the device, without the failure.
        const kept = { ...q, state: { ...q.state, status: "success", error: null, fetchFailureCount: 0, fetchFailureReason: null, data: typeof persist === "function" ? persist(q.state.data) : q.state.data } };
        return JSON.stringify(kept).length > MAX_BYTES ? [] : [kept];
      });
      return JSON.stringify({ ...client, clientState: { ...client.clientState, queries } });
    },
  });
  try {
    const saved = persister.restoreClient();
    if (saved && typeof saved === "object" && "buster" in saved) {
      if (saved.buster === buster) hydrate(queryClient, saved.clientState);
      else persister.removeClient();
    }
  // ignore: unreadable storage: nothing is painted
  } catch {}
  const stop = persistQueryClientSubscribe({ queryClient, persister, buster, dehydrateOptions: { shouldDehydrateQuery: (q) => q.state.data !== undefined && persistOf(q) !== false } });
  stopSaving = () => {
    live = false;
    stop();
  };
}

/** Whose cache this is: the signed-in account's id (null signs out: everything cached is dropped). */
export function setAccount(id: string | null) {
  let before: string | null = null;
  try {
    before = storage()?.getItem(ACCOUNT_KEY) ?? null;
  // ignore: no storage: no stored account
  } catch {}
  // Nothing to drop when there was no account (a member's session asks again on every render); another tab may have moved the stored marker on, so the account held here counts too.
  if (id === null ? account !== null || before !== null : (account !== null && account !== id) || (before !== null && before !== id)) clearCache();
  try {
    if (id) storage()?.setItem(ACCOUNT_KEY, id);
  // ignore: no storage: the account isn't remembered
  } catch {}
  try {
    const s = storage();
    if (s && id) {
      if (s.getItem(DRAFT_OWNER) !== null && s.getItem(DRAFT_OWNER) !== id) dropDrafts();
      s.setItem(DRAFT_OWNER, id);
    }
  // ignore: no storage: drafts aren't tied to an account
  } catch {}
  if (id !== account) {
    account = id;
    attach();
  }
}

/**
 * At boot, before the session is checked: whose cache this device last held, so the last board paints at once. The
 * session's answer then confirms it (setAccount) or signs out and drops everything.
 */
export function adoptStoredAccount() {
  try {
    account = storage()?.getItem(ACCOUNT_KEY) ?? null;
  // ignore: no storage: no stored account
  } catch {
    account = null;
  }
  attach();
}

/** Drop every cached response, in memory and in storage. */
export function clearCache() {
  stopSaving();
  stopSaving = () => {};
  for (const q of queryClient.getQueryCache().getAll()) q.reset();
  account = null;
  const s = storage();
  try {
    if (s) for (let i = s.length - 1; i >= 0; i--) if (s.key(i)?.startsWith(PREFIX)) s.removeItem(s.key(i)!);
  // ignore: no storage: nothing to clear
  } catch {}
}

function dropDrafts() {
  const s = storage();
  try {
    if (s) for (let i = s.length - 1; i >= 0; i--) if (s.key(i)?.startsWith(DRAFT_PREFIX) || s.key(i) === DRAFT_OWNER) s.removeItem(s.key(i)!);
  // ignore: no storage: nothing to clear
  } catch {}
}

/** Explicit sign-out: the cache and every unsent chat draft go (an expired session keeps the drafts for the same account's return). */
export function clearSession() {
  clearCache();
  dropDrafts();
}

/** The cached response for this key (the same object until it changes). */
export function peek<T>(key: string): { data: T; at: number } | undefined {
  const s = queryClient.getQueryState<T>([key]);
  return s?.data === undefined ? undefined : { data: s.data, at: s.dataUpdatedAt };
}

const noop = () => {};

/**
 * Fetch into the cache: one request per key at a time (a second caller shares it; with `after`, it waits for the running
 * one and then fetches again, for a refresh that must see a change just made). A 401 clears the cache (the session ended)
 * and rethrows, so the view can ask to sign in.
 */
export async function load<T>(key: string, fetcher: () => Promise<T>, persist: Persist = true, after = false): Promise<T> {
  if (after) await queryClient.getQueryCache().find({ queryKey: [key] })?.promise?.then(noop, noop);
  return endSession(key, queryClient.fetchQuery({ queryKey: [key], queryFn: fetcher, staleTime: 0, meta: { persist } }));
}

/** A 401 nobody is watching (a prefetch, an imperative read) ends the session here; a mounted view hands it to its `onSignIn` (clearing under it would make it ask again). */
function endSession<T>(key: string, read: Promise<T>): Promise<T> {
  return read.catch((e: unknown) => {
    if (signedOut(e) && !queryClient.getQueryCache().find({ queryKey: [key] })?.getObserversCount()) clearCache();
    throw e;
  });
}

/** Warm the cache (a hovered tab): ignores errors; skips a key fetched in the last 15 seconds. */
export function prefetch(key: string, fetcher: () => Promise<unknown>, persist: Persist = true) {
  // ignore: a failed prefetch loads when the view opens (a 401 still ends the session)
  endSession(key, queryClient.fetchQuery({ queryKey: [key], queryFn: fetcher, staleTime: 15_000, meta: { persist } })).catch(noop);
}

const followUps = new Map<string, Promise<unknown>>();
/**
 * Read `key` again so the answer sees a change just made: a read already running began before it, so wait for that one, then fetch
 * once more. At most one follow-up per key: an event and a reset arriving together share it instead of cancelling each other.
 */
function refresh(key: string, fetch: () => Promise<unknown>): Promise<unknown> {
  const running = queryClient.getQueryCache().find({ queryKey: [key] })?.promise;
  if (!running) return fetch();
  if (!followUps.has(key)) followUps.set(key, running.then(noop, noop).then(() => (followUps.delete(key), fetch())));
  return followUps.get(key)!;
}

/** Every mounted view's refetch, so a live-stream `reset` (events.ts) can refetch them all. */
export const reloadMounted = () =>
  void Promise.all(queryClient.getQueryCache().findAll({ type: "active" }).map((q) => String(q.queryKey[0])).map((key) => refresh(key, () => queryClient.refetchQueries({ queryKey: [key], type: "active" }))));

export interface Cached<T> {
  data: T | undefined;
  /** What's shown came from an earlier load (memory or storage) and a fresh one hasn't landed yet. */
  stale: boolean;
  error: string;
  /** Refetch now (events, Refresh). */
  reload: () => Promise<void>;
}

const staleRuns = new Map<string, number>();
const isServerStale = (data: unknown) => (data as { stale?: unknown } | null)?.stale === true;
const retryIn = (q: RQuery<any, any, any, any>) => {
  const key = String(q.queryKey[0]);
  if (!isServerStale(q.state.data)) return (staleRuns.delete(key), false);
  const n = staleRuns.get(key) ?? 0;
  staleRuns.set(key, n + 1);
  return Math.min(STALE_RETRY_MS * 2 ** n, 16_000);
};

/**
 * The response for `key`, cached: renders what's cached immediately, fetches on mount (and when `key` changes), and
 * re-renders when any loader of the same key lands. `onSignIn` is called on a 401.
 */
export function useCached<T>(key: string, fetcher: () => Promise<T>, opts: { persist?: Persist; onSignIn?: () => void; gcTime?: number } = {}): Cached<T> {
  const onSignIn = useRef(opts.onSignIn);
  onSignIn.current = opts.onSignIn;
  const q = useQuery({ queryKey: [key], queryFn: fetcher, meta: { persist: opts.persist ?? true }, refetchInterval: retryIn, ...(opts.gcTime === undefined ? {} : { gcTime: opts.gcTime }) }, queryClient);
  useEffect(() => void (q.error && signedOut(q.error) && (onSignIn.current ? onSignIn.current() : clearCache())), [q.error]);
  // Stale: loaded before this view opened (an earlier visit, or storage), until a load that lands after.
  // The observer's own refetch: after the account changed (the cache cleared) it fills the emptied query again.
  const refetch = q.refetch;
  const reload = useCallback(() => refresh(key, refetch).then(noop), [key, refetch]);
  const opened = useRef({ key, at: Date.now() });
  if (opened.current.key !== key) opened.current = { key, at: Date.now() };
  return {
    data: q.data,
    stale: q.data !== undefined && (q.dataUpdatedAt < opened.current.at || isServerStale(q.data)),
    error: q.error && !signedOut(q.error) ? q.error.message : "",
    reload,
  };
}

/**
 * How fresh what the mounted views show is, for the shell's one strip: `failedSince` is the oldest read among those whose latest refresh
 * failed (they keep their last good data), `oldest` the oldest read of any mounted view. Null when nothing is mounted or nothing failed.
 */
type FrameHealth = { failedSince: number | null; oldest: number | null };
function frameHealth(): string {
  let failedSince = "";
  let oldest = "";
  for (const q of queryClient.getQueryCache().findAll({ type: "active" })) {
    if (q.state.data === undefined) continue;
    const at = q.state.dataUpdatedAt;
    oldest = oldest === "" ? String(at) : String(Math.min(Number(oldest), at));
    if (q.state.status === "error" && !signedOut(q.state.error)) failedSince = failedSince === "" ? String(at) : String(Math.min(Number(failedSince), at));
  }
  return `${failedSince}|${oldest}`;
}
const subscribeFrame = (notify: () => void) => queryClient.getQueryCache().subscribe(notify);
export function useFrameHealth(): FrameHealth {
  const [failed = "", oldest = ""] = useSyncExternalStore(subscribeFrame, frameHealth).split("|");
  return { failedSince: failed === "" ? null : Number(failed), oldest: oldest === "" ? null : Number(oldest) };
}
