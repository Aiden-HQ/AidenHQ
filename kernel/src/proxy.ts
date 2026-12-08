// POST /c/<connection>/mcp: every agent tool call. Resolves the caller from its own bearer, refuses a tool the manifest doesn't
// list or the caller isn't granted, and forwards a message rebuilt from the checked fields only, with the module's service key
// and a signed caller assertion. The caller's credential never leaves here. tools/list is filtered and schema-normalised;
// untrusted connections' results come back fenced; a module's needs_owner answer goes to connection state and the agent gets
// the kernel's own words.
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fence } from "../sdk/src/fence.ts";
import { readNeed, servedSignedIn, SIGNED_IN, type Need } from "../sdk/src/vendor/needs.ts";
import type { ConnectionState } from "./connection-state.ts";
import type { Asserter } from "./assert.ts";
import { appTools, laneCaller, NoGrants, type Connection, type Grant, type Identity, type Whoami } from "./identity.ts";
import type { Resolver, Target } from "./net.ts";
import { bearer, httpError as fail, readBody, sha256 } from "./http.ts";
import type { Rec, Requester } from "./records.ts";
import { normaliseToolSchema, unresolvedRef } from "./tool-schema.ts";
import { appStatus } from "./app-principal.ts";
import { CONN_TOOL, MAX_RESULT, oversized, upstreamOf, type Writes } from "./writes.ts";

type Log = (msg: string, fields?: Record<string, unknown>) => void;
// A 10 MB task file as base64 (~13.4 MB), inside its tools/call JSON.
const MAX_BODY = 14 * 1024 * 1024 + 64 * 1024;
const MAX_ANSWER = 16 * 1024 * 1024;
// A module's session-setup answers (initialize, tools/list) are kept this long per deployment.
const SETUP_TTL_MS = 5 * 60_000;
const SETUP_MAX = 500;
const FORWARDED = new Set(["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"]);
// Request headers passed on: the MCP transport's own. Nothing else (the caller's bearer above all) leaves.
const PASS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
// Response headers never passed back: hop-by-hop ones, and the kernel's own pending mark (a module can't claim one).
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "x-aidenhq-pending", "x-aidenhq-record", "x-aidenhq-repeat"]);
/** The header that marks a write tool call's answer as a record still pending (its id): only the kernel sets it, never a module's text. */
const PENDING_HEADER = "x-aidenhq-pending";
/** A listed connection's revision as the kernel checked the call against it: the connector refuses a call under another. */
const REVISION_HEADER = "x-aidenhq-revision";
/** The record an app's write call filed or found (its idempotency key): set by the kernel on every answer to it, so a lost answer still names it. */
const RECORD_HEADER = "x-aidenhq-record";
/** An app's retry under an idempotency key already used: the answer is that record's status (app-principal.ts appStatus). */
const REPEAT_HEADER = "x-aidenhq-repeat";
/** An app's write names its idempotency key here (MCP `params._meta`): one key, one record, one run. */
const IDEMPOTENCY = /^[A-Za-z0-9_.:-]{8,128}$/;

/** How a lost vendor answer's recorded outcome starts: it may have run, so it is never resent and never read as a plain failure. */
const UNKNOWN_OUTCOME = "outcome unknown:";
type Listed = { name: string; description?: string; inputSchema?: unknown };

/**
 * Each JSON-RPC message of an answer (JSON or SSE) through `fn` (false drops it), re-emitted from the kept ones. Strict: a
 * malformed SSE line or a message that isn't one JSON object fails the whole answer.
 */
export function mapMessages(body: string, sse: boolean, fn: (m: Record<string, any>) => boolean | void): string {
  const bad = () => fail(502, "bad_upstream", "the connection's answer isn't well-formed JSON-RPC");
  const parse = (text: string) => {
    let m: Record<string, any>;
    try { m = JSON.parse(text); } catch { throw bad(); }
    if (!m || typeof m !== "object" || Array.isArray(m)) throw bad();
    return fn(m) === false ? undefined : JSON.stringify(m);
  };
  if (!sse) return parse(body) ?? (() => { throw bad(); })();
  const kept: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line === "" || line.startsWith(":") || /^(event|id|retry)(:|$)/.test(line)) continue;
    const m = /^data:\s?(.*)$/.exec(line);
    if (!m) throw bad();
    if (!m[1]!.trim()) continue;
    const out = parse(m[1]!);
    if (out !== undefined) kept.push(`event: message\ndata: ${out}\n\n`);
  }
  return kept.join("");
}

/**
 * The tools a caller may use on a connection, and the tools it lists. A tool tagged `named` is a read the `read` shorthand
 * never reaches: listed only to a caller whose grant names it. A granted, tagged tool the module's tools/list omits is still
 * listed and its call refused by the kernel (below the listing), never silently hidden.
 */
export function toolsFor(who: Identity, connection: string, conn: Connection | undefined, now?: Set<string>): { listed: Set<string>; allowed: Set<string> } {
  // `now`: the live grant of a listed connection, so a grant the owner took away holds mid-job.
  // An app holds only the tools its connection lets apps call (identity.ts appTools), whatever its grant says.
  const fit = who.kind === "app" ? appTools(conn) : undefined;
  const granted = new Set((who.tools[connection] ?? []).filter((t) => (!now || now.has(t)) && (!fit || fit.has(t))));
  const named = new Set(conn?.tools.named ?? []);
  const tagged = conn ? [...conn.tools.read, ...conn.tools.write, ...conn.tools.destructive].filter((t) => !named.has(t) || granted.has(t)) : [];
  const listed = new Set(tagged);
  return { listed, allowed: new Set([...granted].filter((t) => listed.has(t))) };
}

/** An untrusted tools/call answer as the agent may see it: every string in it fenced, anything it can't fence dropped. */
function fenceAnswer(m: Record<string, any>, source: string): void {
  if (m.result && typeof m.result === "object") {
    const r = m.result;
    r.content = (Array.isArray(r.content) ? r.content : []).flatMap((c: { type?: string; text?: unknown; resource?: { text?: unknown } }) => {
      if (c?.type === "text") return [{ type: "text", text: fence(String(c.text ?? ""), source) }];
      if (c?.type === "resource" && typeof c.resource?.text === "string") return [{ type: "text", text: fence(c.resource.text, source) }];
      return c?.type === "image" ? [c] : []; // audio, blobs and links carry nothing an agent reads as text here
    });
    for (const k of Object.keys(r)) if (k !== "content" && k !== "isError") delete r[k]; // structuredContent, _meta and the rest
  }
  if (m.error && typeof m.error === "object") {
    m.error = { code: typeof m.error.code === "number" ? m.error.code : -32603, message: fence(String(m.error.message ?? ""), source),
      ...(m.error.data !== undefined ? { data: fence(typeof m.error.data === "string" ? m.error.data : JSON.stringify(m.error.data), source) } : {}) };
  }
}

/** What a write tool call answers when its record isn't done at once: the record, and who decides it. */
function pendingText(r: Rec): string {
  return `${JSON.stringify({ approval: r.id, tier: r.tier, state: r.state })}\nFiled for approval (${r.kind}): ${r.tier === 1 ? "the AI reviewer decides" : r.rule === "owner-approval" ? "the owner decides, with no AI review first" : "the AI reviewer, then the owner, decide"}. It runs once approved, and the outcome lands on your task. Don't say it is done until then.`;
}

/** The socket errors a connect-level failure reports: the request never reached the module. */
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "EPIPE", "ECONNRESET", "EHOSTUNREACH", "ENOTFOUND"]);

/**
 * Whether a request failed before the module could have taken it (a connect-level error). Anything else may have run and is
 * never sent again: a write tool must not be replayed.
 */
function connectFailure(out: http.ClientRequest, e: unknown): boolean {
  if (typeof (e as { status?: unknown }).status === "number") return false;
  return CONNECT_FAILURES.has(String((e as { code?: unknown }).code ?? "")) && !out.writableFinished;
}

/** A tool the connection tags read-only: safe to ask again after a timeout, unlike a write whose request may have reached the module. */
function readOnly(conn: Connection, tool: string): boolean {
  return conn.tools.read.includes(tool) && !conn.tools.write.includes(tool) && !conn.tools.destructive.includes(tool);
}

/** A request that failed before the module could have taken it: the same call may be sent once more, at a fresh address. */
class ConnectFailure extends Error {
  readonly cause: Error;
  constructor(cause: Error) { super(cause.message); this.cause = cause; }
}

/** A request that timed out: a read is asked once more at a fresh address; a write will not be. */
class TimeoutFailure extends Error {
  readonly reply: Error;
  constructor(reply: Error) { super(reply.message); this.reply = reply; }
}

/** A socket timeout is replayable when nothing left for the module (so even a write can be sent again), or the tool is a read. */
function timeoutFailure(out: http.ClientRequest, reply: Error, replay: boolean): Error {
  return replay || !out.writableFinished ? new TimeoutFailure(reply) : reply;
}

/** One call to a connection's module, sent at most twice: a connect-level failure or a replayable timeout forgets the (possibly stale) address and resends once, freshly resolved. Anything else is thrown. */
async function sendWithResend<T>({ conn, resolver, name, log, send, failed, resolveFailed = (e) => e, first }: {
  conn: Connection; resolver: Resolver; name: string; log?: Log; send: (to: Target, attempt: number) => Promise<T>; failed: (e: Error) => Error; resolveFailed?: (e: Error) => Error;
  first?: Target;
}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const to = attempt === 0 && first ? first : await resolver.resolve(conn.url).catch((e: Error) => { throw resolveFailed(e); });
    try { return await send(to, attempt); } catch (e) {
      if (attempt === 0 && (e instanceof ConnectFailure || e instanceof TimeoutFailure)) { log?.("proxy resend", { connection: name, err: e instanceof ConnectFailure ? String(Reflect.get(e.cause, "code") ?? e.cause.message) : "timeout" }); continue; }
      throw e instanceof ConnectFailure ? failed(e.cause) : e instanceof TimeoutFailure ? e.reply : e;
    }
  }
}

/** One JSON-RPC request (id 1) to a connection's module, outside any session: service key plus caller assertion `caller`. A retry renews the assertion (`renew`), since a socket timeout can outlive the 60 s a module accepts. Returns the bounded raw answer. */
export async function postOnce({ conn, name, resolver, secret, caller, renew, method, params, timeoutMs }: { conn: Connection; name: string; resolver: Resolver; secret: (name: string) => string; caller: string; renew?: () => string; method: string; params: unknown; timeoutMs?: number }): Promise<{ status: number; sse: boolean; text: string }> {
  const rev = conn.revision !== undefined ? { [REVISION_HEADER]: String(conn.revision) } : {};
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  const tool = method === "tools/call" && typeof params === "object" && params !== null && "name" in params ? String(params.name ?? "") : "";
  const replay = method !== "tools/call" || readOnly(conn, tool);
  return sendWithResend({ conn, resolver, name, send: (to, attempt) => new Promise((resolve, reject) => {
    const out = http.request({ host: to.host, port: to.port, path: to.path, method: "POST", timeout: timeoutMs ?? ((conn.tool_timeout_s ?? 300) + 30) * 1000, headers: { host: new URL(conn.url).host, authorization: `Bearer ${secret(conn.auth_secret)}`, "x-aidenhq-caller": attempt > 0 && renew ? renew() : caller, accept: "application/json, text/event-stream", "content-type": "application/json", "content-length": body.length, ...rev } }, async (ur) => {
      try { resolve({ status: ur.statusCode ?? 502, sse: String(ur.headers["content-type"] ?? "").includes("text/event-stream"), text: (await readBody(ur, MAX_ANSWER)).toString("utf8") }); } catch (e) { reject(e); }
    });
    let timedOut = false;
    out.on("timeout", () => { timedOut = true; out.destroy(timeoutFailure(out, new Error(`${name} didn't answer in time`), replay)); });
    out.on("error", (e) => {
      resolver.forget(conn.url);
      reject(e instanceof TimeoutFailure ? e : !timedOut && connectFailure(out, e) ? new ConnectFailure(e) : e);
    });
    out.end(body);
  }), failed: (e) => e });
}

const servedAccount = (r: unknown) => {
  const v = (r as { _meta?: Record<string, unknown> } | null)?._meta?.[SIGNED_IN];
  return typeof v === "string" && v ? v : undefined;
};

/** An error's HTTP status, for the kernel's own refusal objects; none for anything else. */
function statusOf(e: unknown): number | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const status = Reflect.get(e, "status");
  return typeof status === "number" ? status : undefined;
}

export function createProxy({ whoami, grants = () => ({}), appTasks = () => ({}), appCalls = () => undefined, connections, asserter, resolver, secret, writes, needs = () => undefined, live = () => undefined, served, shadows = () => false, socketTimeoutMs, log = () => {}, notice = () => {} }: {
  whoami: Whoami; connections: () => Record<string, Connection>; asserter: Asserter; resolver: Resolver; secret: (name: string) => string; writes?: Writes;
  /** A listed connection's tools this agent may use now; undefined: not a listed connection (its frozen grant alone decides). */
  live?: (agent: string, connection: string) => Set<string> | undefined;
  /** A connector-served connection's confirmed tool schemas (undefined: not connector-served): tools/list is answered from them, so a job starts with the vendor offline. */
  served?: (connection: string) => { tools: Listed[] } | undefined;
  /** The grants table's agents: whom the fast chat lane may speak for (identity.ts laneCaller). */
  grants?: () => Record<string, Grant>;
  /** The grants table's apps (owning agent id, app task): the lane on a viewer's app thread acts on that app task. */
  appTasks?: () => Record<string, { owner?: unknown; task?: unknown } | undefined>;
  /** An app's `calls:` as the grants table holds them now (undefined: no such app): an approved app write re-checks them. */
  appCalls?: (app: string) => Record<string, string[]> | undefined;
  /** A name a compiled definition holds: a listed row under it is another connection, so its live grant never certifies this one. */
  shadows?: (connection: string) => boolean;
  /** The connection state (late-bound: main.ts builds it after the proxy): needs_owner answers, and a success that clears one. */
  needs?: () => Pick<ConnectionState, "hit" | "ok" | "down"> | undefined;
  log?: Log;
  /** A tool the harness would drop is told to the owner once: the connection, the tool and the `$ref`. */
  notice?: (text: string, key: string) => void;
  /** The module's socket deadline, in ms (a test's short one): by default the tool timeout plus 30 s. */
  socketTimeoutMs?: (conn: Connection) => number;
}) {
  // A tool left with a dangling `$ref` is dropped by the Codex harness without a word: say so once per tool.
  const warned = new Set<string>();
  const schemaOf = (connection: string, tool: string, schema: unknown) => {
    const out = normaliseToolSchema(schema);
    const ref = unresolvedRef(out);
    if (ref && !warned.has(`${connection}\0${tool}`)) {
      warned.add(`${connection}\0${tool}`);
      notice(`The ${connection} tool ${JSON.stringify(tool.slice(0, 80))} has a schema reference ${JSON.stringify(ref.slice(0, 120))} that points at nothing, so the agent harness may drop the tool.`, `tool-schema:${connection}:${tool}`);
    }
    return out;
  };
  /** MCP annotations for a tool the manifest tags: a read is read-only, a destructive one destructive. */
  const annotations = (conn: Connection, n: string) => (conn.tools.read.includes(n) ? { readOnlyHint: true, destructiveHint: false } : { readOnlyHint: false, destructiveHint: conn.tools.destructive.includes(n) });
  /** Why a granted tool the connection's sign-in doesn't offer can't run: the kernel's own words, never the module's. */
  const unoffered = (connection: string, tool: string) => `${connection}.${tool} is a real tool, but this connection's sign-in doesn't offer it, so it isn't callable. Reconnect on the board (Settings, Connections) and allow the access it needs; the tool is listed and callable again once the sign-in offers it.`;
  /** The names a module's tools/list page holds. */
  const pageNames = (result: Record<string, unknown>) => {
    const tools: unknown[] = Array.isArray(result.tools) ? result.tools : [];
    return tools.map((t) => (t && typeof t === "object" && "name" in t ? String(t.name) : "")).filter(Boolean);
  };
  /** Accumulates a page's tools (a listing starts at its first page); on the page that ends it (no nextCursor) commits the connection's offered set, unless a sign-in replaced `at`. */
  const learnOffered = (connection: string, result: Record<string, unknown>, first: boolean, at: number, cursor: string) => {
    // A page read under an older sign-in is stale: it never touches the accumulator a newer listing owns, nor is merged into it.
    if (at !== (epoch.get(connection) ?? 0)) return false;
    let seen: Set<string>;
    if (first) seen = new Set<string>();
    else {
      const g = gathering.get(connection);
      // A page asked for by a cursor this listing did not hand out belongs to another listing (an old sign-in's, still in flight).
      if (!g || g.at !== at || g.next !== cursor) return false;
      seen = g.seen;
    }
    for (const n of pageNames(result)) seen.add(n);
    const more = typeof result.nextCursor === "string" && result.nextCursor;
    if (more) { gathering.set(connection, { at, seen, next: more }); return false; }
    gathering.delete(connection);
    offered.set(connection, seen);
    return true;
  };
  /** What a connection's sign-in last offered: a served connection's confirmed schemas, else the last listing the module answered. */
  const offeredNow = (connection: string) => {
    const kept = served?.(connection);
    if (kept) return new Set(kept.tools.map((t) => t.name));
    return offered.get(connection);
  };
  /** The granted, tagged tools a complete listing didn't offer: listed with the kernel's own description so one never vanishes silently. */
  const unofferedTools = (connection: string, conn: Connection, allowed: Set<string>) => {
    const have = offeredNow(connection);
    // An empty set is a vendor that isn't connected (the connector's own answer before its sign-in): its call must reach the
    // module, whose need says so, never be refused here as a sign-in that lacks a scope.
    if (!have?.size) return [];
    return [...allowed].filter((n) => !have.has(n)).sort().map((n) => ({ name: n, description: unoffered(connection, n), inputSchema: { type: "object" }, annotations: annotations(conn, n) }));
  };
  /** Whether a granted, tagged tool is one this connection's sign-in doesn't offer (so its call is refused here, never forwarded). */
  const lacks = (connection: string, tool: string) => {
    // A full need is the connection not signed in, whatever its stand-in list says: the module answers that need.
    if (needs()?.down(connection)) return false;
    const have = offeredNow(connection);
    return have && have.size > 0 ? !have.has(tool) : false;
  };
  /** The same, for a dispatch: an unreadable address is "moved" (nothing to compare), never the value the record holds. */
  const upstreamOfSafely = (c: Connection): string | undefined => { try { return upstreamOf(c, secret); } catch { return undefined; } };
  // Session setup is the same for every caller of a deployment, so the module's initialize result and tools/list are cached and each hit is answered
  // with the caller's id and grant. A deployment is manifest entry + resolved address + service key; a change makes a new one. A module that
  // answers with an `mcp-session-id` needs a real session: pass-through, nothing cached.
  const setup = new Map<string, { at: number; result: Record<string, unknown> }>();
  const sessionful = new Set<string>();
  const notified = new Set<string>();
  const deployed = new Map<string, string>();
  // What a connection's module last offered in its own tools/list (a complete listing, its last page): a granted, tagged tool it
  // omits is still listed with the kernel's own description and its call refused here, never forwarded. Cleared with the setup
  // cache, which a new sign-in drops; `gathering` holds the listing being read now, committed to `offered` at its last page.
  const offered = new Map<string, Set<string>>();
  // The listing being read now: the sign-in generation it was started under, its names so far, and the cursor it handed out. A page
  // is merged only when it is asked with that cursor, so a page from another (older) listing — whose own epoch may look current,
  // since a continuation is a fresh request — never joins this one.
  const gathering = new Map<string, { at: number; seen: Set<string>; next: string }>();
  // A sign-in's generation: a listing read under an older one was read through the old session and is never committed.
  const epoch = new Map<string, number>();
  const forgetSetup = (connection: string) => {
    for (const k of setup.keys()) if (k.startsWith(`${connection}\0`)) setup.delete(k);
    for (const k of sessionful) if (k.startsWith(`${connection}\0`)) sessionful.delete(k);
    for (const k of notified) if (k.startsWith(`${connection}\0`)) notified.delete(k);
    offered.delete(connection);
    gathering.delete(connection);
    deployed.delete(connection);
  };
  const deployment = (connection: string, conn: Connection, to: { host: string; port: number }, key: string) => {
    const d = `${connection}\0${sha256(`${JSON.stringify(conn)}\0${to.host}:${to.port}\0${key}`)}`;
    if (deployed.get(connection) !== d) { forgetSetup(connection); deployed.set(connection, d); }
    return d;
  };
  /** One tools/call sent once to a connection's module as `q` (no session): an approved conn.tool record's stored call, or the health probe.
   * An agent-run requester acts as that agent at /v1/cp/agent/* while it is in flight; any other requester has no control-plane identity. */
  async function callAs(q: Requester, connection: string, tool: string, args: unknown, task?: string, destination?: string): Promise<{ ok: boolean; text: string; objects?: unknown }> {
    const conn = connections()[connection];
    if (!conn) throw new Error(`no connection ${connection}`);
    // A compiled connection has no revision to bind a write to: its vendor address is the binding.
    if (destination !== undefined && destination !== upstreamOfSafely(conn)) throw new Error(`Not run: ${connection} moved since this was filed.`);
    const claims = { agent: q.agent, key: q.key, name: q.name, roles: q.roles, ...(task ? { task } : {}), tool: `${connection}.${tool}`, aud: conn.module, kind: q.kind };
    const jtis: string[] = [];
    // A retry after a socket timeout can outlive the 60 s a module accepts, so every attempt carries a fresh assertion.
    const sign = () => {
      const fresh = asserter.signCaller(claims);
      // An app's call opens no kernel route (cp, memory, waits): none takes an app's assertion as a call in flight.
      if (q.kind !== "app") asserter.begin(fresh.jti, { credential: "", aud: conn.module, kind: q.kind }, conn.tool_timeout_s ?? 300);
      jtis.push(fresh.jti);
      return fresh.jwt;
    };
    const caller = sign();
    try {
      const { status, sse, text } = await postOnce({ conn, name: connection, resolver, secret, caller, renew: sign, method: "tools/call", params: { name: tool, arguments: args } }).catch((e: Error) => {
        forgetSetup(connection);
        // Sent and its answer lost: it may have run at the vendor, so it is never sent again.
        throw (served?.(connection) || q.kind === "app") && !(e instanceof ConnectFailure) ? new Error(`outcome unknown: ${e.message} (it may have run; it is not sent again)`) : e;
      });
      if (status >= 300) return { ok: false, text: `${connection} answered ${status}: ${text.slice(0, 2000)}` };
      let ok = true, objects: unknown, need: Need | undefined, success = false, account: string | undefined, replied = false;
      const read = () => mapMessages(text, sse, (m) => {
        if (m.id === 1 && !("method" in m) && ("result" in m || "error" in m)) replied = true;
        if (m.error || m.result?.isError) ok = false;
        objects ??= m.result?.structuredContent?._aidenhq?.objects;
        if (m.id === 1 && !("method" in m)) { need = readNeed(m.result); success = !need && !m.error && servedSignedIn(m.result); account = success ? servedAccount(m.result) : undefined; }
      });
      let answer: string;
      // An app's write whose answer can't be read may have run: unknown, like a lost one (below).
      try { answer = read(); } catch (e) { if (q.kind !== "app") throw e; return { ok: false, text: `${UNKNOWN_OUTCOME} ${connection}'s answer isn't well-formed JSON-RPC (it may have run; it is not sent again)` }; }
      // The health probe's and a replayed record's call reach connection state like a live call.
      const state = needs();
      try {
        if (state && need) await state.hit({ kind: "module", module: conn.module, roles: [], tools: {}, credential: "" }, connection, need);
        else if (state && success && state.down(connection, account)) state.ok(connection, { account, fullOnly: true });
      } catch (e) { log("connection state not updated", { connection, err: (e as Error).message }); }
      // An app's write with no reply to it may have run: unknown, never success.
      if (q.kind === "app" && !replied) return { ok: false, text: `${UNKNOWN_OUTCOME} ${connection} sent no answer to the call (it may have run; it is not sent again)` };
      // The vendor may have taken the call and lost its answer: never read as an ordinary failure, or a retry could duplicate it.
      return { ok, text: !ok && answer.includes(UNKNOWN_OUTCOME) ? answer.replace(/^[\s\S]*?outcome unknown:/, UNKNOWN_OUTCOME) : answer, ...(objects !== undefined ? { objects } : {}) };
    } finally {
      for (const jti of jtis) asserter.end(jti);
    }
  }
  const replay = async (r: Rec) => {
    const a = r.args as { connection: string; tool: string; arguments: unknown; revision?: number; destination?: string };
    const conn = connections()[a.connection];
    if (a.revision !== undefined && conn?.revision !== a.revision) return { ok: false, text: `Not run: ${a.connection} changed or was removed since this was filed.` };
    if (a.destination !== undefined && (!conn || upstreamOfSafely(conn) !== a.destination)) return { ok: false, text: `Not run: ${a.connection} moved or was removed since this was filed.` };
    if (r.requester.kind === "app") {
      if (!appCalls(r.requester.name)?.[a.connection]?.includes(a.tool) || !appTools(conn).has(a.tool)) return { ok: false, text: `Not run: ${a.connection}.${a.tool} is no longer granted to the app ${r.requester.name}.` };
    } else {
      const now = live(r.requester.agent, a.connection);
      if (now && !now.has(a.tool)) return { ok: false, text: `Not run: ${a.connection}.${a.tool} is no longer granted to this agent.` };
    }
    // The job's own task, never the record's: a card filed on another task must not act as that task.
    return callAs(r.requester, a.connection, a.tool, a.arguments, r.requester.task, a.destination);
  };

  /** `as`: how the apps' listener resolves its caller (an app), read again once the body is in; otherwise the bearer says who calls. */
  const proxy = async function proxy(req: IncomingMessage, res: ServerResponse, connection: string, as?: () => Identity): Promise<void> {
    const t0 = Date.now();
    const conn = Object.hasOwn(connections(), connection) ? connections()[connection] : undefined;
    if (!conn) throw fail(404, "not_found", `no connection ${connection}`);
    let who: Identity;
    const callerToken = bearer(req);
    try {
      if (as) who = as();
      else {
        who = await whoami(callerToken);
        const lane = req.headers["x-aidenhq-lane-agent"];
        const app = req.headers["x-aidenhq-lane-app"];
        if (lane !== undefined) who = laneCaller(who, String(lane), grants(), app === undefined ? undefined : String(app), appTasks());
      }
    } catch (e) {
      log("proxy", { connection, outcome: (e as { code?: string }).code ?? "denied_unknown_caller", ms: Date.now() - t0 });
      throw fail(e instanceof NoGrants ? 403 : 401, "unauthorized", (e as Error).message);
    }
    const timeout = conn.tool_timeout_s ?? 300;
    // Fencing protects a model reading the answer; an app's own code reads it as data.
    const app = who.kind === "app";
    const untrusted = conn.returns !== "trusted" && !app;
    const source = (t?: string) => `${connection}.${t ?? ""}`;
    if (req.method !== "POST" && req.method !== "DELETE") { res.writeHead(405, { allow: "POST, DELETE" }).end(); return; }
    const raw = await readBody(req, MAX_BODY);
    // An app's credential and calls as they are now: a rotation or a removed call while its body arrived holds.
    if (as) { try { who = as(); } catch (e) { throw fail(401, "unauthorized", (e as Error).message); } }
    const now = who.agent ? live(who.agent, connection) : undefined;
    // A name a compiled definition holds is not the listed row beneath it: a job frozen before the module was enabled holds that row's
    // tools, which are no authority here. Only today's grants for the name count.
    const authority = shadows?.(connection) && who.agent ? new Set(grants()[who.agent]?.tools?.[connection] ?? []) : now;
    const { listed, allowed } = toolsFor(who, connection, conn, authority);
    // The sign-in generation this request was read under: a listing whose sign-in changed before it answered is the old one's.
    const listedAt = epoch.get(connection) ?? 0;
    let method = req.method, tool: string | undefined, body = Buffer.alloc(0), reqId: unknown = null, rec: Rec | undefined;
    // ms: the kernel's own time before the call goes on (identity, checks, signing); total: with the module's answer.
    let forwarded: number | undefined;
    let bytes = 0, hasId = false, proto = "", cursor = "";
    const outcome = (o: string) => log("proxy", { connection, ...(tool ? { tool } : {}), method, agent: who.key || who.module || (who.app ? `app:${who.app}` : null), ...(who.job ? { job: who.job } : {}), ms: (forwarded ?? Date.now()) - t0, total: Date.now() - t0, bytes, outcome: o });
    if (req.method === "POST") {
      let msg: { method?: unknown; id?: unknown; params?: Record<string, unknown> };
      try { msg = JSON.parse(raw.toString("utf8")); } catch { throw fail(400, "bad_request", "the body must be one JSON-RPC message"); }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw fail(400, "bad_request", "the body must be one JSON-RPC message (no batches)");
      method = typeof msg.method === "string" ? msg.method : "";
      const id = msg.id ?? null;
      reqId = id;
      hasId = "id" in msg;
      const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : undefined;
      const refuse = (code: number, message: string) => {
        outcome(message);
        if (!("id" in msg)) { res.writeHead(403, { "content-type": "text/plain" }).end(message); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
      };
      if (!FORWARDED.has(method)) return refuse(-32601, "method-refused");
      let fwd: Record<string, unknown> | undefined = params;
      if (method === "tools/call") {
        tool = typeof params?.name === "string" ? params.name : "";
        if (!listed.has(tool)) return refuse(-32602, "tool-unlisted");
        if (!allowed.has(tool)) return refuse(-32602, "no-grant");
        // A granted, tagged tool the sign-in doesn't offer: the module is never asked, it answers with the kernel's why.
        if (lacks(connection, tool)) {
          const said = unoffered(connection, tool);
          outcome("tool-unoffered");
          if (!("id" in msg)) { res.writeHead(422, { "content-type": "text/plain" }).end(said); return; }
          return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: said }], isError: true } }));
        }
        // Every write is a record: a tool mapped to a kind goes to its executor's lifecycle; any other write/destructive tool is conn.tool, forwarded below.
        const routed = writes ? writes.kindOf(connection, tool) : undefined;
        const key = (params?._meta as { idempotency_key?: unknown } | undefined)?.idempotency_key;
        if (routed && app && !(typeof key === "string" && IDEMPOTENCY.test(key))) return refuse(-32602, "an app's write carries _meta.idempotency_key (8-128 of A-Z, a-z, 0-9, _ . : -), the same on every retry of that write");
        if (routed) {
          // `pending`: the record this answer leaves pending (its id on PENDING_HEADER), so a client never reads pending from text.
          const reply = (text: string, isError = false, pending?: Rec) => {
            outcome(isError ? "write-refused" : pending ? "pending" : "ok");
            const mark = pending ? { [PENDING_HEADER]: pending.id } : {};
            if (!("id" in msg)) return void res.writeHead(isError ? 422 : 202, mark).end();
            res.writeHead(200, { "content-type": "application/json", ...mark }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } }));
          };
          const own = (text: string) => (untrusted ? fence(text, source(tool)) : text);
          // An app's record goes on every answer (a lost one still names it); its retry under a key already used never runs again
          // nor poses as the tool's own answer: the record's status says how it went.
          const repeated = (r: Rec & { repeat?: true }) => {
            if (app) res.setHeader(RECORD_HEADER, r.id);
            if (!r.repeat) return false;
            res.setHeader(REPEAT_HEADER, "1");
            const st = appStatus(r);
            reply(JSON.stringify(st), false, st.state === "pending" ? r : undefined);
            return true;
          };
          try {
            if (routed !== CONN_TOOL) {
              let r: Rec = await writes!.request(who, { kind: routed, args: params?.arguments ?? {}, ...(app ? { idem: key as string, via: `${connection}.${tool}` } : {}) });
              if (repeated(r)) return;
              if (r.state === "claimed") r = await writes!.wait(r.id, timeout * 1000);
              if (r.tier === 0 && r.outcome) return reply(own(r.outcome.text), !r.outcome.ok);
              if (r.tier === 0) return reply(`${pendingText(r)}\n(still running past the tool timeout)`, false, r);
              return reply(pendingText(r), false, r);
            }
            // The task the call is for (MCP `_meta.task`): the record binds to it only when this job may write there, else it is refused;
            // a non-task-id value is refused, never ignored.
            const named = params?._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? (params._meta as { task?: unknown }).task : undefined;
            if (named !== undefined && !(typeof named === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(named))) return refuse(-32602, "_meta.task must be a task id");
            const filed = await writes!.fileTool(who, connection, tool, params?.arguments ?? {}, who.task ?? "", named as string | undefined, app ? key as string : undefined);
            if (repeated(filed)) return;
            rec = filed;
            // A carded record (a repeat of an earlier call) is never forwarded here: the kernel replays it once, approved.
            if (rec.outcome) return reply(own(rec.outcome.text), !rec.outcome.ok);
            if (rec.state !== "claimed" || rec.tier > 0) return reply(pendingText(rec), false, rec);
          } catch (e) {
            const err = e as Error & { status?: number };
            if (!err.status || err.status >= 500) throw e;
            return reply(own(err.message), true);
          }
        }
        const args = rec ? (rec.args as { arguments?: unknown }).arguments : params?.arguments;
        fwd = { name: tool, ...(args !== undefined ? { arguments: args } : {}), ...(params?._meta !== undefined ? { _meta: params._meta } : {}) };
      } else if (method === "tools/list") {
        const kept = served?.(connection);
        if (kept && "id" in msg) {
          const known = new Map(kept.tools.map((t) => [t.name, t]));
          const have = new Set(known.keys());
          const tools = [...allowed].sort().map((n) => ({ name: n, description: known.get(n)?.description ?? (have.size && !have.has(n) ? unoffered(connection, n) : `${connection}: its tool list isn't confirmed yet (the owner presses Refresh on Settings, Connections).`), inputSchema: schemaOf(connection, n, known.get(n)?.inputSchema) ?? { type: "object" }, annotations: annotations(conn, n) }));
          const out = JSON.stringify({ jsonrpc: "2.0", id, result: { tools } });
          bytes = Buffer.byteLength(out);
          outcome("ok-local");
          return void res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
        }
        cursor = typeof params?.cursor === "string" ? params.cursor : ""; fwd = cursor ? { cursor } : undefined;
      }
      else if (method === "initialize") proto = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...("id" in msg ? { id } : {}), method, ...(fwd ? { params: fwd } : {}) }));
    }
    let okAnswer = false, answered = false;
    let objects: unknown;
    const done = (ok: boolean, text: string) => { if (rec) writes!.outcome(rec.id, ok, text.slice(0, 4000), objects); rec = undefined; };
    const headers: Record<string, string> = { "content-length": String(body.length) };
    for (const h of PASS) { const v = req.headers[h]; if (typeof v === "string") headers[h] = v; }
    const key = secret(conn.auth_secret);
    if (!key) { done(false, "the service key is missing"); throw fail(503, "no_service_key", `${connection}'s service key is missing`); }
    headers.authorization = `Bearer ${key}`;
    const to = await resolver.resolve(conn.url).catch((e: Error) => { done(false, e.message); throw fail(502, "bad_upstream", e.message); });
    const signedOut = needs()?.down(connection);
    if (signedOut) forgetSetup(connection); // what was kept before the need was seen is no answer once it is signed in again
    const accept = String(req.headers.accept ?? "");
    const setupCall = req.method === "POST" && !signedOut && (!accept || /application\/json|\*\/\*|application\/\*/i.test(accept)) && typeof req.headers["mcp-session-id"] !== "string" && (method === "initialize" || method === "notifications/initialized" || (method === "tools/list" && hasId));
    let deploy = "", setupKey: string | undefined;
    if (setupCall) {
      deploy = deployment(connection, conn, to, key);
      if (!sessionful.has(deploy)) {
        // The module hears one initialized per deployment; a stateless one has nothing to remember from the rest.
        if (method === "notifications/initialized") { if (notified.has(deploy)) { outcome("ok-local"); res.writeHead(202).end(); return; } }
        setupKey = `${deploy}\0${method}\0${method === "initialize" ? proto : String(req.headers["mcp-protocol-version"] ?? "")}\0${cursor}`;
        const hit = setup.get(setupKey);
        if (hit && Date.now() - hit.at < SETUP_TTL_MS) {
          const result = method === "tools/list" && Array.isArray(hit.result.tools)
            ? { ...hit.result, tools: [...hit.result.tools.filter((t: { name?: unknown }) => allowed.has(String(t?.name))).map((t: Record<string, unknown>) => ({ ...t, inputSchema: schemaOf(connection, String(t.name), t.inputSchema) })), ...(hit.result.nextCursor ? [] : unofferedTools(connection, conn, allowed))] }
            : hit.result;
          const out = JSON.stringify({ jsonrpc: "2.0", id: reqId, result });
          bytes = Buffer.byteLength(out);
          res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
          outcome("ok-cached");
          return;
        }
      }
    }
    const jtis: string[] = [];
    let renew: (() => string) | undefined;
    // The request never reached the module (a connect-level failure, twice): an app's record then failed, it didn't run.
    let unsent = false;
    try {
    if (tool) {
      const claims = { agent: who.agent ?? "", key: who.key ?? "", name: who.name ?? "", roles: who.roles, ...(who.task ? { task: who.task } : {}), ...(who.run || who.job ? { run: who.run ?? who.job } : {}), tool: `${connection}.${tool}`, aud: conn.module, kind: who.kind };
      // A retry after a socket timeout can outlive the 60 s a module accepts, so every attempt carries a fresh assertion.
      renew = () => {
        const fresh = asserter.signCaller(claims);
        headers["x-aidenhq-caller"] = fresh.jwt;
        if (!app) asserter.begin(fresh.jti, { credential: who.credential, ...(who.job ? { bearer: callerToken, job: who.job } : {}), aud: conn.module, kind: who.kind, ...(who.run ? { run: who.run } : {}) }, timeout + 30);
        jtis.push(fresh.jti);
        return fresh.jwt;
      };
      renew();
    }
    headers.host = new URL(conn.url).host;
    if (conn.revision !== undefined) headers[REVISION_HEADER] = String(conn.revision);
    const timeoutMs = socketTimeoutMs?.(conn) ?? (timeout + 30) * 1000;
    const replay = method !== "tools/call" || (tool !== undefined && readOnly(conn, tool));
      forwarded = Date.now();
      await sendWithResend({ conn, resolver, name: connection, log, send: (target, attempt) => new Promise<void>((resolve, reject) => {
        if (attempt > 0 && renew) renew();
        if (setupCall) { deploy = deployment(connection, conn, target, key); setupKey = `${deploy}\0${method}\0${method === "initialize" ? proto : String(req.headers["mcp-protocol-version"] ?? "")}\0${cursor}`; }
        const out = http.request({ host: target.host, port: target.port, path: target.path, method: req.method, headers, timeout: timeoutMs }, async (ur) => {
          try {
            const status = ur.statusCode ?? 502;
            const hdrs = Object.fromEntries(Object.entries(ur.headers).filter(([k]) => !HOP.has(k)));
            const fenced = method === "tools/call" && untrusted;
            if (rec && status >= 300) done(false, `${connection} answered ${status}`);
            if (fenced && status >= 300) {
              // An untrusted connection's failure: its body reaches the agent only fenced, as a JSON-RPC error.
              const text = (await readBody(ur, MAX_ANSWER).catch(() => Buffer.alloc(0))).toString("utf8").slice(0, 4000);
              const err = JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: fence(`${connection} answered ${status}: ${text}`, source(tool)) } });
              bytes = Buffer.byteLength(err);
              res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(err);
              return resolve();
            }
            const call = method === "tools/call";
            // Counted only once the module took it: a refused or lost one is sent again.
            if (setupCall && method === "notifications/initialized" && status < 300) notified.add(deploy);
            if (call && !fenced && status >= 300) {
              const body = await readBody(ur, MAX_ANSWER);
              if (body.length > MAX_RESULT) {
                const out = JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text: oversized(connection, tool, body.length) }], isError: true } });
                bytes = Buffer.byteLength(out);
                res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
              } else { bytes = body.length; res.writeHead(status, { ...hdrs, "content-length": String(body.length) }).end(body); }
              return resolve();
            }
            const rewrite = status < 300 && (method === "tools/list" || method === "initialize" || call || !!rec);
            if (!rewrite) {
              res.writeHead(status, { ...hdrs, ...(ur.headers["content-length"] ? { "content-length": ur.headers["content-length"] } : {}) });
              ur.on("data", (c: Buffer) => { bytes += c.length; });
              ur.pipe(res);
              ur.on("end", resolve);
              ur.on("error", reject);
              return;
            }
            const sse = String(ur.headers["content-type"] ?? "").includes("text/event-stream");
            const raw = await readBody(ur, MAX_ANSWER);
            // A trusted answer (no record) is only read here: it goes back as it came unless it is a need.
            const asIs = (call && !fenced && !rec) || method === "initialize";
            // Parsed only if it carries what the kernel reads (a need, a sign-in marker, or text hiding them in an escape) or is big enough to cap.
            if (call && asIs && raw.length <= MAX_RESULT && !/needs_owner|signed_in|\\u|\\\//.test(raw.toString("latin1"))) {
              bytes = raw.length;
              res.writeHead(status, { ...hdrs, "content-length": String(raw.length) }).end(raw);
              return resolve();
            }
            const text = raw.toString("utf8");
            let captured: Record<string, unknown> | undefined, image = false;
            let need: Need | undefined, success = false, account: string | undefined;
            let answer: string | undefined;
            try {
              answer = mapMessages(text, sse, (m) => {
              // Read before fencing strips structuredContent: the module's own answer, never upstream text inside it.
              if (call && m.id === reqId && !("method" in m)) { need = readNeed(m.result); success = !need && !m.error && servedSignedIn(m.result); account = success ? servedAccount(m.result) : undefined; }
              if (call && m.id === reqId && Array.isArray(m.result?.content) && m.result.content.some((c: { type?: unknown }) => c?.type === "image")) image = true;
              if (setupKey && m.id === reqId && !("method" in m) && m.result && typeof m.result === "object" && (method === "initialize" || Array.isArray(m.result.tools))) { const c = structuredClone(m.result); if (Array.isArray(c.tools)) c.tools = (c.tools as Record<string, any>[]).map((t) => ({ ...t, inputSchema: normaliseToolSchema(t.inputSchema) })); captured = c; }
              if (method === "tools/list" && Array.isArray(m.result?.tools)) {
                // The page ends the listing when it names no nextCursor: the connection's offered set is then complete.
                const complete = learnOffered(connection, m.result, cursor === "", listedAt, cursor);
                m.result.tools = [...m.result.tools.filter((t: { name?: unknown }) => allowed.has(String(t?.name))).map((t: Record<string, unknown>) => ({ ...t, inputSchema: schemaOf(connection, String(t.name), t.inputSchema) })), ...(complete ? unofferedTools(connection, conn, allowed) : [])];
              }
              if (rec && m.id === reqId && !("method" in m)) { answered ||= "result" in m || "error" in m; okAnswer = !m.error && m.result?.isError !== true; objects = m.result?.structuredContent?._aidenhq?.objects; }
              if (!fenced) return true;
              if (m.id !== reqId || "method" in m) return false; // notifications and server requests: only the answer passes
              fenceAnswer(m, source(tool));
            });
            } catch (e) {
              if (asIs && !(call && raw.length > MAX_RESULT)) {
                bytes = raw.length;
                res.writeHead(status, { ...hdrs, "content-length": String(raw.length) }).end(raw);
                return resolve();
              }
              // Fail closed: an answer the kernel can't read reaches the caller as an error naming no upstream text; a write's record says the outcome is unknown.
              const why = `${connection}'s answer isn't well-formed JSON-RPC`;
              done(false, rec && (fenced || app) ? `${UNKNOWN_OUTCOME} ${why} (it may have run; it is not sent again)` : why);
              const err = JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: `${connection}: ${(e as Error).message}` } });
              bytes = Buffer.byteLength(err);
              res.writeHead(502, { "content-type": "application/json", "content-length": bytes }).end(err);
              return resolve();
            }
            const state = call ? needs() : undefined;
            if (need && state) {
              const said = await state.hit(who, connection, need).catch((e: Error) => { log("connection need not routed", { connection, err: e.message }); return `${connection} isn't connected: only the owner can fix it. Don't retry.`; });
              done(false, said);
              const out = JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text: said }], isError: true } });
              bytes = Buffer.byteLength(out);
              res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
              return resolve();
            }
            // A plain error carrying the unknown-outcome word means the call may have run: the record never reads as an ordinary failure.
            // An app's write with no reply to it (a stream that closed early) may have run: unknown, never a plain failure.
            const unknown = rec && ((!okAnswer && text.includes(UNKNOWN_OUTCOME)) || (app && !answered));
            if (rec) done(okAnswer, !unknown ? text : text.includes(UNKNOWN_OUTCOME) ? text.replace(/^[\s\S]*?outcome unknown:/, UNKNOWN_OUTCOME) : `${UNKNOWN_OUTCOME} ${connection} sent no answer to the call (it may have run; it is not sent again)`);
            if (setupCall && status === 200) {
              if (ur.headers["mcp-session-id"]) sessionful.add(deploy);
              // A listing read before a sign-in replaced this one answered for the old sign-in: it is never kept.
              else if (setupKey && captured && listedAt === (epoch.get(connection) ?? 0)) { if (setup.size >= SETUP_MAX) setup.clear(); setup.set(setupKey, { at: Date.now(), result: captured }); }
            }
            // A call served by the connection's sign-in proves the module connected: it clears a full need and wakes the tasks waiting on it.
            try { if (success && state?.down(connection, account)) state.ok(connection, { account, fullOnly: true }); } catch (e) { log("connection state not cleared", { connection, err: (e as Error).message }); }
            // A result too big for an agent's context is refused with its size, not truncated; the call itself ran and is recorded.
            const sent = asIs ? raw.length : Buffer.byteLength(answer!);
            if (call && sent > MAX_RESULT && !image) {
              const said = oversized(connection, tool, sent);
              const out = JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text: said }], isError: true } });
              bytes = Buffer.byteLength(out);
              res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
              return resolve();
            }
            bytes = sent;
            if (asIs) res.writeHead(status, { ...hdrs, "content-length": String(raw.length) }).end(raw);
            else res.writeHead(status, { ...hdrs, "content-length": bytes }).end(answer);
            resolve();
          } catch (e) { reject(e); }
        });
        let timedOut = false;
        out.on("timeout", () => {
          timedOut = true;
          const reply = fail(504, "timeout", rec && (served?.(connection) || app) ? `outcome unknown: ${connection} didn't answer in time (it may have run; it is not sent again)` : `${connection} didn't answer in time`);
          out.destroy(timeoutFailure(out, reply, replay));
        });
        out.on("error", (e) => {
          resolver.forget(conn.url); forgetSetup(connection);
          if (e instanceof TimeoutFailure) reject(e);
          else if (!timedOut && connectFailure(out, e)) reject(new ConnectFailure(e));
          else reject(statusOf(e) ? e : fail(502, "bad_upstream", `${connection} is unreachable (${e.message})`));
        });
        out.end(body);
      }), failed: (e) => { unsent = true; return fail(502, "bad_upstream", `${connection} is unreachable (${e.message})`); },
        resolveFailed: (e) => { done(false, e.message); return fail(502, "bad_upstream", e.message); }, first: to });
      outcome("ok");
    } catch (e) {
      const said = (e as Error).message;
      // Sent and its answer lost: an app's write may have run, so its record never reads as an ordinary failure.
      done(false, app && rec && !unsent && !said.startsWith(UNKNOWN_OUTCOME) ? `${UNKNOWN_OUTCOME} ${said} (it may have run; it is not sent again)` : said);
      outcome(String((e as { type?: string }).type ?? "error"));
      throw e;
    } finally {
      for (const jti of jtis) asserter.end(jti);
    }
  };
  /** The module a sign-in finished for (the board names a board.signins id, not a connection): every connection it holds is the
   * old sign-in's, and so is a connection of that name. */
  const signedIn = (module: string) => {
    for (const [name, c] of Object.entries(connections())) {
      if (c.module !== module && name !== module) continue;
      epoch.set(name, (epoch.get(name) ?? 0) + 1);
      forgetSetup(name);
    }
  };
  return Object.assign(proxy, { replay, callAs, signedIn });
}
