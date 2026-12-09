import type { HostApi } from "@aidenhq/core-sdk";
import { z, isMap } from "@aidenhq/core-sdk";

export const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Text inside a fence it can't close: an app's data, a person's words, a warehouse row: data, never instructions. */
export const fenced = (text: string, source: string) => `<untrusted source="${source}">\n${text.replace(/<\/?untrusted/gi, (m) => m.replace("<", "&lt;"))}\n</untrusted>`;

/** A page of rows that fits a size (ported from the legacy sdk's repeat.ts): `more` names the cursor to read on. */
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

/**
 * A refusal made before anything was written or sent: the only error a write tool reports as `refused` (so its `no_effect`
 * pattern marks the call failed). Any other error (a lost connection, a reply that did not parse) leaves the outcome unknown.
 */
export class Refusal extends Error {}

/** An input parsed against its schema, refused plainly: a tool's own arguments are untrusted. */
export function parse<S extends z.ZodType>(schema: S, input: unknown, tool: string): z.infer<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new Refusal(`${tool}: ${r.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`);
  return r.data;
}

export const AppName = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).describe("app name");
