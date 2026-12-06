import { normalize, resolve, sep } from "node:path";

// The kernel's one HTTP listener (one origin): modules register routes on it (sign-in, webhooks), then the web's static
// files answer, then the Board's handler takes everything else. It binds loopback by default. Bodies are capped per
// path, and an unexpected error answers 500 without detail.

export type HttpOptions = {
  port: number;
  hostname?: string;
  // The built web (`core/web/dist`); absent or unbuilt, only routes and the fallback answer.
  webDir?: string;
  // Request bodies above this many bytes are refused before a handler reads them.
  maxBodyBytes?: number;
  // Paths that take a larger body (uploads), each with its own bound.
  largeBodies?: { path: RegExp; maxBytes: number }[];
  // Seconds a quiet connection is kept (Bun's default 10); an event stream is never cut for being quiet.
  idleTimeout?: number;
  // Paths whose handler may take longer than the idle cut, each with the seconds it may take (Bun allows up to 255).
  slowPaths?: { path: RegExp; seconds: number }[];
  // Added to every static file's response (handlers set their own).
  headers?: Record<string, string>;
};
export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Fallback = (req: Request) => Promise<Response>;
export type Http = {
  route(method: "GET" | "POST", pattern: string, h: Handler): void;
  // What answers a request no route or static file took; one per listener.
  fallback(h: Fallback): void;
  readonly port: number;
  // The listener's origin, e.g. `http://127.0.0.1:3121`.
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY = 1024 * 1024;
const NOT_STATIC = /^\/(?:api|v1|mcp|oauth2|\.well-known|c)\//;
type Route = { method: string; parts: string[]; h: Handler };

// `/c/:connection/auth/start`: a `:name` segment matches one non-empty path segment.
function match(parts: string[], path: string): Record<string, string> | undefined {
  const segs = path.split("/");
  if (segs.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, p] of parts.entries()) {
    const s = segs[i] ?? "";
    if (p.startsWith(":")) {
      if (!s) return undefined;
      params[p.slice(1)] = decodeURIComponent(s);
    } else if (p !== s) return undefined;
  }
  return params;
}

// The request with its body read up to `max` bytes, or undefined past it. A declared length is checked unread.
async function within(req: Request, max: number): Promise<Request | undefined> {
  const declared = req.headers.get("content-length");
  if (declared !== null) return Number(declared) <= max ? req : undefined;
  if (!req.body) return req;
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of req.body) {
    n += c.byteLength;
    if (n > max) return undefined;
    chunks.push(c);
  }
  return new Request(req, { body: Buffer.concat(chunks) });
}

export function startHttp(o: HttpOptions): Http {
  const routes: Route[] = [];
  let fallback: Fallback | undefined;
  const root = o.webDir ? resolve(o.webDir) : undefined;
  const asset = async (req: Request, path: string): Promise<Response | undefined> => {
    if (!root || (req.method !== "GET" && req.method !== "HEAD")) return undefined;
    if (NOT_STATIC.test(path) || path === "/mcp") return undefined;
    let file: string;
    try {
      file = resolve(root, `.${normalize(decodeURIComponent(path === "/" ? "/index.html" : path))}`);
    } catch {
      return undefined;
    }
    if (!file.startsWith(root + sep)) return undefined;
    const f = Bun.file(file);
    return (await f.exists()) ? new Response(f, { headers: o.headers ?? {} }) : undefined;
  };
  const routed = async (req: Request, path: string): Promise<Response | undefined> => {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      let params;
      try {
        params = match(r.parts, path);
      } catch {
        return new Response("bad path", { status: 400 });
      }
      if (params) return r.h(req, params);
    }
    return undefined;
  };
  const small = o.maxBodyBytes ?? MAX_BODY;
  const large = o.largeBodies ?? [];
  const slow = o.slowPaths ?? [];
  const hostname = o.hostname ?? "127.0.0.1";
  const server = Bun.serve({
    port: o.port,
    hostname,
    maxRequestBodySize: Math.max(small, ...large.map((l) => l.maxBytes)),
    ...(o.idleTimeout === undefined ? {} : { idleTimeout: o.idleTimeout }),
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      try {
        // Set before the handler runs: the idle cut also counts while a reply is being worked out.
        const seconds = slow.find((l) => l.path.test(path))?.seconds;
        if (seconds !== undefined) srv.timeout(req, seconds);
        const bounded = await within(req, large.find((l) => l.path.test(path))?.maxBytes ?? small);
        if (!bounded) return Response.json({ code: "too_large", why: "the request body is too large" }, { status: 413 });
        const res = (await routed(bounded, path)) ?? (await asset(bounded, path)) ?? (fallback ? await fallback(bounded) : new Response("not found", { status: 404 }));
        // Its own pings keep it alive; the listener's idle cut would end it before the first.
        if (res.headers.get("content-type")?.startsWith("text/event-stream")) srv.timeout(req, 0);
        return res;
      } catch (err) {
        console.error(`http: ${req.method} ${path} failed`, err instanceof Error ? err.message : err);
        return Response.json({ code: "internal", why: "the kernel failed to answer" }, { status: 500 });
      }
    },
  });
  const port = server.port ?? o.port;
  return {
    route(method, pattern, h) {
      const parts = pattern.split("/");
      if (routes.some((r) => r.method === method && r.parts.join("/") === parts.join("/"))) throw new Error(`http: ${method} ${pattern} is already registered`);
      routes.push({ method, parts, h });
    },
    fallback(h) {
      if (fallback) throw new Error("http: the fallback is already set");
      fallback = h;
    },
    port,
    url: server.url.origin,
    async stop() {
      await server.stop(true);
    },
  };
}
