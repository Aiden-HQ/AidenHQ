// The Tasks page's search field: the kernel's hybrid task search (GET /api/search), 250 ms after the last keystroke. The last
// answer stays in force while the next is on its way, so the lists never flash empty; `busy` marks the field meanwhile.
import { useEffect, useRef, useState } from "react";
import { subscribe } from "./events";
import { tasksApi, type SearchFilter, type SearchResult } from "./kernel-tasks";

export type TaskSearch = {
  /** The hit ids; undefined while there is no answer to apply (no text, or the first is on its way). */
  hits?: ReadonlySet<string>;
  /** Every hit, for the matches the board doesn't hold (closed a while ago). */
  rows: SearchResult["rows"];
  busy: boolean;
  /** The filter these rows were asked with: rows asked under another one are stale for the chips now on. */
  key?: string;
  /** Matches rank past the rows held: `more()` reads the next page. */
  more?: () => void;
  /** "keyword": no meaning search, keyword hits only; "unavailable": the search failed, so the text hides nothing. */
  note: "keyword" | "unavailable" | null;
};

const DEBOUNCE_MS = 250;
// The search index trails a write: an open search asks again this long after tasks change.
const INDEX_LAG_MS = 2_000;
const PAGE = 100;
const NONE: TaskSearch = { rows: [], busy: false, note: null };

/** `filter`: the chips the server applies before it cuts the page, so an older match is never dropped by a chip. */
export const searchKey = (filter?: SearchFilter) => JSON.stringify(filter ?? null);

export function useTaskSearch(text: string, filter?: SearchFilter): TaskSearch {
  const q = text.trim();
  const fkey = searchKey(filter);
  const [a, setA] = useState<TaskSearch>(NONE);
  const seq = useRef(0);
  const held = useRef<TaskSearch["rows"]>([]);
  held.current = a.rows;
  const [changed, setChanged] = useState(0);
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);
  useEffect(() => (q ? subscribe(["tasks"], () => (clearTimeout(later.current), (later.current = setTimeout(() => setChanged((n) => n + 1), INDEX_LAG_MS)))) : undefined), [q]);
  useEffect(() => {
    const n = ++seq.current;
    if (!q) return setA(NONE);
    setA((s) => ({ ...s, busy: true }));
    // The next page joins the held rows and the hits (a later hit the board holds shows in its lane).
    const next = () =>
      void tasksApi.search(q, PAGE, held.current.length, filter).then(
        (r) => n === seq.current && setA((s) => ({ ...s, hits: new Set([...(s.hits ?? []), ...r.rows.map((h) => h.id)]), rows: [...s.rows, ...r.rows.filter((x) => !s.rows.some((h) => h.id === x.id))], ...(r.more ? { more: next } : { more: undefined }) })),
        () => n === seq.current && setA((s) => ({ ...s, note: "unavailable" })),
      );
    const timer = setTimeout(() => {
      tasksApi.search(q, PAGE, 0, filter).then(
        (r) => n === seq.current && setA({ hits: new Set(r.rows.map((h) => h.id)), rows: r.rows, busy: false, key: fkey, note: r.semantic ? null : "keyword", ...(r.more ? { more: next } : {}) }),
        () => n === seq.current && setA({ ...NONE, note: "unavailable" }),
      );
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q, changed, fkey]);
  return a;
}

export const NOTE_TEXT = { keyword: "Meaning search unavailable; showing keyword matches.", unavailable: "Search unavailable right now; showing every task." } as const;
