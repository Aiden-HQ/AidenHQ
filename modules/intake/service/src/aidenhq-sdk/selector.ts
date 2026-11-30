// The one event selector and matcher (docs/superpowers/specs/2026-11-30-intake-events-design.md §1): what a reader of the kernel's
// event log (a module's code service, `subscribes:`, or a routine, `event:`) wants from it. The kernel pages the log through
// matches(); compile checks a declaration's keys against SELECTOR_KEYS. No imports: copies stay byte-identical.

/** The flat `data` values a selector may compare (equality). */
export type SelectorValue = string | number | boolean | null;

/**
 * `connection`: a connection name, or "*" (every connection the reader is granted). `resource`: "*" or a list (compared without
 * case: GitHub slugs arrive lower-cased). Every other key that is set must hold: a list is any of its values, `contains` is a
 * substring of the text in any case, `data` is equality on flat data keys (a missing key is no match). `history`: a new reader
 * starts at the oldest retained event instead of the live tail. `connections`: what compile resolved `*` to for a module.
 */
export type Selector = {
  connection: string; resource: string[] | "*";
  kind?: string[]; author?: string[]; label?: string[]; contains?: string[]; bot?: boolean;
  data?: Record<string, SelectorValue>; history?: true; connections?: string[];
};

/** The keys a module.yaml selector may carry (`connection` and `resource` included). */
export const SELECTOR_KEYS = ["connection", "resource", "kind", "author", "label", "contains", "bot", "data", "history"] as const;

/** The parts of a logged event a selector reads. */
export type SelectedEvent = {
  connection: string; resource: string; kind: string; author?: string; labels?: string[]; text?: string; bot?: boolean;
  data?: Record<string, unknown>;
};

const lower = (s: string) => s.toLowerCase();

/** Whether `e` is one `s` selects. */
export function matches(s: Selector, e: SelectedEvent): boolean {
  if (s.connection !== "*" && s.connection !== e.connection) return false;
  if (s.resource !== "*" && !s.resource.some((r) => lower(r) === lower(e.resource))) return false;
  if (s.kind && !s.kind.includes(e.kind)) return false;
  if (s.author && !s.author.includes(e.author ?? "")) return false;
  if (s.label && !(e.labels ?? []).some((l) => s.label!.includes(l))) return false;
  if (s.contains?.length) {
    const text = lower(e.text ?? "");
    if (!s.contains.some((c) => text.includes(lower(c)))) return false;
  }
  if (s.bot !== undefined && (e.bot === true) !== s.bot) return false;
  if (s.data) {
    const d = e.data ?? {};
    for (const [k, v] of Object.entries(s.data)) if (!Object.hasOwn(d, k) || d[k] !== v) return false;
  }
  return true;
}

/** The resources two lists both allow ("*" allows every one), compared without case. */
export function intersect(a: string[] | "*", b: string[] | "*"): string[] | "*" {
  if (a === "*") return b;
  if (b === "*") return a;
  const set = new Set(b.map(lower));
  return a.filter((r) => set.has(lower(r)));
}
