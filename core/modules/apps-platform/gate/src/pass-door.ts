// The pass door (:3132): every caller of an app that isn't a person's browser comes in here, and the gate alone signs what the
// app is told (people with the gate's key, agents with the apps platform's own key, which no other process signs with).
// - The kernel's own requests (`POST /v1/request`, behind the gate secret): app_api, app_query and app_check's agent probe, each
//   one request to one generation's address as one agent, its token scoped to that method and path. The answer is the
//   launcher's request envelope (status, headers, capped body; 4xx of its own: not sent; 502: the outcome is unknown), with the
//   token scrubbed from it.
// - Passes (`x-aidenhq-app-session`): the owner's own Claude (`ahqs_`) and a box's browser (`ahqb_`, only with the gate secret),
//   both relayed by the kernel as <app>.app-session.internal, and a page render's browser (`ahqr_`, at http://gate:3132 from its
//   job's own network). The kernel names who holds it; a read-only holder only GETs.
// - The canary (ported from the legacy gate's test-listener.ts): app_page_canary's headless browser at <app>.canary.localhost,
//   signed in as the owner's test user (setting test_user) with a host-only cookie from a one-time handoff, only from the
//   canary range (the top /20 of the app pool: the launcher's per-run canary networks); on Kubernetes the chart's NetworkPolicy
//   admits only the canary's browser pods and the kernel. Each request's identity is the test user as a `member` of that one
//   app (idp `test`, its own `sub`); the session's live-app mode decides every request (`allowedIn`); the intake on an app host
//   is only the page's same-origin `POST /.aidenhq/ask` of `{kind: "feedback"}`. The kernel checks every cookie (never
//   cached: a revoke counts on the next request) and spends the handoff code once.
// No app reaches this door: in the app pool only the canary range is served.
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { z } from "zod";
import { IDENTITY_HEADER, mint, mintAgent, type Signer } from "./identity.ts";
import { testSubOf } from "./person-id.ts";
import type { AppSession, Kernel, Pool, Table } from "./gate.ts";
import { appResponseHeaders, GATE_HEADER, hostOf, inCanary, inPool, sameOrigin, target, upgradeHead, upstreamHeaders, under } from "./gate.ts";
import { allowedIn } from "./live-mode.ts";
import { cookieName, cookies, proxyHttp, proxyUpgrade, refuseSocket } from "./proxy.ts";

export const PASS_DOOR_PORT = 3132;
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
const APP_SESSION_HOST = /^([a-z0-9][a-z0-9-]{0,39})\.app-session\.internal$/;
const PASS_HEADER = "x-aidenhq-app-session";
const PASS_SHAPE = /^ahq[sbr]_[A-Za-z0-9_-]{43}$/;
// The launcher's request envelope (core/launcher/protocol.ts AppRequest, APP_BODY_CAP), for the kernel's own requests.
const APP_BODY_CAP = 50_000;
const ASK_MAX = 4 * 1024 * 1024;
const NO_APPS_KEY = "unavailable: this gate holds no apps platform key (the host's updater is older than its release); people are still served";
const Ask = z.strictObject({
  app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  address: z.string(),
  as: z.strictObject({ agent: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), role: z.enum(["admin", "member"]), methods: z.array(z.string()).min(1), path: z.string().optional() }),
  request: z.strictObject({
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().regex(/^\/(?!\/)[\x21-\x7e]*$/).max(2000),
    headers: z.record(z.string().regex(/^[a-z0-9-]{1,64}$/), z.string().max(8192)).refine((h) => Object.keys(h).length <= 8),
    body: z.string().max(1024 * 1024).optional(),
  }),
  timeoutMs: z.number().int().positive().max(600_000),
});

// `canaryPeer`: whether a peer address is the canary browser's (default: the canary range of `pool`). `secret`: the gate secret,
// which proves a call is the kernel's. `appsSigner`: the apps platform's key, for agents (absent under an updater too old to
// mount it: every agent caller is refused, people are still served).
type PassDoorDeps = { kernel: Kernel; signer: () => Signer; appsSigner?: () => Signer; secret: () => string; pool: Pool; log?: (o: Record<string, unknown>) => void; recheckMs?: number; canaryPeer?: (ip: string) => boolean };

/**
 * A body with every copy of `secret` in it replaced, across chunk boundaries: only a tail that could still begin a copy waits for
 * the next chunk (the token is ASCII: latin1 keeps every byte).
 */
function scrubbed(secret: string): Transform {
  let tail = "";
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const all = (tail + chunk.toString("latin1")).replaceAll(secret, "***");
      let keep = Math.min(all.length, secret.length - 1);
      while (keep > 0 && !secret.startsWith(all.slice(all.length - keep))) keep--;
      tail = all.slice(all.length - keep);
      done(null, Buffer.from(all.slice(0, all.length - keep), "latin1"));
    },
    flush(done) {
      done(null, Buffer.from(tail, "latin1"));
    },
  });
}
/** A decoder for a body's content coding (`identity` or none: no decoder), or null for one the gate can't read. */
function decoderFor(coding: string): Transform | undefined | null {
  const c = coding.trim().toLowerCase();
  if (!c || c === "identity") return undefined;
  if (c === "gzip" || c === "x-gzip") return createGunzip();
  if (c === "br") return createBrotliDecompress();
  if (c === "deflate") return createInflate();
  return null;
}

/** A body the gate can't read for an agent: the stream ends in an error, so the client's answer is cut off. */
const refuseBody = () => new Transform({ transform: (_c, _e, done) => done(new Error("an agent's answer in a content coding the gate can't read")), flush: (done) => done(new Error("an agent's answer in a content coding the gate can't read")) });

/** The pass door. */
export function createPassDoor(d: PassDoorDeps): Server & { recheck(): Promise<void> } {
  const log = d.log ?? ((o) => console.log(JSON.stringify(o)));
  const plain = (res: ServerResponse, status: number, msg: string, headers: OutgoingHttpHeaders = {}) =>
    void res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers }).end(`${msg}\n`);
  // With `policy` (Kubernetes) the NetworkPolicy admits only the canary's browser to this door.
  const canaryPeer = (req: IncomingMessage) => (d.canaryPeer ?? ((ip: string) => d.pool === "policy" || inCanary(ip, d.pool)))(req.socket.remoteAddress ?? "");
  // An app (its network in the pool, outside the canary range) never reaches this door.
  const notApp = (req: IncomingMessage) => canaryPeer(req) || !inPool(req.socket.remoteAddress ?? "", d.pool);
  const fromKernel = (req: IncomingMessage) => {
    const got = Buffer.from(String(req.headers[GATE_HEADER] ?? ""));
    const want = Buffer.from(d.secret());
    return got.length === want.length && timingSafeEqual(got, want);
  };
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

  // Long-lived connections (an event feed, a WebSocket) are asked again each minute whether their pass or session still holds,
  // and a canary's end at its session's expiry, so none rides a revoked or expired one.
  type Tunnel = { again(): Promise<boolean>; timer?: ReturnType<typeof setTimeout>; end: () => void };
  const open = new Set<Tunnel>();
  const track = (t: Tunnel, onClose: (fn: () => void) => void, expires?: string) => {
    open.add(t);
    const left = expires === undefined ? NaN : Date.parse(expires) - Date.now();
    if (Number.isFinite(left)) t.timer = setTimeout(t.end, Math.max(0, Math.min(left, 2 ** 31 - 1)));
    onClose(() => {
      if (t.timer) clearTimeout(t.timer);
      open.delete(t);
    });
  };
  // "down" (the kernel out of reach) keeps a canary's tunnel: nothing says the session ended; a refusal or another app's answer ends it.
  const canaryTunnel = (app: string, token: string, end: () => void): Tunnel => ({ again: async () => {
    const s = await d.kernel.testSession({ token, app });
    return s === "down" || (s !== undefined && s !== "other-app");
  }, end });
  async function recheck() {
    for (const t of [...open]) if (!(await t.again().catch(() => true))) t.end();
  }

  /** The pass this request carries, and the identity the app gets for it; or why not. */
  async function passOf(req: IncomingMessage, upgrade: boolean): Promise<{ s: AppSession; token: string; again(): Promise<boolean> } | { status: number; msg: string }> {
    const presented = req.headers[PASS_HEADER];
    if (typeof presented !== "string" || !PASS_SHAPE.test(presented)) return { status: 401, msg: "unauthorized: no app session" };
    // A box's session comes only through the kernel's box relay, which proves itself with the gate secret.
    if (presented.startsWith("ahqb_") && !fromKernel(req)) return { status: 401, msg: "unauthorized: no app session" };
    const named = APP_SESSION_HOST.exec(hostOf(req))?.[1];
    const ask = async () => {
      const s = await d.kernel.appSession({ token: presented, ...(named ? { app: named } : {}) });
      return s && (named === undefined || s.app === named) ? s : undefined;
    };
    const s = await ask();
    if (!s) return { status: 401, msg: "unauthorized: this app session has ended: call app_session again" };
    const read = req.method === "GET" || req.method === "HEAD";
    if ("read_only" in s && (upgrade || !read)) return { status: 405, msg: "read-only: this session may only GET and HEAD" };
    if ((upgrade || !read) && req.headers.origin !== undefined && req.headers.origin !== s.origin) return { status: 403, msg: "forbidden: cross-origin" };
    let token: string;
    if (!("read_only" in s)) token = await mint(d.signer(), s.app, { email: s.email, name: s.name, role: s.role, idp: "app-session" });
    else if (d.appsSigner) token = await mintAgent(d.appsSigner(), s.app, { agent: s.agent, role: "member", methods: ["GET", "HEAD"] });
    else return { status: 503, msg: NO_APPS_KEY };
    return { s, token, again: async () => (await ask()) !== undefined };
  }
  const targetOf = (t: Table, s: AppSession) => target(("address" in s && s.address) || (Object.hasOwn(t.apps, s.app) ? (t.apps[s.app]?.address ?? null) : null), d.pool);

  async function passRequest(req: IncomingMessage, res: ServerResponse, t: Table) {
    const raw = String(req.url ?? "/");
    let norm: URL;
    try {
      norm = new URL(`http://door${raw.startsWith("/") ? raw : "/"}`);
    } catch {
      return plain(res, 400, "bad request");
    }
    const p = await passOf(req, false);
    if ("status" in p) return plain(res, p.status, p.msg);
    const path = raw.split("?")[0] ?? "";
    if (under(norm, path, "auth") || under(norm, path, "aidenhq")) return plain(res, 404, "not found");
    const at = targetOf(t, p.s);
    if (!at) return plain(res, 404, "not found: the app isn't running");
    const origin = new URL(p.s.origin);
    const headers = upstreamHeaders(req, p.token, { upgrade: false, proto: origin.protocol.replace(":", ""), host: origin.host, ...(t.identity ? { strip: t.identity.header } : {}) });
    // An agent's browser (a render's, a box's) never reads its own token, even from a page that shows its request: the app is
    // asked for an uncompressed answer, and every copy of the token in it is scrubbed on the way back.
    const agent = "read_only" in p.s;
    let decoder: Transform | undefined | null;
    if (agent) delete headers["accept-encoding"];
    proxyHttp(req, res, { host: at.host, port: at.port, method: req.method, path: req.url, headers }, (h) => {
      appResponseHeaders(h);
      if (agent) {
        // An answer compressed anyway is decoded to be scrubbed; one in a coding the gate can't read is cut off, never passed on.
        decoder = req.method === "HEAD" ? undefined : decoderFor(String(h["content-encoding"] ?? ""));
        delete h["content-encoding"];
        delete h["content-length"];
        for (const [k, v] of Object.entries(h)) if (v !== undefined) h[k] = Array.isArray(v) ? v.map((x) => x.replaceAll(p.token, "***")) : String(v).replaceAll(p.token, "***");
      }
      if (String(h["content-type"] ?? "").toLowerCase().startsWith("text/event-stream")) track({ again: p.again, end: () => res.destroy() }, (fn) => res.on("close", fn));
    }, agent ? () => (decoder === null ? [refuseBody()] : [...(decoder ? [decoder] : []), scrubbed(p.token)]) : undefined);
  }

  /** The kernel's own request to one app (`POST /v1/request`): the launcher's request envelope, sent as one agent. */
  async function kernelRequest(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      if ((size += b.length) > ASK_MAX) return json(413, { error: "too_large" });
      chunks.push(b);
    }
    let q: z.infer<typeof Ask>;
    try {
      q = Ask.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      return json(400, { error: "bad_request" });
    }
    const apps = d.appsSigner;
    if (!apps) return json(409, { error: "no_apps_key", message: NO_APPS_KEY });
    const at = target(q.address, d.pool);
    if (!at) return json(409, { error: "not_running", message: `${q.app} has no address the gate may reach` });
    const base = new URL(`http://${at.host}:${at.port}`).origin;
    const url = new URL(base + q.request.path);
    if (url.origin !== base) return json(400, { error: "bad_path", message: "the path leaves the app's origin" });
    const token = await mintAgent(apps(), q.app, q.as);
    const hide = (v: string) => v.replaceAll(token, "***");
    const headers: OutgoingHttpHeaders = { ...Object.fromEntries(Object.entries(q.request.headers).filter(([k]) => k !== IDENTITY_HEADER)), [IDENTITY_HEADER]: token, host: `${at.host}:${at.port}` };
    if (q.request.body !== undefined) headers["content-length"] = Buffer.byteLength(q.request.body);
    // Redirects are not followed; the body is capped, and the status stands when it breaks off (what arrived is returned, marked).
    const answer = await new Promise<{ status: number; headers: Record<string, string | string[]>; body: string; cut?: true; interrupted?: true } | { failed: string } | { refused: string }>((resolve) => {
      let settled = false;
      const finish = (v: Parameters<typeof resolve>[0]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const up = httpRequest({ host: at.host, port: at.port, method: q.request.method, path: q.request.path, headers });
      const timer = setTimeout(() => up.destroy(new Error("the app didn't answer in time")), q.timeoutMs);
      res.on("close", () => res.writableFinished || up.destroy(new Error("the kernel stopped waiting")));
      let answered = false;
      up.on("response", (r) => {
        answered = true;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(r.headers)) if (v !== undefined) out[k] = Array.isArray(v) ? v.map(hide) : hide(v);
        let body = "";
        const done = (o: { cut?: true; interrupted?: true } = {}) => finish({ status: r.statusCode ?? 502, headers: out, body: hide(body), ...o });
        // A compressed answer is read decoded, as the launcher's fetch read it.
        const coding = String(r.headers["content-encoding"] ?? "").trim().toLowerCase();
        const bodyless = q.request.method === "HEAD" || r.statusCode === 204 || r.statusCode === 304;
        const decoder = bodyless ? undefined : coding === "gzip" || coding === "x-gzip" ? createGunzip() : coding === "br" ? createBrotliDecompress() : coding === "deflate" ? createInflate() : undefined;
        const stream = decoder ? r.pipe(decoder) : r;
        stream.setEncoding("utf8");
        stream.on("data", (c: string) => {
          body += c;
          if (body.length < APP_BODY_CAP) return;
          body = body.slice(0, APP_BODY_CAP);
          done({ cut: true });
          r.destroy();
        });
        stream.on("end", () => done());
        stream.on("error", () => {
          done({ interrupted: true });
          r.destroy();
        });
        r.on("error", () => done({ interrupted: true }));
        r.on("close", () => (r.complete ? undefined : done({ interrupted: true })));
      });
      // No connection made (a connect-phase error): nothing was sent (a stopped generation's address), so it is refused, not of
      // unknown outcome.
      let connected = false;
      up.on("socket", (sock) => (sock.connecting ? sock.once("connect", () => (connected = true)) : (connected = true)));
      up.on("error", (e) => {
        // Once the app answered, the status stands: what the body did is the response's own (cut short: interrupted).
        if (answered) return;
        const code = "code" in e ? String(e.code) : "";
        const unsent = !connected || ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(code);
        finish(unsent ? { refused: `the app's address took no connection: ${e.message}` } : { failed: hide(`the app didn't answer: ${e.message}`) });
      });
      up.end(q.request.body);
    });
    if ("refused" in answer) return json(409, { error: "not_sent", message: answer.refused });
    // No answer at all: the request may have reached the app, so its outcome is unknown.
    if ("failed" in answer) return json(502, { error: "app_unreachable", message: answer.failed });
    json(200, answer);
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (!notApp(req)) return plain(res, 403, "forbidden: apps call the gate on its app door");
    // A pass's or canary's request is the app's, whatever its path; only what is neither is the kernel's own.
    if (req.headers[PASS_HEADER] !== undefined) return passRequest(req, res, await d.kernel.table());
    if (!APP.test(hostOf(req))) return req.method === "POST" && String(req.url ?? "") === "/v1/request" && fromKernel(req) ? kernelRequest(req, res) : plain(res, 404, "not found");
    const t = await d.kernel.table();
    if (!canaryPeer(req)) return plain(res, 403, "forbidden: a canary host is for the canary browser");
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
    if (!allowedIn(s.mode, String(req.method ?? "GET"), path, false, true)) {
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
    track(canaryTunnel(a.app, who.token, () => res.destroy()), (fn) => res.on("close", fn), s.expires);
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
    if (!notApp(req)) return refuseSocket(socket, 403, "forbidden");
    const t = await d.kernel.table();
    if (req.headers[PASS_HEADER] !== undefined) return passUpgrade(req, socket, head, t);
    if (!canaryPeer(req)) return refuseSocket(socket, 403, "forbidden");
    const a = appOf(t, req);
    if (!a) return refuseSocket(socket, 404, "not found");
    if (!sameOrigin(req, a.origin)) return refuseSocket(socket, 403, "forbidden: cross-origin");
    const who = await session(req, a.app);
    if (who?.s === "other-app") return refuseSocket(socket, 404, "not found");
    if (who?.s === "down") return refuseSocket(socket, 503, "unavailable: the session may still be valid; try again");
    if (!who?.s) return refuseSocket(socket, 401, "sign in first");
    const s = who.s;
    const path = new URL(`http://door${String(req.url ?? "/").startsWith("/") ? String(req.url ?? "/") : "/"}`).pathname;
    if (!allowedIn(s.mode, String(req.method ?? "GET"), path, true, true)) return refuseSocket(socket, 403, BLOCKED);
    if (path === RESERVED || path.startsWith(`${RESERVED}/`)) return refuseSocket(socket, 404, "not found");
    if (!a.at) return refuseSocket(socket, 503, "unavailable: this app isn't running");
    const token = await identity(a.app, s.email, testSubOf(s.email));
    track(canaryTunnel(a.app, who.token, () => socket.destroy()), (fn) => socket.on("close", fn), s.expires);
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

  async function passUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, t: Table) {
    const p = await passOf(req, true);
    if ("status" in p) return refuseSocket(socket, p.status, p.msg);
    const raw = String(req.url ?? "/");
    const path = raw.split("?")[0] ?? "";
    const norm = URL.parse(`http://door${raw.startsWith("/") ? raw : "/"}`);
    if (!norm || under(norm, path, "auth") || under(norm, path, "aidenhq")) return refuseSocket(socket, 404, "not found");
    const at = targetOf(t, p.s);
    if (!at) return refuseSocket(socket, 404, "not found: the app isn't running");
    const origin = new URL(p.s.origin);
    track({ again: p.again, end: () => socket.destroy() }, (fn) => socket.on("close", fn));
    proxyUpgrade(socket, head, { host: at.host, port: at.port, method: req.method, path: req.url, headers: upstreamHeaders(req, p.token, { upgrade: true, proto: origin.protocol.replace(":", ""), host: origin.host, ...(t.identity ? { strip: t.identity.header } : {}) }) }, upgradeHead);
  }

  const server = createServer((req, res) => {
    serve(req, res).catch((e: unknown) => {
      log({ msg: "pass door request failed", err: String(e).slice(0, 300) });
      if (res.headersSent) res.destroy();
      else plain(res, 503, "unavailable");
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgrade(req, socket, head).catch((e: unknown) => {
      log({ msg: "pass door upgrade failed", err: String(e).slice(0, 300) });
      refuseSocket(socket, 503, "unavailable");
    });
  });
  const ticker = setInterval(() => void recheck().catch(() => undefined), d.recheckMs ?? RECHECK_MS);
  ticker.unref();
  server.on("close", () => clearInterval(ticker));
  return Object.assign(server, { recheck });
}
