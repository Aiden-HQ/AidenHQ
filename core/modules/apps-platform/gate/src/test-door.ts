// The test door (:3132; ported from the legacy gate's test-listener.ts): the one door app_page_canary's headless browser
// reaches, signed in as the owner's test user (setting test_user). It is deliberately not the visitor door:
// - Only a peer in the canary range (the top /20 of the app pool: the launcher's per-run internal canary networks, where the
//   gate is the only other member) is served. No app is ever in that range, and the visitor and app doors refuse it. On
//   Kubernetes (`GATE_POOL=policy`) the chart's NetworkPolicy admits only the canary's browser pods instead.
// - Nothing is served without a live test session: no front-door header, no gate session, no anonymous request (401).
// - The cookie is host-only (`__Host-`) on `<app>.canary.localhost`, one per app: a session for one app presented under
//   another app's host is refused (404), and no app ever sees or sets it.
// - Each request's identity is the test user as a `member` of that one app (idp `test`, its own `sub`), minted per request.
// - The session's live-app mode (the kernel's, from its check) decides every request and upgrade (`allowedIn`).
// - The intake on an app host: only the page's same-origin `POST /.aidenhq/ask` of `{kind: "feedback"}`, to the real intake.
// The kernel checks every cookie (never cached: a revoke counts on the next request) and spends the handoff code once.
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { mint, testSubOf, type Signer } from "./identity.ts";
import type { Kernel, Pool, Table } from "./gate.ts";
import { hostOf, inCanary, sameOrigin, target, upstreamHeaders } from "./gate.ts";
import { cookieName, cookies, proxyHttp, proxyUpgrade, refuseSocket } from "./proxy.ts";

export const TEST_DOOR_PORT = 3132;
/** The door's one cookie: host-only, and never accepted (or passed on) by the gate's other doors. */
export const CANARY_COOKIE = "__Host-aidenhq-canary.session";
const APP = /^([a-z][a-z0-9-]{1,30})\.canary\.localhost$/;
const CODE = /^[A-Za-z0-9_-]{16,200}$/;
const STATE = /^[0-9a-f]{32}$/;
const SESSION_SHAPE = /^ahqt_[A-Za-z0-9_-]{43}$/;
const RESERVED = "/.aidenhq";
const BLOCKED = "blocked by live-app mode";
const TEST_NAME = "AidenHQ test user";
const RECHECK_MS = 60_000;

/** Paths a test-write session never writes to: a best-effort extra on top of DELETE (an app can hide an action in a body). */
const DESTRUCTIVE_PATH = /(delete|destroy|remove|purge|archive|cancel|refund|pay|checkout|billing|invite|send|transfer|publish|deploy)/gi;
/**
 * The one exemption: the only test-write session is app_page_canary's feedback submission, and an app's feedback route may
 * name its verb (`POST /api/feedback/send`). A path naming feedback or intake may carry `send`, and only `send`: any other
 * listed word on it (`/api/feedback/1/delete`) is still refused.
 */
const FEEDBACK_PATH = /feedback|intake/i;
export type LiveMode = "read" | "test-write";
/** Whether a session in `mode` may make this request (or, `upgrade`, open this WebSocket). Anything unknown reads. */
export function allowedIn(mode: LiveMode, method: string, path: string, upgrade = false): boolean {
  if (mode === "test-write") {
    // Reads (pages, assets) always pass: the list is about writes, and `/assets/payload.js` is not a payment.
    if (!upgrade && (method === "GET" || method === "HEAD")) return true;
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return false;
    }
    if (method === "DELETE") return false;
    const hits = (decoded.match(DESTRUCTIVE_PATH) ?? []).map((w) => w.toLowerCase());
    return hits.every((w) => w === "send") && (!hits.length || FEEDBACK_PATH.test(decoded));
  }
  return !upgrade && (method === "GET" || method === "HEAD");
}

// `canaryPeer`: whether a peer address is the canary browser's (default: the canary range of `pool`).
type TestDoorDeps = { kernel: Kernel; signer: () => Signer; pool: Pool; log?: (o: Record<string, unknown>) => void; recheckMs?: number; canaryPeer?: (ip: string) => boolean };

/** The test door. */
export function createTestDoor(d: TestDoorDeps): Server & { recheck(): Promise<void> } {
  const log = d.log ?? ((o) => console.log(JSON.stringify(o)));
  const plain = (res: ServerResponse, status: number, msg: string, headers: OutgoingHttpHeaders = {}) =>
    void res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers }).end(`${msg}\n`);
  // With `policy` (Kubernetes) the NetworkPolicy admits only the canary's browser to this door.
  const peerOk = (req: IncomingMessage) => (d.canaryPeer ?? ((ip: string) => d.pool === "policy" || inCanary(ip, d.pool)))(req.socket.remoteAddress ?? "");
  const cookieOf = (req: IncomingMessage) => {
    const found = cookies(req).filter((c) => cookieName(c) === CANARY_COOKIE);
    return found.length === 1 ? (found[0] ?? "").slice(CANARY_COOKIE.length + 1).trim() : "";
  };
  /** The app a Host names, with its address on the app's network and this door's origin for it; undefined refuses 404. */
  const appOf = (t: Table, req: IncomingMessage) => {
    const raw = String(req.headers.host ?? "").toLowerCase();
    const app = APP.exec(hostOf(req))?.[1];
    if (!app || !Object.hasOwn(t.apps, app)) return undefined;
    return { app, at: target(t.apps[app]?.address ?? null, d.pool), host: raw, origin: `http://${raw}` };
  };
  /** The session behind this request's one canary cookie. */
  const session = async (req: IncomingMessage, app: string) => {
    const token = cookieOf(req);
    if (!SESSION_SHAPE.test(token)) return undefined;
    return { token, s: await d.kernel.testSession({ token, app }) };
  };
  const identity = (app: string, email: string, sub: string) => mint(d.signer(), app, { email, name: TEST_NAME, role: "member", idp: "test", sub });

  // Long-lived connections (an event feed, a WebSocket) are re-checked each minute and end at their session's expiry, so none
  // rides a revoked or expired session.
  type Tunnel = { app: string; token: string; timer?: ReturnType<typeof setTimeout>; end: () => void };
  const open = new Set<Tunnel>();
  const track = (t: Tunnel, expires: string) => {
    open.add(t);
    const left = Date.parse(expires) - Date.now();
    if (Number.isFinite(left)) t.timer = setTimeout(t.end, Math.max(0, Math.min(left, 2 ** 31 - 1)));
  };
  const untrack = (t: Tunnel) => {
    if (t.timer) clearTimeout(t.timer);
    open.delete(t);
  };
  async function recheck() {
    for (const t of [...open]) {
      const s = await d.kernel.testSession({ token: t.token, app: t.app });
      // "down" keeps it (nothing says the session ended); a refusal or another app's answer ends it now.
      if (s !== "down" && (s === undefined || s === "other-app")) t.end();
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (!peerOk(req)) return plain(res, 403, "forbidden: the test door is for the canary browser");
    const t = await d.kernel.table();
    const a = appOf(t, req);
    if (!a) return plain(res, 404, "not found");
    const url = new URL(`http://door${String(req.url ?? "/").startsWith("/") ? String(req.url ?? "/") : "/"}`);
    const path = url.pathname;

    // The handoff: the one-time code spent with the kernel, then this origin's host-only cookie.
    if (path === "/.auth/handoff" && (req.method === "GET" || req.method === "HEAD")) {
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      if (!CODE.test(code) || !STATE.test(state)) return plain(res, 400, "bad request");
      const r = await d.kernel.testRedeem({ code, app: a.app, state });
      if (r === "down") return plain(res, 503, "unavailable: try again");
      if (!r || !SESSION_SHAPE.test(r.token)) {
        log({ msg: "test handoff refused", app: a.app });
        return plain(res, 401, "this sign-in is used or expired");
      }
      const next = url.searchParams.get("next") ?? "/";
      const safe = next.startsWith("/") && !next.startsWith("//") && !/[\x00-\x20\\]/.test(next) ? next : "/";
      // The cookie lives as long as the session it carries, never longer.
      const left = Math.floor((Date.parse(r.expires) - Date.now()) / 1000);
      return plain(res, 302, "signed in", { location: safe, "set-cookie": [`${CANARY_COOKIE}=${r.token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Number.isFinite(left) && left > 0 ? Math.min(left, 3600) : 0}`] });
    }

    const who = await session(req, a.app);
    if (res.destroyed || req.destroyed) return;
    if (who?.s === "other-app") return plain(res, 404, "not found");
    if (who?.s === "down") return plain(res, 503, "unavailable: the session may still be valid; try again");
    if (!who?.s) return plain(res, 401, "sign in first");
    const s = who.s;
    // The session's live-app mode, before anything (the gate's own intake included) is reached.
    if (!allowedIn(s.mode, String(req.method ?? "GET"), path)) {
      req.resume();
      log({ msg: "test request blocked by live-app mode", app: a.app, mode: s.mode, method: req.method, path });
      return plain(res, 403, BLOCKED);
    }
    // The gate's own paths on an app host: the test user's page only signals feedback (its asks would wake the app's agent).
    if (path === RESERVED || path.startsWith(`${RESERVED}/`)) {
      if (req.method !== "POST" || path !== `${RESERVED}/ask`) return plain(res, 404, "not found");
      if (!sameOrigin(req, a.origin)) return plain(res, 403, "forbidden: cross-origin");
      let body = "";
      for await (const chunk of req) if ((body += String(chunk)).length > 4096) return plain(res, 400, "bad request");
      let kind: unknown;
      try {
        const v: unknown = JSON.parse(body);
        kind = typeof v === "object" && v !== null && "kind" in v ? v.kind : undefined;
      } catch {
        return plain(res, 400, "bad request");
      }
      if (kind !== "feedback") return plain(res, 403, "the test user sends feedback only");
      const r = await d.kernel.request("new", { kind: "feedback", host: a.host, test: who.token });
      return void res.writeHead(r.status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(r.body));
    }
    // A write needs this door's own origin, exactly (as the visitor door does for an app host).
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req, a.origin)) return plain(res, 403, "forbidden: cross-origin");
    if (!a.at) return plain(res, 503, "unavailable: this app isn't running");
    const token = await identity(a.app, s.email, testSubOf(s.email));
    const tunnel: Tunnel = { app: a.app, token: who.token, end: () => res.destroy() };
    track(tunnel, s.expires);
    res.on("close", () => untrack(tunnel));
    proxyHttp(req, res, { host: a.at.host, port: a.at.port, method: req.method, path: req.url, headers: upstreamHeaders(req, token, { upgrade: false, proto: "http", host: a.host }) }, (h) => {
      delete h["set-auth-token"];
      delete h["clear-site-data"];
      // No app sets this door's session cookie (only the handoff does); its own cookies (a CSRF token) pass, host-only.
      const kept = [h["set-cookie"] ?? []].flat().filter((c) => cookieName(c).toLowerCase() !== CANARY_COOKIE.toLowerCase()).map((c) => c.replace(/;\s*domain\s*=[^;]*/gi, ""));
      if (kept.length) h["set-cookie"] = kept;
      else delete h["set-cookie"];
    });
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    if (!peerOk(req)) return refuseSocket(socket, 403, "forbidden");
    const t = await d.kernel.table();
    const a = appOf(t, req);
    if (!a) return refuseSocket(socket, 404, "not found");
    if (!sameOrigin(req, a.origin)) return refuseSocket(socket, 403, "forbidden: cross-origin");
    const who = await session(req, a.app);
    if (who?.s === "other-app") return refuseSocket(socket, 404, "not found");
    if (who?.s === "down") return refuseSocket(socket, 503, "unavailable: the session may still be valid; try again");
    if (!who?.s) return refuseSocket(socket, 401, "sign in first");
    const s = who.s;
    const path = new URL(`http://door${String(req.url ?? "/").startsWith("/") ? String(req.url ?? "/") : "/"}`).pathname;
    if (!allowedIn(s.mode, String(req.method ?? "GET"), path, true)) return refuseSocket(socket, 403, BLOCKED);
    if (path === RESERVED || path.startsWith(`${RESERVED}/`)) return refuseSocket(socket, 404, "not found");
    if (!a.at) return refuseSocket(socket, 503, "unavailable: this app isn't running");
    const token = await identity(a.app, s.email, testSubOf(s.email));
    const tunnel: Tunnel = { app: a.app, token: who.token, end: () => socket.destroy() };
    track(tunnel, s.expires);
    socket.on("close", () => untrack(tunnel));
    proxyUpgrade(socket, head, { host: a.at.host, port: a.at.port, method: req.method, path: req.url, headers: upstreamHeaders(req, token, { upgrade: true, proto: "http", host: a.host }) }, (r) => {
      let out = `HTTP/1.1 ${r.statusCode ?? 101} ${r.statusMessage ?? "Switching Protocols"}\r\n`;
      for (let i = 0; i < r.rawHeaders.length; i += 2) {
        const k = r.rawHeaders[i] ?? "", v = r.rawHeaders[i + 1] ?? "";
        const lk = k.toLowerCase();
        if (lk === "set-auth-token" || lk === "clear-site-data") continue;
        if (lk === "set-cookie" && cookieName(v).toLowerCase() === CANARY_COOKIE.toLowerCase()) continue;
        out += `${k}: ${v}\r\n`;
      }
      return `${out}\r\n`;
    });
  }

  const server = createServer((req, res) => {
    serve(req, res).catch((e: unknown) => {
      log({ msg: "test door request failed", err: String(e).slice(0, 300) });
      if (res.headersSent) res.destroy();
      else plain(res, 503, "unavailable");
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgrade(req, socket, head).catch((e: unknown) => {
      log({ msg: "test door upgrade failed", err: String(e).slice(0, 300) });
      refuseSocket(socket, 503, "unavailable");
    });
  });
  const ticker = setInterval(() => void recheck().catch(() => undefined), d.recheckMs ?? RECHECK_MS);
  ticker.unref();
  server.on("close", () => clearInterval(ticker));
  return Object.assign(server, { recheck });
}
