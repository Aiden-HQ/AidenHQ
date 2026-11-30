// A vendor's MCP server, passed through whole (owner, 2026-11-18: "every connection exposes the full upstream MCP"). Every
// upstream tool is listed and callable here; which ones an agent reaches is the kernel's: it lists and forwards only the
// tools the module's manifest tags (read, write, destructive, named) and the caller's grant names, files every write as a
// record its tier decides, and refuses everything else (tool-unlisted, no-grant). So a tool the vendor adds reaches nobody
// until a module change tags it. What stays here is what the kernel can't do:
//   /mcp       the kernel's calls for agents (its service key), each tools/call carrying its signed caller assertion;
//   /mcp/read  the kernel's calls for runner jobs (the read key): only tools the module's manifest tags read (`reads`, the
//              READ_TOOLS its module.yaml sets from those tags) that the upstream also marks read-only (or the connection's
//              read rule says are reads), so the jobs' token never reaches a write;
//   /auth/*    the board's sign-in (state, the scopes the owner may pick, start, finish, or a device code), with the board's own key,
//              and /auth/check: one live read upstream (a tools list), answering { ok: true } or { ok: false, message, fix? };
//   /healthz   whether it is connected.
// A connection adds only its real logic as hooks (a pinned argument, a site id, a deny rule) and its own routes (a write
// kind's executor). Not signed in: it still starts, lists the tools it saw last as stand-ins, and every call says how to
// connect (never a crash loop, never a silently empty tool list): a needs_owner answer (needs.ts), which the kernel routes to
// the owner or the digest.
//
// Every module imports it from npm (@aidenhq/sdk/vendor/proxy) at an exact pin (the MCP SDK, zod and pino are theirs: peer dependencies): a change here needs a version bump in package.json,
// which is what publishes it.
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { z } from "zod";
import { needsOwner, signedIn } from "./needs.js";
import { AuthError, SignInError, type Auth } from "./oauth.js";

/** A connection's own logic, where it has any. */
export interface Hooks {
  /**
   * After each connect (Jira: find the configured site); a throw fails the connect. It returns a commit function when its work
   * publishes state other calls read (Jira's cloudId): the proxy runs it only if this connect becomes the session, so a connect a
   * sign-in or reset superseded never writes its state over the winner's. Work that publishes nothing may return nothing.
   */
  connected?(client: Client, tools: Tool[]): Promise<void | (() => void)>;
  /** The tools as agents see them (a pinned argument dropped from the schema, a lead line in a description). */
  tools?(tools: Tool[]): Tool[];
  /**
   * The arguments sent upstream for one call of a tool the upstream lists (`tool`: its schema); a throw refuses the call.
   * A pinned argument overrides whatever the caller sent.
   */
  args?(name: string, args: Record<string, unknown>, tool: Tool): Record<string, unknown>;
  /** Tools never listed or called (a real security rule; most connections have none). */
  deny?: RegExp;
  /** A tool's answer as it goes back (ClickHouse: cut to a size; Primer: the digest fenced as untrusted). */
  result?(result: CallToolResult, name: string): CallToolResult;
  /** Whether the upstream says a tool only reads. Default: it marks it readOnlyHint. */
  isRead?(tool: Tool): boolean;
  /** A problem that makes the connection unusable though signed in (Jira: the site isn't reachable). */
  health?(): string | undefined;
  /** More of the sign-in's state for the board (GitHub: scopes, per-org problems, the rate limit), merged into /auth/status. */
  status?(): Record<string, unknown>;
  /**
   * Serves a call itself instead of this proxy's own session (Slack: one session per workspace, each its own proxy). Admission is
   * done by then (bearer, caller, deny); the hook applies the read rule (`readOnly`) and answers every failure as a result.
   */
  call?(name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult>;
}

export interface ProxyOptions {
  /** The vendor's name in messages ("Glean"). */
  name: string;
  /** Unset: not configured yet (Connect on the board, or its setup flow, saves the value it needs). */
  upstream: URL | undefined;
  auth: Auth;
  log: Logger;
  /** The kernel's bearer for /mcp (the connection's service key). */
  serviceKey?: string;
  /** The read endpoint's bearer (jobs reach it only through the kernel); unset: no /mcp/read. */
  readKey?: string;
  /** The tools the module's manifest tags read: /mcp/read serves only these (and only those the upstream marks read-only). */
  reads?: string[];
  /** The board's bearer for /auth/*. */
  authKey?: string;
  /** Checks the kernel's caller assertion on a tools/call to /mcp; throws to refuse. */
  caller(req: IncomingMessage): Promise<unknown>;
  /** The MCP server's instructions to agents. */
  instructions: string;
  /** How long one tool call may take (ClickHouse's queries run up to two minutes); default: the MCP SDK's 60 seconds. */
  callTimeoutMs?: number;
  /** Remembers the tool list here (tools.json), for stand-ins while not connected. */
  stateDir?: string;
  /**
   * How long a call waits on a connect another call (or a reset) started before it opens a session of its own; default 20 s, the
   * board's budget for one handshake. Without the bound, one stalled handshake would hold up every call after it.
   */
  resetWaitMs?: number;
  hooks?: Hooks;
  /** More routes on the same port (a write kind's executor); true when it answered. */
  routes?(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export type VendorProxy = HttpServer & {
  /** One tool call from this service's own code (a warehouse sync, an executor), through the same sign-in and hooks; `readOnly`: the read endpoint's rule. */
  call(name: string, args: Record<string, unknown>, readOnly?: boolean): Promise<CallToolResult>;
  /** A new sign-in saved elsewhere (another proxy's Connect): the session opened with the old one is retired. */
  signedIn(): Promise<void>;
  /** The tools this proxy's current session advertises (the connection's view applied); undefined when it couldn't list them. */
  list(): Promise<Tool[] | undefined>;
  /**
   * Drops the session without opening another: the sign-out whose grant is already gone, or a check that failed, so the next call
   * (or Connect) opens a session from the sign-in that is there now. Nothing waits on an upstream handshake.
   */
  forget(): void;
};

// The upstream refused the token: refresh once and retry. A refresh that failed (AuthError) already marked what it meant
// (refused: expired; the vendor's 5xx: not), so it is never retried here.
// HubSpot answers an expired token with a bare 401 (no text), so the transport error's status counts too. An HTTP status
// decides alone: a 500 whose text mentions 401 may have done its write, which a retry would do again.
const isAuthFailure = (err: unknown) => {
  if (err instanceof AuthError) return false;
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "number" && code >= 100 && code < 600) return code === 401;
  return /401|unauthori[sz]ed|unauthenticated|invalid_token|not_authenticated/i.test(String(err));
};
const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
// Reads run unattended in Codex as read-only, closed-world tools. Every other tool is a write the kernel files as a record and
// its tier decides before anything runs; these hints only keep the harness from stopping to ask a person who isn't there.
const READ_HINTS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_HINTS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export function createVendorProxy(o: ProxyOptions): VendorProxy {
  const { log, auth, hooks = {} } = o;
  const isRead = hooks.isRead ?? ((t: Tool) => t.annotations?.readOnlyHint === true);
  const reads = new Set(o.reads ?? []);
  // The read endpoint's rule: tagged read in the manifest, and a read by the upstream's word too. Either alone isn't enough.
  const servesRead = (t: Tool) => reads.has(t.name) && isRead(t);
  const denied = (name: string) => Boolean(hooks.deny?.test(name));
  const cacheFile = o.stateDir ? join(o.stateDir, "tools.json") : undefined;
  // One session is shared by every concurrent call, so a session replaced after an auth failure is retired, not closed: a call
  // already running on it (another agent's tool call) would fail with a connection-closed error. It closes when its last call ends.
  type Upstream = { client: Client; tools: Tool[]; at: number; active: number; retired: boolean };
  let upstream: Upstream | undefined;
  // A reset (a new sign-in, the periodic reconnect) invalidates every connect already in flight: such a connect is stale and must
  // not become the cached session, or calls would run under the account the owner just replaced.
  let generation = 0;
  // Concurrent calls in one generation share that generation's connect; a new generation starts its own at once, so a stalled
  // connect can never hold up the calls after it. Which one becomes the session is decided at commit (see `commit`).
  let pending: { gen: number; p: Promise<Upstream> } | undefined;
  let resetting: { refresh: boolean; p: Promise<void> } | undefined;
  // A new sign-in (a different account or grant), not a refresh of the same one. A call that started under the previous sign-in is
  // never replayed on the new one: its arguments and its results belong to the owner who sent it, not the account that replaced it.
  let signIn = 0;

  const notConnected = () => (!o.upstream ? `${o.name} isn't connected yet: the owner presses Connect on the board (Settings, Connections).` : auth.status().state === "expired" ? `${o.name}'s sign-in stopped working: the owner reconnects it on the board.` : `${o.name} isn't connected: the owner signs in from the board.`);

  /** The connect started before a reset, whose session belongs to the account or token that reset replaced. */
  class StaleConnect extends Error {}

  /** A different sign-in replaced this call's while it waited: it is not sent (or replayed) under the new account. */
  class StaleSignIn extends Error {}

  /** The token endpoint failed (a 5xx, a timeout): the vendor never refused the grant, so nothing is marked expired. */
  class RefreshFailed extends Error {
    constructor(readonly reason: unknown) { super(String(reason)); }
  }

  async function open(gen: number): Promise<Upstream> {
    if (!o.upstream) throw new AuthError(notConnected());
    const client = new Client({ name: `aidenhq-${o.name.toLowerCase()}-proxy`, version: "0.2.0" });
    try {
      // No redirect, on every request the transport makes (its POSTs and its event-stream GET): the owner's token (or the
      // connection's key header) goes only to the upstream address it was issued for.
      await client.connect(new StreamableHTTPClientTransport(o.upstream, { requestInit: { headers: await auth.headers() }, fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) }));
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      // A connect a reset superseded never runs the hook: it would do work (and reach the vendor) for an account already replaced.
      if (gen !== generation) throw new StaleConnect();
      const commitHook = await hooks.connected?.(client, tools);
      // It may have been superseded while the hook ran: its state must not land over the winner's, and its session is not the one.
      if (gen !== generation) throw new StaleConnect();
      commitHook?.();
      // The session this one replaces (a racing reconnect's) is retired, never left open.
      if (upstream) retire(upstream);
      upstream = { client, tools, at: Date.now(), active: 0, retired: false };
    } catch (err) {
      // Whatever stopped this connect (a refused handshake, a failing tools list, a hook, or a reset), its client never becomes
      // the cached session: close it here, or its event stream stays open with nothing able to reach it.
      void client.close().catch(() => undefined);
      // A connect a newer sign-in or reset superseded says nothing about the account saved now: its failure is stale, so the
      // caller takes the current session instead of refreshing (or marking expired) against the grant that replaced it.
      if (gen !== generation) throw new StaleConnect();
      throw err;
    }
    auth.mark("ok");
    const names = upstream.tools.map((t) => t.name).filter((n) => !denied(n));
    // The kernel lists only what the module tags; a name here it doesn't tag reaches nobody until a module change does.
    log.info({ upstream_tools: upstream.tools.length, tools: names }, `connected to ${o.name}`);
    if (cacheFile) try { writeFileSync(cacheFile, JSON.stringify(names)); } catch { /* read-only state: no stand-ins */ }
    return upstream;
  }

  function connect(): Promise<Upstream> {
    // A connect already running for this generation is the one to wait on: starting a second would have the two replace each
    // other, and every caller waiting on them would lose its session in turn. A new generation opens its own at once (nothing
    // queues): a stalled connect on a replaced sign-in must not hold up the calls after it, and `commit` decides the winner.
    if (pending && pending.gen === generation) return pending.p;
    const gen = generation;
    const entry = { gen, p: open(gen) };
    pending = entry;
    const done = () => { if (pending === entry) pending = undefined; };
    void entry.p.then(done, done);
    return entry.p;
  }

  /** A replaced session closes once its in-flight calls end; until then they keep answering on it. */
  function retire(old: Upstream): void {
    old.retired = true;
    if (old.active === 0) void old.client.close().catch(() => undefined);
  }

  /** The session only: invalidated and retired, nothing connecting in its place (the sign-in is gone, or a check just failed). */
  function drop(): void {
    generation += 1;
    const old = upstream;
    upstream = undefined;
    if (old) retire(old);
  }

  /**
   * Replaces the session. Concurrent callers share one reset rather than each invalidating the other's connect, but only when the
   * pending one already does everything they need: a refresh never joins a session-only reset (it would swallow the grant), and a
   * new sign-in (`force`) never joins at all, since a connect started before it belongs to the account it replaced.
   */
  function reset(refresh: boolean, force = false): Promise<void> {
    if (!force && resetting && (resetting.refresh || !refresh)) return resetting.p;
    const entry: { refresh: boolean; p: Promise<void> } = { refresh, p: Promise.resolve() };
    if (force) signIn += 1;
    entry.p = (async () => {
      const old = upstream;
      generation += 1;
      upstream = undefined;
      if (old) retire(old);
      // A token endpoint failure is the vendor's, not a refusal of the grant: pass it on as it is, with nothing marked expired.
      if (refresh) await auth.refresh().catch((err) => { throw new RefreshFailed(err); });
      // A refresh is the one reset with work between its start and its connect, so a reset that replaced it meanwhile owns the
      // session now: connecting here would replace the newer sign-in's session with one opened from this one's grant.
      if (refresh && resetting !== entry) return;
      // A newer reset took over while this one ran: it owns the session now, so there is nothing left to connect here.
      await connect().catch((err) => {
        // A sign-in that still could not connect is a real failure for the board; a stale one is the newer reset's business.
        if (!(err instanceof StaleConnect)) throw err;
      });
    })().finally(() => { if (resetting === entry) resetting = undefined; });
    resetting = entry;
    return entry.p;
  }

  /**
   * Waits on a reset another call started, but never past `resetWaitMs`: a handshake that stalls there (a cold start, a periodic
   * reconnect) must not hold up every call after it. A reset left waiting that long is abandoned, and this call opens a session of
   * its own at once; the stalled connect is superseded, so it can never become the session.
   */
  async function settled(): Promise<void> {
    const entry = resetting;
    if (!entry) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = await Promise.race([
      entry.p.then(() => false, () => false),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(true), o.resetWaitMs ?? 20_000); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!stalled) return;
    // Only the caller that finds this reset still current invalidates it: a later caller waiting on the same stalled entry must not
    // bump the generation again, or it would invalidate the session the first one opened.
    if (resetting !== entry) return;
    log.warn(`${o.name}: a ${entry.refresh ? "token refresh" : "reconnect"} stalled; opening a session of its own`);
    resetting = undefined;
    generation += 1;
  }

  /** The current session, or a fresh one; a connect a reset invalidated is retried on the session that reset opened. */
  async function acquire(): Promise<Upstream> {
    // A reset in flight is replacing the token (a refresh) or the account (a sign-in): a handshake started now would go out with
    // the old one and come back 401 after the refresh succeeded, so wait for it and use the session it opened. A connect a reset
    // superseded while it ran is the same case, so it waits for that reset too rather than opening another handshake at once.
    await settled();
    if (upstream) return upstream;
    try {
      return await connect();
    } catch (err) {
      if (!(err instanceof StaleConnect)) throw err;
      // A reset started while this connect ran, so the connect is stale. That reset may still be replacing the token (a refresh), so
      // wait for it again before deciding: opening a handshake here could send the token the refresh is replacing.
      await settled();
      return upstream ?? (await connect());
    }
  }

  /** Runs one call on a session, counted so a retired session isn't closed under it. */
  async function on<T>(u: Upstream, fn: (u: Upstream) => Promise<T>): Promise<T> {
    u.active += 1;
    try {
      return await fn(u);
    } finally {
      u.active -= 1;
      if (u.retired && u.active === 0) void u.client.close().catch(() => undefined);
    }
  }

  /**
   * One dispatch on the current session, bound to the sign-in the call started under: the check runs after every wait (a reset, a
   * refresh, a connect), immediately before the tool call, so a sign-in that lands meanwhile fails the call instead of sending it —
   * and its results — through the account that replaced the owner who asked.
   */
  async function dispatch<T>(under: number, fn: (u: Upstream) => Promise<T>): Promise<T> {
    const u = await acquire();
    if (signIn !== under) throw new StaleSignIn();
    return await on(u, fn);
  }

  /** One attempt on the current session; a 401 from a session another call already replaced is retried on the current one. */
  async function run<T>(fn: (u: Upstream) => Promise<T>): Promise<T> {
    const under = signIn;
    const u = await acquire();
    if (signIn !== under) throw new StaleSignIn();
    try {
      return await on(u, fn);
    } catch (err) {
      if (!auth.signedIn() || !isAuthFailure(err) || u === upstream) throw err;
      // A different account signed in while this call ran: its arguments and results belong to the owner who sent it, so it fails
      // here rather than being replayed (and answered, private data included) under the account that replaced the sign-in.
      if (signIn !== under) throw err;
      // The session that failed is no longer the current one (another call replaced it, or the token was refreshed): its 401
      // belongs to the token it was opened with, so retry on the current session and decide nothing about this one.
      return await dispatch(under, fn);
    }
  }

  async function withUpstream<T>(fn: (u: Upstream) => Promise<T>): Promise<T> {
    const under = signIn;
    // Reconnect every 30 minutes or after an auth failure (inside the try: a token revoked early fails connect() too).
    try {
      // A periodic reconnect: only a session that exists can be too old. Without one, `acquire` opens it (bounded by `settled`), so
      // a call never joins a reset another call started and waits on it for as long as that connect hangs.
      if (upstream && Date.now() - upstream.at > 30 * 60_000) {
        await reset(false);
        // The reconnect may have waited on a refresh or a sign-in: dispatch bound to the sign-in this call started under, as every
        // other retry path does, so one that landed meanwhile never receives it.
        return await dispatch(under, fn);
      }
      return await run(fn);
    } catch (err) {
      if (!auth.signedIn() || !isAuthFailure(err)) throw err;
      // A different account signed in while this call ran: never refresh or replay it under the new sign-in (see `run`).
      if (signIn !== under) throw err;
      // The vendor's REST side still answers this token: its MCP endpoint's 401 is that endpoint's own error, not a sign-in to refresh or reconnect.
      // A new session with the current token (the cached one's headers are fixed at connect time); no refresh grant is used.
      if (auth.refused && !(await auth.refused())) {
        await reset(false);
        return await dispatch(under, fn);
      }
      log.warn(`${o.name} rejected the token; refreshing and retrying once`);
      try {
        await reset(true);
      } catch (err) {
        // The token endpoint failed (a 5xx, a timeout): the vendor never refused the grant, so this is a transient error, never an
        // expiry. Only a handshake that still 401s with the fresh token is a refused sign-in.
        if (err instanceof RefreshFailed) throw err.reason;
        // A sign-in that replaced this one meanwhile owns the decision, so only the current sign-in is marked — and only after the
        // refusal probe, which may itself have taken long enough for a new sign-in to land.
        const refused = isAuthFailure(err) && (await auth.refused?.() ?? true);
        if (refused && signIn === under) auth.mark("expired", `${o.name} rejected a freshly refreshed token`);
        throw err;
      }
      const r = await acquire();
      if (signIn !== under) throw new StaleSignIn();
      try {
        return await on(r, fn);
      } catch (again) {
        // A late 401 from a session another call replaced while this retry ran decides nothing about the sign-in saved now: both are
        // rechecked after the refusal probe, which may itself have taken long enough for a new session or sign-in to land.
        if (r === upstream && isAuthFailure(again) && (await auth.refused?.() ?? true) && r === upstream && signIn === under) {
          auth.mark("expired", `${o.name} rejected a freshly refreshed token`);
        }
        throw again;
      }
    }
  }

  /** The tools as listed: deny applied, the connection's view, and the harness hints. */
  function shown(tools: Tool[], readOnly: boolean): Tool[] {
    const kept = tools.filter((t) => !denied(t.name) && (!readOnly || servesRead(t)));
    return (hooks.tools ? hooks.tools(kept) : kept).map((t) => ({ ...t, annotations: { ...(t.annotations ?? {}), ...(isRead(t) ? READ_HINTS : WRITE_HINTS) } }));
  }

  /** The names seen last, each answering how to connect: agents keep their tools while the sign-in is fixed. */
  function standIns(): Tool[] {
    const names = cacheFile && existsSync(cacheFile) ? (JSON.parse(readFileSync(cacheFile, "utf8")) as string[]) : [];
    return names.map((name) => ({ name, description: notConnected(), inputSchema: { type: "object" as const } }));
  }

  async function call(name: string, args: Record<string, unknown>, readOnly = false): Promise<CallToolResult> {
    if (denied(name)) throw new Error(`${name} is not available through AidenHQ`);
    if (hooks.call) return hooks.call(name, args, readOnly);
    return withUpstream(async (u) => {
      const tool = u.tools.find((t) => t.name === name);
      // Only what the upstream lists: its schema is what the hooks pin arguments against.
      if (!tool) throw new Error(`${o.name} doesn't offer ${name}`);
      // Checked on the session that dispatches this attempt: a retry after a reconnect must not reach a tool the new session
      // no longer marks read-only.
      if (readOnly && !servesRead(tool)) {
        log.warn({ tool: name }, "refused a write on the read endpoint");
        return refusal(`Tool ${name} is not a read: the read endpoint serves reads only.`);
      }
      const sent = hooks.args ? hooks.args(name, args, tool) : args;
      const result = (await u.client.callTool({ name, arguments: sent }, undefined, o.callTimeoutMs ? { timeout: o.callTimeoutMs } : undefined)) as CallToolResult;
      return hooks.result ? hooks.result(result, name) : result;
    });
  }

  function buildServer(readOnly: boolean): Server {
    const server = new Server({ name: o.name.toLowerCase(), version: "0.2.0" }, { capabilities: { tools: {} }, instructions: o.instructions });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (!o.upstream || !auth.signedIn()) return { tools: readOnly ? [] : standIns() };
      try {
        return { tools: await withUpstream(async (u) => shown(u.tools, readOnly)) };
      } catch (err) {
        log.error({ err: String(err).slice(0, 300) }, `listing ${o.name} tools failed`);
        return { tools: readOnly ? [] : standIns() };
      }
    });
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      if (denied(name)) {
        log.warn({ tool: name }, "refused a denied tool");
        return refusal(`Tool ${name} is not available through AidenHQ.`);
      }
      // Only the owner can fix these: the kernel routes the need (needs.ts), never this text, to whoever should hear it.
      const need = () => needsOwner({ cause: auth.status().state === "expired" ? "expired" : "not_connected", detail: notConnected() });
      if (!o.upstream || !auth.signedIn()) return need();
      try {
        // Upstream answered through the owner's sign-in: a success says so, and clears a down state in the kernel (needs.ts).
        const result = await call(name, req.params.arguments ?? {}, readOnly);
        // A connection that serves its calls itself (`hooks.call`) marks what its sign-ins served, and what they didn't.
        return result.isError || hooks.call ? result : signedIn(result);
      } catch (err) {
        log.warn({ tool: name, err: String(err).slice(0, 300) }, `${o.name} tool failed`);
        // A refused sign-in (marked expired) needs the owner; a vendor 5xx on refresh leaves it unknown and stays a plain error.
        if (auth.status().state === "expired") return need();
        return refusal(`${o.name} error: ${String((err as Error).message).slice(0, 300)}`);
      }
    });
    return server;
  }

  const bearer = (req: IncomingMessage, token: string | undefined): boolean => {
    if (!token) return false;
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(token);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  };

  async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > limit) throw new Error("request body too large");
      chunks.push(c as Buffer);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

  /** One live, read-only call upstream (its tool list): works, or what is wrong and the one thing to do about it. */
  async function checkConnection(): Promise<{ ok: true } | { ok: false; message: string; fix?: string }> {
    if (!o.upstream || !auth.signedIn()) return { ok: false, message: notConnected(), fix: "Connect" };
    try {
      await withUpstream((u) => u.client.listTools());
      // Signed in and answering, and still unusable: Jira's account can't reach the configured site. The hook names it.
      const problem = hooks.health?.();
      return problem ? { ok: false, message: `${o.name} is signed in but can't be used: ${problem}`, fix: "Reconnect" } : { ok: true };
    } catch (err) {
      // A sign-in the vendor refused is marked expired by the refresh path; a 401 it still refuses is the same answer. An AuthError
      // from the token endpoint (a 5xx, a timeout) leaves the grant untouched, so it is the vendor's outage, not the owner's sign-in.
      const expired = auth.status().state === "expired";
      const authFailure = !expired && !(err instanceof AuthError) && isAuthFailure(err);
      const refused = authFailure && (await auth.refused?.() ?? true);
      // A session this proxy itself had, that the upstream no longer accepts, is not moved to the next sign-in: retired here, so
      // the next check (when a bind changes the primary) opens one from the sign-in that is there now.
      if (authFailure && upstream) drop();
      return expired || refused ? { ok: false, message: `${o.name} no longer accepts the sign-in.`, fix: "Reconnect" } : { ok: false, message: `${o.name} didn't answer: ${String((err as Error).message).slice(0, 200)}` };
    }
  }

  /** The board's sign-in endpoints: state, the scopes on offer, and starting or finishing a sign-in (never a token). */
  async function handleAuth(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!bearer(req, o.authKey)) return sendJson(res, 401, { error: "unauthorized" });
    if (path === "/auth/status" && req.method === "GET") {
      await auth.check?.().catch(() => {});
      return sendJson(res, 200, { configured: Boolean(o.upstream), ...auth.status(), ...(hooks.status?.() ?? {}) });
    }
    if (path === "/auth/check" && req.method === "GET") return sendJson(res, 200, await checkConnection());
    const flow = auth.signIn;
    if (!flow) return sendJson(res, 400, { error: `${o.name} needs no sign-in` });
    if (!o.upstream) return sendJson(res, 400, { error: notConnected() });
    try {
      // A device sign-in: start (the code for the board to show), its state while this service polls, cancel.
      if (path === "/auth/device" || path === "/auth/device/cancel") {
        const d = auth.device;
        if (!d) return sendJson(res, 404, { error: `${o.name} signs in by redirect` });
        if (req.method === "GET" && path === "/auth/device") return sendJson(res, 200, d.state());
        if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        if (path === "/auth/device/cancel") return (d.cancel(), sendJson(res, 200, { ok: true }));
        const started = await d.start(() => {
          log.info({ scope: auth.status().scope }, `signed in to ${o.name}`);
          void reset(false, true).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "connecting after sign-in failed"));
        });
        return sendJson(res, 200, started);
      }
      if (path === "/auth/scopes" && req.method === "GET") {
        const q = new URL(req.url ?? "/", "http://x").searchParams;
        const target = { account: q.get("account")?.slice(0, 200) || undefined, client_id: q.get("client_id")?.slice(0, 200) || undefined };
        return sendJson(res, 200, await flow.scopes(target.account || target.client_id ? target : undefined));
      }
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (path === "/auth/start") {
        const { redirect_uri, scopes, account, client_id } = z.object({ redirect_uri: z.string().max(200), scopes: z.array(z.string().max(200)).max(200).optional(), account: z.string().max(200).optional(), client_id: z.string().max(200).optional() }).parse(await readJson(req));
        return sendJson(res, 200, await flow.start(redirect_uri, scopes, account || client_id ? { account, client_id } : undefined));
      }
      // One account signed out, on a connection with several (the board's per-account Disconnect).
      if (path === "/auth/disconnect" && auth.disconnect) {
        const { account } = z.object({ account: z.string().max(200).optional() }).parse((await readJson(req)) ?? {});
        await auth.disconnect(account);
        // Its session is retired with the sign-in gone (nothing can reconnect it), and the answer never waits on the primary:
        // a disconnect of one workspace must not outlast the board's 20 s on an unrelated workspace's handshake.
        drop();
        return sendJson(res, 200, { ok: true });
      }
      if (path === "/auth/finish") {
        const { state, code } = z.object({ state: z.string().max(200), code: z.string().max(4096) }).parse(await readJson(req));
        await flow.finish(state, code);
        // The old session is retired at once; the new one connects after the answer, as a device sign-in's does, so a slow
        // vendor handshake never fails a sign-in whose token is already saved.
        void reset(false, true).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "connecting after sign-in failed"));
        log.info({ scope: auth.status().scope }, `signed in to ${o.name}`);
        return sendJson(res, 200, { ok: true });
      }
    } catch (err) {
      if (err instanceof SignInError || err instanceof z.ZodError) return sendJson(res, 400, { error: err instanceof SignInError ? err.message : "bad request" });
      throw err;
    }
    return sendJson(res, 404, { error: "not found" });
  }

  const http = createServer(async (req, res) => {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://localhost"); } catch { return void res.writeHead(400).end(); }
    try {
      if (url.pathname === "/healthz") {
        const s = auth.status();
        // Without a sign-in (a local server) the only question is whether it answers; a failed ping drops the client.
        if (s.state === "none" && o.upstream) {
          const down = await withUpstream((u) => u.client.ping({ timeout: 3000 })).then(() => undefined, (err: Error) => { const old = upstream; upstream = undefined; if (old) retire(old); return `${o.name} didn't answer: ${String(err.message).slice(0, 150)}`; });
          return sendJson(res, down ? 503 : 200, { ok: !down, state: s.state, ...(down ? { detail: down } : {}) });
        }
        const why = !o.upstream ? `${o.name} isn't set up` : s.state === "missing" ? `${o.name} not connected (Connect on the board)` : s.state === "expired" ? `${o.name} sign-in expired: ${s.detail ?? ""} (Reconnect on the board)` : hooks.health?.();
        return sendJson(res, why ? 503 : 200, { ok: !why, state: s.state, ...(why ? { detail: why } : {}) });
      }
      if (url.pathname.startsWith("/auth/")) return await handleAuth(req, res, url.pathname);
      if (o.routes && (await o.routes(req, res))) return;
      const readOnly = url.pathname === "/mcp/read";
      if (url.pathname !== "/mcp" && !(readOnly && o.readKey)) return void res.writeHead(404).end();
      if (!bearer(req, readOnly ? o.readKey : o.serviceKey)) return void res.writeHead(401).end();
      if (req.method !== "POST") return void res.writeHead(405).end();
      const body = await readJson(req, 8 * 1024 * 1024);
      const msgs = (Array.isArray(body) ? body : [body]) as { id?: unknown; method?: unknown }[];
      if (!readOnly && msgs.some((m) => m?.method === "tools/call")) {
        try {
          await o.caller(req);
        } catch (err) {
          const reason = (err as Error).message;
          log.warn({ reason }, "tool call refused");
          const refused = (m: { id?: unknown }) => ({ jsonrpc: "2.0", id: m?.id ?? null, result: refusal(`Refused: ${reason}.`) });
          return sendJson(res, 200, Array.isArray(body) ? msgs.map(refused) : refused(msgs[0]!));
        }
      }
      const server = buildServer(readOnly);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log.error({ err: (err as Error).message, path: url.pathname }, "request failed");
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  // The current session's tools as agents see them, opened (or refreshed) like any call; undefined when it couldn't list them.
  async function listTools(): Promise<Tool[] | undefined> {
    if (!o.upstream || !auth.signedIn()) return [];
    try {
      return await withUpstream(async (u) => shown(u.tools, false));
    } catch (err) {
      log.warn({ err: String(err).slice(0, 300) }, `listing ${o.name} tools failed`);
      return undefined;
    }
  }

  return Object.assign(http, { call, signedIn: () => reset(false, true).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "connecting after sign-in failed")), forget: drop, list: listTools });
}
