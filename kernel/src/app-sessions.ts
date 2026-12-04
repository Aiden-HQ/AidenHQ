// App sessions (docs/design/app-sessions.md): the owner's own Claude drives any running app end to end as an AidenHQ admin.
// The owner MCP's `app_session` mints one here for the admin behind its bearer, for one app and one role; its token then
// rides in X-AidenHQ-App-Session on every request the board relays (/mcp/apps/<app>/…) through the kernel to the gate,
// which checks it on the sign-in listener and proxies as for any visitor. The token is the credential: kept here only as its
// hash, never logged, and good only while the MCP sign-in it came from is (account still a ready admin, bearer not revoked
// or expired), at most an hour, for that app alone.
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

const APP_SESSION_HEADER = "x-aidenhq-app-session";
/** The made-up origin a session's browser names the app by (it never resolves: the client routes it to the board). */
const sessionOrigin = (app: string) => `https://${app}.app-session.invalid`;
const TTL_MS = 3600_000;
const APP = /^[a-z][a-z0-9-]{1,30}$/;
const CORE = ["admin", "member"];
const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

export class AppSessionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

interface Session { account: string; email: string; name: string; app: string; role: string; grant: string; resource: string; until: number }

interface AppSessionDeps {
  /** Whether the MCP bearer (by its hash) is still live for `resource` and its account a ready admin. */
  grantLive: (hash: string, resource: string) => Promise<boolean>;
  /** The apps apps-mcp serves on a port now (its apps.json, the gate's own list), by name. */
  apps: () => Promise<string[]>;
  /** An app's own roles (its manifest's); a manifest that can't be read has none. */
  roles: (app: string) => Promise<string[]>;
  log: (msg: string, o?: Record<string, unknown>) => void;
  now?: () => number;
}

export function createAppSessions(d: AppSessionDeps) {
  const now = d.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const hash = (t: string) => createHash("sha256").update(t).digest("base64url");
  return {
    /** A session for the MCP bearer's admin on `app` as `role` (default admin): its token, the origin to name it by, and when it ends. */
    async mint(i: { account: { id: string; email: string; name: string }; mcpToken: string; resource: string; expires: string; app: string; role?: string }) {
      if (!APP.test(i.app) || !(await d.apps()).includes(i.app)) throw new AppSessionError(404, `${i.app} isn't running an HTTP service: call apps for the names and their state`);
      const role = i.role ?? "admin";
      if (!CORE.includes(role) && !(await d.roles(i.app)).includes(role)) throw new AppSessionError(400, `role must be admin, member or one of ${i.app}'s own roles`);
      for (const [k, s] of sessions) if (s.until <= now()) sessions.delete(k);
      const token = `ahqs_${randomBytes(32).toString("base64url")}`;
      const until = Math.min(now() + TTL_MS, new Date(i.expires).getTime());
      sessions.set(hash(token), { account: i.account.id, email: i.account.email, name: i.account.name, app: i.app, role, grant: hash(i.mcpToken), resource: i.resource, until });
      d.log("app session minted", { account: i.account.id, app: i.app, role, until: new Date(until).toISOString() });
      return { token, origin: sessionOrigin(i.app), role, expires_at: new Date(until).toISOString() };
    },

    /** The gate's check of one request: who and as what, or null (unknown, ended, another app, or its MCP sign-in is gone). */
    async check(token: string, app: string): Promise<{ email: string; name: string; role: string; origin: string; until: number } | null> {
      const k = hash(token);
      const s = sessions.get(k);
      if (!s || s.app !== app) return null;
      if (s.until <= now() || !(await d.grantLive(s.grant, s.resource))) {
        sessions.delete(k);
        d.log("app session ended", { account: s.account, app: s.app });
        return null;
      }
      return { email: s.email, name: s.name, role: s.role, origin: sessionOrigin(s.app), until: s.until };
    },
  };
}

/**
 * The board's relay of one request to the gate as <app>.app-session.internal: the method, path, body and the browser's
 * headers as they came, minus the board's own key and anything AidenHQ-named but the session's token. The gate decides.
 */
export function relayToGate(gateUrl: string, req: IncomingMessage, res: ServerResponse, app: string, path: string) {
  const u = new URL(gateUrl);
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.includes(k) && k !== "authorization" && k !== "host" && (!k.startsWith("x-aidenhq-") || k === APP_SESSION_HEADER)) headers[k] = v;
  headers.host = `${app}.app-session.internal`;
  const up = request({ host: u.hostname, port: Number(u.port) || 80, method: req.method, path, headers }, (r) => {
    const h = { ...r.headers };
    for (const k of HOP) delete h[k];
    res.writeHead(r.statusCode ?? 502, h);
    r.pipe(res);
    // An answer cut off upstream is cut off here too, never ended as if whole.
    r.on("aborted", () => res.destroy());
  });
  // The client gone (a closed stream, a closed page): the upstream request goes too.
  res.on("close", () => { if (!res.writableFinished) up.destroy(); });
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end(`the gate isn't reachable (${e.message})\n`);
    else res.destroy();
  });
  req.pipe(up);
}
