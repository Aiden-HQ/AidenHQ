// Live updates: one shared EventSource on /api/events (the kernel's board/sse.ts). Views subscribe by event name and refetch
// through their usual routes; an event carries at most the task it is about. `reset` (the kernel's log moved past what this
// stream can replay) refetches every mounted view. While the stream is not live (nothing heard for a minute: refused,
// signed out, or buffered by a proxy) one shared 60 s backstop refetches the mounted views of a visible page; every five minutes it does so for a live stream too.
import { useEffect, useRef } from "react";
import { reloadMounted } from "./cache";

export type EventName = "approvals" | "tasks" | "chat" | "fleet" | "connections" | "setup" | "home" | "settings" | "updates" | "apps";
/** What an event names besides its task: a `connections` event names the connection and its module. */
type EventInfo = { connection?: string; module?: string };
type Handler = (task?: string, info?: EventInfo) => void;

const NAMES: EventName[] = ["approvals", "tasks", "chat", "fleet", "connections", "setup", "home", "settings", "updates", "apps"];
const LIVE_MS = 60_000;
/** A live stream still misses what changes without an event (a chat's acknowledgement notice): a slow reconcile catches it. */
const RECONCILE_MS = 300_000;
let reconciled = Date.now();
const handlers = new Map<EventName, Set<Handler>>();
/** Every mounted view's refetch (useEvents), for `reset` and the backstop. */
const mounted = new Set<() => void>();
let source: EventSource | null = null;
let heard = 0;
let backstop: ReturnType<typeof setInterval> | undefined;

/** Refetch every mounted view: its cached queries and its own loaders. */
export function refetchMounted() {
  reloadMounted();
  for (const f of mounted) f();
}

function open() {
  backstop ??= setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    if (live() && Date.now() - reconciled < RECONCILE_MS) return;
    reconciled = Date.now();
    if (!source && mounted.size) open();
    refetchMounted();
  }, LIVE_MS);
  if (source || typeof EventSource === "undefined") return;
  const s = new EventSource("/api/events");
  source = s;
  s.addEventListener("ping", () => (heard = Date.now()));
  s.addEventListener("reset", () => ((heard = Date.now()), refetchMounted()));
  for (const name of NAMES)
    s.addEventListener(name, (e) => {
      heard = Date.now();
      let task: string | undefined;
      const info: EventInfo = {};
      try {
        const d = JSON.parse((e as MessageEvent).data);
        task = d?.task;
        if (typeof d?.connection === "string") info.connection = d.connection;
        if (typeof d?.module === "string") info.module = d.module;
      // ignore: an event with no JSON names nothing
      } catch {}
      for (const h of handlers.get(name) ?? []) h(task, info);
    });
  // The browser reconnects a dropped stream itself; a refused one (401, 404) closes for good, so the backstop opens it again.
  s.onerror = () => {
    if (s.readyState === EventSource.CLOSED && source === s) source = null;
  };
}

/** Whether the stream is delivering (anything heard in the last minute). */
export const live = () => Date.now() - heard < LIVE_MS;

/**
 * Calls `h` on each of these events (after a short pause, so a burst refetches once); with `only`, an event naming a task
 * outside it is ignored. Returns the unsubscribe.
 */
export function subscribe(names: EventName[], h: Handler, only?: string | string[]): () => void {
  const these = typeof only === "string" ? [only] : only;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounced: Handler = (task, info) => {
    if (these && task && !these.includes(task)) return;
    clearTimeout(timer);
    timer = setTimeout(() => h(task, info), 250);
  };
  for (const n of names) {
    if (!handlers.has(n)) handlers.set(n, new Set());
    handlers.get(n)!.add(debounced);
  }
  open();
  return () => {
    clearTimeout(timer);
    for (const n of names) {
      handlers.get(n)?.delete(debounced);
      if (!handlers.get(n)?.size) handlers.delete(n);
    }
  };
}

/** Refetch on these events (for `task`, when given), on `reset`, and on the backstop while the stream is down. */
export function useEvents(names: EventName[], load: () => unknown, task?: string | string[]) {
  const ref = useRef(load);
  ref.current = load;
  const key = names.join();
  const only = typeof task === "string" || task === undefined ? task : task.join();
  useEffect(() => {
    const run = () => void ref.current();
    mounted.add(run);
    const off = subscribe(key.split(",") as EventName[], run, only === undefined ? undefined : only.split(","));
    return () => (mounted.delete(run), off());
  }, [key, only]);
}

/** Load now, then as useEvents does. */
export function useLive(names: EventName[], load: () => unknown) {
  const ref = useRef(load);
  ref.current = load;
  useEvents(names, () => ref.current());
  useEffect(() => void ref.current(), []);
}

/** For tests: forget the stream so the next subscriber opens a fresh one. */
export function resetEventsForTest() {
  source?.close();
  source = null;
  heard = 0;
  clearInterval(backstop);
  backstop = undefined;
}
