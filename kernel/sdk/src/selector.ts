// The one event selector and matcher (docs/superpowers/specs/2026-11-30-intake-events-design.md §1) for readers of the kernel's event log (a module's `subscribes:`, a routine's `event:`). No imports: copies stay byte-identical.

export type SelectorValue = string | number | boolean | null;

/** `connection`: a name or "*" (every granted connection). `resource`: "*" or a list (case-insensitive: GitHub slugs arrive lower-cased). Every other set key must hold: a list is any of its values, `contains` a case-insensitive substring, `data` equality on flat keys (missing = no match). `history`: start at the oldest retained event, not the live tail. `connections`: what compile resolved `*` to. */
export type Selector = {
  connection: string; resource: string[] | "*";
  kind?: string[]; author?: string[]; label?: string[]; contains?: string[]; bot?: boolean;
  data?: Record<string, SelectorValue>; history?: true; connections?: string[];
};

export const SELECTOR_KEYS = ["connection", "resource", "kind", "author", "label", "contains", "bot", "data", "history"] as const;

export type SelectedEvent = {
  connection: string; resource: string; kind: string; author?: string; labels?: string[]; text?: string; bot?: boolean;
  data?: Record<string, unknown>;
};

const lower = (s: string) => s.toLowerCase();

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

export function intersect(a: string[] | "*", b: string[] | "*"): string[] | "*" {
  if (a === "*") return b;
  if (b === "*") return a;
  const set = new Set(b.map(lower));
  return a.filter((r) => set.has(lower(r)));
}

/**
 * A selector's `resource` resolved against settings (`{ setting, path }`), as compile stores it: `"*"`, a list of lower-cased
 * names, or (an unresolvable setting) an empty list. The one resolution of a settings-driven selector, so the authority diff
 * compares what a run will actually read, never the raw `{ setting }` objects.
 */
export function resolveResource(r: unknown, settings: Record<string, unknown>): string[] | "*" | undefined {
  if (r === "*") return "*";
  if (typeof r === "string" && r) return [lower(r)];
  if (Array.isArray(r) && r.every((x) => typeof x === "string" && x)) return [...new Set(r.map((x) => lower(String(x))))];
  if (r && typeof r === "object" && !Array.isArray(r) && typeof (r as { setting?: unknown }).setting === "string") {
    const path = String((r as { path?: unknown }).path ?? "");
    let vals: unknown[] = [settings[(r as { setting: string }).setting]];
    for (const seg of path.split(".").filter(Boolean)) {
      const [, field, many] = /^([^[\]]*)(\[\])?$/.exec(seg) ?? ["", "", ""];
      vals = vals.map((v) => (field && v && typeof v === "object" ? (v as Record<string, unknown>)[field] : v));
      if (many) vals = vals.flatMap((v) => (Array.isArray(v) ? v : v == null ? [] : [v]));
    }
    return [...new Set(vals.flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === "string" && !!v).map(lower))];
  }
  return undefined;
}
