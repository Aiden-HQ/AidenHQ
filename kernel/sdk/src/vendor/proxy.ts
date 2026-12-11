// A vendor's MCP server passed through whole; the kernel lists and forwards only the tools the module manifest tags and the caller's grant names, files writes as records, and refuses the rest.
// Routes: /mcp (kernel service key, signed caller assertion on each tools/call), /mcp/read (runner jobs' read key: only manifest-tagged reads the upstream also marks read-only),
// /auth/* (board sign-in with the board key; /auth/check does one live read upstream), /healthz.
// Not signed in: still starts, lists last-seen tools as stand-ins, and every call answers needs_owner (needs.ts).
// Modules import it from npm (@aidenhq/sdk/vendor/proxy) at an exact pin: a change here needs a package.json version bump, which publishes it.
import { AsyncLocalStorage } from "node:async_hooks";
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

export interface Hooks {
  /** After each connect; a throw fails it. Returns a commit fn if it publishes state other calls read: run only if this connect becomes the session. */
  connected?(client: Client, tools: Tool[]): Promise<void | (() => void)>;
  /** The tools as agents see them (a pinned argument dropped from the schema, a lead line in a description). */
  tools?(tools: Tool[]): Tool[];
  /** Arguments sent upstream for one call (`tool`: its schema); a pinned argument overrides the caller's; a throw refuses the call. */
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
  /** Serves a call itself instead of this proxy's own session (Slack: one proxy per workspace); admission is done, the hook applies the read rule and answers failures as results. */
  call?(name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult>;
}

export interface ProxyOptions {
  name: string;
  /** Unset: not configured yet (Connect on the board, or its setup flow, saves the value it needs). */
  upstream: URL | undefined;
  auth: Auth;
  log: Logger;
  serviceKey?: string;
  /** The read endpoint's bearer (jobs reach it only through the kernel); unset: no /mcp/read. */
  readKey?: string;
  /** The tools the module's manifest tags read: /mcp/read serves only these (and only those the upstream marks read-only). */
  reads?: string[];
  authKey?: string;
  /** Checks the kernel's caller assertion on a tools/call to /mcp; throws to refuse. */
  caller(req: IncomingMessage): Promise<unknown>;
  /** Headers for the vendor's request(s) of one call, from that call's verified caller (Primer's Primer-Agent). */
  callerHeaders?(caller: unknown): Record<string, string> | undefined;
  instructions: string;
  /** How long one tool call may take (ClickHouse's queries run up to two minutes); default: the MCP SDK's 60 seconds. */
  callTimeoutMs?: number;
  /** Remembers the tool list here (tools.json), for stand-ins while not connected. */
  stateDir?: string;
  /** How long a call waits on another's connect before opening its own session; default 20 s, the board's handshake budget. */
  resetWaitMs?: number;
  hooks?: Hooks;
  /** More routes on the same port (a write kind's executor); true when it answered. */
  routes?(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export type VendorProxy = HttpServer & {
  /** One tool call from this service's own code (a warehouse sync, an executor), through the same sign-in and hooks; `readOnly`: the read endpoint's rule; `caller` carries its per-call headers (the executor's requester). */
  call(name: string, args: Record<string, unknown>, readOnly?: boolean, caller?: unknown): Promise<CallToolResult>;
  /** A new sign-in saved elsewhere (another proxy's Connect): the session opened with the old one is retired. */
  signedIn(): Promise<void>;
  list(): Promise<Tool[] | undefined>;
  /** Drops the session without opening another (sign-out whose grant is gone, or a failed check); nothing waits on an upstream handshake. */
  forget(): void;
};

// A 401 refreshes once and retries; a failed refresh (AuthError) already marked its outcome and is never retried.
// HubSpot's bare 401 counts via the transport status; an HTTP status alone decides (a 500 mentioning 401 may have done its write).
const isAuthFailure = (err: unknown) => {
  if (err instanceof AuthError) return false;
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "number" && code >= 100 && code < 600) return code === 401;
  return /401|unauthori[sz]ed|unauthenticated|invalid_token|not_authenticated/i.test(String(err));
};
const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
// Reads run unattended in Codex as read-only, closed-world tools; the hints only stop the harness asking a person.
const READ_HINTS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_HINTS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/** One call's headers, carried through the session's shared transport so concurrent callers keep their own. */
const callHeaders = new AsyncLocalStorage<Record<string, string>>();
const withCallHeaders = <T>(headers: Record<string, string> | undefined, fn: () => Promise<T>): Promise<T> => (headers ? callHeaders.run(headers, fn) : fn());
const outboundFetch: typeof fetch = (input, init) => {
  const extra = callHeaders.getStore();
  if (!extra) return fetch(input, { ...init, redirect: "error" });
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return fetch(input, { ...init, headers, redirect: "error" });
};

export function createVendorProxy(o: ProxyOptions): VendorProxy {
  const { log, auth, hooks = {} } = o;
  const isRead = hooks.isRead ?? ((t: Tool) => t.annotations?.readOnlyHint === true);
  const reads = new Set(o.reads ?? []);
  // Read endpoint: tagged read in the manifest and read by the upstream's word; either alone isn't enough.
  const servesRead = (t: Tool) => reads.has(t.name) && isRead(t);
  const denied = (name: string) => Boolean(hooks.deny?.test(name));
  const cacheFile = o.stateDir ? join(o.stateDir, "tools.json") : undefined;
  // A replaced session is retired, not closed: it closes when its last in-flight call ends.
  type Upstream = { client: Client; tools: Tool[]; at: number; active: number; retired: boolean };
  let upstream: Upstream | undefined;
  // A reset invalidates every in-flight connect: a stale connect must not become the session.
  let generation = 0;
  // Calls in one generation share its connect; a new generation starts its own so a stalled connect never blocks later calls.
  let pending: { gen: number; p: Promise<Upstream> } | undefined;
  let resetting: { refresh: boolean; p: Promise<void> } | undefined;
  // A new sign-in, not a refresh: calls started under the old one are never replayed on it.
  let signIn = 0;

  const notConnected = () => (!o.upstream ? `${o.name} isn't connected yet: the owner presses Connect on the board (Settings, Connections).` : auth.status().state === "expired" ? `${o.name}'s sign-in stopped working: the owner reconnects it on the board.` : `${o.name} isn't connected: the owner signs in from the board.`);

  class StaleConnect extends Error {}

  class StaleSignIn extends Error {}

  /** The token endpoint failed (a 5xx, a timeout): the vendor never refused the grant, so nothing is marked expired. */
  class RefreshFailed extends Error {
    constructor(readonly reason: unknown) { super(String(reason)); }
  }

  async function open(gen: number): Promise<Upstream> {
    if (!o.upstream) throw new AuthError(notConnected());
    const client = new Client({ name: `aidenhq-${o.name.toLowerCase()}-proxy`, version: "0.2.0" });
    try {
      // No redirect: the token goes only to the address it was issued for.
      await client.connect(new StreamableHTTPClientTransport(o.upstream, { requestInit: { headers: await auth.headers() }, fetch: outboundFetch }));
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      // A superseded connect never runs the hook.
      if (gen !== generation) throw new StaleConnect();
      const commitHook = await hooks.connected?.(client, tools);
      // Superseded during the hook: its state must not land over the winner's.
      if (gen !== generation) throw new StaleConnect();
      commitHook?.();
      if (upstream) retire(upstream);
      upstream = { client, tools, at: Date.now(), active: 0, retired: false };
    } catch (err) {
      // Close a failed connect's client or its event stream stays open.
      void client.close().catch(() => undefined);
      // A superseded connect's failure is stale: take the current session instead of refreshing.
      if (gen !== generation) throw new StaleConnect();
      throw err;
    }
    auth.mark("ok");
    const names = upstream.tools.map((t) => t.name).filter((n) => !denied(n));
    log.info({ upstream_tools: upstream.tools.length, tools: names }, `connected to ${o.name}`);
    if (cacheFile) try { writeFileSync(cacheFile, JSON.stringify(names)); } catch { /* read-only state: no stand-ins */ }
    return upstream;
  }

  function connect(): Promise<Upstream> {
    // Wait on the connect already running for this generation (two would replace each other); a new generation opens its own.
    if (pending && pending.gen === generation) return pending.p;
    const gen = generation;
    const entry = { gen, p: open(gen) };
    pending = entry;
    const done = () => { if (pending === entry) pending = undefined; };
    void entry.p.then(done, done);
    return entry.p;
  }

  function retire(old: Upstream): void {
    old.retired = true;
    if (old.active === 0) void old.client.close().catch(() => undefined);
  }

  function drop(): void {
    generation += 1;
    const old = upstream;
    upstream = undefined;
    if (old) retire(old);
  }

  /** Replaces the session. Callers share one reset only if it does all they need: a refresh never joins a session-only reset, a new sign-in (`force`) never joins. */
  function reset(refresh: boolean, force = false): Promise<void> {
    if (!force && resetting && (resetting.refresh || !refresh)) return resetting.p;
    const entry: { refresh: boolean; p: Promise<void> } = { refresh, p: Promise.resolve() };
    if (force) signIn += 1;
    entry.p = (async () => {
      const old = upstream;
      generation += 1;
      upstream = undefined;
      if (old) retire(old);
      // A token endpoint failure is the vendor's, not a refusal: pass it on, nothing marked expired.
      if (refresh) await auth.refresh().catch((err) => { throw new RefreshFailed(err); });
      // A reset that replaced this refresh owns the session: connecting here would override the newer sign-in.
      if (refresh && resetting !== entry) return;
      await connect().catch((err) => {
        // A sign-in that could not connect is a real failure; a stale one is the newer reset's.
        if (!(err instanceof StaleConnect)) throw err;
      });
    })().finally(() => { if (resetting === entry) resetting = undefined; });
    resetting = entry;
    return entry.p;
  }

  /** Waits on another call's reset for at most `resetWaitMs`, then opens its own session; the stalled connect is superseded. */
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
    // Only the caller that finds this reset current invalidates it, or the generation bumps twice.
    if (resetting !== entry) return;
    log.warn(`${o.name}: a ${entry.refresh ? "token refresh" : "reconnect"} stalled; opening a session of its own`);
    resetting = undefined;
    generation += 1;
  }

  async function acquire(): Promise<Upstream> {
    // A reset in flight may be replacing the token: wait and use its session, or the handshake 401s.
    await settled();
    if (upstream) return upstream;
    try {
      return await connect();
    } catch (err) {
      if (!(err instanceof StaleConnect)) throw err;
      // A reset started during connect: wait again, it may still be replacing the token.
      await settled();
      return upstream ?? (await connect());
    }
  }

  async function on<T>(u: Upstream, fn: (u: Upstream) => Promise<T>): Promise<T> {
    u.active += 1;
    try {
      return await fn(u);
    } finally {
      u.active -= 1;
      if (u.retired && u.active === 0) void u.client.close().catch(() => undefined);
    }
  }

  /** One dispatch bound to the sign-in the call started under, re-checked right before the tool call so a new sign-in fails it rather than sending it through the replacing account. */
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
      // A different account signed in: fail rather than replay under it.
      if (signIn !== under) throw err;
      // The failing session is no longer current: its 401 belongs to the old token; retry on the current one.
      return await dispatch(under, fn);
    }
  }

  async function withUpstream<T>(fn: (u: Upstream) => Promise<T>): Promise<T> {
    const under = signIn;
    // Reconnect every 30 minutes or after an auth failure (inside the try: a token revoked early fails connect() too).
    try {
      // Only an existing session can be too old; otherwise `acquire` opens it, bounded by `settled`.
      if (upstream && Date.now() - upstream.at > 30 * 60_000) {
        await reset(false);
        // The reconnect may have waited on a refresh or sign-in: dispatch bound to this call's sign-in.
        return await dispatch(under, fn);
      }
      return await run(fn);
    } catch (err) {
      if (!auth.signedIn() || !isAuthFailure(err)) throw err;
      if (signIn !== under) throw err;
      // The vendor's REST side still answers this token: its MCP endpoint's 401 is that endpoint's own error, not a sign-in to refresh or reconnect.
      // New session with the current token (cached headers are fixed at connect); no refresh grant used.
      if (auth.refused && !(await auth.refused())) {
        await reset(false);
        return await dispatch(under, fn);
      }
      log.warn(`${o.name} rejected the token; refreshing and retrying once`);
      try {
        await reset(true);
      } catch (err) {
        // Token endpoint failure (5xx, timeout) is transient, never an expiry; only a handshake still 401ing with a fresh token is a refusal.
        if (err instanceof RefreshFailed) throw err.reason;
        // Only the current sign-in is marked, after the refusal probe (a new sign-in may land meanwhile).
        const refused = isAuthFailure(err) && (await auth.refused?.() ?? true);
        if (refused && signIn === under) auth.mark("expired", `${o.name} rejected a freshly refreshed token`);
        throw err;
      }
      const r = await acquire();
      if (signIn !== under) throw new StaleSignIn();
      try {
        return await on(r, fn);
      } catch (again) {
        // A late 401 from a replaced session decides nothing: recheck after the probe.
        if (r === upstream && isAuthFailure(again) && (await auth.refused?.() ?? true) && r === upstream && signIn === under) {
          auth.mark("expired", `${o.name} rejected a freshly refreshed token`);
        }
        throw again;
      }
    }
  }

  function shown(tools: Tool[], readOnly: boolean): Tool[] {
    const kept = tools.filter((t) => !denied(t.name) && (!readOnly || servesRead(t)));
    return (hooks.tools ? hooks.tools(kept) : kept).map((t) => ({ ...t, annotations: { ...(t.annotations ?? {}), ...(isRead(t) ? READ_HINTS : WRITE_HINTS) } }));
  }

  /** The names seen last, each answering how to connect: agents keep their tools while the sign-in is fixed. */
  function standIns(): Tool[] {
    const names = cacheFile && existsSync(cacheFile) ? (JSON.parse(readFileSync(cacheFile, "utf8")) as string[]) : [];
    return names.map((name) => ({ name, description: notConnected(), inputSchema: { type: "object" as const } }));
  }

  async function call(name: string, args: Record<string, unknown>, readOnly = false, caller?: unknown): Promise<CallToolResult> {
    if (denied(name)) throw new Error(`${name} is not available through AidenHQ`);
    const run = async (): Promise<CallToolResult> => {
      if (hooks.call) return hooks.call(name, args, readOnly);
      return withUpstream(async (u) => {
        const tool = u.tools.find((t) => t.name === name);
        // Only what the upstream lists: its schema is what the hooks pin arguments against.
        if (!tool) throw new Error(`${o.name} doesn't offer ${name}`);
        // Checked on the dispatching session: a reconnect may drop the tool's read-only mark.
        if (readOnly && !servesRead(tool)) {
          log.warn({ tool: name }, "refused a write on the read endpoint");
          return refusal(`Tool ${name} is not a read: the read endpoint serves reads only.`);
        }
        const sent = hooks.args ? hooks.args(name, args, tool) : args;
        const result = (await u.client.callTool({ name, arguments: sent }, undefined, o.callTimeoutMs ? { timeout: o.callTimeoutMs } : undefined)) as CallToolResult;
        return hooks.result ? hooks.result(result, name) : result;
      });
    };
    return withCallHeaders(caller === undefined ? undefined : o.callerHeaders?.(caller), run);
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
      // Owner-only fixes: the kernel routes the need (needs.ts), never this text.
      const need = () => needsOwner({ cause: auth.status().state === "expired" ? "expired" : "not_connected", detail: notConnected() });
      if (!o.upstream || !auth.signedIn()) return need();
      try {
        // Success clears a down state in the kernel (needs.ts).
        const result = await call(name, req.params.arguments ?? {}, readOnly);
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

  async function checkConnection(): Promise<{ ok: true } | { ok: false; message: string; fix?: string }> {
    if (!o.upstream || !auth.signedIn()) return { ok: false, message: notConnected(), fix: "Connect" };
    try {
      await withUpstream((u) => u.client.listTools());
      // Signed in and answering, and still unusable: Jira's account can't reach the configured site. The hook names it.
      const problem = hooks.health?.();
      return problem ? { ok: false, message: `${o.name} is signed in but can't be used: ${problem}`, fix: "Reconnect" } : { ok: true };
    } catch (err) {
      // A refused sign-in is marked expired by refresh; a token-endpoint AuthError (5xx, timeout) is the vendor's outage.
      const expired = auth.status().state === "expired";
      const authFailure = !expired && !(err instanceof AuthError) && isAuthFailure(err);
      const refused = authFailure && (await auth.refused?.() ?? true);
      // A session the upstream no longer accepts is retired so the next check opens one from the current sign-in.
      if (authFailure && upstream) drop();
      return expired || refused ? { ok: false, message: `${o.name} no longer accepts the sign-in.`, fix: "Reconnect" } : { ok: false, message: `${o.name} didn't answer: ${String((err as Error).message).slice(0, 200)}` };
    }
  }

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
      if (path === "/auth/disconnect" && auth.disconnect) {
        const { account } = z.object({ account: z.string().max(200).optional() }).parse((await readJson(req)) ?? {});
        await auth.disconnect(account);
        // Retired with the sign-in; never waits on the primary (must not outlast the board's 20 s on another workspace's handshake).
        drop();
        return sendJson(res, 200, { ok: true });
      }
      if (path === "/auth/finish") {
        const { state, code } = z.object({ state: z.string().max(200), code: z.string().max(4096) }).parse(await readJson(req));
        await flow.finish(state, code);
        // Connects after the answer so a slow handshake never fails a saved sign-in.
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
      let caller: unknown;
      if (!readOnly && msgs.some((m) => m?.method === "tools/call")) {
        try {
          caller = await o.caller(req);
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
      await withCallHeaders(caller === undefined ? undefined : o.callerHeaders?.(caller), () => transport.handleRequest(req, res, body));
    } catch (err) {
      log.error({ err: (err as Error).message, path: url.pathname }, "request failed");
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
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
