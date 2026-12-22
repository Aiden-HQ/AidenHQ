import { expect } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity } from "../src/identity/index.ts";
import { netPolicy } from "../src/modhost/index.ts";
import { oauthServer } from "./fakes/oauth-server.ts";
import { hostWorld, type HostWorld } from "./modhost-world.ts";


let h: HostWorld | undefined;
let vendor: ReturnType<typeof oauthServer> | undefined;
/** Closes the world and the vendor of every `setup` (call it from `afterEach`). */
export async function closeSignin() {
  await h?.close();
  await vendor?.stop();
  h = undefined;
  vendor = undefined;
}

// A module whose connections sign in to the fake vendor, written at test start because the manifest carries its port.
function signinModule(base: string): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-signin-"));
  const dir = join(root, "sgnvendor");
  mkdirSync(dir);
  const mcp = (auth: string, accounts = "one") => `{ transport: { kind: mcp, url: "${base}/mcp", auth: ${auth} }, accounts: ${accounts}, tools: { read: [ping] } }`;
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.20.0
name: sgnvendor
title: Sign-in vendor
description: Connections that sign in to the test vendor.
connections:
  sgn-dyn: ${mcp("{ kind: oauth, register: dynamic, scopes: { always: [read] } }", "many")}
  sgn-loop: ${mcp("{ kind: oauth, register: dynamic, scopes: { always: [read] } }")}
  sgn-plat: ${mcp("{ kind: oauth, register: dynamic, scopes: { always: [read] } }")}
  sgn-glean: ${mcp("{ kind: oauth, register: dynamic, scopes: { always: [read] } }")}
  sgn-google: ${mcp("{ kind: oauth, register: preregistered, client: { id_secret: google_id, secret_secret: google_secret }, scopes: { always: [read] } }")}
  sgn-bound: ${mcp("{ kind: oauth, register: preregistered, client_bound: true, client: { id_secret: bound_id }, scopes: { always: [read] } }")}
  sgn-device: ${mcp("{ kind: oauth, register: preregistered, device: true, client: { id_secret: device_id }, scopes: { always: [read] } }")}
  sgn-public: ${mcp("{ kind: oauth, register: preregistered, device: true, client: { id: \"${settings.public_client}\" }, scopes: { always: [read] } }")}
  sgn-borrow: ${mcp("{ kind: credential, credential: sgn-public }")}
  sgn-lend: ${mcp("{ kind: oauth, register: preregistered, client: { id_secret: lend_id }, scopes: { always: [read] } }", "many")}
  sgn-use: { transport: { kind: http, base: "${base}/api", auth: { kind: credential, credential: sgn-lend } }, accounts: many, tools: { read: [], write: [], destructive: [] } }
  sgn-open: { transport: { kind: http, base: "${base}/api", auth: { kind: none } }, tools: { read: [], write: [], destructive: [] } }
  sgn-worker: { transport: { kind: worker }, tools: { read: [ping] } }
  sgn-dialect: ${mcp("{ kind: oauth, register: preregistered, client: { id_secret: google_id }, scope_separator: \",\", token_in: authed_user, authorize_params: { access_type: offline, state: forged }, scopes: { always: [read, more], optional: { write: [post] } } }")}
  sgn-install: ${mcp("{ kind: oauth, register: preregistered, client_bound: true, client: { id_secret: google_id }, scope_separator: \",\", scope_param: user_scope, token_in: authed_user, install: { when: install_app, params: { scope: \"bot:a,bot:b\" }, save: { /access_token: bot_token } }, scopes: { always: [read] } }", "many")}
signins:
  - { id: sgn-install, label: Install, connection: sgn-install, route: {}, missing: not connected, stopped: stopped }
  - { id: sgn-dialect, label: Dialect, connection: sgn-dialect, route: {}, missing: not connected, stopped: stopped }
  - { id: sgn-dyn, label: Dyn, connection: sgn-dyn, route: {}, missing: not connected, stopped: stopped, access: { mail: { label: Dyn mail, scopes: [read] }, files: { label: Dyn files, scopes: [files] } } }
  - { id: sgn-loop, label: Loop, connection: sgn-loop, route: { loopback_only: true }, callback_path: /loop/callback, missing: not connected, stopped: stopped }
  - { id: sgn-plat, label: Platform, connection: sgn-plat, route: { loopback_only: true, callback_under: plat_domain }, callback_path: /plat/callback, missing: not connected, stopped: stopped }
  - { id: glean, label: Glean, connection: sgn-glean, route: {}, callback_path: /callback, missing: not connected, stopped: stopped }
  - { id: google, label: Google, connection: sgn-google, route: { named_host: true }, missing: not connected, stopped: stopped }
  - { id: sgn-bound, label: Bound, connection: sgn-bound, route: {}, missing: not connected, stopped: stopped }
  - { id: sgn-device, label: Device, connection: sgn-device, route: {}, missing: not connected, stopped: stopped }
  - { id: sgn-public, label: Public, connection: sgn-public, route: {}, missing: not connected, stopped: stopped }
  - { id: sgn-lend, label: Lend, connection: sgn-lend, route: {}, missing: not connected, stopped: stopped }
settings:
  public_client: { title: Public client, default: public-client }
  install_app: { title: App made here, default: "" }
  plat_domain: { title: Platform domain, default: "" }
secrets:
  bot_token: { header: authorization, prefix: "Bearer ", hosts: [127.0.0.1], shape: { pattern: "^xoxb-[a-z0-9-]{20,}$" } }
`,
  );
  return root;
}

export const PROBE = "probe-key-0123456789-0123456789-0123456789";

export async function setup(o: { board?: string; settings?: Record<string, string>; probeKey?: string; expiresIn?: number; openid?: boolean; nested?: boolean; flatSignIn?: boolean; sparse?: boolean; noTokenType?: boolean; revoked200?: boolean; noRevoke?: boolean; refuseRegistration?: string; outageRegistration?: string; kernelCredentials?: boolean } = {}) {
  vendor = oauthServer(o);
  const v = vendor;
  h = await hostWorld({
    dirs: { official: signinModule(v.base) },
    http: true,
    ...(o.kernelCredentials ? { kernelCredentials: true } : {}),
    ...(o.probeKey ? { probeKey: o.probeKey } : {}),
    ...(o.board ? { board: o.board } : {}),
    ...(o.settings ? { settings: { get: (_m: string, key: string) => o.settings?.[key] } } : {}),
    net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
  });
  const w = h;
  w.vault.put("secrets/sgnvendor/google_id", "google-client");
  w.vault.put("secrets/sgnvendor/google_secret", "google-secret-value");
  w.vault.put("secrets/sgnvendor/device_id", "device-client");
  w.vault.put("secrets/sgnvendor/bound_id", "app-one");
  w.vault.put("secrets/sgnvendor/lend_id", "lend-client");
  const http = w.core.http;
  if (!http) throw new Error("no http listener");
  // The kernel's identity on the same database and secret: the owner signs in for real (password and TOTP).
  const id = createIdentity(w.core.store, () => "test-secret-0123456789-0123456789-0123456789");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
  const user = await id.signUp(w.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signedIn = await id.signIn({ ...owner, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signedIn)) throw new Error(signedIn.why);
  const cookie = signedIn.cookie;
  const post = (path: string, body: unknown, c = cookie) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie: c, "content-type": "application/json" }, body: JSON.stringify(body) });
  // Start a sign-in as the owner, let the vendor approve it, and return where it sends the browser.
  const authorize = async (connection: string, body: unknown = {}) => {
    const r = await post(`/c/${connection}/auth/start`, body);
    const started: unknown = await r.json();
    if (typeof started !== "object" || started === null || !("url" in started) || typeof started.url !== "string") throw new Error(`start failed: ${JSON.stringify(started)}`);
    const back = await fetch(started.url, { redirect: "manual" });
    return { start: new URL(started.url), back: new URL(back.headers.get("location") ?? "") };
  };
  // The browser's landing: the same path and query, on the kernel's listener, with no session.
  const land = (back: URL) => fetch(`${http.url}${back.pathname}${back.search}`, { redirect: "manual" });
  const connect = async (connection: string, body: unknown = {}) => {
    const { back } = await authorize(connection, body);
    const r = await land(back);
    expect(r.status).toBe(200);
  };
  return { w, v, http, cookie, post, authorize, land, connect, status: (c: string) => w.q("select status, problem from core.connections where workspace_id = $1 and name = $2", [w.ws, c]).then((r) => r[0]) };
}
export const tokenFile = (w: HostWorld, c: string, a: string) => join(w.vault.dir, "connections", w.ws, c, `${a}.json`);
