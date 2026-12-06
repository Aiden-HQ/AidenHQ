// The kernel's one HTTP listener: modules register routes on it (sign-in now, webhooks in phase 4, the sandbox's box
// routes). It binds loopback by default; the Board forwards the paths it serves on its own origin. Each route's body is
// capped (64 KiB unless the route asks for more), and an unexpected error answers 500 without detail.

export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Method = "GET" | "POST" | "DELETE";
// `maxBody`: the route's body limit in bytes. `stream`: the answer may stay silent for long stretches (a model's
// reasoning), so the connection's idle timeout is off for it.
type RouteOpts = { maxBody?: number; stream?: boolean };
export type Http = {
  route(method: Method, pattern: string, h: Handler, o?: RouteOpts): void;
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY = 64 * 1024;
// The most any route may ask for: a box's model call (the launcher's own limit).
const SERVER_MAX = 32 * 1024 * 1024;
type Route = { method: string; parts: string[]; h: Handler; maxBody: number; stream: boolean };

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

// While `held()` is true (a kernel started on a release that has not reopened) every path but these answers 503: no ingress
// door reaches a writer before the reopen row exists.
const ALWAYS_UP = new Set(["/live", "/ready"]);

const tooLarge = (max: number) => new Response(`a request to this route is at most ${max} bytes`, { status: 413 });

// The request with its body held to `max`: a declared length is checked up front, a chunked body is read up to it.
async function capped(req: Request, max: number): Promise<Request | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null) return Number(declared) > max ? tooLarge(max) : req;
  if (!req.body) return req;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of req.body) {
    size += c.byteLength;
    if (size > max) return tooLarge(max);
    chunks.push(c);
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
}

export function startHttp(o: { port: number; hostname?: string; held?: () => boolean }): Http {
  const routes: Route[] = [];
  const server = Bun.serve({
    hostname: o.hostname ?? "127.0.0.1",
    port: o.port,
    maxRequestBodySize: SERVER_MAX,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (o.held?.() && !ALWAYS_UP.has(path)) return new Response("aidenhq-held", { status: 503 });
      for (const r of routes) {
        if (r.method !== req.method) continue;
        let params;
        try {
          params = match(r.parts, path);
        } catch {
          return new Response("bad path", { status: 400 });
        }
        if (!params) continue;
        try {
          const held = await capped(req, r.maxBody);
          if (held instanceof Response) return held;
          if (r.stream) srv.timeout(req, 0);
          return await r.h(held, params);
        } catch (err) {
          console.error(`http: ${req.method} ${path} failed`, err);
          return new Response("internal error", { status: 500 });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  const port = server.port ?? o.port;
  return {
    route(method, pattern, h, opts = {}) {
      const parts = pattern.split("/");
      if (routes.some((r) => r.method === method && r.parts.join("/") === parts.join("/"))) throw new Error(`http: ${method} ${pattern} is already registered`);
      const maxBody = opts.maxBody ?? MAX_BODY;
      if (maxBody > SERVER_MAX) throw new Error(`http: ${pattern} asks for ${maxBody} bytes, over the listener's ${SERVER_MAX}`);
      routes.push({ method, parts, h, maxBody, stream: opts.stream === true });
    },
    port,
    url: `http://${o.hostname ?? "127.0.0.1"}:${port}`,
    async stop() {
      await server.stop(true);
    },
  };
}
