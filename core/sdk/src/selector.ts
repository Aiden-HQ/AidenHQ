import type { Selector } from "./manifest.ts";

/** An event as a `Selector` reads it: the one matcher of the kernel's log readers and of modules that route events themselves. */
export type SelectedEvent = {
  connection: string;
  resource: string;
  kind: string;
  author?: string;
  labels?: string[];
  text?: string;
  bot?: boolean;
  data?: Record<string, unknown>;
};

const lower = (s: string) => s.toLowerCase();

export function matches(s: Selector, e: SelectedEvent): boolean {
  if (s.connection !== "*" && s.connection !== e.connection) return false;
  if (s.resource !== "*" && !s.resource.some((r) => lower(r) === lower(e.resource))) return false;
  if (s.kind && !s.kind.includes(e.kind)) return false;
  if (s.author && !s.author.includes(e.author ?? "")) return false;
  const labels = s.label;
  if (labels && !(e.labels ?? []).some((l) => labels.includes(l))) return false;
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
