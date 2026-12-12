import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Http, HttpOptions } from "../http/index.ts";
import { authRoutes, type AuthDeps } from "./auth-routes.ts";
import { boardGate, SECURITY_HEADERS, type Gate } from "./http.ts";
import type { AnyRoute } from "./route.ts";

export type BoardMountDeps = Omit<AuthDeps, "origin"> & {
  // The board's public origin (the https name, or http://localhost:3121 in local exposure); absent, the listener's own.
  origin?: string;
  // Every other task's routes, beside sign-in's.
  routes?: AnyRoute[];
};

// What a Board route's body may be unless the route says.
const BODY_MAX = 1024 * 1024;

/**
 * The page may frame its own host name on any port: the module door (Primer's server) is at the board's host on its own port,
 * and the Studio's Plan pane shows a plan's document there. Only a plain DNS name or IPv4 address is put in the policy.
 */
function pageCsp(req: Request): string {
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

/** The listener options the Board needs: its headers on static files and on the listener's 404. */
export function boardListen(o: HttpOptions): HttpOptions {
  return { ...o, headers: { ...SECURITY_HEADERS, ...o.headers }, pageHeaders: (req) => ({ ...(o.pageHeaders?.(req) ?? {}), "content-security-policy": pageCsp(req) }) };
}

/** Board routes on a listener, each behind the gate with its own bounds. */
export function mountRoutes(http: Http, g: Gate, routes: AnyRoute[]): void {
  const gate = boardGate(g);
  for (const r of routes) http.route(r.method, r.path, gate(r), { json: true, maxBody: r.maxBody ?? BODY_MAX, ...(r.seconds === undefined ? {} : { seconds: r.seconds }) });
}

/** The Board on the kernel's one listener: each of its routes, sign-in's and the owner MCP's OAuth server's among them. Answers the routes it mounted. */
export function mountBoard(http: Http, d: BoardMountDeps): AnyRoute[] {
  const origin = d.origin ?? http.url;
  const login = async () => ((await d.store.tx((tx) => d.login(tx, d.ws))).oidc ? ("oidc" as const) : ("password" as const));
  const routes = [...authRoutes({ ...d, origin: () => origin }), ...(d.routes ?? [])];
  mountRoutes(http, { identity: d.identity, ws: d.ws, origin: () => origin, login }, routes);
  return routes;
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
