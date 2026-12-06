import { startHttp, type Http, type HttpOptions } from "../http/index.ts";
import { authRoutes, type AuthDeps } from "./auth-routes.ts";
import { SECURITY_HEADERS, serveBoard } from "./http.ts";
import type { AnyRoute } from "./route.ts";

export type BoardHttpDeps = Omit<AuthDeps, "origin"> & {
  listen: HttpOptions;
  // The board's public origin (the https name, or http://localhost:3121 in local exposure); absent, the listener's own.
  origin?: string;
  // Every other task's routes, beside sign-in's.
  routes?: AnyRoute[];
};

// A task attachment: 25 MiB decoded, sent base64 inside JSON (4/3 of it, plus the fields).
const UPLOADS = { path: /^\/api\/tasks\/[^/]+\/attachments$/, maxBytes: 34 * 1024 * 1024 };
// Above their own deadlines: `ask` waits up to 50 s and a page's tool 60 s (through /mcp or the page route), a search's
// query embedding 30 s, and the OIDC provider's discovery and code exchange openid-client's 30 s.
const SLOW = [
  { path: /^\/mcp$/, seconds: 90 },
  { path: /^\/api\/pages\//, seconds: 90 },
  { path: /^\/api\/search$/, seconds: 45 },
  { path: /^\/(?:api\/sign-in\/oidc|auth\/oidc\/callback)$/, seconds: 45 },
];

/** The kernel's one listener serving the Board: the web, the API, the owner MCP's OAuth server and the sign-in callbacks. */
export function boardHttp(d: BoardHttpDeps): Http {
  let origin = d.origin;
  const own = () => {
    if (origin === undefined) throw new Error("board: the listener's origin is read before it listens");
    return origin;
  };
  const auth = authRoutes({ ...d, origin: own });
  const handler = serveBoard({ identity: d.identity, ws: d.ws, origin: own, late: auth.late, closed: auth.closed }, [...auth.routes, ...(d.routes ?? [])]);
  const http = startHttp({ ...d.listen, largeBodies: [UPLOADS, ...(d.listen.largeBodies ?? [])], slowPaths: [...SLOW, ...(d.listen.slowPaths ?? [])], headers: { ...SECURITY_HEADERS, ...d.listen.headers } }, handler);
  origin ??= http.url.origin;
  return http;
}
