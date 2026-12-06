import type { Http, HttpOptions } from "../http/index.ts";
import { authRoutes, type AuthDeps } from "./auth-routes.ts";
import { SECURITY_HEADERS, serveBoard } from "./http.ts";
import type { AnyRoute } from "./route.ts";

export type BoardMountDeps = Omit<AuthDeps, "origin"> & {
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
  // A model sign-in's test call (90 s), a Library browse (90 s) and an install's two pinned git fetches (120 s each).
  { path: /^\/api\/connections\/[^/]+\/test$/, seconds: 100 },
  // A provider key's test call (90 s), and an owner-added connection's try, save and refresh (one vendor's tool list, 60 s).
  { path: /^\/api\/models\/providers\/[^/]+\/key$/, seconds: 100 },
  // A setup step's worker op (30 s).
  { path: /^\/api\/connections\/setup\/[^/]+$/, seconds: 40 },
  { path: /^\/api\/connections\/added(?:\/try|\/[^/]+\/refresh)?$/, seconds: 100 },
  { path: /^\/api\/modules$/, seconds: 100 },
  { path: /^\/api\/library\/install$/, seconds: 255 },
];

/** The listener options the Board needs: its upload bound, its slow paths and its headers on static files. */
export function boardListen(o: HttpOptions): HttpOptions {
  return { ...o, largeBodies: [UPLOADS, ...(o.largeBodies ?? [])], slowPaths: [...SLOW, ...(o.slowPaths ?? [])], headers: { ...SECURITY_HEADERS, ...o.headers } };
}

/** The Board on the kernel's one listener: the API, the owner MCP's OAuth server and OIDC answer what no route took. */
export function mountBoard(http: Http, d: BoardMountDeps): void {
  const origin = d.origin ?? http.url;
  const auth = authRoutes({ ...d, origin: () => origin });
  const seen = new Set<string>();
  for (const r of [...auth.routes, ...(d.routes ?? [])]) {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) throw new Error(`board: ${k} is served twice`);
    seen.add(k);
  }
  http.catchAll(serveBoard({ identity: d.identity, ws: d.ws, origin: () => origin, closed: auth.closed }, [...auth.routes, ...(d.routes ?? [])]));
}
