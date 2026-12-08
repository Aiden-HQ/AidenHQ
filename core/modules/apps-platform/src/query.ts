import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { AppName, fenced, parse } from "./util.ts";
import { isFirstPending, notRunningDetail } from "./unready.ts";

// `app_query` and `app_api`: reaching an app's own API. The kernel checks the caller and the paths against the app's declaration,
// signs the identity token and sends the request (the worker never sees the token); this code only shapes the answer.

const QUERY_PAGE = 8000;

export const Refused = z.object({ refused: z.string() });
const Query = z.strictObject({ name: AppName, path: z.string().max(2000), cursor: z.number().int().min(0).optional() });
const Reply = z.object({ status: z.number(), headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])), body: z.unknown(), cut: z.boolean().optional(), interrupted: z.string().optional() });

/** A not-ready app named from its own history: awaiting its first deploy, or a first deploy that did not get running (the kernel's
 * single "no deploy on this core yet" line cannot tell them apart, and core.apps.gen stays null until a generation routes). */
async function whyNotServing(ctx: HostApi, name: string, why: string): Promise<string | undefined> {
  return isFirstPending(why) ? notRunningDetail(ctx, name) : undefined;
}

/** GET under the app's `api.reads`, as a read-only identity, for any agent granted `app_query`; paged, and fenced as app data. */
export async function appQuery(input: unknown, ctx: HostApi): Promise<string> {
  const a = parse(Query, input, "app_query");
  let raw: unknown;
  try {
    raw = await ctx.host("apps.query", { name: a.name, path: a.path });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // Only the kernel's "no generation on this core yet": a deployed app whose route went away keeps "isn't running".
    const said = await whyNotServing(ctx, a.name, why);
    if (!said) throw err;
    throw new Error(said);
  }
  const r = Reply.parse(raw);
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
  let r: unknown;
  try {
    r = await ctx.host("apps.api", { name: a.name, method: a.method, path: a.path, ...(a.body !== undefined ? { body: a.body } : {}), ...(a.role ? { role: a.role } : {}) });
  } catch (err) {
    // An app with no generation here yet is unconfirmed: say which it is (awaiting a first deploy, or one that did not get
    // running). A deployed app with no route keeps the kernel's own "isn't running".
    const why = err instanceof Error ? err.message : String(err);
    const said = await whyNotServing(ctx, a.name, why);
    if (!said) throw err;
    return { ok: false, error: said };
  }
  // The kernel answers a refused write as `{ refused }` (its `before()` wrapper), never by throwing: the same not-ready state
  // read from the app's history applies to it.
  const no = Refused.safeParse(r);
  if (no.success) return { ok: false, error: (await whyNotServing(ctx, a.name, no.data.refused)) ?? no.data.refused };
  return Reply.parse(r);
}
