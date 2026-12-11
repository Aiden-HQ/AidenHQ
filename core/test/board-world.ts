import { expect } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { hashPassword } from "better-auth/crypto";
import { allowInsecureRequests } from "openid-client";
import { boardListen, boardRoutes, connectionStatusPort, isRaw, mountBoard, mountRoutes, sseRoutes, startHub, type AnyRoute, type BoardDeps, type BoardMountDeps, type ConnectionDeps, type McpPorts, type BoardPorts, type RawRoute, type Route } from "../src/board/index.ts";
import { EMBEDDING_MODEL } from "../src/models/index.ts";
import { runAfterSetup } from "../src/work/index.ts";
import { startHttp, type Http, type HttpOptions } from "../src/http/index.ts";
import { createIdentity } from "../src/identity/index.ts";
import { world, type World } from "./fixture.ts";

// The Board's test worlds: its routes behind the Board's gate with no listener (`boardWorld`), a listener with only the Board on it
// (`boardHttp`), and a signed-in owner on such a listener (`signIn`, `setup`).

type Opts = Parameters<typeof world>[0] & { ports?: Partial<BoardPorts>; summary?: BoardDeps["summary"] };

/** A part production always wires that this test only partly reaches: what `impl` gives answers; anything else throws. */
export function stub<T extends object>(what: string, impl: Partial<T> = {}): T {
  return new Proxy(impl, {
    get: (t, k) => {
      if (k in t || typeof k === "symbol" || k === "then") return Reflect.get(t, k);
      throw new Error(`test world: ${what}.${k} isn't part of this test`);
    },
  }) as T;
}

/** The Board's ports as a world with no module host or runners has them: empty reads, nothing loaded; a test hands its own. */
export function boardPorts(core: Pick<World["core"], "store" | "settings" | "billing">, work: BoardDeps["work"]): BoardPorts {
  return {
    search: { model: EMBEDDING_MODEL, billing: core.billing },
    status: connectionStatusPort(core.store, core.settings),
    afterSetup: { runAfterSetup: async (tx, ws) => void (await runAfterSetup({ ...work, tx, ws })) },
    today: { today: async () => undefined },
    taskLines: { lines: async () => [] },
    pages: { keysOf: () => undefined },
    sources: { resync: async () => undefined, whyNot: async () => [], resyncSubscription: async () => undefined, replay: async () => undefined },
    modules: { registry: () => undefined, catalogue: () => [] },
    skills: { list: () => [] },
    models: { catalog: () => "cold" },
    boxProof: { release: "test", ask: async () => ({ notConfigured: true, proofs: [] }), results: async () => [] },
  };
}

/** The owner MCP's ports as a world with no module host has them: no modules, no connections, no pages; the rest throws if reached. */
export function mcpParts(): McpPorts {
  return { modules: stub<McpPorts["modules"]>("modules", { list: async () => [] }), connect: { tiles: async () => [] }, pages: stub<McpPorts["pages"]>("pages", { pages: () => [] }), appSessions: stub("appSessions") };
}

/** Connections' parts as a world with no module host has them: nothing added, the GitHub App unread; the rest throws if reached. */
export function connectionParts(): Pick<ConnectionDeps, "signin" | "pairing" | "provider" | "setup" | "secrets" | "added" | "appState"> {
  return { signin: stub("signin"), pairing: stub("pairing"), provider: stub("provider"), setup: stub("setup"), secrets: stub("secrets"), added: stub<ConnectionDeps["added"]>("added", { list: async () => [] }), appState: async () => undefined };
}

/**
 * A running core with the Board's routes composed over it on a listener of their own. `call` goes through the Board's one
 * gate as the signed-in owner's page would: `signedOut` sends no cookie. A route's params fill its path; a GET's
 * input rides the query string, a POST's the JSON body.
 */
export async function boardWorld(o: Opts = {}) {
  const w = await world(o);
  const now = () => new Date(Date.now() + w.clock.offsetMs);
  const work = { engine: w.core.engine, now, attests: () => false };
  const all = boardRoutes({ store: w.core.store, settings: w.core.settings, writes: w.core.writes, work, ports: { ...boardPorts(w.core, work), ...o.ports }, ...(o.summary ? { summary: o.summary } : {}) });
  const json = all.filter((r): r is Route => !isRaw(r));
  const http = startHttp({ port: 0, hostname: "127.0.0.1" });
  mountRoutes(http, { identity: w.core.identity, ws: w.ws, origin: () => http.url, login: async () => "password" }, all);
  let session: Promise<string> | undefined;
  // Signs in once per world, on the first call that needs it.
  const cookie = () => (session ??= enrolOwner(w).then(({ totp }) => signInWith(w, totp)));
  async function call(method: "GET" | "POST", path: string, c: { input?: Record<string, unknown>; params?: Record<string, string>; signedOut?: boolean } = {}): Promise<{ status: number; body: unknown }> {
    const url = new URL(path.replace(/:(\w+)/g, (_, k: string) => encodeURIComponent(c.params?.[k] ?? "")), http.url);
    const headers: Record<string, string> = c.signedOut ? {} : { cookie: await cookie() };
    let body: string | undefined;
    if (method === "GET") for (const [k, v] of Object.entries(c.input ?? {})) url.searchParams.set(k, String(v));
    else {
      body = JSON.stringify(c.input ?? {});
      Object.assign(headers, { origin: http.url, "content-type": "application/json" });
    }
    const res = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }) });
    return { status: res.status, body: await res.json() };
  }
  return { ...w, routes: all as AnyRoute[], json, call, now, close: async () => (await http.stop(), await w.close()) };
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
// One hash for every world in the file: each costs a deliberate slow hash.
let hashed: Promise<string> | undefined;

// The fixture's owner has no password: this gives it `owner`'s address and password, and an authenticator, so it signs in for real.
async function enrolOwner(h: Signable) {
  await h.db.owner.tx(async (tx) => {
    await tx.query("update core.users set email = $2, name = $3 where id = $1", [h.ownerId, owner.email, owner.name]);
    await tx.query(`insert into auth.account ("accountId", "providerId", "userId", password, "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`, [h.ownerId, await (hashed ??= hashPassword(owner.password))]);
  });
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = () => createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  return { user: h.ownerId, totp };
}

async function signInWith(h: Signable, totp: () => Promise<string>): Promise<string> {
  const r = await h.core.identity.signIn({ ...owner, totp: await totp() });
  if ("kind" in r) throw new Error(r.why);
  return r.cookie;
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
export async function setup(o: { origin?: string; sse?: { pingMs: number; idleTimeout?: number }; idleTimeout?: number; routes?: AnyRoute[] | ((w: World) => AnyRoute[]) } = {}) {
  const w: World = await world();
  cleanups.push(() => w.close());
  const { user, totp } = await enrolOwner(w);
  const settings = new Map<string, unknown>();

  const extra: AnyRoute[] = [mcp, ...(typeof o.routes === "function" ? o.routes(w) : (o.routes ?? []))];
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
