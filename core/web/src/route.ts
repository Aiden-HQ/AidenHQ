// The board's address (the hash): `go` moves to another page or overlay, `useHash` reads it. Each page's address is parsed by
// the page table (pages.tsx).
import { useRef, useSyncExternalStore } from "react";

/** Shows `hash` (e.g. "#/tasks"); the address already shown is left alone, so no page re-renders for it. */
export const go = (hash: string) => {
  if (location.hash !== hash) location.hash = hash;
};

/** An address without its `#/` (the slash is optional). */
export const pathOf = (hash: string) => hash.replace(/^#\/?/, "");

/** The address after `#/`: its path decoded, its query (after the first `?`) left encoded for URLSearchParams to read (an encoded `&` or `?` in a value stays in it); a malformed escape stays raw. */
export function hashPath(): string {
  const raw = pathOf(location.hash);
  const q = raw.indexOf("?");
  const path = q < 0 ? raw : raw.slice(0, q);
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  // ignore: a malformed escape keeps the raw path
  } catch {}
  return q < 0 ? decoded : `${decoded}${raw.slice(q)}`;
}

const watchers = new Set<() => void>();
const watch = (f: () => void) => {
  watchers.add(f);
  addEventListener("hashchange", f);
  return () => (watchers.delete(f), removeEventListener("hashchange", f));
};

/** Rewrites the address in place (no history entry, no `hashchange`); every `useHash` reader sees it. */
export function replaceHash(hash: string) {
  history.replaceState(null, "", hash);
  watchers.forEach((f) => f());
}

/** The query of the address shown. */
export const hashQuery = (hash: string) => new URLSearchParams(hash.split("?")[1] ?? "");

/**
 * The address shown (`location.hash`), re-read on every change. With `within` (a path prefix such as "agents/flow"), a page that
 * stays mounted a moment while the board leaves it keeps the last address inside that prefix, so it never reads the next page's
 * address as its own.
 */
export function useHash(within?: string): string {
  const now = useSyncExternalStore(watch, () => location.hash);
  const kept = useRef(now);
  if (!within || pathOf(now).startsWith(within)) kept.current = now;
  return kept.current;
}
