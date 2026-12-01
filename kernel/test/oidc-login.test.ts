// `login: oidc` (oidc.ts): the identity provider signs the owner in, and only the owner's issuer and subject do. The provider
// here is an in-test issuer (discovery, keys, a token endpoint that checks PKCE and signs the ID token).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { request } from "node:http";
import * as client from "openid-client";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { openAccounts } from "../src/accounts.ts";
import { createAdmin } from "../src/admin.ts";
import { createOidc } from "../src/oidc.ts";
import { silent } from "./auth-helpers.ts";
import { serve } from "./helpers.ts";

const HOST = "signin.example.com";
const CLIENT = "aidenhq-test";
const OWNER_SUB = "00u-owner";
const REDIRECT = `https://${HOST}/auth/oidc/callback`;

let issuer, idp, accounts, adminSrv, offboarded = false, requireMfa = true;
/** code -> what the token endpoint will answer for it. */
const codes = new Map();
let key;

before(async () => {
  key = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  idp = await serve(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const json = (o, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
    if (u.pathname === "/.well-known/openid-configuration") return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"] });
    if (u.pathname === "/jwks") return json({ keys: [jwk] });
    if (u.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      // Okta's default: client_secret_basic (HTTP Basic, form body without the secret). POST is still accepted.
      const basic = /^Basic\s+(\S+)$/.exec(String(req.headers.authorization ?? ""));
      // Basic credentials are form-encoded (RFC 6749 §2.3.1): the client id comes back as e.g. `aidenhq%2Dtest`.
      const [rawId, basicSecret] = basic ? Buffer.from(basic[1]!, "base64").toString("utf8").split(":") : [];
      const basicId = rawId === undefined ? undefined : decodeURIComponent(rawId);
      const secretOk = f.get("client_secret") === "shh" || (basicId === CLIENT && basicSecret === "shh");
      const c = codes.get(f.get("code"));
      codes.delete(f.get("code")); // single use
      const verified = c && createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === c.challenge && secretOk && f.get("redirect_uri") === REDIRECT;
      if (!verified) return json({ error: "invalid_grant" }, 400);
      // An enrolled session: the provider recorded a second factor (`amr` without a bare password), unless the case says otherwise.
      const id_token = await new SignJWT({ nonce: c.nonce, email: "owner@example.com", ...(c.amr === null ? {} : { amr: c.amr ?? ["pwd", "mfa"] }), ...(c.acr !== undefined ? { acr: c.acr } : {}) }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(c.iss ?? issuer).setSubject(c.sub).setAudience(CLIENT).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
      return json({ access_token: "at", token_type: "Bearer", id_token });
    }
    res.writeHead(404).end();
  });
  issuer = idp.url;
  accounts = await openAccounts({ dataDir: ":memory:", hosts: [HOST], adminUrl: `https://${HOST}`, edgeSecret: () => "", notify: () => {}, log: silent, ownerEmail: () => "owner@example.com", ownerName: () => "Owner", loginMode: () => "oidc" });
  const oidc = createOidc({ issuer, clientId: CLIENT, ownerSubject: OWNER_SUB, redirectUri: REDIRECT, origin: `https://${HOST}`, relayKey: () => "relay-key", secret: () => "shh", requireMfa: () => requireMfa, signIn: (who, req) => accounts.signInOidc(req, who), offboarded: () => offboarded, execute: [client.allowInsecureRequests] });
  adminSrv = await serve(createAdmin({ accounts, oidc: () => oidc, ownerMessage: async () => ({ task: { identifier: "WOR-1" } }), owner: async () => ({ status: 200, json: {} }), hosts: () => [HOST], origins: () => [`https://${HOST}`], frameOrigins: () => [], boardUrl: () => "https://board.example.com" }));
});
after(() => { idp.s.close(); adminSrv.s.close(); accounts.close(); });

const get = (path, { cookie = "", method = "GET" } = {}) => new Promise((ok, no) => {
  const headers = { host: HOST, "x-forwarded-proto": "https", ...(cookie ? { cookie } : {}), ...(method === "POST" ? { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } : {}) };
  const r = request(`${adminSrv.url}${path}`, { method, headers }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => ok({ status: res.statusCode, location: String(res.headers.location ?? ""), cookies: res.headers["set-cookie"] ?? [], body: d })); });
  r.on("error", no);
  r.end(method === "POST" ? "" : undefined);
});
const jar = (cookies) => cookies.map((c) => c.split(";")[0]).join("; ");

/** Starts a sign-in, has the provider issue a code for `claims`, and returns the callback's answer. */
async function signIn(claims = { sub: OWNER_SUB }, { state, cookie } = {}) {
  const start = await get("/auth/oidc/start");
  assert.equal(start.status, 303);
  const to = new URL(start.location);
  const code = `code-${Math.random().toString(36).slice(2)}`;
  codes.set(code, { challenge: to.searchParams.get("code_challenge"), nonce: to.searchParams.get("nonce"), ...claims });
  return { start, to, back: await get(`/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state ?? to.searchParams.get("state"))}`, { cookie: cookie ?? jar(start.cookies) }) };
}
const session = (cookies) => accounts.sessionOf({ headers: { host: HOST, "x-forwarded-proto": "https", cookie: jar(cookies) } });

test("only the owner's issuer and subject sign in", async () => {
  // start: PKCE S256, a state and nonce, the registered redirect, a host-only attempt cookie
  const a = await signIn();
  assert.equal(a.to.origin + a.to.pathname, `${issuer}/authorize`);
  assert.equal(a.to.searchParams.get("code_challenge_method"), "S256");
  assert.equal(a.to.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(a.to.searchParams.get("client_id"), CLIENT);
  assert.ok(a.to.searchParams.get("state") && a.to.searchParams.get("nonce"));
  assert.match(a.start.cookies[0], /^__Host-aidenhq-oidc=.*Secure.*HttpOnly.*SameSite=Lax/);

  // the owner's sub: a ready owner session, made once
  assert.equal(a.back.status, 200);
  const who = await session(a.back.cookies);
  assert.equal(who?.ready, true);
  assert.equal(who?.account.owner, true);
  assert.equal(who?.account.email, "owner@example.com");
  assert.match(a.back.cookies.join("\n"), /__Host-better-auth\.session_token=/);
  assert.equal((await accounts.list()).length, 1);
  // a second sign-in is the same account
  const again = await signIn();
  assert.equal((await session(again.back.cookies))?.account.id, who.account.id);
  assert.equal((await accounts.list()).length, 1);

  // another subject: refused, no session cookie, no account
  const other = await signIn({ sub: "00u-someone-else" });
  assert.equal(other.back.status, 403);
  assert.ok(!other.back.cookies.some((c) => c.includes("better-auth.session_token")));
  // the same subject vouched for by another issuer: the provider's own check refuses it
  const foreign = await signIn({ sub: OWNER_SUB, iss: "https://idp.other.example" });
  assert.ok(foreign.back.status >= 400);
  assert.ok(!foreign.back.cookies.some((c) => c.includes("better-auth.session_token")));
  assert.equal((await accounts.list()).length, 1);

  // a state that names another origin, or was signed with another key, is refused even with a matching cookie (the relay's contract)
  const forge = (origin, key) => { const body = Buffer.from(JSON.stringify({ origin, nonce: "n", ts: Date.now() })).toString("base64url"); return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`; };
  for (const bad of [forge("https://other.example.com", "relay-key"), forge(`https://${HOST}`, "not-the-key")]) {
    const start = await get("/auth/oidc/start");
    const c = JSON.parse(Buffer.from(jar(start.cookies).split("=")[1], "base64url").toString());
    const cookie = `__Host-aidenhq-oidc=${Buffer.from(JSON.stringify({ ...c, state: bad })).toString("base64url")}`;
    assert.equal((await get(`/auth/oidc/callback?code=x&state=${encodeURIComponent(bad)}`, { cookie })).status, 400);
  }
  // a wrong state, or no attempt cookie, or a replayed callback: refused
  assert.equal((await signIn({ sub: OWNER_SUB }, { state: "x".repeat(22) })).back.status, 400);
  assert.equal((await signIn({ sub: OWNER_SUB }, { cookie: "" })).back.status, 400);
  const replay = await signIn();
  assert.equal(replay.back.status, 200);
  assert.equal((await get(`/auth/oidc/callback?code=gone&state=${replay.to.searchParams.get("state")}`, { cookie: jar(replay.start.cookies) })).status, 400);
});

test("a sign-in the provider recorded as password-only is refused: the owner's session is enrolled, so it needs a second factor", async () => {
  // Okta's amr names pwd alone (a policy that fell back to a password): no session, no account of its own.
  const passwordOnly = await signIn({ sub: OWNER_SUB, amr: ["pwd"] });
  assert.equal(passwordOnly.back.status, 403);
  assert.ok(!passwordOnly.back.cookies.some((c) => c.includes("better-auth.session_token")));
  // No amr at all and acr 0: the same refusal.
  assert.equal((await signIn({ sub: OWNER_SUB, amr: null, acr: "0" })).back.status, 403);
  // An acr that establishes a second factor without amr still counts (OIDC `acr`).
  assert.equal((await signIn({ sub: OWNER_SUB, amr: null, acr: "urn:mace:incommon:iap:silver" })).back.status, 200);
  assert.equal((await signIn({ sub: OWNER_SUB, amr: null, acr: "urn:okta:loa:2fa:any" })).back.status, 200);
  // Okta's single-factor values are one factor, whatever amr says: `1fa:any`, `1fa:pwd`, a bare numeric 1.
  for (const acr of ["urn:okta:loa:1fa:any", "urn:okta:loa:1fa:pwd", "1"]) assert.equal((await signIn({ sub: OWNER_SUB, amr: null, acr })).back.status, 403, acr);
  // A lone second method is one factor, not two: a password plus another method, or a bare `mfa`, is what a provider records for MFA.
  assert.equal((await signIn({ sub: OWNER_SUB, amr: ["otp"] })).back.status, 403);
  assert.equal((await signIn({ sub: OWNER_SUB, amr: ["hwk"] })).back.status, 403);
  assert.equal((await signIn({ sub: OWNER_SUB, amr: ["pwd", "hwk"] })).back.status, 200);
  assert.equal((await signIn({ sub: OWNER_SUB, amr: ["mfa"] })).back.status, 200);
});

test("a reset keeps the OIDC owner enrolled: it revokes the sessions and issues no dead password link", async () => {
  const first = await signIn();
  assert.equal(first.back.status, 200);
  const who = await session(first.back.cookies);
  assert.equal(who?.ready, true);
  // The operator's reset (ops/setup.sh --reset): no link (the set-password page is off), and the owner's next provider sign-in is still ready.
  assert.deepEqual(await accounts.reset("owner@example.com"), { url: null });
  assert.equal(await session(first.back.cookies), null, "the reset ended the old session");
  const again = await signIn();
  assert.equal(again.back.status, 200);
  assert.equal((await session(again.back.cookies))?.ready, true);
  assert.equal((await accounts.list()).length, 1);
});

test("an offboarded instance signs nobody in", async () => {
  const start = await get("/auth/oidc/start");
  const to = new URL(start.location);
  codes.set("late", { challenge: to.searchParams.get("code_challenge"), nonce: to.searchParams.get("nonce"), sub: OWNER_SUB });
  offboarded = true;
  try {
    assert.equal((await get("/auth/oidc/start")).status, 403);
    const back = await get(`/auth/oidc/callback?code=late&state=${to.searchParams.get("state")}`, { cookie: jar(start.cookies) });
    assert.equal(back.status, 403);
    assert.ok(!back.cookies.some((c) => c.includes("better-auth.session_token")));
  } finally { offboarded = false; }
});

test("the password, authenticator and first-run routes are off; sign-in goes to the provider", async () => {
  for (const [method, path] of [["POST", "/auth/sign-in"], ["GET", "/auth/totp"], ["POST", "/auth/totp"], ["GET", "/auth/set-password"], ["GET", "/auth/enrol"], ["GET", "/auth/password"], ["GET", "/setup"], ["POST", "/setup"]]) {
    assert.equal((await get(path, { method })).status, 404, `${method} ${path}`);
  }
  const page = await get("/auth/sign-in?next=%2Foauth2%2Fauthorize%3Fclient_id%3Dx");
  assert.equal(page.status, 303);
  assert.match(page.location, /^\/auth\/oidc\/start\?next=/);
});
