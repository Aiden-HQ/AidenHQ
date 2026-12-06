import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { world } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("startCore with the board serves sign-in, the session, Home, Settings and the live stream on its one listener", async () => {
  const w = await world({ board: { listen: { port: 0, hostname: "127.0.0.1" }, pingMs: 50 } });
  cleanups.push(() => w.close());
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  // The fixture's owner has no password; this one signs in for real.
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  if (typeof (await w.core.identity.signUpOwner(w.ws, owner)) !== "string") throw new Error("sign-up failed");
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const at = (path: string, init: RequestInit = {}) => fetch(`${http.url}${path}`, { redirect: "manual", ...init });

  expect((await at("/api/session")).status).toBe(401);
  const signed = await at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  expect(signed.status).toBe(200);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");

  const session = await at("/api/session", { headers: { cookie } });
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ role: "owner", ready: true, login: "password" });
  const home = await at("/api/home", { headers: { cookie } });
  expect(home.status).toBe(200);
  expect(await home.json()).toMatchObject({ since: { clamped: false }, needs: { total: 0 } });
  expect((await at("/api/settings", { headers: { cookie } })).status).toBe(200);
  // Get started finishes once, through the work module's after_setup runner.
  const finish = () => at("/api/get-started", { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: "{}" });
  expect((await finish()).status).toBe(200);
  expect((await w.q("select onboarded_at is not null as done from core.workspaces where id = $1", [w.ws]))[0]?.done).toBe(true);
  expect((await finish()).status).toBe(200);

  const ac = new AbortController();
  const events = await at("/api/events", { headers: { cookie }, signal: ac.signal });
  expect(events.status).toBe(200);
  expect(events.headers.get("content-type")).toStartWith("text/event-stream");
  const reader = events.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  // Its first frame names where it stands (an id-only checkpoint) or is a ping.
  expect(first).toMatch(/^(id|event): /);
  ac.abort();
  await reader.cancel().catch(() => undefined);
  // Nothing the Board doesn't serve is answered by it as a page.
  expect((await at("/c/glean/auth/status", { headers: { cookie } })).status).toBe(404);
});

test("startCore without the board starts no listener", async () => {
  const w = await world();
  cleanups.push(() => w.close());
  expect(w.core.http).toBeUndefined();
});

test("with the module host, 3a's sign-in routes and the Board answer on the same origin", async () => {
  const h = await hostWorld({ withBoard: true });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  // 3a's own route, registered on the listener, answers before the Board's catch-all.
  const signin = await fetch(`${http.url}/c/probe/auth/status`);
  expect(signin.status).toBe(401);
  expect(await signin.json()).toMatchObject({ kind: "refused", code: "not_owner" });
  const session = await fetch(`${http.url}/api/session`);
  expect(session.status).toBe(401);
  expect(await session.json()).not.toHaveProperty("kind");
});

test("an owner-added connection saved through the mounted Board shows under Added by you", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  cleanups.push(() => vendor.close());
  const h = await hostWorld({ withBoard: true, dirs: { official: "/nonexistent" }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  if (typeof (await h.core.identity.signUpOwner(h.ws, owner)) !== "string") throw new Error("sign-up failed");
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });

  const tried = await post("/api/connections/added/try", { kind: "mcp", url: vendor.url, auth: { mode: "none" } });
  expect(await tried.json()).toMatchObject({ ok: true, tools: [{ name: "search", proposed: "read" }] });
  const saved = await post("/api/connections/added", { name: "notes", label: "Notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }] });
  expect(saved.status).toBe(200);
  const list = (await (await fetch(`${http.url}/api/connections`, { headers: { cookie } })).json()) as { added: { name: string; title: string }[]; tiles: { name: string }[] };
  expect(list.added).toEqual([expect.objectContaining({ name: "notes", title: "Notes" })]);
  expect(list.tiles.some((t) => t.name === "notes")).toBe(false);
  // A stale save is a conflict the web can tell apart.
  expect((await post("/api/connections/added", { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [] })).status).toBe(409);
}, 60_000);
