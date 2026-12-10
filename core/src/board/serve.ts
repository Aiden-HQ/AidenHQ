import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Http, HttpOptions } from "../http/index.ts";
import { authRoutes, type AuthDeps } from "./auth-routes.ts";
import { UPLOAD_LIMITS } from "./build-kit.ts";
import { SECURITY_HEADERS, serveBoard } from "./http.ts";
import type { AnyRoute } from "./route.ts";

export type BoardMountDeps = Omit<AuthDeps, "origin"> & {
  // The board's public origin (the https name, or http://localhost:3121 in local exposure); absent, the listener's own.
  origin?: string;
  // Every other task's routes, beside sign-in's.
  routes?: AnyRoute[];
};

// A task attachment: 25 MiB decoded, sent base64 inside JSON (4/3 of it, plus the fields), by the Board or the owner MCP's attach_file.
const UPLOADS = { path: /^(?:\/api\/tasks\/[^/]+\/attachments|\/mcp)$/, maxBytes: 34 * 1024 * 1024 };
// A built module's folder sent as a .tar.gz to a one-time address (build_kit).
const FOLDERS = { path: /^\/mcp\/files\/[^/]+$/, maxBytes: UPLOAD_LIMITS.gz };
// Above their own deadlines: `ask` waits up to 50 s and a page's tool 60 s (through /mcp), a page's tool 320 s (the apps platform's
// deploy runs up to its connection's 300 s: a build wait, then the app's health and a rollback), a search's
// query embedding 30 s, and the OIDC provider's discovery and code exchange openid-client's 30 s.
const SLOW = [
  { path: /^\/mcp$/, seconds: 90 },
  { path: /^\/api\/pages\//, seconds: 320 },
  { path: /^\/api\/search$/, seconds: 45 },
  // An approval card's first read may wait on its summary model, which is bounded at 60 s.
  { path: /^\/api\/writes\/[^/]+$/, seconds: 70 },
  // An operator pause, resume or revoke-all waits on a vendor revoke (20 s each, in parallel) or a host call (60 s).
  { path: /^\/v1\/ops\//, seconds: 90 },
  // A channel test waits for the channel's own send, which a push service may take 15 s to accept.
  { path: /^\/api\/notify\/test$/, seconds: 90 },
  { path: /^\/(?:api\/sign-in\/oidc|auth\/oidc\/callback)$/, seconds: 45 },
  // A model sign-in's test call (90 s), a Library browse (90 s) and an install's two pinned git fetches (120 s each).
  { path: /^\/api\/connections\/[^/]+\/test$/, seconds: 100 },
  // A provider key's test call (90 s), and an owner-added connection's try, save and refresh (one vendor's tool list, 60 s).
  { path: /^\/api\/models\/providers\/[^/]+\/key$/, seconds: 100 },
  // First run's finish: OpenRouter's own key check (10 s) and the provider's test call (90 s) before the setup token closes.
  { path: /^\/v1\/firstrun\/finish$/, seconds: 120 },
  // A setup step's worker op (30 s).
  { path: /^\/api\/connections\/setup\/[^/]+$/, seconds: 40 },
  // A redirect step's return: its finish op (30 s), which may wait on the vendor (GitHub's App conversion).
  { path: /^\/api\/connections\/setup\/[^/]+\/finish\/[^/]+$/, seconds: 40 },
  { path: /^\/api\/connections\/added(?:\/try|\/[^/]+\/refresh)?$/, seconds: 100 },
  // An adapter's pairing: starting waits for the vendor's first step and signing out for its logout, each each up to 60 s after a 60 s session setup, behind a status read of the same size.
  { path: /^\/api\/connections\/[^/]+\/(?:connect|disconnect)$/, seconds: 250 },
  { path: /^\/api\/modules$/, seconds: 100 },
  { path: /^\/api\/library\/install$/, seconds: 255 },
  // Resolving a marketplace's branch is one bounded git fetch (120 s).
  { path: /^\/api\/marketplaces\/resolve$/, seconds: 125 },
  // A Retry re-runs the update review: two bounded checker calls (120 s each), then the updater starts it.
  { path: /^\/api\/settings\/updates\/(?:retry|now)$/, seconds: 255 },
];

/**
 * The page may frame its own host name on any port: the module door (Primer's server) is at the board's host on its own port,
 * and the Studio's Plan pane shows a plan's document there. Only a plain DNS name or IPv4 address is put in the policy.
 */
export function pageCsp(req: Request): string {
  const host = (() => {
    try {
      return new URL(req.url).hostname;
    } catch {
      return "";
    }
  })();
  const csp = SECURITY_HEADERS["content-security-policy"] ?? "";
  return /^[a-z0-9.-]+$/i.test(host) ? csp.replace("frame-src 'self'", `frame-src 'self' ${host}:*`) : csp;
}

/** The listener options the Board needs: its upload bound, its slow paths and its headers on static files. */
export function boardListen(o: HttpOptions): HttpOptions {
  return { ...o, largeBodies: [UPLOADS, FOLDERS, ...(o.largeBodies ?? [])], slowPaths: [...SLOW, ...(o.slowPaths ?? [])], headers: { ...SECURITY_HEADERS, ...o.headers }, pageHeaders: (req) => ({ ...(o.pageHeaders?.(req) ?? {}), "content-security-policy": pageCsp(req) }) };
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

/**
 * The web build's id: its entry script's hashed name as index.html names it (`/assets/index-<hash>.js`), which the page
 * reads from its own script too, so a deploy's new entry is the one value both compare. No readable index.html (a dev
 * server, a test) has no id. Read once at start: a deploy restarts the kernel.
 */
export function buildIdOf(webDir: string | undefined): string {
  if (!webDir) return "";
  try {
    const html = readFileSync(join(webDir, "index.html"), "utf8");
    const src = /<script[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1] ?? "";
    return /\/assets\/([^/]+)$/.exec(src)?.[1] ?? "";
  } catch {
    return "";
  }
}
