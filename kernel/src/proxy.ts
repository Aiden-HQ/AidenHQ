// POST /c/<connection>/mcp: every agent tool call. Resolves the caller from its own bearer, refuses a tool the manifest doesn't
// list or the caller isn't granted, and forwards a message rebuilt from the checked fields only, with the module's service key
// and a signed caller assertion. The caller's credential never leaves here. tools/list is filtered and schema-normalised;
// untrusted connections' results come back fenced; a module's needs_owner answer goes to connection state and the agent gets
// the kernel's own words.
import { createHash } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fence } from "../sdk/src/fence.ts";
import { readNeed, servedSignedIn, SIGNED_IN, type Need } from "../sdk/src/vendor/needs.ts";
import type { ConnectionState } from "./connection-state.ts";
import type { Asserter } from "./assert.ts";
import { laneCaller, NoGrants, type Connection, type Grant, type Identity, type Whoami } from "./identity.ts";
import type { Resolver, Target } from "./net.ts";
import type { Rec, Requester } from "./records.ts";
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
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "x-aidenhq-pending"]);
/** The header that marks a write tool call's answer as a record still pending (its id): only the kernel sets it, never a module's text. */
export const PENDING_HEADER = "x-aidenhq-pending";
/** A listed connection's revision as the kernel checked the call against it: the connector refuses a call under another. */
export const REVISION_HEADER = "x-aidenhq-revision";

/** How a lost vendor answer's recorded outcome starts: it may have run, so it is never resent and never read as a plain failure. */
export const UNKNOWN_OUTCOME = "outcome unknown:";
type Listed = { name: string; description?: string; inputSchema?: unknown };
export const fail = (status: number, type: string, message: string) => Object.assign(new Error(message), { status, type });

async function readAll(stream: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > max) throw fail(413, "too_large", "too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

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
 * never reaches: listed only to a caller whose grant names it.
 */
export function toolsFor(who: Identity, connection: string, conn: Connection | undefined, now?: Set<string>): { listed: Set<string>; allowed: Set<string> } {
  // `now`: the live grant of a listed connection, so a grant the owner took away holds mid-job.
  const granted = new Set((who.tools[connection] ?? []).filter((t) => !now || now.has(t)));
  const named = new Set(conn?.tools.named ?? []);
  const tagged = conn ? [...conn.tools.read, ...conn.tools.write, ...conn.tools.destructive].filter((t) => !named.has(t) || granted.has(t)) : [];
  const listed = new Set(tagged);
  return { listed, allowed: new Set([...granted].filter((t) => listed.has(t))) };
}

/**
 * A tool's input schema as the Codex harness can convert it (it silently drops a tool it can't, so every tools/list answer is
 * normalised): a draft-07 tuple's array-form `items` becomes one schema (the member when all are equal, else `anyOf`).
 * `minItems` stays; `maxItems` is capped at the member count only when the tuple is closed (`additionalItems: false` or its own
 * `maxItems`), since then extras are refused anyway. A `$ref` into a removed `items/<n>` is moved so none dangles.
 */
export function normaliseToolSchema(schema: unknown): unknown {
  const moves = new Map<string, string>();
  return moveRefs(normaliseAt(schema, "", moves, refsIn(schema)), moves);
}

/** A schema with its tuples converted: `at` is its JSON pointer, `moves` maps removed tuple positions to where they land, `refs` is every `$ref` in the document. */
function normaliseAt(schema: unknown, at: string, moves: Map<string, string>, refs: Set<string>): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = { ...s };
  if (Array.isArray(s.items) && s.items.length) {
    const members = s.items as unknown[];
    const same = members.every((m) => JSON.stringify(m) === JSON.stringify(members[0]));
    const forms = members.map((m, k) => normaliseAt(m, `${at}/items/${k}`, moves, refs));
    const additionalItems = s.additionalItems;
    const refer = (p: string) => [...refs].some((r) => r === `#${p}` || r.startsWith(`#${p}/`));
    delete out.items;
    delete out.additionalItems;
    if (typeof s.maxItems === "number" && s.maxItems <= members.length) {
      // A source `maxItems` at or below the member count already refuses extras: keep the member forms, plus a referenced rest schema so its `$ref` resolves.
      moveMembers(at, members.length, same ? `${at}/items/anyOf/0` : `${at}/items`, same, moves);
      if (additionalItems && typeof additionalItems === "object" && refer(`${at}/additionalItems`)) {
        const rest = normaliseAt(additionalItems, `${at}/additionalItems`, moves, refs);
        moves.set(`${at}/additionalItems`, `${at}/items/anyOf/${members.length}`);
        out.items = { anyOf: [...(same ? [forms[0]] : forms), rest] };
      } else out.items = same ? forms[0] : { anyOf: forms };
      return otherKeywords(out, at, moves, refs);
    }
    if (additionalItems === false) {
      if (typeof out.maxItems !== "number" || out.maxItems > members.length) out.maxItems = members.length;
      moveMembers(at, members.length, `${at}/items`, same, moves);
      out.items = same ? forms[0] : { anyOf: forms };
      return otherKeywords(out, at, moves, refs);
    }
    if (additionalItems && typeof additionalItems === "object") {
      const rest = normaliseAt(additionalItems, `${at}/additionalItems`, moves, refs);
      const joined = same && JSON.stringify(forms[0]) === JSON.stringify(rest);
      // Differing members become `anyOf` (a rest schema one branch after); each member's ref moves to `items/anyOf/<n>`.
      const formAt = joined ? `${at}/items` : same ? `${at}/items/anyOf/0` : `${at}/items`;
      moveMembers(at, members.length, formAt, same, moves);
      moves.set(`${at}/additionalItems`, joined ? `${at}/items` : same ? `${at}/items/anyOf/1` : `${at}/items/anyOf/${members.length}`);
      out.items = joined ? forms[0] : same ? { anyOf: [forms[0], rest] } : { anyOf: [...forms, rest] };
      return otherKeywords(out, at, moves, refs);
    }
    // An open tuple permits anything after its members, so its item form is `{}`; keep members as `{}`-joined forms so a `$ref` into one
    // doesn't dangle.
    if (refer(`${at}/items`)) {
      moveMembers(at, members.length, `${at}/items`, false, moves);
      out.items = { anyOf: [...forms, {}] };
      return otherKeywords(out, at, moves, refs);
    }
    moveMembers(at, members.length, `${at}/items`, false, moves);
    moves.set(`${at}/additionalItems`, `${at}/items`);
    out.items = {};
    return otherKeywords(out, at, moves, refs);
  }
  if (out.items !== undefined) out.items = normaliseAt(out.items, `${at}/items`, moves, refs);
  return otherKeywords(out, at, moves, refs);
}

function otherKeywords(out: Record<string, unknown>, at: string, moves: Map<string, string>, refs: Set<string>): Record<string, unknown> {
  for (const k of ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"]) if (out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = Object.fromEntries(Object.entries(out[k] as Record<string, unknown>).map(([n, v]) => [n, normaliseAt(v, `${at}/${k}/${pointer(n)}`, moves, refs)]));
  for (const k of ["allOf", "anyOf", "oneOf", "prefixItems"]) if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).map((v, i) => normaliseAt(v, `${at}/${k}/${i}`, moves, refs));
  for (const k of ["additionalProperties", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems", "contentSchema"]) if (out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = normaliseAt(out[k], `${at}/${k}`, moves, refs);
  return out;
}

function refsIn(value: unknown, refs = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) refsIn(v, refs);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.$ref === "string") refs.add(o.$ref);
    for (const v of Object.values(o)) refsIn(v, refs);
  }
  return refs;
}

/** Each member of the tuple at `at` moved from `items/<n>` to `target`: the form itself when the members are equal, else `target/anyOf/<n>`. */
function moveMembers(at: string, count: number, target: string, same: boolean, moves: Map<string, string>): void {
  for (let k = 0; k < count; k++) moves.set(`${at}/items/${k}`, same ? target : `${target}/anyOf/${k}`);
}

function moveRefs(value: unknown, moves: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => moveRefs(v, moves));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = k === "$ref" && typeof v === "string" ? movedRef(v, moves) : moveRefs(v, moves);
  return out;
}

function movedRef(ref: string, moves: Map<string, string>): string {
  if (!ref.startsWith("#")) return ref;
  let p = ref.slice(1);
  for (let i = 0; i < 16; i++) {
    let from = "";
    for (const f of moves.keys()) if ((p === f || p.startsWith(`${f}/`)) && f.length > from.length) from = f;
    if (!from) break;
    p = `${moves.get(from)}${p.slice(from.length)}`;
  }
  return `#${p}`;
}

function pointer(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** An untrusted tools/call answer as the agent may see it: every string in it fenced, anything it can't fence dropped. */
export function fenceAnswer(m: Record<string, any>, source: string): void {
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
export function pendingText(r: Rec): string {
  return `${JSON.stringify({ approval: r.id, tier: r.tier, state: r.state })}\nFiled for approval (${r.kind}): ${r.tier === 1 ? "the AI reviewer decides" : r.rule === "owner-approval" ? "the owner decides, with no AI review first" : "the AI reviewer, then the owner, decide"}. It runs once approved, and the outcome lands on your task. Don't say it is done until then.`;
}

/** The socket errors a connect-level failure reports: the request never reached the module. */
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "EPIPE", "ECONNRESET", "EHOSTUNREACH", "ENOTFOUND"]);

/**
 * Whether a request failed before the module could have taken it (a connect-level error). Anything else, a timeout above all,
 * may have run and is never sent again: a write tool must not be replayed.
 */
function connectFailure(out: http.ClientRequest, e: unknown): boolean {
  if (typeof (e as { status?: unknown }).status === "number") return false;
  return CONNECT_FAILURES.has(String((e as { code?: unknown }).code ?? "")) && !out.writableFinished;
}

/** A request that failed before the module could have taken it: the same call may be sent once more, at a fresh address. */
class ConnectFailure extends Error {
  readonly cause: NodeJS.ErrnoException;
  constructor(cause: NodeJS.ErrnoException) { super(cause.message); this.cause = cause; }
}

/** One call to a connection's module, sent at most twice: a connect-level failure forgets the (possibly stale) address and resends once, freshly resolved. Anything else is thrown. */
async function sendWithResend<T>({ conn, resolver, name, log, send, failed, resolveFailed = (e) => e, first }: {
  conn: Connection; resolver: Resolver; name: string; log?: Log; send: (to: Target) => Promise<T>; failed: (e: NodeJS.ErrnoException) => Error; resolveFailed?: (e: Error) => Error;
  first?: Target;
}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const to = attempt === 0 && first ? first : await resolver.resolve(conn.url).catch((e: Error) => { throw resolveFailed(e); });
    try { return await send(to); } catch (e) {
      if (attempt === 0 && e instanceof ConnectFailure) { log?.("proxy resend", { connection: name, err: e.cause.code }); continue; }
      throw e instanceof ConnectFailure ? failed(e.cause) : e;
    }
  }
}

/** One JSON-RPC request (id 1) to a connection's module, outside any session: service key plus caller assertion `caller`. Returns the bounded raw answer. */
export async function postOnce({ conn, name, resolver, secret, caller, method, params, timeoutMs }: { conn: Connection; name: string; resolver: Resolver; secret: (name: string) => string; caller: string; method: string; params: unknown; timeoutMs?: number }): Promise<{ status: number; sse: boolean; text: string }> {
  const rev = conn.revision !== undefined ? { [REVISION_HEADER]: String(conn.revision) } : {};
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  return sendWithResend({ conn, resolver, name, send: (to) => new Promise((resolve, reject) => {
    const out = http.request({ host: to.host, port: to.port, path: to.path, method: "POST", timeout: timeoutMs ?? ((conn.tool_timeout_s ?? 300) + 30) * 1000, headers: { host: new URL(conn.url).host, authorization: `Bearer ${secret(conn.auth_secret)}`, "x-aidenhq-caller": caller, accept: "application/json, text/event-stream", "content-type": "application/json", "content-length": body.length, ...rev } }, async (ur) => {
      try { resolve({ status: ur.statusCode ?? 502, sse: String(ur.headers["content-type"] ?? "").includes("text/event-stream"), text: (await readAll(ur, MAX_ANSWER)).toString("utf8") }); } catch (e) { reject(e); }
    });
    let timedOut = false;
    out.on("timeout", () => { timedOut = true; out.destroy(new Error(`${name} didn't answer in time`)); });
    out.on("error", (e) => { resolver.forget(conn.url); reject(!timedOut && connectFailure(out, e) ? new ConnectFailure(e as NodeJS.ErrnoException) : e); });
    out.end(body);
  }), failed: (e) => e });
}

const servedAccount = (r: unknown) => {
  const v = (r as { _meta?: Record<string, unknown> } | null)?._meta?.[SIGNED_IN];
  return typeof v === "string" && v ? v : undefined;
};

export function createProxy({ whoami, grants = () => ({}), connections, asserter, resolver, secret, writes, needs = () => undefined, live = () => undefined, served, shadows = () => false, socketTimeoutMs, log = () => {} }: {
  whoami: Whoami; connections: () => Record<string, Connection>; asserter: Asserter; resolver: Resolver; secret: (name: string) => string; writes?: Writes;
  /** A listed connection's tools this agent may use now; undefined: not a listed connection (its frozen grant alone decides). */
  live?: (agent: string, connection: string) => Set<string> | undefined;
  /** A connector-served connection's confirmed tool schemas (undefined: not connector-served): tools/list is answered from them, so a job starts with the vendor offline. */
  served?: (connection: string) => { tools: Listed[] } | undefined;
  /** The grants table's agents: whom the fast chat lane may speak for (identity.ts laneCaller). */
  grants?: () => Record<string, Grant>;
  /** A name a compiled definition holds: a listed row under it is another connection, so its live grant never certifies this one. */
  shadows?: (connection: string) => boolean;
  /** The connection state (late-bound: main.ts builds it after the proxy): needs_owner answers, and a success that clears one. */
  needs?: () => Pick<ConnectionState, "hit" | "ok" | "down"> | undefined;
  log?: Log;
  /** The module's socket deadline, in ms (a test's short one): by default the tool timeout plus 30 s. */
  socketTimeoutMs?: (conn: Connection) => number;
}) {
  /** The same, for a dispatch: an unreadable address is "moved" (nothing to compare), never the value the record holds. */
  const upstreamOfSafely = (c: Connection): string | undefined => { try { return upstreamOf(c, secret); } catch { return undefined; } };
  // Session setup is the same for every caller of a deployment, so the module's initialize result and tools/list are cached and each hit is answered
  // with the caller's id and grant. A deployment is manifest entry + resolved address + service key; a change makes a new one. A module that
  // answers with an `mcp-session-id` needs a real session: pass-through, nothing cached.
  const setup = new Map<string, { at: number; result: Record<string, unknown> }>();
  const sessionful = new Set<string>();
  const notified = new Set<string>();
  const deployed = new Map<string, string>();
  const forgetSetup = (connection: string) => {
    for (const k of setup.keys()) if (k.startsWith(`${connection}\0`)) setup.delete(k);
    for (const k of sessionful) if (k.startsWith(`${connection}\0`)) sessionful.delete(k);
    for (const k of notified) if (k.startsWith(`${connection}\0`)) notified.delete(k);
    deployed.delete(connection);
  };
  const deployment = (connection: string, conn: Connection, to: { host: string; port: number }, key: string) => {
    const d = `${connection}\0${createHash("sha256").update(`${JSON.stringify(conn)}\0${to.host}:${to.port}\0${key}`).digest("hex")}`;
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
    const signed = asserter.signCaller({ agent: q.agent, key: q.key, name: q.name, roles: q.roles, ...(task ? { task } : {}), tool: `${connection}.${tool}`, aud: conn.module, kind: q.kind });
    asserter.begin(signed.jti, { credential: "", aud: conn.module, kind: q.kind }, conn.tool_timeout_s ?? 300);
    try {
      const { status, sse, text } = await postOnce({ conn, name: connection, resolver, secret, caller: signed.jwt, method: "tools/call", params: { name: tool, arguments: args } }).catch((e: Error) => {
        forgetSetup(connection);
        // Sent and its answer lost: it may have run at the vendor, so it is never sent again.
        throw served?.(connection) && !(e instanceof ConnectFailure) ? new Error(`outcome unknown: ${e.message} (it may have run; it is not sent again)`) : e;
      });
      if (status >= 300) return { ok: false, text: `${connection} answered ${status}: ${text.slice(0, 2000)}` };
      let ok = true, objects: unknown, need: Need | undefined, success = false, account: string | undefined;
      const answer = mapMessages(text, sse, (m) => {
        if (m.error || m.result?.isError) ok = false;
        objects ??= m.result?.structuredContent?._aidenhq?.objects;
        if (m.id === 1 && !("method" in m)) { need = readNeed(m.result); success = !need && !m.error && servedSignedIn(m.result); account = success ? servedAccount(m.result) : undefined; }
      });
      // The health probe's and a replayed record's call reach connection state like a live call.
      const state = needs();
      try {
        if (state && need) await state.hit({ kind: "module", module: conn.module, roles: [], tools: {}, credential: "" }, connection, need);
        else if (state && success && state.down(connection, account)) state.ok(connection, { account, fullOnly: true });
      } catch (e) { log("connection state not updated", { connection, err: (e as Error).message }); }
      // The vendor may have taken the call and lost its answer: never read as an ordinary failure, or a retry could duplicate it.
      return { ok, text: !ok && answer.includes(UNKNOWN_OUTCOME) ? answer.replace(/^[\s\S]*?outcome unknown:/, UNKNOWN_OUTCOME) : answer, ...(objects !== undefined ? { objects } : {}) };
    } finally {
      asserter.end(signed.jti);
    }
  }
  const replay = async (r: Rec) => {
    const a = r.args as { connection: string; tool: string; arguments: unknown; revision?: number; destination?: string };
    const conn = connections()[a.connection];
    if (a.revision !== undefined && conn?.revision !== a.revision) return { ok: false, text: `Not run: ${a.connection} changed or was removed since this was filed.` };
    if (a.destination !== undefined && (!conn || upstreamOfSafely(conn) !== a.destination)) return { ok: false, text: `Not run: ${a.connection} moved or was removed since this was filed.` };
    const now = live(r.requester.agent, a.connection);
    if (now && !now.has(a.tool)) return { ok: false, text: `Not run: ${a.connection}.${a.tool} is no longer granted to this agent.` };
    // The job's own task, never the record's: a card filed on another task must not act as that task.
    return callAs(r.requester, a.connection, a.tool, a.arguments, r.requester.task, a.destination);
  };

  const proxy = async function proxy(req: IncomingMessage, res: ServerResponse, connection: string): Promise<void> {
    const t0 = Date.now();
    const conn = Object.hasOwn(connections(), connection) ? connections()[connection] : undefined;
    if (!conn) throw fail(404, "not_found", `no connection ${connection}`);
    let who: Identity;
    const callerToken = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    try {
      who = await whoami(callerToken);
      const lane = req.headers["x-aidenhq-lane-agent"];
      if (lane !== undefined) who = laneCaller(who, String(lane), grants());
    } catch (e) {
      log("proxy", { connection, outcome: (e as { code?: string }).code ?? "denied_unknown_caller", ms: Date.now() - t0 });
      throw fail(e instanceof NoGrants ? 403 : 401, "unauthorized", (e as Error).message);
    }
    const timeout = conn.tool_timeout_s ?? 300;
    const untrusted = conn.returns !== "trusted";
    const source = (t?: string) => `${connection}.${t ?? ""}`;
    if (req.method !== "POST" && req.method !== "DELETE") { res.writeHead(405, { allow: "POST, DELETE" }).end(); return; }
    const raw = await readAll(req, MAX_BODY);
    const now = who.agent ? live(who.agent, connection) : undefined;
    // A name a compiled definition holds is not the listed row beneath it: a job frozen before the module was enabled holds that row's
    // tools, which are no authority here. Only today's grants for the name count.
    const authority = shadows?.(connection) && who.agent ? new Set(grants()[who.agent]?.tools?.[connection] ?? []) : now;
    const { listed, allowed } = toolsFor(who, connection, conn, authority);
    let method = req.method, tool: string | undefined, body = Buffer.alloc(0), reqId: unknown = null, rec: Rec | undefined;
    // ms: the kernel's own time before the call goes on (identity, checks, signing); total: with the module's answer.
    let forwarded: number | undefined;
    let bytes = 0, hasId = false, proto = "", cursor = "";
    const outcome = (o: string) => log("proxy", { connection, ...(tool ? { tool } : {}), method, agent: who.key || who.module || null, ...(who.job ? { job: who.job } : {}), ms: (forwarded ?? Date.now()) - t0, total: Date.now() - t0, bytes, outcome: o });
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
        // Every write is a record: a tool mapped to a kind goes to its executor's lifecycle; any other write/destructive tool is conn.tool, forwarded below.
        const routed = writes ? writes.kindOf(connection, tool) : undefined;
        if (routed) {
          // `pending`: the record this answer leaves pending (its id on PENDING_HEADER), so a client never reads pending from text.
          const reply = (text: string, isError = false, pending?: Rec) => {
            outcome(isError ? "write-refused" : pending ? "pending" : "ok");
            const mark = pending ? { [PENDING_HEADER]: pending.id } : {};
            if (!("id" in msg)) return void res.writeHead(isError ? 422 : 202, mark).end();
            res.writeHead(200, { "content-type": "application/json", ...mark }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } }));
          };
          const own = (text: string) => (untrusted ? fence(text, source(tool)) : text);
          try {
            if (routed !== CONN_TOOL) {
              let r = await writes!.request(who, { kind: routed, args: params?.arguments ?? {} });
              if (r.state === "claimed") r = await writes!.wait(r.id, timeout * 1000);
              if (r.tier === 0 && r.outcome) return reply(own(r.outcome.text), !r.outcome.ok);
              if (r.tier === 0) return reply(`${pendingText(r)}\n(still running past the tool timeout)`, false, r);
              return reply(pendingText(r), false, r);
            }
            // The task the call is for (MCP `_meta.task`): the record binds to it only when this job may write there, else it is refused;
            // a non-task-id value is refused, never ignored.
            const named = params?._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? (params._meta as { task?: unknown }).task : undefined;
            if (named !== undefined && !(typeof named === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(named))) return refuse(-32602, "_meta.task must be a task id");
            rec = await writes!.fileTool(who, connection, tool, params?.arguments ?? {}, who.task ?? "", named as string | undefined);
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
          const tag = (n: string) => (conn.tools.read.includes(n) ? { readOnlyHint: true, destructiveHint: false } : { readOnlyHint: false, destructiveHint: conn.tools.destructive.includes(n) });
          const known = new Map(kept.tools.map((t) => [t.name, t]));
          const tools = [...allowed].sort().map((n) => ({ name: n, description: known.get(n)?.description ?? `${connection}: its tool list isn't confirmed yet (the owner presses Refresh on Settings, Connections).`, inputSchema: normaliseToolSchema(known.get(n)?.inputSchema) ?? { type: "object" }, annotations: tag(n) }));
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
    let okAnswer = false;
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
          const result = method === "tools/list" && Array.isArray(hit.result.tools) ? { ...hit.result, tools: hit.result.tools.filter((t: { name?: unknown }) => allowed.has(String(t?.name))).map((t: Record<string, any>) => ({ ...t, inputSchema: normaliseToolSchema(t.inputSchema) })) } : hit.result;
          const out = JSON.stringify({ jsonrpc: "2.0", id: reqId, result });
          bytes = Buffer.byteLength(out);
          res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(out);
          outcome("ok-cached");
          return;
        }
      }
    }
    let jti: string | undefined;
    try {
    if (tool) {
      const signed = asserter.signCaller({ agent: who.agent ?? "", key: who.key ?? "", name: who.name ?? "", roles: who.roles, ...(who.task ? { task: who.task } : {}), ...(who.run || who.job ? { run: who.run ?? who.job } : {}), tool: `${connection}.${tool}`, aud: conn.module, kind: who.kind });
      jti = signed.jti;
      headers["x-aidenhq-caller"] = signed.jwt;
      asserter.begin(jti, { credential: who.credential, ...(who.job ? { bearer: callerToken, job: who.job } : {}), aud: conn.module, kind: who.kind, ...(who.run ? { run: who.run } : {}) }, timeout + 30);
    }
    headers.host = new URL(conn.url).host;
    if (conn.revision !== undefined) headers[REVISION_HEADER] = String(conn.revision);
    const timeoutMs = socketTimeoutMs?.(conn) ?? (timeout + 30) * 1000;
      forwarded = Date.now();
      await sendWithResend({ conn, resolver, name: connection, log, send: (target) => new Promise<void>((resolve, reject) => {
        if (setupCall) { deploy = deployment(connection, conn, target, key); setupKey = `${deploy}\0${method}\0${method === "initialize" ? proto : String(req.headers["mcp-protocol-version"] ?? "")}\0${cursor}`; }
        const out = http.request({ host: target.host, port: target.port, path: target.path, method: req.method, headers, timeout: timeoutMs }, async (ur) => {
          try {
            const status = ur.statusCode ?? 502;
            const hdrs = Object.fromEntries(Object.entries(ur.headers).filter(([k]) => !HOP.has(k)));
            const fenced = method === "tools/call" && untrusted;
            if (rec && status >= 300) done(false, `${connection} answered ${status}`);
            if (fenced && status >= 300) {
              // An untrusted connection's failure: its body reaches the agent only fenced, as a JSON-RPC error.
              const text = (await readAll(ur, MAX_ANSWER).catch(() => Buffer.alloc(0))).toString("utf8").slice(0, 4000);
              const err = JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: fence(`${connection} answered ${status}: ${text}`, source(tool)) } });
              bytes = Buffer.byteLength(err);
              res.writeHead(200, { "content-type": "application/json", "content-length": bytes }).end(err);
              return resolve();
            }
            const call = method === "tools/call";
            // Counted only once the module took it: a refused or lost one is sent again.
            if (setupCall && method === "notifications/initialized" && status < 300) notified.add(deploy);
            if (call && !fenced && status >= 300) {
              const body = await readAll(ur, MAX_ANSWER);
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
            const raw = await readAll(ur, MAX_ANSWER);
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
              if (method === "tools/list" && Array.isArray(m.result?.tools)) m.result.tools = m.result.tools.filter((t: { name?: unknown }) => allowed.has(String(t?.name))).map((t: Record<string, any>) => ({ ...t, inputSchema: normaliseToolSchema(t.inputSchema) }));
              if (rec && m.id === reqId && !("method" in m)) { okAnswer = !m.error && m.result?.isError !== true; objects = m.result?.structuredContent?._aidenhq?.objects; }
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
              done(false, rec && fenced ? `${UNKNOWN_OUTCOME} ${why} (it may have run; it is not sent again)` : why);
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
            const unknown = rec && !okAnswer && text.includes(UNKNOWN_OUTCOME);
            if (rec) done(okAnswer, unknown ? text.replace(/^[\s\S]*?outcome unknown:/, UNKNOWN_OUTCOME) : text);
            if (setupCall && status === 200) {
              if (ur.headers["mcp-session-id"]) sessionful.add(deploy);
              else if (setupKey && captured) { if (setup.size >= SETUP_MAX) setup.clear(); setup.set(setupKey, { at: Date.now(), result: captured }); }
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
        out.on("timeout", () => { timedOut = true; out.destroy(fail(504, "timeout", rec && served?.(connection) ? `outcome unknown: ${connection} didn't answer in time (it may have run; it is not sent again)` : `${connection} didn't answer in time`)); });
        out.on("error", (e) => {
          resolver.forget(conn.url); forgetSetup(connection);
          if (!timedOut && connectFailure(out, e)) reject(new ConnectFailure(e as NodeJS.ErrnoException));
          else reject((e as { status?: number }).status ? e : fail(502, "bad_upstream", `${connection} is unreachable (${e.message})`));
        });
        out.end(body);
      }), failed: (e) => fail(502, "bad_upstream", `${connection} is unreachable (${e.message})`),
        resolveFailed: (e) => { done(false, e.message); return fail(502, "bad_upstream", e.message); }, first: to });
      outcome("ok");
    } catch (e) {
      done(false, (e as Error).message);
      outcome(String((e as { type?: string }).type ?? "error"));
      throw e;
    } finally {
      if (jti) asserter.end(jti);
    }
  };
  return Object.assign(proxy, { replay, callAs });
}
