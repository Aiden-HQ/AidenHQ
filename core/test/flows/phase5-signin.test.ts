import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createIdentity } from "../../src/identity/index.ts";
import { netPolicy, SIGNIN_LOOPBACK } from "../../src/modhost/index.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";

// Phase 5 sign-in proofs (Task 17 step 3): every provider that signs in through the Connections door runs its REAL
// manifest declaration (auth block, scopes, dialect, signin route) through the real kernel routes against a fake vendor
// (test/fakes/oauth-server.ts) that answers as the vendor's protocol does. Only the vendor's URLs are swapped for the fake's.
// Real-provider proofs are the coordinator's matrix, not these tests.

const modules = new URL("../../modules/", import.meta.url).pathname;

// Per provider: the real module, the vendor dialect the fake must speak, and the secrets its client needs in the vault.
const providers: { module: string; nested?: boolean; device?: boolean }[] = [
  { module: "clickhouse" },
  { module: "glean" },
  { module: "jira" },
  { module: "lightdash" },
  { module: "linear" },
  { module: "notion" },
  { module: "primer" },
  { module: "google" },
  { module: "hubspot" },
  { module: "microsoft" },
  { module: "slack", nested: true },
  { module: "github", device: true },
];

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});

let h: HostWorld | undefined;
let vendor: ReturnType<typeof oauthServer> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.stop();
  h = undefined;
  vendor = undefined;
});

// The real module's sign-in connections (an `oauth` auth block, or a `credential` borrowed from one) and `signins`
// and `settings`, with the vendor's addresses pointed at the fake.
// The fixture keeps only the connections that sign in, so a step that pairs or waits on one of the module's other connections drops that link.
function withoutPairing(flows: unknown): unknown {
  if (!Array.isArray(flows)) return flows;
  return flows.map((f) => ({ ...obj(f), steps: (Array.isArray(obj(f).steps) ? (obj(f).steps as unknown[]) : []).map((st) => Object.fromEntries(Object.entries(obj(st)).filter(([k]) => k !== "pairs" && k !== "pending_on" && k !== "check"))) }));
}

function realModule(name: string, base: string): { root: string; connections: string[]; secrets: string[]; manifest: Obj; revocable: boolean } {
  const real = obj(Bun.YAML.parse(readFileSync(join(modules, name, "manifest.yaml"), "utf8")));
  const connections: Obj = {};
  const secrets: string[] = [];
  // A provider with fixed endpoints is revocable only if it declares `revoke`; one found by discovery, if its metadata says so (the fake's does).
  let revocable = true;
  for (const [c, def] of Object.entries(obj(real.connections))) {
    const auth = obj(obj(obj(def).transport).auth);
    const oauth = obj(auth.oauth);
    if (!Object.keys(oauth).length && !auth.credential) continue;
    if (Object.keys(oauth).length) {
      const client = obj(oauth.client);
      for (const k of ["id_secret", "secret_secret"]) if (typeof client[k] === "string") secrets.push(client[k] as string);
      // The manifest schema takes only https endpoints, so the fake (http) is found by discovery instead; the declared
      // endpoints are asserted to be https on the vendor's own host below.
      if (oauth.endpoints) {
        revocable = "revoke" in obj(oauth.endpoints);
        for (const u of Object.values(obj(oauth.endpoints))) expect(String(u)).toMatch(/^https:\/\//);
        delete oauth.endpoints;
      }
    }
    connections[c] = { transport: { kind: "mcp", url: `${base}/mcp`, auth }, accounts: obj(def).accounts ?? "one", tools: { read: ["ping"] } };
  }
  const manifest = { protocol: 2, version: "1.0.0", core: "^3.0.0", name, title: name, description: `The real ${name} sign-in declaration.`, connections, signins: real.signins, settings: real.settings, ...(real.secrets ? { secrets: real.secrets } : {}), setup_flows: withoutPairing(real.setup_flows) };
  const root = mkdtempSync(join(tmpdir(), "ahq-p5signin-"));
  mkdirSync(join(root, name));
  writeFileSync(join(root, name, "manifest.yaml"), Bun.YAML.stringify(manifest));
  return { root, connections: Object.keys(connections), secrets, manifest, revocable };
}

// The fixture's owner has no password: the owner signs up with one and an authenticator, then signs in for a session cookie.
async function ownerCookie(w: HostWorld): Promise<string> {
  const id = createIdentity(w.core.store, () => "test-secret-0123456789-0123456789-0123456789");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
  const user = await id.signUp(w.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signedIn = await id.signIn({ ...owner, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signedIn)) throw new Error(signedIn.why);
  return signedIn.cookie;
}

async function setup(p: (typeof providers)[number], o: { expiresIn?: number; seed?: boolean } = {}) {
  // The fake's address is needed to build the module, and the module's declaration decides whether the fake advertises revocation.
  const declared = obj(Bun.YAML.parse(readFileSync(join(modules, p.module, "manifest.yaml"), "utf8")));
  const fixedWithoutRevoke = Object.values(obj(declared.connections)).some((d) => {
    const e = obj(obj(obj(obj(obj(d).transport).auth).oauth).endpoints);
    return Object.keys(e).length > 0 && !("revoke" in e);
  });
  vendor = oauthServer({ ...(o.expiresIn ? { expiresIn: o.expiresIn } : {}), ...(p.nested ? { nested: true } : {}), ...(fixedWithoutRevoke ? { noRevoke: true } : {}) });
  const v = vendor;
  const mod = realModule(p.module, v.base);
  h = await hostWorld({
    dirs: { official: mod.root },
    parts: { board: boardPart },
    withBoard: true,
    net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
  });
  const w = h;
  if (o.seed !== false) for (const s of mod.secrets) w.vault.put(`secrets/${p.module}/${s}`, `${s}-value`);
  const http = w.core.http;
  if (!http) throw new Error("no http listener");
  const cookie = await ownerCookie(w);
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });
  const status = (c: string) => w.q("select status, problem from core.connections where workspace_id = $1 and name = $2", [w.ws, c]).then((r) => r[0]);
  // The owner starts the sign-in the way the Connections door does (POST /api/connections/:id/connect); the vendor approves;
  // the browser lands with no session, and a loopback return is finished by pasting its address into Test.
  const connect = async (connection: string, extra: Obj = {}) => obj(await (await post(`/api/connections/${connection}/connect`, { returnTo: "/#/connections", ...extra })).json());
  const authorize = async (connection: string) => {
    const started = await connect(connection);
    const url = started.url;
    if (typeof url !== "string") throw new Error(`start failed: ${JSON.stringify(started)}`);
    const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
    return { start: new URL(url), back, paste: started.paste };
  };
  const land = async (connection: string, a: { back: URL; paste?: unknown }) =>
    a.paste === "url" ? post(`/api/connections/${connection}/test`, { url: a.back.toString() }) : fetch(`${http.url}${a.back.pathname}${a.back.search}`, { redirect: "manual" });
  const device = async (connection: string) => {
    const started = await connect(connection);
    const code = obj(started.device).code;
    if (typeof code !== "string") throw new Error(`no device code: ${JSON.stringify(started)}`);
    v.approve(code);
    await until(`${connection} device sign-in lands`, async () => (await status(connection))?.status === "connected");
  };
  const tokenFile = (c: string) => join(w.vault.dir, "connections", w.ws, c, "default.json");
  return { w, v, mod, status, authorize, land, device, post, tokenFile };
}

const sign = (m: Obj) => {
  const signins = m.signins as Obj[];
  const first = signins[0] as Obj;
  return { id: String(first.id), connection: String(first.connection), callbackPath: typeof first.callback_path === "string" ? first.callback_path : undefined };
};
const scopesOf = (m: Obj, connection: string): string[] => {
  const scopes = obj(obj(obj(obj(obj(obj(m.connections)[connection]).transport).auth).oauth).scopes);
  return Array.isArray(scopes.always) ? (scopes.always as string[]) : [];
};

for (const p of providers) {
  const real = obj(Bun.YAML.parse(readFileSync(join(modules, p.module, "manifest.yaml"), "utf8")));
  const mode = p.device ? "device" : Object.values(obj(real.connections)).some((d) => obj(obj(obj(obj(obj(d).transport).auth).oauth)).register === "preregistered") ? "preregistered" : "dynamic";

  test(`${p.module} (${mode}): redirect, exchange, refresh, and a dead grant asks to reconnect`, async () => {
    const s = await setup(p, { expiresIn: 30 });
    const { id, connection, callbackPath } = sign(s.mod.manifest);
    expect((await s.status(connection))?.status).toBe("needs_connect");

    if (p.device) {
      // Device flow (RFC 8628): code + poll, no redirect.
      await s.device(connection);
      expect(s.v.stats.deviceClients).toHaveLength(1);
    } else {
      // Redirect: the authorize URL the owner is sent to.
      const started = await s.authorize(connection);
      const { start, back } = started;
      const want = `${SIGNIN_LOOPBACK}${callbackPath ?? `/${id}/callback`}`;
      expect(start.searchParams.get("redirect_uri")).toBe(want);
      expect(start.searchParams.get("response_type")).toBe("code");
      expect(start.searchParams.get("code_challenge_method")).toBe("S256");
      expect(start.searchParams.get("code_challenge")).toBeTruthy();
      expect(start.searchParams.get("state")).toBeTruthy();
      expect(start.searchParams.get("client_id")).toBe(mode === "preregistered" ? `${(s.mod.secrets[0] ?? "")}-value` : "client-1");
      // Every scope the real manifest always asks for is on the URL (in the vendor's own separator).
      const param = obj(obj(obj(obj(obj(s.mod.manifest.connections)[connection]).transport).auth).oauth).scope_param;
      const asked = (start.searchParams.get(typeof param === "string" ? param : "scope") ?? "").split(/[ ,]/);
      for (const sc of scopesOf(s.mod.manifest, connection)) expect(asked).toContain(sc);
      // Exchange: the callback redeems the code with the PKCE verifier and saves the token.
      expect(back.searchParams.get("state")).toBe(start.searchParams.get("state"));
      expect((await s.land(connection, started)).status).toBe(200);
      expect(s.v.stats.register).toBe(mode === "dynamic" ? 1 : 0);
    }
    expect(await s.status(connection)).toEqual({ status: "connected", problem: null });
    expect((statSync(s.tokenFile(connection)).mode & 0o777).toString(8)).toBe("600");

    // Refresh: the token is inside its refresh window, so the next use rotates it against the vendor's token endpoint.
    const got = await s.w.host.credentials.get(connection);
    expect(got?.value).toBe("at-2");
    expect(s.v.stats.refresh).toBe(1);
    expect(await s.status(connection)).toEqual({ status: "connected", problem: null });

    // Dead grant: the vendor has revoked it, so the connection reads as signed out and asks to connect again.
    s.v.cfg.revoked = true;
    expect(await s.w.host.credentials.get(connection)).toBeUndefined();
    expect(await s.status(connection)).toEqual({ status: "needs_connect", problem: null });

    // Reconnect works from there.
    s.v.cfg.revoked = false;
    if (p.device) await s.device(connection);
    else expect((await s.land(connection, await s.authorize(connection))).status).toBe(200);
    expect((await s.status(connection))?.status).toBe("connected");

    // Disconnect: the owner's route revokes the grant at the vendor (RFC 7009), then forgets the sign-in locally.
    const held = z.object({ refresh_token: z.string() }).parse(JSON.parse(readFileSync(s.tokenFile(connection), "utf8")));
    expect(s.v.stats.revoked).toEqual([]);
    // Revoked at the vendor where the real declaration has a revocation endpoint (fixed `revoke`, or discovery); GitHub's and Microsoft's declare none, so nothing is reported revoked.
    expect(await (await s.post(`/api/connections/${connection}/disconnect`, { account: "default" })).json()).toEqual(s.mod.revocable ? { ok: true, revoked: true } : { ok: true });
    if (s.mod.revocable) expect(s.v.stats.revoked).toContain(held.refresh_token);
    else expect(s.v.stats.revoked).toEqual([]);
    expect(await s.status(connection)).toEqual({ status: "needs_connect", problem: null });
    expect(await s.w.host.credentials.get(connection)).toBeUndefined();
  });
}

test("github_official borrows github's one device sign-in", async () => {
  const s = await setup({ module: "github", device: true });
  await s.device("github");
  expect((await s.status("github_official"))?.status).toBe("connected");
  expect((await s.w.host.credentials.get("github_official"))?.value).toBe((await s.w.host.credentials.get("github"))?.value);
});

test("closing the Connect dialog cancels a pending device code: approving it afterwards saves nothing", async () => {
  const s = await setup({ module: "github", device: true });
  const started = obj(await (await s.post("/api/connections/github/connect", { returnTo: "/#/connections" })).json());
  const code = obj(started.device).code;
  if (typeof code !== "string") throw new Error(`no device code: ${JSON.stringify(started)}`);
  expect((await s.post("/api/connections/github/pair/cancel", {})).status).toBe(200);
  s.v.approve(code);
  await new Promise((r) => setTimeout(r, 400));
  expect((await s.status("github"))?.status).not.toBe("connected");
});

test("a paste step's value is stored through the setup step route and reaches its connection", async () => {
  // HubSpot's own client id and secret are pasted by its setup flow, not seeded into the vault.
  const s = await setup({ module: "hubspot" }, { seed: false });
  const { w } = s;
  const step = (stepId: string, value: string) => s.post("/api/connections/setup/hubspot", { flow: "hubspot", step: stepId, input: { value } });
  const secret = (name: string) => w.vault.vault.get(`secrets/hubspot/${name}`);
  expect(secret("hubspot_client_id")).toBeUndefined();
  for (const [name, value] of [["hubspot_client_id", "pasted-client-id"], ["hubspot_client_secret", "pasted-client-secret"]] as const) {
    const r = await step(name, value);
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(JSON.parse(body)).toEqual({ result: { saved: name } });
    expect(body).not.toContain(value);
    expect(secret(name)).toBe(value);
  }
  // The connection's sign-in uses what was pasted: the vendor is asked with that client id, and the code redeems only with that secret.
  s.v.cfg.clientSecret = "pasted-client-secret";
  const started = await s.authorize("hubspot");
  expect(started.start.searchParams.get("client_id")).toBe("pasted-client-id");
  expect((await s.land("hubspot", started)).status).toBe(200);
  expect((await s.status("hubspot"))?.status).toBe("connected");
  // A step the module does not declare stores nothing.
  expect((await step("not_a_step", "x")).status).toBeGreaterThanOrEqual(400);
});

test("a paste step that declares a shape rejects a malformed value and stores a good one for its connection", async () => {
  // A kernel-level fixture (the route is generic): one connection whose bearer secret must look like `tok-` and eight letters.
  const root = mkdtempSync(join(tmpdir(), "ahq-p5paste-"));
  mkdirSync(join(root, "pasty"));
  const secrets = { tok: { header: "authorization", prefix: "Bearer ", hosts: ["example.test"], shape: { pattern: "^tok-[a-z]{8}$" } } };
  const connections = { pasty: { transport: { kind: "http", base: "https://example.test", auth: { header: "authorization", secret: "tok", prefix: "Bearer " } }, tools: { read: [] } } };
  const setup_flows = [{ id: "pasty", label: "Pasty", steps: [{ id: "tok", kind: "paste", secret: "tok" }] }];
  writeFileSync(join(root, "pasty", "manifest.yaml"), Bun.YAML.stringify({ protocol: 2, version: "1.0.0", core: "^3.0.0", name: "pasty", title: "Pasty", description: "A paste-only fixture.", connections, secrets, setup_flows }));
  h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: root } });
  const w = h;
  const http = w.core.http;
  if (!http) throw new Error("no http listener");
  const cookie = await ownerCookie(w);
  const step = (value: string) => fetch(`${http.url}/api/connections/setup/pasty`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify({ flow: "pasty", step: "tok", input: { value } }) });
  const bad = await step("not-a-token");
  expect(bad.status).toBeGreaterThanOrEqual(400);
  expect(w.vault.vault.get("secrets/pasty/tok")).toBeUndefined();
  expect((await step("tok-abcdefgh")).status).toBe(200);
  expect(w.vault.vault.get("secrets/pasty/tok")).toBe("tok-abcdefgh");
  expect(await w.host.credentials.headers({ connection: "pasty", account: "default" })).toEqual({ authorization: "Bearer tok-abcdefgh" });
});

test("POST /api/secrets takes no secret without an owner session", async () => {
  const s = await setup({ module: "hubspot" }, { seed: false });
  const http = s.w.core.http;
  if (!http) throw new Error("no http listener");
  const r = await fetch(`${http.url}/api/secrets`, { method: "POST", headers: { origin: http.url, "content-type": "application/json" }, body: JSON.stringify({ module: "hubspot", secret: "hubspot_client_secret", value: "nope" }) });
  expect(r.status).toBe(401);
  expect(s.w.vault.vault.get("secrets/hubspot/hubspot_client_secret")).toBeUndefined();
});
