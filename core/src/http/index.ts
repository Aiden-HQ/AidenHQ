// The kernel's one HTTP listener: modules register routes on it (sign-ins and source webhooks). It binds loopback by
// default; the Board forwards the paths it serves on its own origin. Each route caps its body (64 KiB unless it asks for
// more, up to 1 MB), and an unexpected error answers 500 without detail.

export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Http = {
  route(method: "GET" | "POST", pattern: string, h: Handler, o?: { maxBody?: number }): void;
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
};

const DEFAULT_BODY = 64 * 1024;
export const MAX_BODY = 1024 * 1024;
type Route = { method: string; parts: string[]; h: Handler; maxBody: number };

// The body read once and held to the route's cap; the handler gets a request carrying exactly those bytes.
async function capped(req: Request, maxBody: number): Promise<Request | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return req;
  if (Number(req.headers.get("content-length") ?? 0) > maxBody) return undefined;
  const body = await req.arrayBuffer();
  if (body.byteLength > maxBody) return undefined;
  return new Request(req.url, { method: req.method, headers: req.headers, body });
}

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

export function startHttp(o: { port: number; hostname?: string }): Http {
  const routes: Route[] = [];
  const server = Bun.serve({
    hostname: o.hostname ?? "127.0.0.1",
    port: o.port,
    maxRequestBodySize: MAX_BODY,
    async fetch(req) {
      const path = new URL(req.url).pathname;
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
          const sized = await capped(req, r.maxBody);
          if (!sized) return new Response("body too large", { status: 413 });
          return await r.h(sized, params);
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
    route(method, pattern, h, ro = {}) {
      const parts = pattern.split("/");
      if (routes.some((r) => r.method === method && r.parts.join("/") === parts.join("/"))) throw new Error(`http: ${method} ${pattern} is already registered`);
      const maxBody = ro.maxBody ?? DEFAULT_BODY;
      if (maxBody > MAX_BODY) throw new Error(`http: ${pattern} asks for a ${maxBody}-byte body, over the listener's ${MAX_BODY}`);
      routes.push({ method, parts, h, maxBody });
    },
    port,
    url: `http://${o.hostname ?? "127.0.0.1"}:${port}`,
    async stop() {
      await server.stop(true);
    },
  };
}
