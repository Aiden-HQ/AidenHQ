import { z } from "zod";

// The one event selector of the log's readers (a module's `subscribes:`, a routine's `event:`), ported from the legacy
// SDK unchanged in behaviour: `connection` is a name or "*"; `resource` "*" or a list (case-insensitive); every other
// set key must hold: a list is any of its values, `contains` a case-insensitive substring, `data` equality on flat keys.
const Value = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const Selector = z.strictObject({
  connection: z.string().min(1),
  resource: z.union([z.literal("*"), z.array(z.string())]).default("*"),
  kind: z.array(z.string()).optional(),
  author: z.array(z.string()).optional(),
  label: z.array(z.string()).optional(),
  contains: z.array(z.string()).optional(),
  bot: z.boolean().optional(),
  data: z.record(z.string(), Value).optional(),
});
export type Selector = z.infer<typeof Selector>;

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
