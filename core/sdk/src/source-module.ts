import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { HostApi, ModuleDef } from "./module.ts";
import type { Json } from "./source.ts";
import { parseJson } from "./protocol.ts";
import { AuthNeed, Envelope, JsonSchema, type FetchFrom, type FetchResult, type Page, type PreservedScope, type ScopeDecl, type SourceDecl, type StartResult, type Table, type WebhookResult } from "./source.ts";

// What a module's source implements, and the one adapter that serves it as the `source` ops the kernel invokes. A
// source maps vendor answers to items; the kernel owns cursors, history, the store and events.

// `now`: the kernel's clock for a `start` and a `fetch` (the runner sends it, so a first cursor and the time scope `live_since` agree,
// and a replay reads at the time its tape was recorded).
export type SourceScope = { account: string; scope: string; now?: Date };

/** A source whose vendor listing is incomplete calls this with a scope name, or a prefix ending in `:`, `/` or `@`, and the
 *  `requiredBy` policy that would apply if the listing succeeded (when known): existing matching scopes keep their state
 *  while the policy needs them, and are left untouched when the policy is unknown. */
export type PreserveScope = (scope: string, requiredBy?: readonly string[]) => void;

export type SourceImpl = {
  decl: SourceDecl;
  scopes(account: string, ctx: HostApi, preserve?: PreserveScope): Promise<ScopeDecl[]>;
  start(at: SourceScope, since: Date | "now", ctx: HostApi): Promise<StartResult>;
  fetch(at: SourceScope, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: HostApi): Promise<Page>;
  // A pushed source maps one delivery (a verified request, or a frame its `listen` pushed) to its account, scope and items.
  webhook?(envelope: Envelope): Promise<WebhookResult>;
  // A held vendor connection: runs while the lease holds, pushes each frame through the host's `sources.push` (which
  // answers after the commit), and returns when its call is cancelled.
  listen?(at: { account: string; position: string | null }, ctx: ListenCtx): Promise<void>;
};

// A source that is only pushed (a `listen` or a webhook) has no scopes and no polling read: it names its decl and its push, and the
// three the kernel's source ops expect are the same for every such source.
export function pushedSource(impl: Pick<SourceImpl, "decl" | "webhook" | "listen">): SourceImpl {
  const unpolled = (): never => {
    throw new Error(`source ${impl.decl.name} is pushed: it has no polling read`);
  };
  return { ...impl, scopes: async () => [], start: unpolled, fetch: unpolled };
}

// The part of a call's host API a `listen` uses: its cancellation, the stream it holds and the host's functions.
export type ListenCtx = { call: { signal: AbortSignal }; stream: HostApi["stream"]; host: HostApi["host"]; tools: HostApi["tools"] };

// Thrown by a `fetch`: the vendor no longer knows the cursor (S4), or asks the caller to wait.
export class CursorInvalid extends Error {}
export class RateLimited extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

// Thrown by a `start` or `fetch` (or `readTool`) when the vendor refused for authorization only: the owner must fix it (a sign-in that
// expired or was revoked, an org's SAML SSO, an OAuth app an org restricts, a GitHub App not installed). A transient refusal
// (a timeout, a 5xx, a rate limit) is never this. `sourceOps` answers it as `{ needsAuthorization }`.
export class NeedsAuthorization extends Error {
  readonly need: AuthNeed;
  constructor(need: AuthNeed) {
    super(need.message);
    this.name = "NeedsAuthorization";
    this.need = need;
  }
}

/** The need a `NeedsAuthorization` carries, by name as well as class: a module's bundle may carry its own copy of the SDK. */
export const authNeedOf = (err: unknown): AuthNeed | undefined => {
  if (!(err instanceof Error) || err.name !== "NeedsAuthorization" || !("need" in err)) return undefined;
  const r = AuthNeed.safeParse(err.need);
  return r.success ? r.data : undefined;
};

// A vendor answer that is not the shape the mapper reads: it fails the pass loudly, never skips.
export class ShapeError extends Error {}

const Account = z.strictObject({ account: z.string().min(1) });
const Scoped = Account.extend({ scope: z.string().min(1) });
const Start = Scoped.extend({ since: z.union([z.literal("now"), z.iso.datetime({ offset: true })]), now: z.iso.datetime({ offset: true }).optional() });
const From = z.union([
  z.strictObject({ since: z.string(), until: z.string(), page: z.string().exactOptional() }),
  z.strictObject({ since: z.string(), page: z.string().exactOptional() }),
  z.strictObject({ token: z.string(), page: z.string().exactOptional() }),
]);
const Fetch = Scoped.extend({ from: From, mode: z.enum(["live", "history"]), state: z.record(z.string(), JsonSchema).default({}), now: z.iso.datetime({ offset: true }).exactOptional() });


const nameOf = (rest: string) => {
  const dot = rest.indexOf(".");
  return dot > 0 ? { source: rest.slice(0, dot), op: rest.slice(dot + 1) } : { source: rest, op: "" };
};

// The kernel's `now` for the source call in progress (its `start` or `fetch`), else the wall clock: a source built with
// `now: callNow` times what it reads as the kernel does, so a replay at another time asks what its tape holds.
const kernelNow = new AsyncLocalStorage<Date>();
export const callNow = (): Date => kernelNow.getStore() ?? new Date();

// The `source` op namespace of one module: `source:<name>.<op>` for the module's sources.
export function sourceOps(sources: Record<string, SourceImpl>): NonNullable<ModuleDef["ops"]>["source"] {
  return async (rest, input, ctx) => {
    const { source, op } = nameOf(rest);
    const impl = Object.hasOwn(sources, source) ? sources[source] : undefined;
    if (!impl) throw new Error(`no source ${source}`);
    switch (op) {
      case "decl":
        return { decl: impl.decl, listen: impl.listen !== undefined };
      case "scopes": {
        const preserve: PreservedScope[] = [];
        const scopes = await impl.scopes(Account.parse(input).account, ctx, (scope, requiredBy) => {
          const entry = { scope, ...(requiredBy === undefined ? {} : { requiredBy: [...requiredBy] }) };
          if (!preserve.some((p) => p.scope === entry.scope && JSON.stringify(p.requiredBy) === JSON.stringify(entry.requiredBy))) preserve.push(entry);
        });
        return preserve.length ? { scopes, preserve } : scopes;
      }
      case "start": {
        const a = Start.parse(input);
        const start = () => impl.start({ account: a.account, scope: a.scope, ...(a.now === undefined ? {} : { now: new Date(a.now) }) }, a.since === "now" ? "now" : new Date(a.since), ctx);
        try {
          return await (a.now === undefined ? start() : kernelNow.run(new Date(a.now), start));
        } catch (err) {
          const need = authNeedOf(err);
          if (need) return { needsAuthorization: need } satisfies StartResult;
          throw err;
        }
      }
      case "fetch": {
        const a = Fetch.parse(input);
        try {
          const fetch = () => impl.fetch({ account: a.account, scope: a.scope, ...(a.now === undefined ? {} : { now: new Date(a.now) }) }, a.from, a.mode, a.state, ctx);
          return { page: await (a.now === undefined ? fetch() : kernelNow.run(new Date(a.now), fetch)) } satisfies FetchResult;
        } catch (err) {
          // A page token the vendor refuses is a dead cursor, which the module says by throwing `CursorInvalid` and the runner replaces; any other failure retries.
          const need = authNeedOf(err);
          if (need) return { needsAuthorization: need } satisfies FetchResult;
          if (err instanceof CursorInvalid) return { cursorInvalid: true } satisfies FetchResult;
          if (err instanceof RateLimited) return { rateLimited: { ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }), why: err.message.slice(0, 500) } } satisfies FetchResult;
          throw err;
        }
      }
      case "webhook": {
        if (!impl.webhook) throw new Error(`source ${source} has no webhook`);
        return impl.webhook(z.strictObject({ envelope: Envelope }).parse(input).envelope);
      }
      case "listen": {
        if (!impl.listen) throw new Error(`source ${source} does not listen`);
        return impl.listen(Account.extend({ position: z.string().nullable().default(null) }).parse(input), ctx);
      }
      default:
        throw new Error(`source ${source} has no op ${op}`);
    }
  };
}

// One read of the module's own connection as the source it runs in: the vendor's answer, or an error naming the tool.
/**
 * A handler's failure that cannot succeed before `at` (epoch ms): the vendor's budget is used up and its reset is known. The kernel parks the
 * subscription until then without counting a try, so the batch is neither retried into the same refusal nor poisoned for it.
 */
export class RetryAt extends Error {
  readonly at: number;
  constructor(message: string, at: number) {
    super(message);
    this.name = "RetryAt";
    this.at = at;
  }
}

/** Whether `err` is a `RetryAt`, by name as well as class: a module's bundle may carry its own copy of the SDK. */
export const retryAtOf = (err: unknown): number | undefined => (err instanceof Error && err.name === "RetryAt" && "at" in err && typeof err.at === "number" ? err.at : undefined);

export async function readTool(ctx: Pick<HostApi, "tools">, connection: string, tool: string, args: unknown): Promise<unknown> {
  const r = z
    .union([z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.literal("failed"), error: z.string(), unauthorized: z.literal(true).optional(), retryAt: z.number().finite().optional() }), z.object({ kind: z.literal("refused"), why: z.string() }), z.object({ kind: z.literal("unknown") })])
    .parse(await ctx.tools.call(connection, tool, args));
  if (r.kind === "ok") return r.result;
  if (r.kind === "unknown") throw new Error(`${tool} failed: no answer`);
  const said = r.kind === "failed" ? r.error : r.why;
  // The connection holds no usable credential for the account, or the vendor answered 401: only the owner can fix it.
  if (r.kind === "failed" && r.unauthorized) throw new NeedsAuthorization({ cause: "expired", message: `${tool} failed: ${said.slice(0, 300)}` });
  const message = `${tool} failed: ${said.slice(0, 300)}`;
  // The module says when the read can be tried again (`RetryAt`), never in its words.
  if (r.kind === "failed" && r.retryAt !== undefined && r.retryAt > Date.now()) throw new RetryAt(message, r.retryAt);
  throw new Error(message);
}

// A tool answer as an object: structured content, or text holding JSON (a bare list is `{ items }`).
export function toolObject(tool: string, result: unknown): Record<string, unknown> {
  const v = typeof result === "string" ? parseJson(result) : result;
  if (Array.isArray(v)) return { items: v };
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v));
  throw new ShapeError(`${tool}: the answer isn't JSON (${String(result).slice(0, 120)})`);
}

// One of the module's own settings as the install holds it now (`settings.read`): its typed value, undefined while it has none.
export async function readSetting(ctx: HostApi, key: string): Promise<unknown> {
  const got = z.record(z.string(), z.object({ value: z.unknown() })).parse(await ctx.host("settings.read", { keys: [key] }));
  return got[key]?.value;
}

// The source's gap signal: what its own feed could not prove for the call's account (a socket that reconnected, a relist that
// came up short) is owed, from each scope's coverage or `from` when earlier, and the kernel's recovery walk reads it back. With
// no `scopes`, every scope of the account.
export async function sourceGap(ctx: HostApi, o: { scopes?: string[]; from?: Date } = {}): Promise<void> {
  await ctx.host("sources.gap", { ...(o.scopes ? { scopes: o.scopes } : {}), ...(o.from ? { from: o.from.toISOString() } : {}) });
}

// The rows of one of the source's own declared reads (`Source.reads`).
export async function readOwn(ctx: HostApi, name: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  return z.object({ rows: z.array(z.record(z.string(), z.unknown())) }).parse(await ctx.host("sources.read", { name, params })).rows;
}

// People in a source, keyed by the source's own id: consumers resolve people by id, never by a model-read name. Readers see it
// as they see a view, and the apps platform links its users to people by the email the source gives.
export const USERS: Table = { name: "users", key: ["user_id"], cols: { user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean" }, tracked: [], open: true };

const TEXT_CAP = 4096;
// Long text is cut to about 4 KB by default; a row keeps a `<field>_truncated` flag and its url for the rest.
export function capText(s: string, cap?: number): { text: string; truncated: boolean };
export function capText(s: string | null | undefined, cap?: number): { text: string | null; truncated: boolean };
export function capText(s: string | null | undefined, cap = TEXT_CAP): { text: string | null; truncated: boolean } {
  if (s == null) return { text: null, truncated: false };
  const clean = s.replace(/\u0000/g, "");
  const buf = Buffer.from(clean, "utf8");
  if (buf.length <= cap) return { text: clean, truncated: false };
  return { text: buf.subarray(0, cap).toString("utf8").replace(/\uFFFD+$/, ""), truncated: true };
}

// An adapter's update queue (`updateFeed` in `@aidenhq/core-sdk/adapter`) read as a token source: the page after `token`, and the token to commit.
// `reset`: the adapter's queue was replaced, so the source's cursor is dead (the runner replaces it and owes its gap).
export async function feedPage(ctx: HostApi, connection: string, tool: string, token: string, limit = 100): Promise<{ updates: unknown[]; next: string; full: boolean }> {
  const r = z.object({ updates: z.array(z.unknown()), next: z.string(), reset: z.literal(true).optional() }).parse(toolObject(tool, await readTool(ctx, connection, tool, { after: token, limit })));
  if (r.reset) throw new CursorInvalid(`${tool}: the adapter's queue no longer holds the cursor`);
  return { updates: r.updates, next: r.next, full: r.updates.length >= limit };
}

// How long one doorbell call parks on the adapter: well inside the listen's renewed deadline and the tool call's own bound.
const DOORBELL_MS = 20_000;

// A pulled source's doorbell, run as its `listen`: it parks on the adapter's `<service>_wait` and asks the kernel for a live pass
// (`sources.wake`) whenever the queue's head moves, so new updates are read as they arrive rather than at the scope's cadence. The
// first answer rings too: whatever was queued before this listen began is read at once. The head moves on only after the kernel took
// the ring, so a refused ring is asked again by the next holder.
export async function feedDoorbell(ctx: ListenCtx, connection: string, tool: string): Promise<void> {
  let head: string | undefined;
  while (!ctx.call.signal.aborted) {
    const r = z.object({ head: z.string() }).parse(toolObject(tool, await readTool(ctx, connection, tool, { ...(head === undefined ? {} : { after: head }), wait_ms: DOORBELL_MS })));
    if (r.head === head) continue;
    await ctx.host("sources.wake", {});
    head = r.head;
  }
}

// What the owner is to be told about an adapter's session (`<service>_notices`), each under its own stable key, so a repeat tells them once.
export async function raiseNotices(ctx: HostApi, connection: string, tool: string): Promise<void> {
  const r = z.object({ notices: z.array(z.unknown()) }).parse(toolObject(tool, await readTool(ctx, connection, tool, {})));
  // The host's own bounds, so a notice it would refuse is skipped and reported here rather than failing the feed read on every pass.
  const Notice = z.object({ key: z.string().min(1).max(200), kind: z.enum(["alert", "info"]), text: z.string().trim().min(1).max(4_000) });
  // Notices are not intake: a reject is logged, not a disposition.
  const { ok, invalid } = splitFeed(r.notices, Notice, tool);
  for (const x of invalid) console.error(`${tool}: notice ${x.ref} was skipped: ${x.why}`);
  for (const n of ok) await ctx.notify(n.text, { key: n.key, kind: n.kind });
}

// The records of an adapter's feed split into those that fit `schema` and those that don't. One that doesn't is a permanent fault of that record
// (the adapter wrote it, or its stored body is corrupt), so it is reported with its place in the feed (`ref`: its `seq`) and never the record, for the
// source to hand the kernel as `Page.invalid`, and never left to block every record behind it; a failure to read or reach anything stays a thrown
// error that retries. A record the adapter itself marked `{ seq, invalid }` (a corrupt stored body) is invalid with the adapter's reason.
export function splitFeed<T>(records: unknown[], schema: z.ZodType<T>, tool: string): { ok: T[]; invalid: { ref: string; why: string }[] } {
  const ok: T[] = [];
  const invalid: { ref: string; why: string }[] = [];
  records.forEach((r, i) => {
    const at = z.object({ seq: z.number() }).safeParse(r);
    const ref = at.success ? String(at.data.seq) : `${tool} record ${i}`;
    const marked = z.object({ seq: z.number(), invalid: z.string() }).safeParse(r);
    if (marked.success) return void invalid.push({ ref, why: marked.data.invalid.slice(0, 1000) });
    const p = schema.safeParse(r);
    if (p.success) return void ok.push(p.data);
    invalid.push({ ref, why: `not the shape this source reads: ${p.error.issues.slice(0, 3).map((x) => `${x.path.join(".")}: ${x.code}`).join("; ")}`.slice(0, 1000) });
  });
  return { ok, invalid };
}
