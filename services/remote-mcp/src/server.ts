// The one connector service: every connection at /c/<name>/..., its config pulled from the kernel (config.ts).
// MCP connections are one SDK vendor proxy each (never listening: requests are handed to it), HTTP connections an MCP server of two tools (http-api.ts).
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { oauth, staticAuth, type Auth } from "@aidenhq/sdk/vendor/oauth";
import { createVendorProxy, type VendorProxy } from "@aidenhq/sdk/vendor/proxy";
import { readFile, type Served, type Store } from "./config.js";
import { httpTools, send, serveHttpMcp } from "./http-api.js";
import type { Policy } from "./policy.js";

export interface Options {
  store: Store;
  policy: Policy;
  log: Logger;
  stateDir: string;
  serviceKey: string;
  authKey: string;
  /** Throws to refuse: the kernel's signed caller assertion for `aud`. */
  caller(req: IncomingMessage, aud: string): Promise<unknown>;
}

/** A name the form may give a new connection; served ones (a module's too, e.g. `google_workspace`) route by ROUTE. */
const NAME = /^[a-z][a-z0-9_]{1,30}$/;
const ROUTE = /^[a-z0-9_][a-z0-9_-]*$/;
const CHANGED = "the connection changed since this call was checked; not sent";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** An MCP server's address, checked as the HTTP API's is: a name that resolves nowhere public is refused before a connect. */
const checked = new Map<string, number>();
const guardAddress = async (policy: Policy, url: string, cacheMs = 0) => {
  let host: string;
  try { host = new URL(url).hostname; } catch { throw new Error("the address isn't a URL"); }
  const at = checked.get(host);
  if (cacheMs && at && Date.now() - at < cacheMs) return;
  try { await policy.resolve(host); } catch (e) { throw new Error(`refused the address: ${(e as Error).message.slice(0, 200)}`); }
  checked.set(host, Date.now());
};
/** fetch for a vendor MCP session: each request's address is checked by the destination policy first (a redirected or rebound
 *  answer is still refused, as the SDK's `redirect: "error"` and the HTTP API's own lookup do), then the request goes out. */
const guardedFetch = (policy: Policy): typeof fetch => (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  return guardAddress(policy, url).then(() => fetch(input as never, init));
};
const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const refusal = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

function bearer(req: IncomingMessage, token: string) {
  if (!token) return false;
  const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function readJson(req: IncomingMessage, limit = 8 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

/** Tools never served: a module's `deny`. Which tools an agent may call (a listed connection's `on`, its grants) is the kernel's check. */
function denyRule(s: Served): RegExp | undefined {
  return s.deny?.length ? new RegExp(s.deny.map(escape).join("|"), "i") : undefined;
}

interface Instance { sig: string; proxy: VendorProxy; auth: Auth; cur: Served; dir: string; /** Its vendor address (undefined while it has none). */ url?: URL; upstream?: URL }

export function createConnector(o: Options): HttpServer {
  const { log } = o;
  const instances = new Map<string, Instance>();
  // A removed connection takes its sign-in with it: re-adding the name starts signed out.
  o.store.onGone((was) => {
    const dir = join(o.stateDir, was.state as string);
    const have = instances.get(was.name);
    if (have?.dir === dir) { have.proxy.forget(); instances.delete(was.name); }
    rmSync(dir, { recursive: true, force: true });
  });
  const revisionOf = (req: IncomingMessage) => {
    const h = req.headers["x-aidenhq-revision"];
    return typeof h === "string" && h !== "" && Number.isFinite(Number(h)) ? Number(h) : undefined;
  };
  /** The destination guard. A connection with no address yet is not a broken address: its proxy answers "isn't set up", so nothing
   *  goes out and there is no destination to allow. Every non-empty address is still checked (malformed included). */
  const guard = (url: string, cacheMs?: number) => (url ? guardAddress(o.policy, url, cacheMs) : Promise.resolve());

  /**
   * A tool call is checked against the revision it was approved under, and its caller. The revision asked for is served from
   * the connection's installed session, never a refetch: a refetch would move the session to the latest key, so the call would
   * pass its check and read a credential the owner saved after approving it. A newer revision gets no session here at all.
   */
  async function checkCall(req: IncomingMessage, s: Served, addr: string) {
    const rev = revisionOf(req);
    if (rev !== undefined && rev !== s.revision) throw new Error(CHANGED);
    // Every call's vendor address is checked first (a DNS answer cached a minute): a connection whose address now resolves to a
    // platform or private host never sends the owner's credential there, and its tools are not reachable through this route. The
    // address is the one the proxy was installed with, never a fresh read: a cleared `url_file` must not skip the guard on a
    // live upstream.
    await guard(addr, 60_000);
    await o.caller(req, s.module);
  }

  function instanceFor(s: Served, url: string): Instance {
    const secret = s.auth.mode === "header" ? readFile(s.auth.secret_file) : s.auth.mode === "oauth" ? readFile(s.auth.client_secret_file) : "";
    const { revision: _r, ...definition } = s;
    const sig = JSON.stringify([definition, url, secret]);
    const have = instances.get(s.name);
    if (have?.sig === sig) { have.cur = s; return have; }
    have?.proxy.forget();
    const stateDir = join(o.stateDir, s.state ?? s.name);
    mkdirSync(stateDir, { recursive: true });
    // A credential goes only over https (http on loopback: a local test server).
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    const secure = parsed && (parsed.protocol === "https:" || (parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname)));
    const ready = Boolean(secure) && (s.auth.mode !== "header" || Boolean(secret));
    const auth: Auth =
      s.auth.mode === "oauth"
        ? oauth({ name: s.name, mcpUrl: url, stateDir, ...(s.auth.client_id ? { client: () => ({ id: s.auth.mode === "oauth" ? (s.auth.client_id as string) : "", ...(secret ? { secret } : {}) }) } : {}) })
        : staticAuth(s.auth.mode === "header" && secret ? { [s.auth.header]: secret } : {});
    const entry: Instance = { sig, auth, cur: s, dir: stateDir, url: parsed, upstream: ready && parsed ? parsed : undefined, proxy: undefined as unknown as VendorProxy };
    const lead = s.lead ?? {};
    const deny = denyRule(s);
    entry.proxy = createVendorProxy({
      name: s.name,
      upstream: ready && parsed ? parsed : undefined,
      auth,
      log,
      serviceKey: o.serviceKey,
      authKey: o.authKey,
      caller: (req) => checkCall(req, entry.cur, url),
      instructions: s.instructions,
      ...(s.timeout_s ? { callTimeoutMs: s.timeout_s * 1000 } : {}),
      stateDir,
      hooks: {
        ...(deny ? { deny } : {}),
        tools: (tools) => tools.map((t) => (lead[t.name] ? { ...t, description: `${lead[t.name]} ${t.description ?? ""}`.trim() } : t)),
      },
    });
    instances.set(s.name, entry);
    return entry;
  }

  async function discover(req: IncomingMessage, res: ServerResponse) {
    const b = (await readJson(req, 1024 * 1024)) as { name?: string; kind?: string; url?: string; auth?: { mode?: string; header?: string }; draft?: string; test_path?: string } | undefined;
    if (!b?.name || !NAME.test(b.name) || !b.url || (b.kind !== "mcp" && b.kind !== "http")) return json(res, 400, { ok: false, error: "name, kind and url are required" });
    if (b.auth?.mode === "oauth") return json(res, 200, { ok: false, error: "sign in first" });
    // The kernel stages a Test's key in a file named for that test (never over a live connection's secret), and names it here.
    if (b.auth?.mode === "header" && !(b.draft && /^[a-z][a-z0-9_]{1,30}\.draft-[0-9a-f]{24}$/.test(b.draft))) return json(res, 400, { ok: false, error: "a header Test needs its draft" });
    const draft = b.draft ? join(o.stateDir, `${b.draft}.secret`) : "";
    const secret = draft ? readFile(draft) : "";
    const auth = b.auth?.mode === "header" && b.auth.header ? ({ mode: "header", header: b.auth.header, secret_file: draft } as const) : ({ mode: "none" } as const);
    if (b.kind === "http") {
      // The path is the API's own, as a call sends it: a bare word is read from the base, never replaced by `/` (a base path
      // answering 200 would confirm a path the owner didn't give, and the kernel later refuses the nameless one).
      if (b.test_path !== undefined && !/^\/[^\s]{0,500}$/.test(b.test_path)) return json(res, 400, { ok: false, error: "the path begins with /" });
      try {
        const r = await send({ url: b.url, auth, base_path: undefined }, o.policy, "GET", b.test_path || "/");
        return json(res, 200, { ok: r.status < 400, status: r.status, sample: r.body.slice(0, 2000), tools: httpTools("") });
      } catch (err) {
        return json(res, 200, { ok: false, error: (err as Error).message.slice(0, 300), tools: httpTools("") });
      }
    }
    // An MCP server's address is the owner's too, and it is checked like an HTTP API's: a private, loopback or platform address is
    // refused before the owner's key is sent to it (an answer, not a 500: the form shows why).
    const client = new Client({ name: "aidenhq-discover", version: "0.1.0" });
    try {
      await guardAddress(o.policy, b.url);
      await client.connect(new StreamableHTTPClientTransport(new URL(b.url), { requestInit: { headers: secret && b.auth?.header ? { [b.auth.header]: secret } : {} }, fetch: (u, init) => guardedFetch(o.policy)(u, { ...init, redirect: "error" }) }));
      const tools = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return json(res, 200, { ok: true, tools });
    } catch (err) {
      return json(res, 200, { ok: false, error: String((err as Error).message).slice(0, 300) });
    } finally {
      // ignore: closing the client is best effort
      void client.close().catch(() => undefined);
    }
  }

  /** A refused address as the caller reads a refusal: a JSON-RPC error for a POST message, a plain 403 else. */
  async function refusedAnswer(req: IncomingMessage, res: ServerResponse, why: string) {
    if (req.method !== "POST") return void res.writeHead(403).end();
    // ignore: a body that can't be read is answered as empty
    const body = await readJson(req).catch(() => undefined);
    const msgs = (Array.isArray(body) ? body : [body]) as { id?: unknown; method?: string }[];
    const one = (m?: { id?: unknown }) => ({ jsonrpc: "2.0", id: m?.id ?? null, result: refusal(`Refused: ${why}.`) });
    return json(res, 200, Array.isArray(body) ? msgs.map(one) : one(msgs[0]));
  }

  /** A fresh tools/list from the vendor over its own session, with each tool's original annotations (proxy.list() caches and re-hints). */
  async function discoverTools(inst: Instance): Promise<Tool[]> {
    await guardAddress(o.policy, String(inst.upstream));
    const client = new Client({ name: `aidenhq-${inst.cur.name}-refresh`, version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(inst.upstream!, { requestInit: { headers: await inst.auth.headers() }, fetch: (u, init) => guardedFetch(o.policy)(u, { ...init, redirect: "error" }) }));
    const tools: Tool[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
    } finally {
      // ignore: closing the client is best effort
      void client.close().catch(() => undefined);
    }
    return tools;
  }

  async function connection(req: IncomingMessage, res: ServerResponse, name: string, rest: string) {
    const s = await o.store.get(name, rest === "/mcp" ? revisionOf(req) : undefined);
    if (!s) return void res.writeHead(404).end();
    if (s.kind === "http") {
      if (rest === "/healthz") return json(res, 200, { ok: true });
      if (rest.startsWith("/auth/")) return json(res, 400, { error: `${name} needs no sign-in` });
      if (rest === "/tools" && req.method === "POST") return bearer(req, o.serviceKey) ? json(res, 200, { tools: httpTools(s.instructions), live: true }) : void res.writeHead(401).end();
      if (rest !== "/mcp") return void res.writeHead(404).end();
      if (!bearer(req, o.serviceKey)) return void res.writeHead(401).end();
      if (req.method !== "POST") return void res.writeHead(405).end();
      const body = await readJson(req);
      const msgs = (Array.isArray(body) ? body : [body]) as { id?: unknown; method?: string }[];
      if (msgs.some((m) => m?.method === "tools/call")) {
        try { await checkCall(req, s, s.url ?? readFile(s.url_file)); } catch (err) {
          const refused = (m?: { id?: unknown }) => ({ jsonrpc: "2.0", id: m?.id ?? null, result: refusal(`Refused: ${(err as Error).message}.`) });
          return json(res, 200, Array.isArray(body) ? msgs.map(refused) : refused(msgs[0]));
        }
      }
      return serveHttpMcp(s, o.policy, req, res, body);
    }
    // The address is read once for the whole request: the instance, the route guard and each call's own check must see the same
    // one, so a `url_file` cleared mid-request never leaves an installed upstream unguarded.
    const addr = s.url ?? readFile(s.url_file);
    const inst = instanceFor(s, addr);
    if (rest === "/tools" && req.method === "POST") {
      if (!bearer(req, o.serviceKey)) return void res.writeHead(401).end();
      // A Refresh asks the vendor now, not the session's snapshot (up to 30 minutes old): the vendor's own annotations come back,
      // so a tool that declares destructiveHint: true is proposed as destructive, never as an ordinary write.
      if (!inst.auth.signedIn() || !inst.upstream) return json(res, 200, { tools: [], live: false });
      // The vendor's own list and its own annotations, read now: proxy.list() is the session's snapshot (up to 30 minutes old)
      // and overwrites the hints, so a changed schema or a tool the vendor declares destructive would never reach the owner.
      const tools = await discoverTools(inst);
      return json(res, 200, { tools, live: true });
    }
    if (rest === "/mcp/read" || !(rest === "/mcp" || rest === "/healthz" || rest.startsWith("/auth/"))) return void res.writeHead(404).end();
    // Everything this route does with the vendor (a connect, a list, a call, a health probe) waits on its address being allowed: a
    // connection whose address now resolves to a platform or private host never connects with the owner's credential. A sign-in
    // (/auth/*) still runs, since it needs no vendor session. No address yet: the guard is skipped and the proxy answers
    // "isn't set up" for /healthz and a call alike.
    if (!rest.startsWith("/auth/")) {
      const refused = await guard(addr, 60_000).then(() => undefined, (e: Error) => e.message);
      // A health check says so plainly; a call or a list reads it as the refusal it is.
      if (refused) return rest === "/healthz" ? json(res, 503, { ok: false, detail: refused }) : refusedAnswer(req, res, refused);
    }
    req.url = rest + (req.url?.includes("?") ? req.url.slice(req.url.indexOf("?")) : "");
    inst.proxy.emit("request", req, res);
  }

  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/healthz") return json(res, 200, { ok: true, connections: o.store.count() });
      if (path === "/discover" && req.method === "POST") return bearer(req, o.serviceKey) ? await discover(req, res) : void res.writeHead(401).end();
      const m = /^\/c\/([^/]+)(\/.*)$/.exec(path);
      if (m && ROUTE.test(m[1] as string)) return await connection(req, res, m[1] as string, m[2] as string);
      res.writeHead(404).end();
    } catch (err) {
      log.error({ err: String((err as Error).message).slice(0, 300), url: req.url?.split("?")[0] }, "request failed");
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
}
