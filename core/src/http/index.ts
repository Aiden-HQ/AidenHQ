import { join, normalize, resolve, sep } from "node:path";
import type { z } from "zod";
import { serverTiming } from "./timings.ts";
import { RELAY_LIMITS, relaySockets, type Relay, type RelayData, type RelayLimits } from "./relay.ts";
import { log } from "../kinds/index.ts";


/** A request's JSON body as its schema reads it; undefined when it isn't JSON or doesn't match. */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S> | undefined> {
  const r = schema.safeParse(await req.json().catch(() => undefined));
  return r.success ? r.data : undefined;
}

// The kernel's one HTTP listener (one origin): the Board, sign-in, webhooks and the sandbox's box routes register routes on
// it, then the web's static files answer, then a JSON 404. It binds loopback by default. A registered route's body is
// capped (64 KiB unless the route asks for more). An unexpected error answers 500 without detail.

export type HttpOptions = {
  port: number;
  hostname?: string;
  // While true (a kernel whose release has not reopened) every path but /live and /ready answers 503.
  held?: () => boolean;
  // The built web (`core/web/dist`); absent or unbuilt, only routes answer.
  webDir?: string;
  // Seconds a quiet connection is kept (Bun's default 10); an event stream is never cut for being quiet.
  idleTimeout?: number;
  // Added to every static file's response (handlers set their own).
  headers?: Record<string, string>;
  // Added to the web build's page (index.html) for the request that asked: what depends on the host the browser used.
  pageHeaders?: (req: Request) => Record<string, string>;
  // The relayed sockets' bounds, where a test needs smaller ones.
  relayLimits?: Partial<RelayLimits>;
};
export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
// `maxBody`: the route's body limit in bytes. `stream`: the answer may stay silent for long stretches (a model's
// reasoning), so the connection's idle timeout is off for it. `seconds`: the handler may take longer than the idle cut
// (Bun allows up to 255). `json`: a body over the limit or a path that can't be decoded answers in the Board's JSON shape.
type RouteOpts = { maxBody?: number; stream?: boolean; seconds?: number; json?: boolean };
export type Http = {
  route(method: Method, pattern: string, h: Handler, o?: RouteOpts): void;
  // A WebSocket upgrade at `pattern`: `open` decides, answering the refusal or what to relay the socket to.
  socket(pattern: string, open: SocketOpen): void;
  readonly port: number;
  // The listener's origin, e.g. `http://127.0.0.1:3121`.
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY = 64 * 1024;
// The listener's idle cut, which also counts while an answer is worked out. Bun's own 10 s is short of an ordinary read on a
// loaded host, where each retry runs the same read again.
const IDLE_S = 30;
// Bun counts the cut in ticks this long, so it may come this much before its time.
const TICK_S = 4;
// The most any registered route may ask for: an attachment sent base64 inside JSON (board/contract.ts UPLOAD_MAX).
const SERVER_MAX = 34 * 1024 * 1024;
const NOT_STATIC = /^\/(?:api|v1|mcp|oauth2|\.well-known|c)\//;
type Route = { method: string; parts: string[]; h: Handler; maxBody: number; stream: boolean; seconds?: number; json: boolean };
type SocketOpen = (req: Request, params: Record<string, string>) => Promise<Response | Relay>;

// `/c/:connection/auth/start`: a `:name` segment matches one non-empty path segment; a last `*` matches the rest of the path
// (one or more segments, kept encoded as sent) as `params["*"]`.
function match(parts: string[], path: string): Record<string, string> | undefined {
  const segs = path.split("/");
  const rest = parts.at(-1) === "*";
  if (rest ? segs.length < parts.length : segs.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, p] of parts.entries()) {
    const s = segs[i] ?? "";
    if (rest && i === parts.length - 1) {
      params["*"] = segs.slice(i).join("/");
      break;
    }
    if (p.startsWith(":")) {
      if (!s) return undefined;
      params[p.slice(1)] = decodeURIComponent(s);
    } else if (p !== s) return undefined;
  }
  return params;
}

// While `held()` is true (a kernel started on a release that has not reopened) every path but these answers 503: no ingress
// door reaches a writer before the reopen row exists.
const ALWAYS_UP = new Set(["/live", "/ready"]);

// What a browser sees while the kernel is held: the page checks /ready every 3 s (a side-effect-free read) to see whether the Board is back and reloads when it is,
// and after 90 s stops and offers a Reload button. Colours meet WCAG AA in light and dark.
const UPDATING_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AidenHQ is updating</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#4d4d4d;--btn:#1f4fd8}@media(prefers-color-scheme:dark){:root{--bg:#121212;--fg:#f2f2f2;--muted:#b8b8b8;--btn:#8fb0ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:24px;box-sizing:border-box}
main{max-width:28rem}h1{font-size:1.25rem;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}
button{font:inherit;padding:8px 16px;border-radius:6px;border:2px solid var(--btn);background:var(--btn);color:var(--bg);cursor:pointer}[hidden]{display:none}</style></head>
<body><main role="status"><h1>AidenHQ is updating</h1><p id="wait">This page reloads by itself when the Board is back.</p>
<p id="gone" hidden>This is taking longer than usual.</p><button id="reload" hidden onclick="location.reload()">Reload</button></main>
<script>var t=Date.now(),h=setInterval(function(){if(Date.now()-t>90000){clearInterval(h);wait.hidden=true;gone.hidden=false;reload.hidden=false;return}
fetch("/ready",{cache:"no-store"}).then(function(r){if(r.ok)location.reload()},function(){})},3000)</script></body></html>`;

/** The answer while held: a page for a browser navigation, the refusal shape for the Board's own calls, plain text otherwise. */
const heldAnswer = (req: Request): Response => {
  const accept = req.headers.get("accept") ?? "";
  const headers = { "retry-after": "3", "cache-control": "no-store" };
  if ((req.method === "GET" || req.method === "HEAD") && accept.includes("text/html")) return new Response(UPDATING_PAGE, { status: 503, headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
  if (accept.includes("application/json")) return Response.json({ code: "updating", why: "AidenHQ is updating" }, { status: 503, headers });
  return new Response("aidenhq-held", { status: 503, headers });
};

const tooLarge = (max: number, json: boolean) =>
  json ? Response.json({ code: "too_large", why: "the request body is too large" }, { status: 413 }) : new Response(`a request to this route is at most ${max} bytes`, { status: 413 });

// The request with its body held to `max`: a declared length is checked up front, a chunked body is read up to it.
async function capped(req: Request, max: number, json: boolean): Promise<Request | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null) return Number(declared) > max ? tooLarge(max, json) : req;
  if (!req.body) return req;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of req.body) {
    size += c.byteLength;
    if (size > max) return tooLarge(max, json);
    chunks.push(c);
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body: Buffer.concat(chunks), signal: req.signal });
}

// `Server-Timing` on the answer; a response whose headers are fixed (a redirect, a fetched one) is copied first.
function stamp(res: Response, value: string): Response {
  try {
    res.headers.set("server-timing", value);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set("server-timing", value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function startHttp(o: HttpOptions): Http {
  const routes: Route[] = [];
  const sockets: { parts: string[]; open: SocketOpen }[] = [];
  const root = o.webDir ? resolve(o.webDir) : undefined;
  const asset = async (req: Request, path: string): Promise<Response | undefined> => {
    if (!root || (req.method !== "GET" && req.method !== "HEAD")) return undefined;
    if (NOT_STATIC.test(path) || path === "/mcp") return undefined;
    let file: string;
    try {
      file = resolve(root, `.${normalize(decodeURIComponent(path === "/" || path === "/setup" ? "/index.html" : path))}`);
    } catch {
      return undefined;
    }
    if (!file.startsWith(root + sep)) return undefined;
    const f = Bun.file(file);
    if (!(await f.exists())) return undefined;
    // The web's fingerprinted files never change under their name; every other file (the page, the service worker) is checked again each
    // time, which costs a 304 because Bun adds no validators to a file response.
    const etag = `W/"${f.size.toString(36)}-${Math.floor(f.lastModified).toString(36)}"`;
    const headers = { ...(o.headers ?? {}), ...(file === join(root, "index.html") ? (o.pageHeaders?.(req) ?? {}) : {}), "cache-control": file.startsWith(join(root, "assets") + sep) ? "public, max-age=31536000, immutable" : "no-cache", etag };
    return req.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers }) : new Response(f, { headers });
  };
  const notFound = () => Response.json({ code: "not_found", why: "no such route" }, { status: 404, headers: { ...(o.headers ?? {}), "cache-control": "no-store" } });
  const hostname = o.hostname ?? "127.0.0.1";
  // The answer and the route template it matched (a label from the route tables, never from the path).
  // No response: the request became a socket.
  const answer = async (req: Request, srv: Bun.Server<RelayData>): Promise<{ res: Response | undefined; label: string }> => {
    const path = new URL(req.url).pathname;
    if (o.held?.() && !ALWAYS_UP.has(path)) return { res: heldAnswer(req), label: "other" };
    try {
      if (req.method === "GET" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        for (const s of sockets) {
          const params = match(s.parts, path);
          if (!params) continue;
          const label = `SOCKET ${s.parts.join("/")}`;
          const to = await s.open(req, params);
          if (to instanceof Response) return { res: to, label };
          return { res: srv.upgrade(req, { data: { relay: to } }) ? undefined : new Response("not a WebSocket request", { status: 400 }), label };
        }
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        let params;
        try {
          params = match(r.parts, path);
        } catch {
          // A JSON route's path that can't be decoded is no match, as the Board's own matcher answered it.
          if (r.json) continue;
          return { res: new Response("bad path", { status: 400 }), label: "other" };
        }
        if (!params) continue;
        const label = `${r.method} ${r.parts.join("/")}`;
        // Set before the handler runs: the idle cut also counts while a reply is being worked out.
        if (r.seconds !== undefined) srv.timeout(req, r.seconds);
        const held = await capped(req, r.maxBody, r.json);
        if (held instanceof Response) return { res: held, label };
        if (r.stream) srv.timeout(req, 0);
        // Bun tells only its console of a cut, so it is counted here, as it happens: the handler may never end. A caller that
        // leaves before the cut was due is its own doing.
        const at = performance.now();
        const gone = () => {
          const s = (performance.now() - at) / 1000;
          if (s >= (r.seconds ?? idle) - TICK_S) log("error", "http", `${label} got no answer: the connection closed after ${Math.round(s)} s`);
        };
        if (!r.stream && (r.seconds ?? idle) > 0) req.signal.addEventListener("abort", gone, { once: true });
        let res: Response;
        try {
          res = await r.h(held, params);
        } finally {
          req.signal.removeEventListener("abort", gone);
        }
        // Its own pings keep it alive; the listener's idle cut would end it before the first.
        if (res.headers.get("content-type")?.startsWith("text/event-stream")) srv.timeout(req, 0);
        return { res, label };
      }
      const file = await asset(req, path);
      return { res: file ?? notFound(), label: file ? "static" : "other" };
    } catch (err) {
      // A one-time address carries its credential in the path (`/mcp/files/<token>`): the log never holds it.
      log("error", "http", `${req.method} ${path.replace(/^(\/mcp\/files\/).+/, "$1<token>")} failed`, err);
      return { res: Response.json({ code: "internal", why: "the kernel failed to answer" }, { status: 500 }), label: "other" };
    }
  };
  const idle = o.idleTimeout ?? IDLE_S;
  const server = Bun.serve({
    port: o.port,
    hostname,
    maxRequestBodySize: SERVER_MAX,
    idleTimeout: idle,
    websocket: relaySockets({ ...RELAY_LIMITS, ...o.relayLimits }),
    async fetch(req, srv) {
      const started = performance.now();
      const { res, label } = await answer(req, srv);
      const ms = performance.now() - started;
      return res && stamp(res, serverTiming(ms, label));
    },
  });
  const port = server.port ?? o.port;
  return {
    route(method, pattern, h, opts = {}) {
      const parts = pattern.split("/");
      if (routes.some((r) => r.method === method && r.parts.join("/") === parts.join("/"))) throw new Error(`http: ${method} ${pattern} is already registered`);
      const maxBody = opts.maxBody ?? MAX_BODY;
      if (maxBody > SERVER_MAX) throw new Error(`http: ${pattern} asks for ${maxBody} bytes, over the listener's ${SERVER_MAX}`);
      routes.push({ method, parts, h, maxBody, stream: opts.stream === true, json: opts.json === true, ...(opts.seconds === undefined ? {} : { seconds: opts.seconds }) });
    },
    socket(pattern, open) {
      const parts = pattern.split("/");
      if (sockets.some((s) => s.parts.join("/") === pattern)) throw new Error(`http: the socket ${pattern} is already registered`);
      sockets.push({ parts, open });
    },
    port,
    url: server.url.origin,
    async stop() {
      await server.stop(true);
    },
  };
}
