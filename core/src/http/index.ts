import { normalize, resolve, sep } from "node:path";

export type HttpOptions = {
  port: number;
  hostname: string;
  // The built web (`core/web/dist`); absent or unbuilt, only the handler answers.
  webDir?: string;
  // Request bodies above this many bytes are refused before the handler reads them.
  maxBodyBytes?: number;
  // Added to every static file's response (the handler sets its own).
  headers?: Record<string, string>;
};
export type Http = { url: URL; stop(): Promise<void> };
export type Handler = (req: Request) => Promise<Response>;

const MAX_BODY = 1024 * 1024;
const NOT_STATIC = /^\/(?:api|v1|mcp|oauth2|\.well-known|c)\//;

// The kernel's one listener: the web's static files first (`index.html` for `/`), then the handler for everything else.
export function startHttp(o: HttpOptions, handler: Handler): Http {
  const root = o.webDir ? resolve(o.webDir) : undefined;
  const asset = async (req: Request): Promise<Response | undefined> => {
    if (!root || (req.method !== "GET" && req.method !== "HEAD")) return undefined;
    const path = new URL(req.url).pathname;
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
  const server = Bun.serve({
    port: o.port,
    hostname: o.hostname,
    maxRequestBodySize: o.maxBodyBytes ?? MAX_BODY,
    async fetch(req) {
      try {
        return (await asset(req)) ?? (await handler(req));
      } catch (err) {
        console.error("http: request failed", err instanceof Error ? err.message : err);
        return Response.json({ code: "internal", why: "the kernel failed to answer" }, { status: 500 });
      }
    },
  });
  return { url: server.url, stop: () => server.stop(true) };
}
