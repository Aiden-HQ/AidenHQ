// Stale-while-revalidate for the board's pages, on TanStack Query: a view reads a `Query` (queries.ts names them) with `useQuery`, shows
// the last good response at once (from memory, or from localStorage after a reload), marks it as updating, then swaps in the fresh one.
// A query names the live events that change it (`on`); events.ts reads the active ones again when one arrives.
// Persisted entries belong to the signed-in account (`setAccount`: the persister's buster carries it); signing out clears them (App, on
// the kernel's `onSignedOut`). Only display data is persisted: callers pass `persist: false` for anything a decision is made on (approvals) or private chat
// text, or a function giving the part that may be kept (the chat list without any message text).
import { QueryClient, hydrate, notifyManager, useQuery as useTanstackQuery } from "@tanstack/react-query";
import { persistQueryClientSubscribe } from "@tanstack/react-query-persist-client";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { dropDraftFiles } from "./drafts";
import { isRecord } from "./util";
import type { EventName } from "./events";

const PREFIX = "aidenhq.cache.";
const ACCOUNT_KEY = `${PREFIX}account`;
const DRAFT_PREFIX = "draft:";
// Outside PREFIX: an expired session drops the cache but keeps unsent drafts for the same account to come back to.
const DRAFT_OWNER = "aidenhq.drafts.account";
const DATA_KEY = `${PREFIX}data`;
/** The shape of what is kept: an entry written by a board whose responses had another shape is never painted (the persister's buster). Bump it when a cached response changes shape. */
const SCHEMA = 11;
/** Per entry: a larger response just isn't persisted (memory still holds it). */
const MAX_BYTES = 1_500_000;
/** A response the server marked stale is asked for again after this, backing off while the answers stay stale. */
const STALE_RETRY_MS = 2_000;

/** Kept on the device (true), memory only (false), or only what the function returns kept. */
export type Persist<T> = boolean | ((data: T) => unknown);

/** One read a view makes: its cache key and fetch, and how it stays fresh. */
export interface Query<T> {
  key: string;
  fetch: () => Promise<T>;
  /** Kept in localStorage across reloads (display data only); false keeps it in memory for this page load; a function keeps only what it returns. */
  persist: Persist<T>;
  /** How long it stays in memory once no view reads it (the cache keeps entries for the page load by default). */
  gcTime?: number;
  /** The live events that change it: one of them reads it again while a view shows it. */
  on?: EventName[];
  /** The tasks it shows: an event naming another task leaves it alone (an event naming none still reads it). */
  scoped?: (data: T) => string[];
  /** The quiet that settles a burst of events into one read (default 250 ms); a burst still reads at least every 6 s. */
  settleMs?: number;
}
/** A read with its data type erased, for what only holds reads (a page's list to warm): a function it carries takes the data of its own fetch. */
export type AnyQuery = Pick<Query<unknown>, "key" | "fetch" | "gcTime" | "on" | "settleMs"> & { persist: boolean | ((data: never) => unknown); scoped?: (data: never) => string[] };
type Meta = { persist: Persist<unknown>; on?: EventName[]; settleMs?: number; scoped?: (data: unknown) => string[] };
/** What a read keeps beside its data: every fetch of it carries the whole of it, so a prefetch never drops the events it follows. */
const metaOf = ({ persist, on, scoped, settleMs }: AnyQuery): Meta => ({
  persist: typeof persist === "function" ? (data) => persist(data as never) : persist, // as: the cache keeps each read's data under its own key, so its functions get that read's data
  ...(on ? { on } : {}),
  ...(scoped ? { scoped: (data) => scoped(data as never) } : {}), // as: the same
  ...(settleMs === undefined ? {} : { settleMs }),
});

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
const persistOf = (q: { meta?: Record<string, unknown> }) => ((q.meta as Meta | undefined)?.persist ?? true); // as: only metaOf writes a read's meta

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
  dropDraftFiles();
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
 * one and then fetches again, for a refresh that must see a change just made).
 */
export function load<T>(query: Query<T>): Promise<T> {
  return queryClient.fetchQuery({ queryKey: [query.key], queryFn: query.fetch, staleTime: 0, meta: metaOf(query) });
}

/** Warm the cache (a hovered tab): ignores errors; skips a key fetched in the last 15 seconds. */
export function prefetch(query: AnyQuery) {
  // ignore: a failed prefetch loads when the view opens
  queryClient.fetchQuery({ queryKey: [query.key], queryFn: query.fetch, staleTime: 15_000, meta: metaOf(query) }).catch(noop);
}

const followUps = new Map<string, Promise<unknown>>();
/**
 * Reads `key` again so the answer sees a change just made: a read already running began before it, so this waits for that one, then
 * fetches once more. At most one follow-up per key: an event and a reset arriving together share it, and a burst never cancels a slow
 * read over and over.
 */
export function readAgain(key: string): Promise<void> {
  const fetch = () => queryClient.refetchQueries({ queryKey: [key], type: "active" });
  const running = queryClient.getQueryCache().find({ queryKey: [key] })?.promise;
  if (!running) return fetch();
  if (!followUps.has(key)) followUps.set(key, running.then(noop, noop).then(() => (followUps.delete(key), fetch())));
  return followUps.get(key)!.then(noop);
}

/** The reads a mounted view shows now, with the events each listens to. */
export const activeQueries = () => queryClient.getQueryCache().findAll({ type: "active" }).map((q) => ({ key: String(q.queryKey[0]), meta: q.meta as Meta | undefined, data: q.state.data })); // as: only metaOf writes a read's meta

export interface Cached<T> {
  data: T | undefined;
  /** What's shown came from an earlier load (memory or storage) and a fresh one hasn't landed yet. */
  stale: boolean;
  error: string;
  /** Refetch now (Refresh, or after a change the page made). */
  reload: () => Promise<void>;
}

const staleRuns = new Map<string, number>();
const isServerStale = (data: unknown) => isRecord(data) && data.stale === true;
const retryIn = (q: { queryKey: readonly unknown[]; state: { data: unknown } }) => {
  const key = String(q.queryKey[0]);
  if (!isServerStale(q.state.data)) return (staleRuns.delete(key), false);
  const n = staleRuns.get(key) ?? 0;
  staleRuns.set(key, n + 1);
  return Math.min(STALE_RETRY_MS * 2 ** n, 16_000);
};

/**
 * The query's response, cached: renders what's cached immediately, fetches on mount (and when the key changes), and re-renders when
 * any reader of the same key lands. (A session that ends unmounts every view: App shows Sign in.)
 */
export function useQuery<T>(query: Query<T>): Cached<T> {
  const { key, fetch, gcTime } = query;
  const q = useTanstackQuery({ queryKey: [key], queryFn: fetch, meta: metaOf(query), refetchInterval: retryIn, ...(gcTime === undefined ? {} : { gcTime }) }, queryClient);
  const reload = useCallback(() => readAgain(key), [key]);
  // Stale: loaded before this view opened (an earlier visit, or storage), until a load that lands after.
  const opened = useRef({ key, at: Date.now() });
  if (opened.current.key !== key) opened.current = { key, at: Date.now() };
  return {
    data: q.data,
    stale: q.data !== undefined && (q.dataUpdatedAt < opened.current.at || isServerStale(q.data)),
    error: q.error ? q.error.message : "",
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
    if (q.state.status === "error") failedSince = failedSince === "" ? String(at) : String(Math.min(Number(failedSince), at));
  }
  return `${failedSince}|${oldest}`;
}
const subscribeFrame = (notify: () => void) => queryClient.getQueryCache().subscribe(notify);
export function useFrameHealth(): FrameHealth {
  const [failed = "", oldest = ""] = useSyncExternalStore(subscribeFrame, frameHealth).split("|");
  return { failedSince: failed === "" ? null : Number(failed), oldest: oldest === "" ? null : Number(oldest) };
}
