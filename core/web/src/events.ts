// Live updates: one shared EventSource on /api/events (the kernel's board/sse.ts), opened by the signed-in frame. An event names what
// changed (ids only): it reads again the active queries that list it in `on` (cache.ts), after their `settleMs` of quiet, and leaves a
// `scoped` query alone when the event names another task. `subscribe` is for a view that reads the event itself (a sign-in waiting on its
// own connection). `reset` (the kernel's log moved past what this stream can replay) reads every active query again; so does one shared
// 60 s backstop while the stream is not live (nothing heard for a minute: refused, signed out, or buffered by a proxy), and every five
// minutes for a live stream too.
import { recordStream } from "./board-health";
import { activeQueries, readAgain } from "./cache";
import { frameOf } from "./util";

export type EventName = "approvals" | "tasks" | "chat" | "fleet" | "connections" | "setup" | "home" | "settings" | "updates" | "apps";
/** What an event names besides its task: a `connections` event names the connection and its module. */
type EventInfo = { connection?: string; module?: string };
type Handler = (task?: string, info?: EventInfo) => void;
/** A `subscribe` reader: `heard` is called after a burst settles; a reset or the backstop calls `h` at once (no event, so no task). */
type Reader = { h: Handler; heard: Handler };

const NAMES: EventName[] = ["approvals", "tasks", "chat", "fleet", "connections", "setup", "home", "settings", "updates", "apps"];
const LIVE_MS = 60_000;
/** A live stream still misses what changes without an event (a chat's acknowledgement notice): a slow reconcile catches it. */
const RECONCILE_MS = 300_000;
const SETTLE_MS = 250;
/** A burst that never goes quiet still reads this often. */
const MOST_MS = 6_000;
let reconciled = Date.now();
const handlers = new Map<EventName, Set<Reader>>();
let source: EventSource | null = null;
let heard = 0;
let backstop: ReturnType<typeof setInterval> | undefined;
const settling = new Map<string, { timer?: ReturnType<typeof setTimeout>; first: number }>();

/** Reads `key` once the events for it have been quiet for `ms` (at most MOST_MS after the first). */
function settle(key: string, ms: number) {
  const s = settling.get(key) ?? { first: Date.now() };
  clearTimeout(s.timer);
  s.timer = setTimeout(() => (settling.delete(key), void readAgain(key)), Math.max(0, Math.min(ms, s.first + MOST_MS - Date.now())));
  settling.set(key, s);
}

function changed(name: EventName, task?: string) {
  for (const q of activeQueries()) {
    const m = q.meta;
    if (!m?.on?.includes(name)) continue;
    if (task && m.scoped && q.data !== undefined && !m.scoped(q.data).includes(task)) continue;
    settle(q.key, m.settleMs ?? SETTLE_MS);
  }
}

/** Reads every query a mounted view shows again, and asks every `subscribe` reader (a reset, the backstop, the freshness strip's Refresh). */
export const refetchMounted = () => {
  for (const q of activeQueries()) void readAgain(q.key);
  for (const r of new Set([...handlers.values()].flatMap((s) => [...s]))) r.h();
};

/** Opens the stream (once) and the backstop; the returned stop closes both (the frame unmounts: signed out, nothing asks again). */
export function listen(): () => void {
  backstop ??= setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    if (live() && Date.now() - reconciled < RECONCILE_MS) return;
    reconciled = Date.now();
    if (!source) listen();
    refetchMounted();
  }, LIVE_MS);
  if (source || typeof EventSource === "undefined") return stop;
  const s = new EventSource("/api/events");
  source = s;
  s.addEventListener("ping", () => (heard = Date.now()));
  s.addEventListener("reset", () => ((heard = Date.now()), recordStream("reset"), refetchMounted()));
  for (const name of NAMES)
    s.addEventListener(name, (e) => {
      heard = Date.now();
      let task: string | undefined;
      const info: EventInfo = {};
      try {
        const d = JSON.parse(frameOf(e));
        task = d?.task;
        if (typeof d?.connection === "string") info.connection = d.connection;
        if (typeof d?.module === "string") info.module = d.module;
      // ignore: an event with no JSON names nothing
      } catch {}
      changed(name, task);
      for (const r of handlers.get(name) ?? []) r.heard(task, info);
    });
  // The browser reconnects a dropped stream itself; a refused one (401, 404) closes for good, so the backstop opens it again.
  s.onerror = () => {
    recordStream("drop");
    if (s.readyState === EventSource.CLOSED && source === s) source = null;
  };
  return stop;
}

function stop() {
  source?.close();
  source = null;
  clearInterval(backstop);
  backstop = undefined;
}

/** Whether the stream is delivering (anything heard in the last minute). */
export const live = () => Date.now() - heard < LIVE_MS;

/** Calls `h` on each of these events, after a short pause so a burst calls it once. Returns the unsubscribe. */
export function subscribe(names: EventName[], h: Handler): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader: Reader = {
    h,
    heard: (task, info) => {
      clearTimeout(timer);
      timer = setTimeout(() => h(task, info), SETTLE_MS);
    },
  };
  for (const n of names) {
    if (!handlers.has(n)) handlers.set(n, new Set());
    handlers.get(n)!.add(reader);
  }
  listen();
  return () => {
    clearTimeout(timer);
    for (const n of names) {
      handlers.get(n)?.delete(reader);
      if (!handlers.get(n)?.size) handlers.delete(n);
    }
  };
}

/** For tests: forget the stream so the next listener opens a fresh one. */
export function resetEventsForTest() {
  stop();
  heard = 0;
  for (const s of settling.values()) clearTimeout(s.timer);
  settling.clear();
}
