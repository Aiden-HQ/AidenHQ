// The apps gate (phase 3b Task 9; ported from the legacy modules/apps-platform/gate). Two doors, told apart by listener and by
// the peer's network, never by Host or path:
// - the visitor door (:3130, Caddy's only target for app hosts): a Host from the kernel's route table names the app; the visitor
//   signs in (Cloudflare Access, a front door's header JWT, or an owner or member session handed over from the Board); the
//   kernel resolves their role (blocked: 403); the app at its launcher address gets X-AidenHQ-Identity. A peer from the app
//   network pool is refused here, and /apps/v1/* never passes, so no app reaches another app or the kernel through it.
// - the app door (:3131, reached only from an app network): /apps/v1/* to the kernel with the app's own Authorization and the
//   gate secret, and nothing else. The kernel's app caller route checks the app's token (core/src/modhost/apps.ts).
// On Kubernetes (`GATE_POOL=policy`) the chart's NetworkPolicies tell the callers apart (the Gateway on 3130, app pods on 3131, the
// canary's browser on 3132) and an app answers at its generation's Service name (`app--…:port`).
// App sessions (<app>.app-session.internal, relayed by the kernel for the owner's own Claude, or for a box's read-only session)
// carry X-AidenHQ-App-Session, which the kernel checks for that app; a box's session reads only, as the identity the kernel signed. Every inbound identity header and auth cookie is stripped before an app sees anything.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { IDENTITY_HEADER, KeysUnavailable, mint, verifyFront, type FrontDoor, type Signer } from "./identity.ts";
import { GATE_HEADER, KernelUnavailable, type Kernel, type Mine, type Site, type Table } from "./kernel.ts";
import { cookieName, cookies, forwardable, proxyHttp, proxyUpgrade, refuseSocket, STRIP } from "./proxy.ts";

const APP_SESSION_HOST = /^([a-z0-9][a-z0-9-]{0,39})\.app-session\.internal$/;
const APP_SESSION_HEADER = "x-aidenhq-app-session";
const APP_SESSION_SHAPE = /^ahq[sb]_[A-Za-z0-9_-]{43}$/;
// The gate's own cookies on an app host, by its origin's scheme: on https, `__Host-` names (host-only, Secure); on a plain-http door
// (localhost, a LAN or tailnet address, where no certificate exists) the same names without the prefix, which a browser keeps only
// over https. Either way host-only and named apart from every Board cookie. One policy for setting, reading and clearing them.
// `state`: the handoff's browser binding (login CSRF): a random nonce set here and sent as `state`; the kernel binds the code to it.
type Jar = { session: string; state: string; secure: boolean };
const jarOf = (origin: string): Jar => {
  const secure = origin.startsWith("https:");
  const prefix = secure ? "__Host-" : "";
  return { session: `${prefix}aidenhq-gate.session`, state: `${prefix}aidenhq-gate.state`, secure };
};
export const SESSION_COOKIE = jarOf("https:").session;
const STATE = /^[0-9a-f]{32}$/;
/** A Set-Cookie of the jar's (`maxAge` 0 clears it). */
const setOf = (jar: Jar, name: string, value: string, maxAge?: number) => `${name}=${value}; Path=/;${maxAge === undefined ? "" : ` Max-Age=${maxAge};`}${jar.secure ? " Secure;" : ""} HttpOnly; SameSite=Lax`;
const clearOf = (name: string, jar: Jar) => setOf(jar, name, "", 0);
// Board and gate cookies (and a sign-in provider's): never to an app, and no app may set one.
const AUTH_COOKIE = /^(__secure-|__host-)?(better-auth\.|aidenhq-)/i;
const ENCODED = /%2e|%2f|%5c|\\/i;
const LIVE = "/.aidenhq/live";
const DOOR_ASK = "/.aidenhq/door-ask";
const OPAQUE_SHAPE = /^[A-Za-z0-9._~+/=-]{16,1024}$/;

/** The app pool (`a.b.0.0/16`), or `policy` on Kubernetes: there NetworkPolicies decide which pods reach each door, and apps
 * answer at their Service names. */
export type Pool = { a: number; b: number } | "policy";
/** LAUNCHER_APP_POOL's `a.b.0.0/16`: the launcher gives every app network a /28 from it. `policy`: the Kubernetes host's gate. */
export function parsePool(v: string): Pool {
  if (v === "policy") return "policy";
  const m = /^(\d{1,3})\.(\d{1,3})\.0\.0\/16$/.exec(v);
  if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) throw new Error(`"${v}" is not an a.b.0.0/16 pool`);
  return { a: Number(m[1]), b: Number(m[2]) };
}
const inPool = (ip: string, p: Pool) => {
  if (p === "policy") return false;
  const v = ip.replace(/^::ffff:/, "");
  return isIPv4(v) && v.startsWith(`${p.a}.${p.b}.`);
};
/** The canary range: the top /20 of the app pool (`a.b.240.0/20`), the launcher's per-run canary networks, never an app's. */
export const inCanary = (ip: string, p: Pool) => {
  if (p === "policy") return false;
  const v = ip.replace(/^::ffff:/, "");
  return isIPv4(v) && v.startsWith(`${p.a}.${p.b}.`) && Number(v.split(".")[2]) >= 240;
};
/** An app's address (`ip:port`) only when it lies inside the pool: the gate is never pointed at the host or a core service. */
// The module door's service: its derived name on a module's network (`aidenhq-<module>-<service>-<hash>`), which the gate joins.
const SERVICE_ADDRESS = /^(aidenhq-[a-z0-9_-]{1,60}):(\d{1,5})$/;
// An app generation's Service on Kubernetes (core/src/kube/apps.ts): a prefix no core or module service takes.
const APP_SERVICE = /^(app--[a-z0-9-]{1,58}):(\d{1,5})$/;
export function target(address: string | null, p: Pool, o: { service?: boolean } = {}): { host: string; port: number } | undefined {
  const svc = o.service && address ? SERVICE_ADDRESS.exec(address) : null;
  if (svc?.[1]) return Number(svc[2]) >= 1 && Number(svc[2]) <= 65535 ? { host: svc[1], port: Number(svc[2]) } : undefined;
  if (p === "policy") {
    const a = address ? APP_SERVICE.exec(address) : null;
    return a?.[1] && Number(a[2]) >= 1 && Number(a[2]) <= 65535 ? { host: a[1], port: Number(a[2]) } : undefined;
  }
  const m = address ? /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(address) : null;
  if (!m?.[1] || !inPool(m[1], p)) return undefined;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { host: m[1], port } : undefined;
}

export const hostOf = (req: IncomingMessage) => String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
const peerOf = (req: IncomingMessage) => req.socket.remoteAddress ?? "";
/** The one session cookie of `name`, or "" when the request carries none or several. */
const cookieValue = (req: IncomingMessage, name: string) => {
  const found = cookies(req).filter((c) => cookieName(c) === name);
  return found.length === 1 ? (found[0] ?? "").slice(name.length + 1).trim() : "";
};
/** A same-host path to send a visitor back to, or "/". */
export const localPath = (p: unknown) => {
  if (typeof p !== "string" || /[\x00-\x20\x7f\\]/.test(p)) return "/";
  try {
    const u = new URL(p, "https://x");
    const out = u.pathname + u.search + u.hash;
    // `//host` would be another origin once the browser reads the Location.
    return u.origin === "https://x" && !out.startsWith("//") ? out : "/";
  } catch {
    return "/";
  }
};
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
/** Same-origin for a state-changing request or an upgrade: the exact origin of this host, else Sec-Fetch-Site. Sibling app hosts are same-site. */
export function sameOrigin(req: IncomingMessage, origin: string) {
  const o = req.headers.origin;
  if (o !== undefined) return o === origin;
  return req.headers["sec-fetch-site"] === "same-origin";
}
/** An app's Cache-Control made private: `public`, `private` and `s-maxage` go, a bare `private` leads, the rest is kept. */
const privateCache = (v: string | undefined) =>
  ["private", ...(String(v ?? "").match(/(?:[^,"]|"[^"]*")+/g) ?? []).map((d) => d.trim()).filter((d) => d && !["public", "private", "s-maxage"].includes((d.split("=")[0] ?? "").trim().toLowerCase()))].join(", ");
/** A Set-Cookie without any Domain attribute: host-only, so no app's cookie reaches a sibling host. */
const hostOnly = (c: string) => c.replace(/;\s*domain\s*=[^;]*/gi, "");
/** The app's own Set-Cookies: never an auth cookie, always host-only. */
const appCookies = (v: string | string[] | undefined) => [v ?? []].flat().filter((c) => !AUTH_COOKIE.test(cookieName(c))).map(hostOnly);
/** Under the gate's own `/.<name>` prefix, judged on the normalised path; an encoded spelling counts too (and is refused). */
const under = (norm: URL, raw: string, name: string) =>
  norm.pathname === `/.${name}` || norm.pathname.startsWith(`/.${name}/`) || new RegExp(`(^|/)(\\.|%2e)${name}([/\\\\]|%2f|%5c|$)`, "i").test(raw);

/** The request headers an app sees: no inbound identity, no front-door token, no auth cookie; the gate's token and forwarding. */
export function upstreamHeaders(req: IncomingMessage, token: string, o: { upgrade: boolean; strip?: string; proto: string; host: string }): OutgoingHttpHeaders {
  const h = forwardable(req.headers, o.upgrade);
  for (const k of Object.keys(h)) if (STRIP.test(k) || k === o.strip || k === "x-forwarded-host" || k === "x-forwarded-proto" || k === "x-forwarded-for") delete h[k];
  const kept = cookies(req).filter((c) => cookieName(c).toLowerCase() !== "cf_authorization" && !AUTH_COOKIE.test(cookieName(c)));
  if (kept.length) h.cookie = kept.join("; ");
  else delete h.cookie;
  return { ...h, host: o.host, [IDENTITY_HEADER]: token, "x-forwarded-proto": o.proto, "x-forwarded-host": o.host };
}

/**
 * A response's framing opened to `origins` as well as itself: its frame-ancestors gains them (one that says 'none' stays shut),
 * or the page gets `frame-ancestors 'self' <origins>` when it set none. X-Frame-Options goes: it can't name another origin.
 */
export function framedBy(h: IncomingHttpHeaders, origins: string[]) {
  const csp = [h["content-security-policy"] ?? []].flat().join(", ");
  if (/(^|[;,])\s*frame-ancestors[^;,]*'none'/i.test(csp)) return;
  const own = /((?:^|[;,])\s*frame-ancestors\b[^;,]*)/i;
  h["content-security-policy"] = own.test(csp) ? csp.replace(own, `$1 ${origins.join(" ")}`) : `${csp ? `${csp}; ` : ""}frame-ancestors 'self' ${origins.join(" ")}`;
  delete h["x-frame-options"];
}

/** The kernel's app caller namespace, as any server behind the gate would normalise the path (or a path that won't parse). */
const callerPath = (url: string) => {
  try {
    const p = new URL(`http://gate${url.startsWith("/") ? url : `/${url}`}`).pathname;
    return p === "/apps/v1" || p.startsWith("/apps/v1/");
  } catch {
    return true;
  }
};

type Refusal = { status: number; msg: string; location?: string; cookies?: string[] };
type Pass = { app: string; role: string; at: { host: string; port: number }; token: string; host: string; proto: string; strip?: string; frame?: string[] };
type Intake = { op: "new" | "one" | "mine"; id?: string; who: { host: string; session: string } | { host: string; email: string } };
type Access = { who: { host: string; session: string } | { host: string; email: string }; write: boolean };
type Decision = { refuse: Refusal } | { mine: Mine } | { access: Access } | { handoff: URLSearchParams; jar: Jar } | { signOut: string; jar: Jar } | { intake: Intake } | { pass: Pass };
const ASK_ONE = /^\/\.aidenhq\/ask\/(req_[0-9a-f]{12})$/;
/** The gate's own intake paths on an app host: a visitor's ask or action, one of their own, and their own list. */
const intakeOf = (method: string, path: string): { op: Intake["op"]; id?: string } | undefined => {
  if (method === "POST" && path === "/.aidenhq/ask") return { op: "new" };
  const one = method === "GET" ? ASK_ONE.exec(path)?.[1] : undefined;
  if (one) return { op: "one", id: one };
  return method === "GET" && path === "/.aidenhq/requests" ? { op: "mine" } : undefined;
};
const INTAKE_BODY = 64 * 1024;
/** The JSON object a visitor posted (at most 64 KB), or undefined. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  // The whole body is read even when it is too big (and dropped): stopping early would reset the connection before the 400.
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    size += b.length;
    if (size <= INTAKE_BODY) chunks.push(b);
  }
  if (size > INTAKE_BODY) return undefined;
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : undefined;
  } catch {
    return undefined;
  }
}
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// The My apps page is the gate's own: no script, no frames, no referrer, never cached.
// `clear-site-data: "storage"`: a service worker or stored state an app left on this origin (a host an app once used) is dropped each time.
const PAGE = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "clear-site-data": '"storage"', "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
const ACCESS_PATH = "/access";
const FORM_MAX = 8 * 1024;
/** The My apps page: the apps this visitor may open, each with their role. */
function myAppsPage(m: Mine): string {
  const items = m.apps.map((a) => `<li><a href="https://${esc(a.host)}/">${esc(a.app)}</a> <span class="muted">${esc(a.role)}</span>${a.role === "admin" ? ` · <a class="muted" href="${ACCESS_PATH}?app=${encodeURIComponent(a.app)}">Access</a>` : ""}</li>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>My apps</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}a{color:inherit}.muted{color:#777;font-size:14px}</style></head><body><h1>My apps</h1><p>Signed in as ${esc(m.email)}.</p>${items ? `<ul>${items}</ul>` : "<p>No apps are shared with you yet.</p>"}</body></html>\n`;
}
const AccessPageBody = z.object({
  app: z.string(),
  host: z.string(),
  roles: z.array(z.object({ name: z.string(), meaning: z.string() })),
  default: z.string(),
  assignments: z.array(z.object({ email: z.string(), role: z.string(), set_by: z.string() })),
  log: z.array(z.object({ at: z.string(), subject: z.string(), before: z.string().nullable(), after: z.string().nullable(), by: z.string(), asked_by: z.string().nullable(), request_id: z.string().nullable() })),
});
type AccessPage = { app: string; host: string; roles: { name: string; meaning: string }[]; default: string; assignments: { email: string; role: string; set_by: string }[]; log: { at: string; subject: string; before: string | null; after: string | null; by: string; asked_by: string | null; request_id: string | null }[] };
/** A stored UTC instant on a page with no script: stated as UTC, the instant kept in `datetime`. */
const utc = (at: string) => { const t = Date.parse(at); return Number.isFinite(t) ? `<time datetime="${new Date(t).toISOString()}">${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC</time>` : ""; };
/** One app's Access page (its admins only): the roles, the default, who has which role, and the last changes. */
function accessPage(p: AccessPage): string {
  const app = esc(p.app);
  const hidden = `<input type="hidden" name="app" value="${app}">`;
  const options = (pick: string, omit: string[] = []) => p.roles.filter((r) => !omit.includes(r.name)).map((r) => `<option value="${esc(r.name)}"${r.name === pick ? " selected" : ""}>${esc(r.name)}</option>`).join("");
  const form = (action: string, inner: string) => `<form method="post" action="${ACCESS_PATH}"><input type="hidden" name="action" value="${action}">${hidden}${inner}</form>`;
  const row = (a: AccessPage["assignments"][number]) => `<tr><td>${esc(a.email)}</td><td>${form("role", `<input type="hidden" name="email" value="${esc(a.email)}"><select name="role">${options(a.role)}</select> <button>Save</button>`)}</td><td>${form("remove", `<input type="hidden" name="email" value="${esc(a.email)}"><button>Remove</button>`)}</td><td class="muted">${esc(a.set_by)}</td></tr>`;
  const change = (l: AccessPage["log"][number]) => `<tr><td class="muted">${utc(l.at)}</td><td>${esc(l.subject)}</td><td>${esc(l.before ?? "none")} → ${esc(l.after ?? "none")}</td><td class="muted">${esc(l.by)}${l.asked_by ? `, asked by ${esc(l.asked_by)}` : ""}${l.request_id ? ` (${esc(l.request_id)})` : ""}</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${app}: access</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}a{color:inherit}table{border-collapse:collapse;width:100%}td{padding:6px 8px 6px 0;vertical-align:middle}form{display:inline}.muted{color:#777;font-size:14px}input,select,button{font:inherit;padding:4px 8px}</style></head><body><p><a href="/">My apps</a> · <a href="https://${esc(p.host)}/">Open ${app}</a></p><h1>${app}: access</h1>
<h2>Default</h2><p class="muted">What someone with no role below gets. AidenHQ's owner is an admin of every app.</p>${form("default", `<select name="role">${options(p.default, ["admin"])}</select> <button>Save</button>`)}
<h2>People</h2>${form("role", `<input name="email" type="email" placeholder="Email" required> <select name="role">${options("member")}</select> <button>Set</button>`)}
<table>${p.assignments.map(row).join("")}</table>
<h2>Roles</h2><dl>${p.roles.map((r) => `<dt><b>${esc(r.name)}</b></dt><dd class="muted">${esc(r.meaning)}</dd>`).join("")}</dl>
<h2>Changes</h2><table>${p.log.map(change).join("") || `<tr><td class="muted">None yet.</td></tr>`}</table></body></html>\n`;
}
const no = (status: number, msg: string, extra: Omit<Refusal, "status" | "msg"> = {}): Decision => ({ refuse: { status, msg, ...extra } });
export type Log = (o: Record<string, unknown>) => void;

// `secret`: the gate secret, which the kernel's box relay sends with a box's session (`ahqb_`); absent, no box session passes.
export type GateDeps = { recheckMs?: number; kernel: Kernel; signer: () => Signer; pool: Pool; secret?: () => string; log?: Log; front?: (token: string, aud: string, f: FrontDoor) => Promise<string> };

/** The visitor door (:3130). */
export function createGate(d: GateDeps): Server {
  const log = d.log ?? ((o) => console.log(JSON.stringify(o)));
  const front = d.front ?? verifyFront;
  const signFor = async (app: string, who: { email: string; name: string; role: string }, idp: string) => mint(d.signer(), app, { ...who, idp });

  // The visitor's verified email from the front door the host needs (`login` access or header-jwt, or Access on a password host
  // with an aud), undefined when none is needed, or a refusal.
  async function frontEmail(req: IncomingMessage, t: Table, site: Site, host: string): Promise<{ email: string; idp: string } | Refusal | undefined> {
    if (site.door) return undefined; // a door is the owner's, always by session
    const jwt = t.login === "header-jwt";
    if (!jwt && t.login !== "access" && !site.aud) return undefined;
    const raw = jwt ? (t.identity ? req.headers[t.identity.header] : undefined) : req.headers["cf-access-jwt-assertion"];
    try {
      if (!site.aud) throw new Error("no aud for this host");
      if (typeof raw !== "string" || !raw) throw new Error("no token");
      const f: FrontDoor | undefined = jwt
        ? t.identity && { issuer: t.identity.issuer, jwksUrl: t.identity.jwks_url, alg: "ES256", ...(t.identity.auth_method ? { authMethod: t.identity.auth_method } : {}) }
        : t.access && { issuer: t.access.issuer, jwksUrl: t.access.certs_url, alg: "RS256" };
      if (!f) throw new Error(`no ${t.login} settings`);
      return { email: await front(raw, site.aud, f), idp: jwt ? "header-jwt" : "access" };
    } catch (e) {
      log({ msg: "denied", host, why: e instanceof Error ? e.message : String(e) });
      if (e instanceof KeysUnavailable) return { status: 503, msg: "unavailable: can't verify sign-ins right now" };
      return jwt ? { status: 401, msg: "unauthorized" } : { status: 403, msg: "forbidden" };
    }
  }

  async function authorize(req: IncomingMessage, upgrade: boolean): Promise<Decision> {
    const host = hostOf(req);
    const url = String(req.url ?? "");
    if (!url.startsWith("/")) return no(400, "bad request");
    const raw = url.split("?")[0] ?? "";
    let norm: URL;
    try {
      norm = new URL(`http://gate${url}`);
    } catch {
      return no(400, "bad request");
    }
    const read = req.method === "GET" || req.method === "HEAD";
    const t = await d.kernel.table();
    const sessionApp = APP_SESSION_HOST.exec(host)?.[1];
    if (sessionApp) return appSession(req, t, sessionApp, { norm, raw, read, upgrade });
    // The My apps host (setting my_apps) signs in like an app's host and lists apps instead of serving one; an app's host wins.
    const shared = Object.hasOwn(t.hosts, host) ? t.hosts[host] : undefined;
    const mine = !shared && t.my_apps?.host === host;
    const site: Site | undefined = shared ?? (mine && t.my_apps ? { app: "", origin: `https://${host}`, ...(t.my_apps.aud ? { aud: t.my_apps.aud } : {}) } : undefined);
    if (!site) return no(404, "not found");
    const origin = site.origin;
    const sessions = site.door === true || t.login === "password";
    const jar = jarOf(origin);

    const fe = await frontEmail(req, t, site, host);
    if (fe && "status" in fe) return { refuse: fe };

    if (under(norm, raw, "auth")) {
      if (ENCODED.test(raw)) return no(400, "bad request");
      if (!sessions || upgrade) return no(404, "not found");
      if (read && norm.pathname === "/.auth/handoff") return { handoff: norm.searchParams, jar };
      if (req.method === "POST" && norm.pathname === "/.auth/sign-out") return sameOrigin(req, origin) ? { signOut: t.signin, jar } : no(403, "forbidden: cross-origin");
      return no(404, "not found");
    }

    // No session yet: a page load goes to the Board to sign in (or straight back with a code); anything else is refused.
    const toSignIn = (clear: boolean): Decision => {
      if (upgrade || !read) return no(401, "sign in first", clear ? { cookies: [clearOf(jar.session, jar)] } : {});
      const state = randomBytes(16).toString("hex");
      const location = `${t.signin}/auth/app-handoff?${new URLSearchParams({ to: origin, state, next: url })}`;
      return no(302, "sign in", { location, cookies: [setOf(jar, jar.state, state, 300), ...(clear ? [clearOf(jar.session, jar)] : [])] });
    };
    const session = sessions ? cookieValue(req, jar.session) : "";
    if (sessions && !OPAQUE_SHAPE.test(session)) return toSignIn(false);
    if (!sessions && !fe) return no(503, "unavailable: misconfigured"); // access and header-jwt hosts always verify a token above
    const idp = sessions ? "password" : (fe?.idp ?? "access");
    const q = { host, ...(sessions ? { session } : { email: fe?.email ?? "" }) };
    if (mine) {
      const m = await d.kernel.mine(q);
      if ("status" in m) {
        log({ msg: "denied", host, why: m.why });
        return m.status === 401 && sessions ? toSignIn(true) : no(m.status, m.why);
      }
      if (upgrade) return no(404, "not found");
      // An app's Access page (its admins; the kernel checks): read, or a form post from exactly this origin.
      if (norm.pathname === ACCESS_PATH && !ENCODED.test(raw)) {
        if (!read && req.method !== "POST") return no(404, "not found");
        // Exactly this origin; a form post from a page that sends no referrer carries `Origin: null`, which only the browser's own
        // Sec-Fetch-Site (a header no page can set) says came from this origin.
        const o = req.headers.origin;
        if (!read && !(o === origin || (o === "null" && req.headers["sec-fetch-site"] === "same-origin"))) return no(403, "forbidden: cross-origin");
        return { access: { who: q, write: !read } };
      }
      // The list itself, read only: nothing else lives here, and the gate's own /.aidenhq paths are an app host's.
      return !read || norm.pathname !== "/" ? no(404, "not found") : { mine: m };
    }
    const who = await d.kernel.who({ ...q, idp });
    if ("status" in who) {
      log({ msg: "denied", host, why: who.why });
      if (who.status === 401 && sessions) return toSignIn(true);
      return no(who.status, who.why);
    }

    if (who.app !== site.app) return no(503, "unavailable: this host changed apps: reload");
    if (under(norm, raw, "aidenhq")) {
      // The gate's own paths on an app host: only the visitor's intake, and the kernel names the visitor, never the request's body.
      // The intake is the live app's, never a preview's (unreviewed code).
      const i = ENCODED.test(raw) || site.parent || site.module ? undefined : intakeOf(req.method ?? "", norm.pathname);
      if (!i || upgrade) return no(404, "not found");
      if (i.op === "new" && !sameOrigin(req, origin)) return no(403, "forbidden: cross-origin");
      return { intake: { ...i, who: sessions ? { host, session } : { host, email: fe?.email ?? "" } } };
    }
    if ((upgrade || !read) && !sameOrigin(req, origin)) return no(403, "forbidden: cross-origin");
    const at = Object.hasOwn(t.apps, site.app) ? target(t.apps[site.app]?.address ?? null, d.pool, { service: site.module === true }) : undefined;
    if (!at) return no(503, "unavailable: this app isn't running");
    return { pass: { app: site.app, role: who.role, at, token: await signFor(site.app, who, idp), host: new URL(origin).host, proto: new URL(origin).protocol.replace(":", ""), ...(t.identity ? { strip: t.identity.header } : {}), ...(site.frame?.length ? { frame: site.frame } : {}) } };
  }

  // <app>.app-session.internal: the owner's own Claude, relayed by the kernel; the session token names the person and role.
  async function appSession(req: IncomingMessage, t: Table, app: string, r: { norm: URL; raw: string; read: boolean; upgrade: boolean }): Promise<Decision> {
    const presented = req.headers[APP_SESSION_HEADER];
    if (typeof presented !== "string" || !APP_SESSION_SHAPE.test(presented)) return no(401, "unauthorized: no app session");
    // A box's session comes only through the kernel's box relay, which proves itself with the gate secret.
    const kernelSent = typeof req.headers[GATE_HEADER] === "string" && !!d.secret && safeEqual(String(req.headers[GATE_HEADER]), d.secret());
    if (presented.startsWith("ahqb_") && !kernelSent) return no(401, "unauthorized: no app session");
    const s = await d.kernel.appSession({ token: presented, app });
    if (!s) return no(401, "unauthorized: this app session has ended: call app_session again");
    if (under(r.norm, r.raw, "auth") || under(r.norm, r.raw, "aidenhq")) return no(404, "not found");
    if ("read_only" in s && (r.upgrade || !r.read)) return no(405, "read-only: this session may only GET and HEAD");
    if ((r.upgrade || !r.read) && req.headers.origin !== undefined && req.headers.origin !== s.origin) return no(403, "forbidden: cross-origin");
    const at = Object.hasOwn(t.apps, app) ? target(t.apps[app]?.address ?? null, d.pool) : undefined;
    if (!at) return no(404, "not found: the app isn't running");
    const origin = new URL(s.origin);
    const token = "read_only" in s ? s.identity : await signFor(app, s, "app-session");
    return { pass: { app, role: "read_only" in s ? "" : s.role, at, token, host: origin.host, proto: origin.protocol.replace(":", ""), ...(t.identity ? { strip: t.identity.header } : {}) } };
  }

  const plain = (res: ServerResponse, status: number, msg: string, headers: OutgoingHttpHeaders = {}) =>
    void res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", ...headers }).end(`${msg}\n`);

  async function handoff(req: IncomingMessage, res: ServerResponse, q: URLSearchParams, jar: Jar) {
    const code = q.get("code") ?? "";
    const state = q.get("state") ?? "";
    const clear = { "set-cookie": [clearOf(jar.state, jar)] };
    if (!code || code.length > 512 || !STATE.test(state)) return plain(res, 400, "bad request", clear);
    const mine = cookies(req).filter((c) => cookieName(c) === jar.state).map((c) => c.slice(jar.state.length + 1).trim());
    if (mine.length !== 1 || !safeEqual(mine[0] ?? "", state)) {
      log({ msg: "handoff refused", host: hostOf(req), why: "state mismatch" });
      // The state cookie stays: it may be another tab's sign-in, still on its way back.
      return plain(res, 403, mine.length ? "forbidden: this sign-in didn't start in this browser; open the app again" : "forbidden: this browser kept no sign-in cookie for this app; open the app again");
    }
    const token = await d.kernel.redeem({ code, host: hostOf(req), state });
    if (!token || !OPAQUE_SHAPE.test(token)) return plain(res, 403, "forbidden: this sign-in link is used or expired; open the app again", clear);
    plain(res, 302, "signed in", { location: localPath(q.get("next")), "set-cookie": [setOf(jar, jar.session, token), clearOf(jar.state, jar)], "referrer-policy": "no-referrer" });
  }

  async function signOut(req: IncomingMessage, res: ServerResponse, board: string, jar: Jar) {
    const session = cookieValue(req, jar.session);
    if (session) await d.kernel.signOut({ host: hostOf(req), session });
    // To the Board, not the app: the app's root would hand a still signed-in Board session straight back.
    plain(res, 303, "signed out", { "set-cookie": [clearOf(jar.session, jar)], location: `${board}/` });
  }

  const replyJson = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  async function intake(req: IncomingMessage, res: ServerResponse, a: Intake) {
    let body: Record<string, unknown> = {};
    if (a.op === "new") {
      const raw = await readJson(req);
      if (!raw) return replyJson(res, 400, { error: "send a JSON object of at most 64 KB" });
      // Only these fields; the visitor's host, email and session below are the gate's own.
      for (const k of ["kind", "text", "context", "action", "inputs"]) if (raw[k] !== undefined) body[k] = raw[k];
    }
    const r = await d.kernel.request(a.op, { ...body, ...(a.id ? { id: a.id } : {}), ...a.who });
    replyJson(res, r.status, r.body);
  }

  /** The kernel's answer to a refused change, as plain text with its status. */
  const refused = (res: ServerResponse, r: { status: number; body: unknown }) => plain(res, [400, 403, 404].includes(r.status) ? r.status : 400, z.object({ why: z.string() }).safeParse(r.body).data?.why ?? "bad request");

  // My apps host, /access?app=<name>: the app's Access page for its admins; the form posts back here. The kernel says whether the visitor
  // is an admin of that app and makes every change; the gate names the visitor and carries nothing else of the request.
  async function accessRequest(req: IncomingMessage, res: ServerResponse, a: Access) {
    if (!a.write) {
      const app = new URL(`http://gate${req.url}`).searchParams.get("app") ?? "";
      const r = await d.kernel.access("page", { ...a.who, app });
      if (r.status !== 200) return refused(res, r);
      return void res.writeHead(200, PAGE).end(req.method === "HEAD" ? undefined : accessPage(AccessPageBody.parse(r.body)));
    }
    if (!String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) return plain(res, 400, "bad request");
    let text = "";
    for await (const c of req) if ((text += String(c)).length > FORM_MAX) return plain(res, 400, "bad request");
    const f = new URLSearchParams(text);
    const app = f.get("app") ?? "";
    const action = f.get("action");
    const email = f.get("email") ?? "";
    const role = f.get("role") ?? "";
    const call: [Parameters<Kernel["access"]>[0], Record<string, unknown>] | undefined = action === "role" ? ["role", { target: email, role }] : action === "remove" ? ["role", { target: email, role: null }] : action === "default" ? ["default", { role }] : undefined;
    if (!call) return plain(res, 400, "bad request");
    const r = await d.kernel.access(call[0], { ...a.who, app, ...call[1] });
    if (r.status !== 200) return refused(res, r);
    // Back to the page, so a reload doesn't post it again.
    plain(res, 303, "done", { location: `${ACCESS_PATH}?app=${encodeURIComponent(app)}` });
  }

  const answer = (res: ServerResponse, r: Refusal) =>
    plain(res, r.status, r.msg, { ...(r.location ? { location: r.location } : {}), ...(r.cookies ? { "set-cookie": r.cookies } : {}) });

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (inPool(peerOf(req), d.pool)) return plain(res, 403, "forbidden: apps call the gate on its app door");
    const path = String(req.url ?? "").split("?")[0];
    if (path === LIVE) return plain(res, 200, "aidenhq-gate");
    if (callerPath(String(req.url ?? ""))) return plain(res, 404, "not found");
    if (path === DOOR_ASK && req.method === "GET") {
      // Caddy's on-demand TLS asks before ordering a certificate: only for a host the table names.
      const domain = (new URL(`http://gate${req.url}`).searchParams.get("domain") ?? "").toLowerCase();
      const t = await d.kernel.table();
      return Object.hasOwn(t.hosts, domain) || t.my_apps?.host === domain ? plain(res, 200, "ok") : plain(res, 404, "not found");
    }
    const a = await authorize(req, false);
    if ("refuse" in a) return answer(res, a.refuse);
    if ("access" in a) return accessRequest(req, res, a.access);
    if ("mine" in a) return void res.writeHead(200, PAGE).end(req.method === "HEAD" ? undefined : myAppsPage(a.mine));
    if ("handoff" in a) return handoff(req, res, a.handoff, a.jar);
    if ("signOut" in a) return signOut(req, res, a.signOut, a.jar);
    if ("intake" in a) return intake(req, res, a.intake);
    const p = a.pass;
    proxyHttp(req, res, { host: p.at.host, port: p.at.port, method: req.method, path: req.url, headers: upstreamHeaders(req, p.token, { upgrade: false, proto: p.proto, host: p.host, ...(p.strip ? { strip: p.strip } : {}) }) }, (h: IncomingHttpHeaders) => {
      delete h["set-auth-token"];
      // Every answer here is one signed-in person's: private, so no shared cache keeps it.
      h["cache-control"] = privateCache(h["cache-control"]);
      delete h["cdn-cache-control"];
      delete h["cloudflare-cdn-cache-control"];
      // It would clear the cookies and storage of every host on the same site: the Board's and the sibling apps'.
      delete h["clear-site-data"];
      if (p.frame) framedBy(h, p.frame);
      // An event stream stays open past the request: it is re-checked like an upgraded socket.
      if (String(h["content-type"] ?? "").toLowerCase().startsWith("text/event-stream")) track(req, p, res.destroy.bind(res), (fn) => res.on("close", fn));
      const kept = appCookies(h["set-cookie"]);
      if (kept.length) h["set-cookie"] = kept;
      else delete h["set-cookie"];
    });
  }

  // Long-lived connections (an event stream, a WebSocket) are asked again each minute whether their request would still be let in,
  // and end when it would not (a session that expired, a role taken away), so none rides on after its access did. A gate that
  // cannot reach the kernel keeps them: nothing says the access ended.
  const open = new Set<{ again(): Promise<boolean>; end(): void }>();
  const track = (req: IncomingMessage, p: Pass, end: () => void, onClose: (fn: () => void) => void, upgrade = false) => {
    const t = {
      again: async () => {
        const a = await authorize(req, upgrade);
        // Still the same app's and role's: another app's host, or a role taken away, is no longer this connection's access (the app
        // was handed the old role). Anything but the kernel being out of reach (a refusal, a redirect to sign in) ends it too.
        if ("pass" in a) return a.pass.app === p.app && a.pass.role === p.role;
        return "refuse" in a && a.refuse.status >= 500;
      },
      end,
    };
    open.add(t);
    onClose(() => open.delete(t));
  };
  async function recheck() {
    for (const t of [...open]) if (!(await t.again().catch(() => true))) t.end();
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    if (inPool(peerOf(req), d.pool)) return refuseSocket(socket, 403, "forbidden");
    if (callerPath(String(req.url ?? ""))) return refuseSocket(socket, 404, "not found");
    const a = await authorize(req, true);
    if (!("pass" in a)) return refuseSocket(socket, "refuse" in a ? a.refuse.status : 404, "refuse" in a ? a.refuse.msg : "not found");
    const p = a.pass;
    track(req, p, () => socket.destroy(), (fn) => socket.on("close", fn), true);
    proxyUpgrade(socket, head, { host: p.at.host, port: p.at.port, method: req.method, path: req.url, headers: upstreamHeaders(req, p.token, { upgrade: true, proto: p.proto, host: p.host, ...(p.strip ? { strip: p.strip } : {}) }) }, (r) => {
      let s = `HTTP/1.1 ${r.statusCode ?? 101} ${r.statusMessage ?? "Switching Protocols"}\r\n`;
      for (let i = 0; i < r.rawHeaders.length; i += 2) {
        const k = r.rawHeaders[i] ?? "", v = r.rawHeaders[i + 1] ?? "";
        if (k.toLowerCase() === "clear-site-data") continue;
        if (k.toLowerCase() === "set-cookie") {
          if (AUTH_COOKIE.test(cookieName(v))) continue;
          s += `${k}: ${hostOnly(v)}\r\n`;
        } else s += `${k}: ${v}\r\n`;
      }
      return `${s}\r\n`;
    });
  }

  const unavailable = (e: unknown) => (e instanceof KernelUnavailable ? "unavailable: the gate can't reach AidenHQ right now" : "unavailable: the gate failed to answer");
  const server = createServer((req, res) => {
    serve(req, res).catch((e: unknown) => {
      log({ msg: "request failed", err: String(e) });
      if (res.headersSent) res.destroy();
      else plain(res, 503, unavailable(e));
    });
  });
  const ticker = setInterval(() => void recheck().catch(() => undefined), d.recheckMs ?? 60_000);
  ticker.unref();
  server.on("close", () => clearInterval(ticker));
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgrade(req, socket, head).catch((e: unknown) => {
      log({ msg: "upgrade failed", err: String(e) });
      refuseSocket(socket, 503, unavailable(e));
    });
  });
  return server;
}

/** The app door (:3131): an app's calls to /apps/v1/* go to the kernel with its own Authorization and the gate secret, nothing else. */
// `stopping`: the gate is shutting down; a call that has not reached the kernel yet is refused, so the app's retry is the
// only copy of it.
export function createAppDoor(d: { kernel: string; secret: () => string; pool: Pool; stopping?: () => boolean }): Server {
  const k = new URL(d.kernel);
  const server = createServer((req, res) => {
    if (d.stopping?.()) return void res.writeHead(503, { "content-type": "text/plain", "retry-after": "1", connection: "close" }).end("the gate is stopping\n");
    const path = String(req.url ?? "").split("?")[0] ?? "";
    // The canary range (test-door.ts) is the canary browser's, never an app's: it reaches the test door alone.
    // With `policy`, the NetworkPolicy admits only app pods to this door.
    if (d.pool !== "policy" && (!inPool(peerOf(req), d.pool) || inCanary(peerOf(req), d.pool))) return void res.writeHead(403, { "content-type": "text/plain" }).end("forbidden: the app door is for apps\n");
    if (!path.startsWith("/apps/v1/") || ENCODED.test(path) || path.includes("/../") || path.endsWith("/..")) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    const h: OutgoingHttpHeaders = { host: k.host, [GATE_HEADER]: d.secret() };
    for (const name of ["authorization", "content-type", "content-length", "accept"]) {
      const v = req.headers[name];
      if (v !== undefined) h[name] = v;
    }
    proxyHttp(req, res, { host: k.hostname, port: Number(k.port) || 80, method: req.method, path: req.url, headers: h });
  });
  server.on("upgrade", (_req: IncomingMessage, socket: Duplex) => refuseSocket(socket, 404, "not found"));
  return server;
}

export { GATE_HEADER, type Kernel };
export type { Site, Table };
