import { normalize, resolve, sep } from "node:path";

export type HttpOptions = {
  port: number;
  hostname: string;
  // The built web (`core/web/dist`); absent or unbuilt, only the handler answers.
  webDir?: string;
  // Request bodies above this many bytes are refused before the handler reads them.
  maxBodyBytes?: number;
  // Paths that take a larger body (uploads), each with its own bound.
  largeBodies?: { path: RegExp; maxBytes: number }[];
  // Seconds a quiet connection is kept (Bun's default 10); an event stream is never cut for being quiet.
  idleTimeout?: number;
  // Paths whose handler may take longer than the idle cut, each with the seconds it may take (Bun allows up to 255).
  slowPaths?: { path: RegExp; seconds: number }[];
  // Added to every static file's response (the handler sets its own).
  headers?: Record<string, string>;
};
export type Http = { url: URL; stop(): Promise<void> };
export type Handler = (req: Request) => Promise<Response>;

const MAX_BODY = 1024 * 1024;
const NOT_STATIC = /^\/(?:api|v1|mcp|oauth2|\.well-known|c)\//;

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
  const small = o.maxBodyBytes ?? MAX_BODY;
  const large = o.largeBodies ?? [];
  const slow = o.slowPaths ?? [];
  const server = Bun.serve({
    port: o.port,
    hostname: o.hostname,
    maxRequestBodySize: Math.max(small, ...large.map((l) => l.maxBytes)),
    ...(o.idleTimeout === undefined ? {} : { idleTimeout: o.idleTimeout }),
    async fetch(req, srv) {
      try {
        const path = new URL(req.url).pathname;
        // Set before the handler runs: the idle cut also counts while a reply is being worked out.
        const seconds = slow.find((l) => l.path.test(path))?.seconds;
        if (seconds !== undefined) srv.timeout(req, seconds);
        const bounded = await within(req, large.find((l) => l.path.test(path))?.maxBytes ?? small);
        if (!bounded) return Response.json({ code: "too_large", why: "the request body is too large" }, { status: 413 });
        const res = (await asset(bounded)) ?? (await handler(bounded));
        // Its own pings keep it alive; the listener's idle cut would end it before the first.
        if (res.headers.get("content-type")?.startsWith("text/event-stream")) srv.timeout(req, 0);
        return res;
      } catch (err) {
        console.error("http: request failed", err instanceof Error ? err.message : err);
        return Response.json({ code: "internal", why: "the kernel failed to answer" }, { status: 500 });
      }
    },
  });
  return { url: server.url, stop: () => server.stop(true) };
}
