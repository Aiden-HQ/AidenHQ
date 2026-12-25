import { expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { hashPassword } from "better-auth/crypto";
import { boardPart } from "../src/board/index.ts";
import type { ToolPorts } from "../src/writes/index.ts";
import { world, type World } from "./fixture.ts";
import { hostWorld } from "./modhost-world.ts";
import { until } from "./until.ts";

// The Board's test worlds: the kernel's own start (`startCore` with `boardPart`, as production composes it) with the owner signed in
// for real. `boardWorld` is one core with the Board on its listener (`call` goes through the Board's one gate as the owner's page
// would); `setup` is a fresh core whose Board a test shapes (origin, live-stream cadence, extra routes) and drives over `fetch`.

type WorldOpts = NonNullable<Parameters<typeof world>[0]>;
// The world's options, whose Board listens on the world's own loopback listener unless the test says otherwise.
type Opts = Omit<WorldOpts, "board"> & { board?: Omit<NonNullable<WorldOpts["board"]>, "listen"> & { listen?: NonNullable<WorldOpts["board"]>["listen"] } };

const LISTEN = { port: 0, hostname: "127.0.0.1" };

/**
 * A running core with the Board on its listener. `call` goes through the Board's one gate as the signed-in owner's page would:
 * `signedOut` sends no cookie. A route's params fill its path; a GET's input rides the query string, a POST's the JSON body.
 */
export async function boardWorld(o: Opts = {}) {
  // The module host here is an empty one, so tools are the ones a test's `core.tools` rows name: a write prepares as it was asked.
  const tools: ToolPorts = { prepare: async (_ref, c) => ({ args: c.args }), read: async () => ({ kind: "refused", code: "not_wired", why: "no module serves reads in this world" }) };
  const w = await world({ tools, ...o, parts: { ...o.parts, board: boardPart }, board: { listen: LISTEN, ...o.board } });
  return { ...w, ...boardCaller(w) };
}

/** `call` over any running core that has the Board on its listener (a `hostWorld` with fixture modules and `withBoard`, say). */
export function boardCaller(w: Signable & Pick<World, "clock">) {
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const now = () => new Date(Date.now() + w.clock.offsetMs);
  let session: Promise<string> | undefined;
  // Signs in once per world, on the first call that needs it.
  const cookie = () => (session ??= enrolOwner(w).then(({ totp }) => signInWith(w, totp)));
  async function call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, c: { input?: Record<string, unknown>; params?: Record<string, string>; signedOut?: boolean } = {}): Promise<{ status: number; body: unknown }> {
    const url = new URL(path.replace(/:(\w+)/g, (_, k: string) => encodeURIComponent(c.params?.[k] ?? "")), http!.url);
    const headers: Record<string, string> = c.signedOut ? {} : { cookie: await cookie() };
    let body: string | undefined;
    if (method === "GET") for (const [k, v] of Object.entries(c.input ?? {})) url.searchParams.set(k, String(v));
    else {
      body = JSON.stringify(c.input ?? {});
      Object.assign(headers, { origin: http!.url, "content-type": "application/json" });
    }
    const res = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }) });
    return { status: res.status, body: await res.json() };
  }
  return { http, call, now, cookie };
}
export type BoardWorld = Awaited<ReturnType<typeof boardWorld>>;

/**
 * A module that serves read tools of one connection from a worker, as a test writes it: each `reads` entry is a tool and the JavaScript
 * expression it answers with (`input` is the call's argument); `extra` is more manifest (its points, agents, journeys, pages); `pages` maps
 * each page it declares to its view, which the worker serves as the frame asks for it.
 */
export function workerModule(name: string, reads: Record<string, string>, o: { connection?: string; extra?: string; pages?: Record<string, string>; requires?: string[] } = {}) {
  const connection = o.connection ?? name;
  const tools = Object.keys(reads);
  const manifest = `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A module written by a test.\nrequires:\n${["board", ...(o.requires ?? [])].map((r) => `  - ${r}\n`).join("")}worker: { entry: src/main.ts }\nconnections:\n  ${connection}:\n    transport: { kind: worker }\n    returns: untrusted\n    tools: { read: [${tools.join(", ")}] }\n${o.extra ?? ""}`;
  const described = tools.map((t) => `${t}: { description: "A read.", input_schema: { type: "object", additionalProperties: true } }`).join(", ");
  const views = JSON.stringify(o.pages ?? {});
  const ops = o.pages ? `ops: { page: (rest) => { const uri = ${views}[rest]; if (!uri) throw new Error("no page " + rest); return { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>" + rest + "</title>" }] }; } }, ` : "";
  const worker = `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ ${ops}tools: { ${JSON.stringify(connection)}: { ${tools.map((t) => `${t}: async (input) => (${reads[t]})`).join(", ")} } }, hooks: { tools: () => ({ ${JSON.stringify(connection)}: { ${described} } }) } });\n`;
  return { manifest, worker };
}

/**
 * A core with the Board and a module host over modules a test writes: each is a manifest (and a worker, when it serves tools, and any other files), beside the
 * shipped `board` module that gives them the points they contribute to. `call` is `boardWorld`'s.
 */
export async function boardModulesWorld(mods: Record<string, { manifest: string; worker?: string; files?: Record<string, string> }>, o: Omit<NonNullable<Parameters<typeof hostWorld>[0]>, "dirs" | "withBoard" | "parts"> & { local?: typeof mods; listen?: Partial<NonNullable<WorldOpts["board"]>["listen"]>; speech?: NonNullable<WorldOpts["board"]>["speech"] } = {}) {
  const { local, listen, speech, ...rest } = o;
  const write = (dir: string, set: typeof mods) => {
    for (const [name, m] of Object.entries(set)) {
      mkdirSync(join(dir, name, "src"), { recursive: true });
      writeFileSync(join(dir, name, "manifest.yaml"), m.manifest);
      if (m.worker) writeFileSync(join(dir, name, "src", "main.ts"), m.worker);
      for (const [file, text] of Object.entries(m.files ?? {})) {
        mkdirSync(dirname(join(dir, name, file)), { recursive: true });
        writeFileSync(join(dir, name, file), text);
      }
    }
  };
  const dir = mkdtempSync(join(tmpdir(), "ahq-board-mods-"));
  cpSync(new URL("../modules/board", import.meta.url).pathname, join(dir, "board"), { recursive: true });
  write(dir, mods);
  // `local`: modules of the install's own (the local tier), beside the official ones.
  const localDir = mkdtempSync(join(tmpdir(), "ahq-board-local-"));
  if (local) write(localDir, local);
  const w = await hostWorld({ ...rest, dirs: { official: dir, ...(local ? { local: localDir } : {}) }, parts: { board: boardPart }, withBoard: { listen: { ...LISTEN, ...listen }, ...(speech ? { speech } : {}) } });
  const loaded = [...w.host.registry.modules.keys()];
  for (const name of [...Object.keys(mods), ...Object.keys(local ?? {})]) if (!loaded.includes(name)) throw new Error(`${name} did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  return { ...w, ...boardCaller(w) };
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

export const cleanups: (() => Promise<void>)[] = [];
/** Closes every board `setup` started (call it from `afterEach`). */
export async function closeBoards() {
  for (const c of cleanups.splice(0).reverse()) await c();
}

/** The Board's extra routes as `board.routes` takes them. */
type BoardRoutes = NonNullable<NonNullable<Opts>["board"]>["routes"];
type Extra = NonNullable<BoardRoutes>;

// A Board listener over a fresh core whose owner signs in for real. `sse`: the live streams' ping cadence `pingMs`, with the listener's
// idle cut at `idleTimeout` seconds; `idleTimeout` alone: the listener's idle cut in seconds. `routes`: more routes on the Board's gate.
export async function setup(o: { origin?: string; sse?: { pingMs: number; idleTimeout?: number }; idleTimeout?: number; routes?: Extra } = {}) {
  const idle = o.sse?.idleTimeout ?? o.idleTimeout;
  const w: World = await world({
    parts: { board: boardPart },
    board: { listen: { ...LISTEN, ...(idle ? { idleTimeout: idle } : {}) }, ...(o.origin ? { origin: o.origin } : {}), ...(o.sse ? { pingMs: o.sse.pingMs } : {}), ...(o.routes ? { routes: o.routes } : {}) },
  });
  cleanups.push(() => w.close());
  const { user, totp } = await enrolOwner(w);
  const base = w.core.http?.url ?? "";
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
  const row = (k: string, v: unknown) =>
    w.db.owner.tx((tx) => tx.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, k, JSON.stringify(v)]));
  // A setting once the settings view (which follows its rows by notification) holds it too.
  const set = async (k: string, v: unknown) => {
    await row(k, v);
    await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
    await until(`the settings view holds ${k}`, async () => JSON.stringify(w.core.view.get(w.ws, k)) === JSON.stringify(v) || undefined);
  };
  return { w, user, base, origin, at, signIn, post, set, row, totp };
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

const FENCED = /^<untrusted-data source="[^"]*">([\s\S]*)<\/untrusted-data>$/;
// Keys whose object or array value comes back as one fence around its JSON.
const OPAQUE = new Set(["value", "default", "before", "after", "decl"]);
/** An owner-MCP result with its untrusted-data fences taken off, to compare with what the Board's own route answers. */
export function unfence(v: unknown, key = ""): unknown {
  if (typeof v === "string") {
    const text = v.replace(FENCED, "$1").replace(/&lt;(\/?untrusted-data)/gi, "<$1");
    return OPAQUE.has(key) && text !== v && /^[[{]/.test(text) ? JSON.parse(text) : text;
  }
  if (Array.isArray(v)) return v.map((x) => unfence(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unfence(x, k)]));
  return v;
}

/**
 * The owner's Claude on the Board's `/mcp`: discovers from its 401, registers, authorizes as the signed-in owner (`cookie`), consents and
 * exchanges the code, then calls tools. `tool` answers the MCP result; `data` the tool's data with its fences off, refusing an error.
 */
export async function mcpClient(url: string, cookie: string) {
  const c = client(url, cookie);
  const challenge = (await fetch(`${url}/mcp`, { method: "POST", body: "{}" })).headers.get("www-authenticate") ?? "";
  const meta = await (await fetch(/resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "")).json();
  const as = await (await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "Claude" }) });
  const clientId = String((await reg.json()).client_id);
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s1", resource: meta.resource, scope: "offline_access" });
  const auth = await fetch(`${as.authorization_endpoint}?${q}`, { headers: { cookie }, redirect: "manual" });
  const consent = new URL(auth.headers.get("location") ?? "", url);
  const ok = await c.post("/oauth2/consent", { accept: true, oauth_query: consent.hash.slice(consent.hash.indexOf("?") + 1) });
  const code = new URL(String((await ok.json()).url)).searchParams.get("code") ?? "";
  const tok = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: meta.resource }) });
  expect(tok.status).toBe(200);
  const token = String((await tok.json()).access_token);
  let id = 0;
  const rpc = (method: string, params: unknown, bearer = token) =>
    fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  type Result = { content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const r = await rpc("tools/call", { name, arguments: args });
    expect(r.status).toBe(200);
    return ((await r.json()) as { result: Result }).result;
  };
  const data = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await tool(name, args);
    expect([name, r.isError ?? false]).toEqual([name, false]);
    return unfence(r.structuredContent);
  };
  return { token, rpc, tool, data };
}
