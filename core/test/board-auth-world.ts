import { expect } from "bun:test";
import { boardHttp } from "./board-http.ts";
import { join } from "node:path";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { allowInsecureRequests } from "openid-client";
import { createIdentity } from "../src/identity/index.ts";
import { sseRoutes, startHub, type AnyRoute, type RawRoute } from "../src/board/index.ts";
import { world, type World } from "./fixture.ts";
import { until } from "./until.ts";

export const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
export const CLIENT = { clientId: "aidenhq", clientSecret: "issuer-client-secret" };
export const vault = (n: string) => (n === "oidc_client_secret" ? CLIENT.clientSecret : `${n}-test-secret-0123456789abcdef0123456789`);
// Task 11's owner MCP replaces this: here only the bearer check in front of it matters.
export const mcp: RawRoute = { method: "POST", path: "/mcp", auth: "bearer", raw: async (_req, ctx) => Response.json({ jsonrpc: "2.0", id: 1, result: { user: ctx.user, via: ctx.via } }) };

export const cleanups: (() => Promise<void>)[] = [];
/** Closes every board `setup` started (call it from `afterEach`). */
export async function closeBoards() {
  for (const c of cleanups.splice(0).reverse()) await c();
}

// `sse`: the live streams on the listener, pinging at `pingMs`, with the listener's idle cut at `idleTimeout` seconds.
// `idleTimeout` and `routes`: the listener's idle cut in seconds, and more routes on it.
export async function setup(o: { origin?: string; sse?: { pingMs: number; idleTimeout?: number }; idleTimeout?: number; routes?: AnyRoute[] } = {}) {
  const w: World = await world();
  cleanups.push(() => w.close());
  // The fixture's owner has no password; this one signs in for real.
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  const user = await w.core.identity.signUp(w.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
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
  const totp = () => createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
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
export const cookieOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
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

