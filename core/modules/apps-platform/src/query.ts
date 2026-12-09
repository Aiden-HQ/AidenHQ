import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { neverDeployed } from "./first-deploy.ts";
import { AppName, fenced, parse } from "./util.ts";

// `app_query` and `app_api`: reaching an app's own API. The kernel checks the caller and the paths against the app's declaration,
// signs the identity token and sends the request (the worker never sees the token); this code only shapes the answer.

const QUERY_PAGE = 8000;
export const Refused = z.object({ refused: z.string() });
const Query = z.strictObject({ name: AppName, path: z.string().max(2000), cursor: z.number().int().min(0).optional() });
const Reply = z.object({ status: z.number(), headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])), body: z.unknown(), cut: z.boolean().optional(), interrupted: z.string().optional() });

/** GET under the app's `api.reads`, as a read-only identity, for any agent granted `app_query`; paged, and fenced as app data. */
export async function appQuery(input: unknown, ctx: HostApi): Promise<string> {
  const a = parse(Query, input, "app_query");
  const r = Reply.parse(await ctx.host("apps.query", { name: a.name, path: a.path, tried: !(await neverDeployed(ctx, a.name)) }));
  const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  const from = a.cursor ?? 0;
  const next = from + QUERY_PAGE;
  const end = next < text.length ? `\nmore: cursor ${next}` : r.interrupted ? "\nThe app stopped sending partway: this is only what arrived." : r.cut ? "\nThe app's answer was cut at 50,000 characters: narrow the query or use the app's own paging." : "";
  return `${a.name} GET ${a.path} -> ${r.status}\n${fenced(text.slice(from, next), `${a.name} app data`)}${end}`;
}

const Api = z.strictObject({ name: AppName, method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), path: z.string().max(2000), body: z.unknown().optional(), role: z.enum(["admin", "member"]).optional() });

/** The app's own API as a declared `api.callers` agent: `{ status, headers, body }`, the body capped at 50 KB. */
export async function appApi(input: unknown, ctx: HostApi): Promise<unknown> {
  // Bad arguments are an answer, never an unknown write: nothing was sent.
  const p = Api.safeParse(input);
  if (!p.success) return { ok: false, error: `app_api: ${p.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}` };
  const a = p.data;
  const r = await ctx.host("apps.api", { tried: !(await neverDeployed(ctx, a.name)), name: a.name, method: a.method, path: a.path, ...(a.body !== undefined ? { body: a.body } : {}), ...(a.role ? { role: a.role } : {}) });
  const no = Refused.safeParse(r);
  return no.success ? { ok: false, error: `refused: ${no.data.refused}` } : Reply.parse(r);
}
