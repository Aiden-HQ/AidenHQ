// The kernel's one HTTP listener: modules register routes on it (sign-in now, webhooks in phase 4). It binds loopback
// by default; the Board forwards the paths it serves on its own origin. Bodies are capped, and an unexpected error
// answers 500 without detail.

export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Http = {
  route(method: "GET" | "POST", pattern: string, h: Handler): void;
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY = 64 * 1024;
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

// While `held()` is true (a kernel started on a release that has not reopened) every path but these answers 503: no ingress
// door reaches a writer before the reopen row exists.
const ALWAYS_UP = new Set(["/live", "/ready"]);

export function startHttp(o: { port: number; hostname?: string; held?: () => boolean }): Http {
  const routes: Route[] = [];
  const server = Bun.serve({
    hostname: o.hostname ?? "127.0.0.1",
    port: o.port,
    maxRequestBodySize: MAX_BODY,
    async fetch(req) {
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
          return await r.h(req, params);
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
    route(method, pattern, h) {
      const parts = pattern.split("/");
      if (routes.some((r) => r.method === method && r.parts.join("/") === parts.join("/"))) throw new Error(`http: ${method} ${pattern} is already registered`);
      routes.push({ method, parts, h });
    },
    port,
    url: `http://${o.hostname ?? "127.0.0.1"}:${port}`,
    async stop() {
      await server.stop(true);
    },
  };
}
