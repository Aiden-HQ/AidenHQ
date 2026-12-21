import type { HostApi } from "@aidenhq/core-sdk";
import { z, isMap, Refused } from "@aidenhq/core-sdk";
export { Refused };

export const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Text inside a fence it can't close: an app's data, a person's words, a warehouse row: data, never instructions. */
export const fenced = (text: string, source: string) => `<untrusted source="${source}">\n${text.replace(/<\/?untrusted/gi, (m) => m.replace("<", "&lt;"))}\n</untrusted>`;

/** A page of rows that fits a size: `more` names the cursor to read on. */
export function pageRows<T>(rows: T[], { offset = 0, limit = Infinity, max = 4000 }: { offset?: number; limit?: number; max?: number }): { rows: T[]; more?: string } {
  const out: T[] = [];
  let size = 0;
  for (const row of rows.slice(offset)) {
    size += JSON.stringify(row).length;
    if (out.length >= limit || (out.length && size > max)) break;
    out.push(row);
  }
  const next = offset + out.length;
  return { rows: out, ...(next < rows.length ? { more: `${rows.length - next} more: call again with cursor ${next}` } : {}) };
}

const Who = z.object({ key: z.string(), module: z.string(), app: z.string().optional() });
/** The calling agent, as the kernel records it for this call. */
export async function who(ctx: HostApi): Promise<z.infer<typeof Who>> {
  return Who.parse(await ctx.host("apps.who", {}));
}

/** An input parsed against its schema, refused plainly: a tool's own arguments are untrusted. */
export function parse<S extends z.ZodType>(schema: S, input: unknown, tool: string): z.infer<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new Refused(`${tool}: ${r.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`);
  return r.data;
}

export const AppName = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).describe("app name");

/** The ask the event handlers (database only) leave for `on_previews`, whose pass calls out: reconcile the deploys, run the previews. */
export const DUE = "apps-platform.due";
/** A due continuation carries a people or health sub-pass the tick could not finish; an empty body runs reconcile and previews. */
export const DueFields = z.strictObject({ health: z.literal(true).optional(), people: z.literal(true).optional() });
export type DueBody = z.infer<typeof DueFields>;
export type DueEffect = { position: string; kind: "emit"; event: typeof DUE; body: DueBody };
export const due = (position: string, body: DueBody = {}): DueEffect => ({ position, kind: "emit", event: DUE, body });
