import { expect } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { allowInsecureRequests } from "openid-client";
import { boardListen, boardRoutes, isRaw, isRefusal, mountBoard, refusalBody, sseRoutes, startHub, statusOf, type AnyRoute, type BoardDeps, type BoardMountDeps, type BoardPorts, type RawRoute, type Route } from "../src/board/index.ts";
import { startHttp, type Http, type HttpOptions } from "../src/http/index.ts";
import { createIdentity } from "../src/identity/index.ts";
import type { UserId } from "../src/kinds/index.ts";
import { world, type World } from "./fixture.ts";

// The Board's test worlds: its routes called without HTTP (`boardWorld`), a listener with only the Board on it (`boardHttp`), and a
// signed-in owner on such a listener (`signIn`, `setup`).

type Opts = Parameters<typeof world>[0] & { ports?: BoardPorts; summary?: BoardDeps["summary"] };

/** A running core with the Board's routes composed over it. `call` is the gate without the HTTP: it runs a route's handler and parses the answer with the route's own output schema. */
export async function boardWorld(o: Opts = {}) {
  const w = await world(o);
  const now = () => new Date(Date.now() + w.clock.offsetMs);
  const all = boardRoutes({
    store: w.core.store,
    settings: w.core.settings,
    writes: w.core.writes,
    work: { engine: w.core.engine, now, attests: () => false },
    ...(o.ports ? { ports: o.ports } : {}),
    ...(o.summary ? { summary: o.summary } : {}),
  });
  const json = all.filter((r): r is Route => !isRaw(r));
  const find = (method: string, path: string): Route => {
    const r = json.find((x) => x.method === method && x.path === path);
    if (!r) throw new Error(`no route ${method} ${path}`);
    return r;
  };
  async function call(method: "GET" | "POST", path: string, c: { input?: unknown; params?: Record<string, string>; user?: UserId | null } = {}) {
    const r = find(method, path);
    const user = c.user === null ? undefined : (c.user ?? w.ownerId);
    const out = await r.handle({ ws: w.ws, ...(user ? { user } : {}), via: "board", input: c.input ?? {}, params: c.params ?? {}, req: new Request("http://board.test/") });
    if (isRefusal(out)) return { status: statusOf(out.code), body: refusalBody(out) };
    // What the web receives: wire JSON, parsed by the route's own contract.
    return { status: 200, body: r.output.parse(JSON.parse(JSON.stringify(out))) };
  }
  return { ...w, routes: all as AnyRoute[], json, call, now };
}
export type BoardWorld = Awaited<ReturnType<typeof boardWorld>>;

// A listener with only the Board on it, for the board's own flow tests (the runtime composes the real one).
export function boardHttp(d: BoardMountDeps & { listen: HttpOptions }): Http {
  const { listen, ...deps } = d;
  const http = startHttp(boardListen(listen));
  mountBoard(http, deps);
  return http;
}

export const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
export const cookieOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
type Signable = Pick<World, "db" | "ownerId" | "ws" | "core">;

// The fixture's owner has no password: this replaces it with one who signs in for real, with a password and a TOTP.
async function enrolOwner(h: Signable) {
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  const user = await h.core.identity.signUp(h.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = () => createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  return { user, totp };
}

/** Signs the fixture's owner in for real on a mounted Board and returns the session cookie. */
export async function signIn(h: Signable, url: string): Promise<string> {
  const { totp } = await enrolOwner(h);
  return cookieOf(await fetch(`${url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp: await totp() }) }));
}

/** The owner's session as two calls (a POST carries the same-origin header the Board's CSRF check wants). */
export const client = (url: string, cookie: string) => ({
  get: (path: string) => fetch(`${url}${path}`, { headers: { cookie } }),
  post: (path: string, body: unknown = {}) => fetch(`${url}${path}`, { method: "POST", headers: { cookie, origin: url, "content-type": "application/json" }, body: JSON.stringify(body) }),
});

export const CLIENT = { clientId: "aidenhq", clientSecret: "issuer-client-secret" };
export const vault = (n: string) => (n === "oidc_client_secret" ? CLIENT.clientSecret : `${n}-test-secret-0123456789abcdef0123456789`);
// Only the bearer check in front of the owner MCP matters here.
export const mcp: RawRoute = { method: "POST", path: "/mcp", auth: "bearer", raw: async (_req, ctx) => Response.json({ jsonrpc: "2.0", id: 1, result: { user: ctx.user, via: ctx.via } }) };

export const cleanups: (() => Promise<void>)[] = [];
/** Closes every board `setup` started (call it from `afterEach`). */
export async function closeBoards() {
  for (const c of cleanups.splice(0).reverse()) await c();
}

// A Board listener over a fresh core whose owner signs in for real. `sse`: the live streams on the listener, pinging at `pingMs`,
// with the listener's idle cut at `idleTimeout` seconds. `idleTimeout` and `routes`: the listener's idle cut in seconds, and more routes on it.
export async function setup(o: { origin?: string; sse?: { pingMs: number; idleTimeout?: number }; idleTimeout?: number; routes?: AnyRoute[] } = {}) {
  const w: World = await world();
  cleanups.push(() => w.close());
  const { user, totp } = await enrolOwner(w);
  const settings = new Map<string, unknown>();

  const extra: AnyRoute[] = [mcp, ...(o.routes ?? [])];
  if (o.sse) {
    const hub = startHub(w.core.store, { pingMs: o.sse.pingMs });
    cleanups.push(() => hub.close());
    extra.push(...sseRoutes(w.core.store, hub, { subscribe: () => () => undefined }, w.core.identity));
  }
  // The runtime makes its identity https-aware from the board's origin; this listener's origin is only a label, so the same is done here.
  const identity = o.origin?.startsWith("https:") ? createIdentity(w.core.store, () => "test-secret-0123456789-0123456789-0123456789", true) : w.core.identity;
  const http = boardHttp({
    store: w.core.store,
    identity,
    writes: w.core.writes,
    ws: w.ws,
    settingOf: (ws, k) => (settings.has(k) ? settings.get(k) : w.core.view.get(ws, k)),
    login: (tx, ws) => w.core.settings.login(tx, ws),
    secret: vault,
    routes: extra,
    oidcExecute: [allowInsecureRequests],
    listen: { port: 0, hostname: "127.0.0.1", ...((o.sse?.idleTimeout ?? o.idleTimeout) ? { idleTimeout: o.sse?.idleTimeout ?? o.idleTimeout } : {}) },
    ...(o.origin ? { origin: o.origin } : {}),
  });
  cleanups.push(() => http.stop());
  const base = http.url;
  // The Origin the board's own page sends.
  const origin = o.origin ?? base;
  const at = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });
  const signIn = async (): Promise<string> => {
    const r = await at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp: await totp() }) });
    expect(r.status).toBe(200);
    return cookieOf(r);
  };
  // A JSON mutation from the board's own page.
  const post = (path: string, cookie: string, body: unknown = {}, method = "POST") =>
    at(path, { method, headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  // A setting as the view and the rows both hold it; `settings` alone is a view that lags its row.
  const set = async (k: string, v: unknown) => {
    settings.set(k, v);
    await row(k, v);
  };
  const row = (k: string, v: unknown) =>
    w.db.owner.tx((tx) => tx.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, k, JSON.stringify(v)]));
  return { w, user, base, origin, at, signIn, post, settings, set, row, totp, extra };
}
export type Board = Awaited<ReturnType<typeof setup>>;

// Reads a live stream until a ping arrives or it ends.
export async function nextPing(res: Response): Promise<"ping" | "ended"> {
  const reader = res.body?.getReader();
  if (!reader) return "ended";
  const dec = new TextDecoder();
  let text = "";
  for (;;) {
    const r = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (r.done) return "ended";
    text += dec.decode(r.value);
    if (text.includes("event: ping")) {
      reader.releaseLock();
      return "ping";
    }
  }
}
