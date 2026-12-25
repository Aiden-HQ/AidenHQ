import { afterEach, expect, test } from "bun:test";
import { boardWorld, cleanups, closeBoards, cookieOf, CLIENT, nextPing, owner, setup, type Board } from "../board-world.ts";
import { burstHeld } from "../password-gate.ts";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { z } from "zod";
import { firstRunRoutes, issueSetupLink, type BoardOpts } from "../../src/board/index.ts";
import { AgentId, AttemptId, UserId, WorkspaceId } from "../../src/kinds/index.ts";
import { runReset } from "../../src/lifecycle/index.ts";
import { openVault, readMasterKey } from "../../src/modhost/index.ts";
import { fakeIssuer } from "../fakes/oidc-issuer.ts";
import { until } from "../until.ts";


afterEach(closeBoards);

// A malformed body's 400 also names each field that didn't match.
const MALFORMED_EXTRA = ["errors"];
// The header a paired phone's requests carry, and the secret every world's core is started with.
const DEVICE_HEADER = "x-aidenhq-device";
const vault = (_name: string) => "test-secret-0123456789-0123456789-0123456789";
type Probe = ReturnType<NonNullable<BoardOpts["routes"]>>[number];



// Discover from /mcp's 401, register, authorize as the signed-in owner, consent, and exchange the code form-encoded:
// no Origin anywhere but the web's consent post.
// `beforeExchange` runs between consent and the code exchange (the exchange may then be refused).
async function mcpToken(b: Board, cookie: string, beforeExchange?: () => Promise<void>): Promise<string> {
  return (await mcpGrant(b, cookie, beforeExchange)).access;
}

// The whole grant: its tokens, whether its refresh token still refreshes, and whether a fresh authorize by the same client
// (with `cookie`'s session) asks for consent again instead of answering at once.
async function mcpGrant(b: Board, cookie: string, beforeExchange?: () => Promise<void>, consent = (post: () => Promise<Response>) => post()) {
  const challenge = (await b.at("/mcp", { method: "POST", body: "{}" })).headers.get("www-authenticate") ?? "";
  const meta = await (await fetch(/resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "")).json();
  expect(meta.resource).toBe(`${b.base}/mcp`);
  const as = await (await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  expect(as.issuer).toBe(b.base);
  // Discovery names only what this listener serves.
  expect(Object.keys(as).filter((k) => k.startsWith("introspection_") || k.startsWith("dpop_"))).toEqual([]);
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "Claude" }) });
  expect(reg.status).toBeLessThan(300);
  const clientId = String((await reg.json()).client_id);
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s1", resource: meta.resource, scope: "offline_access" });
  const auth = await fetch(`${as.authorization_endpoint}?${q}`, { headers: { cookie }, redirect: "manual" });
  expect(auth.status).toBe(302);
  const page = new URL(auth.headers.get("location") ?? "", b.base);
  expect(page.hash.startsWith("#/consent")).toBe(true);
  // The consent page asks the kernel for the name the client registered under, as the signed-in owner only.
  const named = await b.at(`/api/consent-client?client_id=${encodeURIComponent(clientId)}`, { headers: { cookie } });
  expect(await named.json()).toEqual({ name: "Claude" });
  expect((await b.at(`/api/consent-client?client_id=${encodeURIComponent(clientId)}`)).status).toBe(401);
  expect(await (await b.at("/api/consent-client?client_id=unknown", { headers: { cookie } })).json()).toEqual({ name: null });
  const ok = await consent(() => b.post("/oauth2/consent", cookie, { accept: true, oauth_query: page.hash.slice(page.hash.indexOf("?") + 1) }));
  expect(ok.status).toBe(200);
  const code = new URL(String((await ok.json()).url)).searchParams.get("code") ?? "";
  if (beforeExchange) await beforeExchange();
  const tok = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: meta.resource }) });
  if (!beforeExchange) expect(tok.status).toBe(200);
  const got = await tok.json();
  const refresh = String(got.refresh_token ?? "");
  return {
    access: String(got.access_token ?? ""),
    refresh,
    refreshes: async () => (await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId, resource: meta.resource }) })).status === 200,
    asksConsent: async (session: string) => {
      const again = await fetch(`${as.authorization_endpoint}?${q}`, { headers: { cookie: session }, redirect: "manual" });
      return new URL(again.headers.get("location") ?? "", b.base).hash.startsWith("#/consent");
    },
  };
}

const callMcp = (b: Board, token: string) => b.at("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "status", arguments: {} } }) });

test("no session, no data", async () => {
  const b = await setup();
  // Routes of every area the owner's session guards: account, people, invitations, MCP clients, devices, channels.
  const guarded: [string, string][] = [["GET", "/api/session"], ["GET", "/api/sessions"], ["DELETE", "/api/sessions/x"], ["GET", "/api/people"], ["POST", "/api/people"], ["POST", "/api/people/x"], ["POST", "/api/people/x/reset"], ["POST", "/api/people/x/link"], ["POST", "/api/invites"], ["POST", "/api/password"], ["POST", "/api/backup-codes"], ["GET", "/api/mcp-clients"], ["DELETE", "/api/mcp-clients/x"], ["GET", "/api/consent-client"], ["GET", "/api/push"], ["GET", "/api/notify/channels"], ["POST", "/api/notify/test"], ["GET", "/api/access/tailnet-key"], ["GET", "/api/events"], ["GET", "/api/tasks/x/stream"]];
  for (const [method, path] of guarded) {
    const res = await b.at(path, { method, headers: { "content-type": "application/json", origin: b.base }, ...(method === "GET" ? {} : { body: "{}" }) });
    expect([method, path, res.status]).toEqual([method, path, 401]);
  }
  const cookie = await b.signIn();
  // Each credential opens only its own routes.
  expect((await b.at("/mcp", { method: "POST", headers: { cookie, origin: b.base, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
  expect((await b.at(`/api/decisions/${crypto.randomUUID()}`, { method: "POST", headers: { cookie, origin: b.base, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
  expect((await b.at("/api/session", { headers: { authorization: "Bearer anything", [DEVICE_HEADER]: "ahqd_x" } })).status).toBe(401);
  // The OAuth server exposes only its client endpoints, not the rest of Better Auth.
  expect((await b.at("/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(owner) })).status).toBe(404);
  expect((await b.at("/oauth2/introspect", { method: "POST" })).status).toBe(404);
});

test("cross-site POST refused", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const [{ id }] = (await (await b.at("/api/sessions", { headers: { cookie } })).json()).sessions;
  const foreign = await b.at(`/api/sessions/${id}`, { method: "DELETE", headers: { cookie, origin: "https://evil.test", "content-type": "application/json" } });
  expect(foreign.status).toBe(403);
  const form = await b.at("/api/sign-out", { method: "POST", headers: { cookie, origin: b.base, "content-type": "application/x-www-form-urlencoded" }, body: "a=1" });
  expect(form.status).toBe(403);
  const noOrigin = await b.at("/api/sign-out", { method: "POST", headers: { cookie, "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: "{}" });
  expect(noOrigin.status).toBe(403);
  // Nothing changed: the session still reads, until the board's own page signs out.
  expect((await b.at("/api/session", { headers: { cookie } })).status).toBe(200);
  const out = await b.post("/api/sign-out", cookie);
  expect(out.status).toBe(200);
  expect(out.headers.getSetCookie().some((c) => c.startsWith("better-auth.session_token=;") && c.includes("Max-Age=0"))).toBe(true);
  expect((await b.at("/api/session", { headers: { cookie } })).status).toBe(401);
});

test("sign-in needs TOTP", async () => {
  const b = await setup();
  const json = { "content-type": "application/json" };
  expect((await b.at("/api/sign-in", { method: "POST", headers: json, body: JSON.stringify(owner) })).status).toBe(400);
  const wrong = await b.at("/api/sign-in", { method: "POST", headers: json, body: JSON.stringify({ ...owner, totp: "000000" }) });
  expect(wrong.status).toBe(401);
  expect(wrong.headers.getSetCookie()).toEqual([]);
  const r = await b.at("/api/sign-in", { method: "POST", headers: json, body: JSON.stringify({ ...owner, totp: await b.totp() }) });
  expect(r.status).toBe(200);
  const session = r.headers.getSetCookie().find((c) => c.startsWith("better-auth.session_token=")) ?? "";
  expect(session).toContain("HttpOnly");
  expect(session).toContain("SameSite=Strict");
  expect(session).toContain("Path=/");
  const me = await (await b.at("/api/session", { headers: { cookie: cookieOf(r) } })).json();
  expect(me).toEqual({ user: b.user, name: "Owner", role: "owner", ready: true, login: "password", build: "", recoveryNeeded: false });
  // A password owner's backups open with the password: the recovery code is an identity-provider owner's only.
  expect((await b.post("/api/recovery-code", cookieOf(r), {})).status).toBe(404);
  expect((await b.post("/api/backup-codes", cookieOf(r), { password: "wrong password!" })).status).toBe(422);
  const codes = await b.post("/api/backup-codes", cookieOf(r), { password: owner.password });
  expect((await codes.json()).codes.length).toBeGreaterThan(0);
});

test("the greeting name is the display name setting, never a name that verifies as the password", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const name = async () => (await (await b.at("/api/session", { headers: { cookie } })).json()).name;
  // First-run autofill once put the password in the name box, and that value reached core.users.name.
  await b.w.db.owner.tx((tx) => tx.query("update core.users set name = $2 where id = $1", [b.user, owner.password]));
  expect(await name()).toBe("Owner");
  // Padding the stored name does not stop it reading as the password.
  await b.w.db.owner.tx((tx) => tx.query("update core.users set name = $2 where id = $1", [b.user, `${owner.password} `]));
  expect(await name()).toBe("Owner");
  // The "Your name" setting is the greeting's source, unless it is the password too.
  await b.set("owner_name", "Alice Example");
  expect(await name()).toBe("Alice Example");
  await b.set("owner_name", owner.password);
  expect(await name()).toBe("Owner");
  // The check runs through the password verifier, so an NFKC-equivalent setting is the same credential too.
  const fullWidthSetting = owner.password.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  await b.set("owner_name", fullWidthSetting);
  expect(await name()).toBe("Owner");
  await b.set("owner_name", "Alice Example");
  // A new account can't store the password as its name in the first place.
  const same = await b.post("/api/people", cookie, { email: "same@example.com", name: owner.password, password: owner.password });
  expect([same.status, (await same.json()).code]).toEqual([422, "invalid"]);
  expect((await b.w.q("select 1 from core.users where email = 'same@example.com'")).length).toBe(0);
  // Better Auth hashes NFKC-normalized, so a full-width spelling of the password is the same credential.
  const fullWidth = owner.password.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  expect(fullWidth.normalize("NFKC")).toBe(owner.password);
  const equiv = await b.post("/api/people", cookie, { email: "equiv@example.com", name: fullWidth, password: owner.password });
  expect([equiv.status, (await equiv.json()).code]).toEqual([422, "invalid"]);
  expect((await b.w.q("select 1 from core.users where email = 'equiv@example.com'")).length).toBe(0);
});

test("signing in replaces a stored name that is the password, or leaves any other name", async () => {
  // One sign-in per world: a TOTP code is spent once per time step.
  const run = async (stored: string, setting: string | undefined) => {
    const b = await setup();
    await b.w.db.owner.tx((tx) => tx.query("update core.users set name = $2 where id = $1", [b.user, stored]));
    if (setting !== undefined) await b.set("owner_name", setting);
    await b.signIn();
    const name = (await b.w.q(`select name from core.users where id = '${b.user}'`))[0]?.name;
    const audited = (await b.w.core.store.pool.query("select 1 from events.log where kind = 'account.name_replaced'")).rowCount;
    return { name, audited };
  };
  expect(await run(owner.password, "Alice Example")).toEqual({ name: "Alice Example", audited: 1 });
  // A padded spelling is replaced too; a setting that is the password is no stand-in, so "Owner" is.
  expect(await run(`${owner.password} `, owner.password)).toEqual({ name: "Owner", audited: 1 });
  expect(await run(owner.password, undefined)).toEqual({ name: "Owner", audited: 1 });
  expect(await run("Someone Else", "Alice Example")).toEqual({ name: "Someone Else", audited: 0 });
});

test("the \"Your name\" setting refuses the owner's password, padded or not, and takes a name", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const save = async (value: string) => {
    const r = await b.post("/api/settings", cookie, { changes: [{ subject: { kind: "setting", key: "owner_name" }, value, base: 0 }] });
    return [r.status, JSON.stringify(await r.json())] as const;
  };
  const refused = await save(owner.password);
  expect(refused[0]).toBe(422);
  expect(refused[1]).toContain("That looks like your password. Enter your name.");
  expect((await save(`${owner.password} `))[0]).toBe(422);
  expect((await save("Alice Example"))[0]).toBe(200);
});

test("an agent's or member's owner_name save is not a password oracle, and the owner's own check has a budget", async () => {
  const b = await setup();
  const setting = (value: string, base: number) => ({ subject: { kind: "setting" as const, key: "owner_name" }, value, base });
  const asMember = (await b.w.db.owner.tx((tx) => tx.query("insert into core.users (workspace_id, email, name, role) values ($1, 'm@x.test', 'M', 'member') returning id", [b.w.ws]))).rows[0]?.id;
  // A member and an agent both save the password: neither sees a password-specific answer, so neither learns anything.
  const byMember = await b.w.core.settings.save(b.w.ws, { changes: [setting(owner.password, 0)], by: { kind: "user", user: UserId.parse(asMember) }, authority: "owner", via: "board" });
  expect(byMember).toMatchObject({ rev: { "setting:owner_name": 1 } });
  const agent = AgentId.parse(crypto.randomUUID());
  const byAgent = (value: string, base: number) =>
    b.w.core.settings.save(b.w.ws, { changes: [setting(value, base)], by: { kind: "agent", agent, attempt: AttemptId.parse(crypto.randomUUID()) }, authority: "owner", via: "agent" });
  expect(await byAgent("Someone Else", 1)).toMatchObject({ rev: { "setting:owner_name": 2 } });
  expect(await byAgent(owner.password, 2)).toMatchObject({ rev: { "setting:owner_name": 3 } });

  // Neither save spent the owner's budget: the owner's own save still names the password.
  const cookie = await b.signIn();
  let base = 3;
  const saveOwner = async (value: string) => {
    const r = await b.post("/api/settings", cookie, { changes: [setting(value, base)] });
    const body = (await r.json()) as { rev?: Record<string, number>; code?: string; why?: string };
    return { status: r.status, body };
  };
  const named = await saveOwner(owner.password);
  expect([named.status, named.body.why]).toEqual([422, "That looks like your password. Enter your name."]);
  // The budget is ten checks: the refused password above, then these nine accepted names.
  for (let i = 0; i < 9; i++) {
    const r = await saveOwner(`Person ${i}`);
    expect(r.status).toBe(200);
    base = r.body.rev?.["setting:owner_name"] ?? -1;
  }
  const limited = await saveOwner(owner.password);
  expect([limited.status, limited.body.code]).toEqual([429, "rate_limited"]);
  // An agent still saves after the budget is spent: its path never checks the password.
  expect(await byAgent("Agent Name", base)).toMatchObject({ rev: { "setting:owner_name": base + 1 } });
});

test("a cached name check is re-run after the password changes", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const name = "LongEnoughName";
  await b.w.db.owner.tx((tx) => tx.query("update core.users set name = $2 where id = $1", [b.user, name]));
  // The first read caches that the stored name is not the password.
  expect((await (await b.at("/api/session", { headers: { cookie } })).json()).name).toBe(name);
  const changed = await b.post("/api/password", cookie, { current: owner.password, password: name });
  expect(changed.status).toBe(200);
  // The new password is the stored name; the answer cached for the old hash must not be served.
  expect((await (await b.at("/api/session", { headers: { cookie: cookieOf(changed) } })).json()).name).toBe("Owner");
});

test("over https the session cookies are __Host-, a planted plain one is ignored, and sign-out clears them", async () => {
  const b = await setup({ origin: "https://board.test" });
  const r = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp: await b.totp() }) });
  expect(r.status).toBe(200);
  const set = r.headers.getSetCookie();
  expect(set.length).toBeGreaterThan(0);
  for (const c of set) {
    expect(c).toStartWith("__Host-better-auth.");
    expect(c).toContain("; Secure");
    expect(c).toContain("Path=/");
    expect(c).not.toMatch(/Domain=/i);
  }
  const cookie = cookieOf(r);
  expect((await b.at("/api/session", { headers: { cookie } })).status).toBe(200);
  // The same session under the old name, as an app on a sibling host could plant it, opens nothing.
  const planted = cookie.replaceAll("__Host-better-auth.", "better-auth.");
  expect((await b.at("/api/session", { headers: { cookie: planted } })).status).toBe(401);
  const out = await b.post("/api/sign-out", cookie);
  expect(out.status).toBe(200);
  expect(out.headers.getSetCookie().some((c) => c.startsWith("__Host-better-auth.session_token=;") && c.includes("Max-Age=0") && c.includes("; Secure"))).toBe(true);
  expect((await b.at("/api/session", { headers: { cookie } })).status).toBe(401);
});

test("over https a cookie mutation needs the board's exact Origin", async () => {
  const b = await setup({ origin: "https://board.test" });
  const r = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp: await b.totp() }) });
  const cookie = cookieOf(r);
  const del = (headers: Record<string, string>) => b.at(`/api/sessions/${crypto.randomUUID()}`, { method: "DELETE", headers: { cookie, "content-type": "application/json", ...headers } });
  // A sibling host of the same site, no Origin, and a same-origin fetch-metadata claim alone are all refused.
  expect((await del({ origin: "https://app.board.test" })).status).toBe(403);
  expect((await del({})).status).toBe(403);
  expect((await del({ "sec-fetch-site": "same-origin" })).status).toBe(403);
  expect((await del({ origin: "https://board.test" })).status).not.toBe(403);
  expect((await b.post("/api/sign-out", cookie)).status).toBe(200);
});

test("sign-out ends the session everywhere", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const [{ id }] = (await (await b.at("/api/sessions", { headers: { cookie } })).json()).sessions;
  expect((await b.post(`/api/sessions/${id}`, cookie, {}, "DELETE")).status).toBe(200);
  expect((await b.w.core.store.pool.query("select body from events.log where kind = 'account.session_revoked' and actor->>'user' = $1", [b.user])).rows.map((r) => r.body)).toEqual([
    { target: owner.email, detail: "Session revoked" },
  ]);
  expect((await b.at("/api/session", { headers: { cookie } })).status).toBe(401);
});

// A device the account holds, as a signed-in phone is issued one.
const phone = (b: Board, user: string, ws: WorkspaceId = b.w.ws) => b.w.db.owner.tx((tx) => b.w.core.identity.issueDevice(tx, ws, UserId.parse(user), "phone"));
const revokePhone = (b: Board, device: string) => b.w.db.owner.pool.query("update core.devices set revoked_at = now() where id = $1", [device]);

test("device decides only while it stands", async () => {
  const b = await setup();
  const paired = await phone(b, b.user);
  const decide = () => b.at(`/api/decisions/${crypto.randomUUID()}`, { method: "POST", headers: { [DEVICE_HEADER]: paired.deviceKey, "content-type": "application/json" }, body: JSON.stringify({ digest: "d", decision: "approve" }) });
  // Past the gate, with no Origin: the decision itself is unknown.
  expect((await decide()).status).toBe(404);
  await revokePhone(b, paired.device);
  expect((await decide()).status).toBe(401);
});

// Each credential opens only its own routes and hands the route its own user (and device); a revoked one opens none.
test("a cookie session, a paired device and an MCP bearer each reach only their own routes, as their own user", async () => {
  const Echo = z.object({ user: z.string().nullable(), device: z.string().nullable() });
  const probe = (auth: "session" | "bearer" | "device" | "none") =>
    ({ method: "POST", path: `/api/probe/${auth}`, auth, output: Echo, handle: async (c) => ({ user: c.user ?? null, device: c.device ?? null }) }) satisfies Probe;
  const b = await setup({ routes: () => [probe("session"), probe("bearer"), probe("device"), probe("none")] });
  const cookie = await b.signIn();
  const paired = await phone(b, b.user);
  const token = randomBytes(24).toString("base64url");
  await b.w.db.owner.tx(async (tx) => {
    await tx.query(`insert into auth.oauth_client ("clientId", "redirectUris") values ('c1', '[]')`);
    await tx.query(`insert into auth.oauth_consent ("clientId", "userId", scopes, "createdAt", "updatedAt") values ('c1', $1, '[]', now(), now())`, [b.user]);
    await tx.query(`insert into auth.oauth_access_token (token, "clientId", "userId", resources, "expiresAt", "createdAt", scopes) values ($1, 'c1', $2, $3, now() + interval '1 hour', now(), '[]')`, [createHash("sha256").update(token).digest("base64url"), b.user, JSON.stringify([`${b.base}/api/probe/bearer`])]);
  });
  const creds: Record<string, Record<string, string>> = { cookie: { cookie, origin: b.base }, device: { [DEVICE_HEADER]: paired.deviceKey }, bearer: { authorization: `Bearer ${token}` }, nothing: {} };
  const matrix = async () => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [name, headers] of Object.entries(creds)) {
      out[name] = {};
      for (const auth of ["session", "bearer", "device", "none"]) {
        const r = await b.at(`/api/probe/${auth}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
        out[name][auth] = r.status === 200 ? await r.json() : r.status;
      }
    }
    return out;
  };
  const me = { user: b.user, device: null };
  const none = { user: null, device: null };
  expect(await matrix()).toEqual({
    cookie: { session: me, bearer: 401, device: 401, none },
    device: { session: 401, bearer: 401, device: { user: b.user, device: paired.device }, none },
    bearer: { session: 401, bearer: me, device: 401, none },
    nothing: { session: 401, bearer: 401, device: 401, none },
  });
  // An expired bearer opens nothing; the owner's revocation ends the session and the device at once.
  await b.w.db.owner.pool.query(`update auth.oauth_access_token set "expiresAt" = now() - interval '1 second'`);
  expect((await matrix()).bearer).toEqual({ session: 401, bearer: 401, device: 401, none });
  await b.w.db.owner.tx((tx) => b.w.core.identity.revokeAll(tx, b.w.ws, UserId.parse(b.user)));
  expect(await matrix()).toEqual({
    cookie: { session: 401, bearer: 401, device: 401, none },
    device: { session: 401, bearer: 401, device: 401, none },
    bearer: { session: 401, bearer: 401, device: 401, none },
    nothing: { session: 401, bearer: 401, device: 401, none },
  });
});

test("an OAuth bearer reaches /mcp only for its resource", async () => {
  const b = await setup();
  await b.signIn();
  const mint = async (resource: string) => {
    const token = randomBytes(24).toString("base64url");
    await b.w.db.owner.tx((tx) =>
      tx.query(
        `insert into auth.oauth_access_token (token, "clientId", "userId", resources, "expiresAt", "createdAt", scopes) values ($1, 'c1', $2, $3, now() + interval '1 hour', now(), '[]')`,
        [createHash("sha256").update(token).digest("base64url"), b.user, JSON.stringify([resource])],
      ),
    );
    return token;
  };
  await b.w.db.owner.tx(async (tx) => {
    await tx.query(`insert into auth.oauth_client ("clientId", "redirectUris") values ('c1', '[]')`);
    await tx.query(`insert into auth.oauth_consent ("clientId", "userId", scopes, "createdAt", "updatedAt") values ('c1', $1, '[]', now(), now())`, [b.user]);
  });
  expect((await callMcp(b, await mint("https://elsewhere.test/mcp"))).status).toBe(401);
  expect((await callMcp(b, await mint(`${b.base}/mcp`))).status).toBe(200);
});

test("a native MCP client authorizes and calls a tool", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const token = await mcpToken(b, cookie);
  const r = await callMcp(b, token);
  expect(r.status).toBe(200);
  const answered = (await r.json()) as { result: { isError?: boolean; structuredContent?: unknown } };
  expect([answered.result.isError ?? false, answered.result.structuredContent !== undefined]).toEqual([false, true]);
  // A name with bidirectional or control characters would reorder what the consent page shows beside it: they are dropped.
  await b.w.db.owner.tx((tx) => tx.query("update auth.oauth_client set name = $1", ["\u202eClau\u0001de\u2066\u200d "]));
  const clientId = (await b.w.core.store.pool.query(`select "clientId" from auth.oauth_client`)).rows[0].clientId;
  expect(await (await b.at(`/api/consent-client?client_id=${encodeURIComponent(clientId)}`, { headers: { cookie } })).json()).toEqual({ name: "Claude\u200d" });
  // The client shows on the account page; revoking it ends its token at once.
  const { clients } = await (await b.at("/api/mcp-clients", { headers: { cookie } })).json();
  expect(clients).toHaveLength(1);
  // A second consent row for the same client (overlapping first approvals) goes with it.
  await b.w.db.owner.tx((tx) => tx.query(`insert into auth.oauth_consent ("clientId", "userId", scopes, "createdAt", "updatedAt") select "clientId", "userId", scopes, now(), now() from auth.oauth_consent`));
  expect((await b.post(`/api/mcp-clients/${clients[0].id}`, cookie, {}, "DELETE")).status).toBe(200);
  expect((await (await b.at("/api/mcp-clients", { headers: { cookie } })).json()).clients).toEqual([]);
  expect((await callMcp(b, token)).status).toBe(401);
  expect((await b.w.core.store.pool.query("select body from events.log where kind = 'account.mcp_client_revoked' and actor->>'user' = $1", [b.user])).rows.map((r) => r.body)).toEqual([
    { target: owner.email, detail: "MCP client access revoked" },
  ]);
  // A code consented to before the client was revoked gets no use after it.
  const late = await mcpToken(b, cookie, async () => {
    const { clients: now } = await (await b.at("/api/mcp-clients", { headers: { cookie } })).json();
    expect((await b.post(`/api/mcp-clients/${now[0].id}`, cookie, {}, "DELETE")).status).toBe(200);
  });
  // The code is gone with the grant: the exchange gets no token, so a later fresh consent has nothing to revive.
  expect(late).toBe("");
  // A disabled client's token ends too.
  const live = await mcpToken(b, cookie);
  expect((await callMcp(b, live)).status).toBe(200);
  await b.w.db.owner.tx((tx) => tx.query(`update auth.oauth_client set disabled = true`));
  expect((await callMcp(b, live)).status).toBe(401);
});

test("a signed-out authorize goes to sign-in and resumes at the same authorize, which reaches consent", async () => {
  const b = await setup();
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(`${b.base}/oauth2/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"], client_name: "Claude" }) });
  const clientId = String((await reg.json()).client_id);
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: createHash("sha256").update("v").digest("base64url"), code_challenge_method: "S256", state: "s&1", resource: `${b.base}/mcp`, scope: "offline_access" });
  const out = await b.at(`/oauth2/authorize?${q}`);
  const to = out.headers.get("location") ?? "";
  expect([out.status, to.startsWith("/#/sign-in?next=")]).toEqual([302, true]);
  // What the web's sign-in page continues to: the whole authorize address, query intact.
  const next = new URLSearchParams(to.split("?").slice(1).join("?")).get("next") ?? "";
  expect(next).toBe(`/oauth2/authorize?${q}`);
  const again = await b.at(next, { headers: { cookie: await b.signIn() } });
  expect(again.status).toBe(302);
  const consent = new URL(again.headers.get("location") ?? "", b.base);
  expect(consent.hash.startsWith("#/consent")).toBe(true);
  const carried = new URLSearchParams(consent.hash.slice(consent.hash.indexOf("?") + 1));
  expect([carried.get("client_id"), carried.get("state")]).toEqual([clientId, "s&1"]);
});

test("a credential of another workspace opens nothing on this listener", async () => {
  const b = await setup();
  const ws2 = WorkspaceId.parse(crypto.randomUUID());
  await b.w.db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws2]));
  const other = { email: "other@example.com", name: "Other", password: "another horse battery" };
  const user2 = await b.w.core.identity.signUp(ws2, other);
  if (typeof user2 !== "string") throw new Error(user2.why);
  const enrolled = await b.w.core.identity.enrollTotp(other);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signed = await b.w.core.identity.signIn({ ...other, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signed)) throw new Error(signed.why);
  expect((await b.at("/api/session", { headers: { cookie: signed.cookie } })).status).toBe(401);
  const authorize = await b.at("/oauth2/authorize?client_id=x", { headers: { cookie: signed.cookie } });
  expect([authorize.status, authorize.headers.get("location")?.startsWith("/#/sign-in")]).toEqual([302, true]);
  const paired = await phone(b, user2, ws2);
  const decide = await b.at(`/api/decisions/${crypto.randomUUID()}`, { method: "POST", headers: { [DEVICE_HEADER]: paired.deviceKey, "content-type": "application/json" }, body: JSON.stringify({ digest: "d", decision: "approve" }) });
  expect(decide.status).toBe(401);
});

test("password checks in flight are capped across emails", async () => {
  const b = await setup();
  const tries = await burstHeld(8, 4, (i) => b.w.core.identity.signIn({ email: `nobody${i}@example.com`, password: "a wrong password", totp: "000000" }));
  const codes = tries.map((t) => ("code" in t ? t.code : "ok"));
  expect(codes.filter((c) => c === "rate_limited").length).toBe(4);
  expect(codes.filter((c) => c === "invalid_credentials").length).toBe(4);
});

test("oidc login closes the password doors", async () => {
  const b = await setup({ routes: (w) => firstRunRoutes({ store: w.store, identity: w.identity, ws: w.ws, vault: { get: () => undefined }, setKey: async () => ({ connected: true as const }) }) });
  const json = { "content-type": "application/json" };
  expect((await b.at("/api/sign-in/oidc")).status).toBe(404);
  expect((await b.at("/auth/oidc/callback?code=x&state=y")).status).toBe(404);
  // The committed rows open and close the doors, before the view catches up (a cold start's view may not be loaded yet).
  await b.row("login", "oidc");
  expect((await b.at("/auth/oidc/callback?code=x&state=y")).status).not.toBe(404);
  await b.set("login", "oidc");
  for (const path of ["/api/sign-in", "/api/sign-in/enroll", "/api/backup-codes", "/api/password", "/v1/firstrun/totp"]) {
    const r = await b.at(path, { method: "POST", headers: json, body: JSON.stringify({ ...owner, totp: await b.totp() }) });
    expect([path, r.status, (await r.json()).code]).toEqual([path, 403, "oidc_only"]);
  }
  expect(await (await b.at("/api/sign-in")).json()).toEqual({ login: "oidc", issuer: null });
});

test("a committed switch to OIDC closes password sign-in and backup codes before the view catches up", async () => {
  const b = await setup();
  // Committed, but the view has not reloaded yet: a password sign-in with an unspent code is refused as the session is issued.
  await b.row("login", "oidc");
  const refused = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp: await b.totp() }) });
  expect([refused.status, (await refused.json()).code, refused.headers.getSetCookie()]).toEqual([403, "oidc_only", []]);
  expect(await b.w.core.identity.sessions(b.user)).toEqual([]);
  // A session from before the switch can't make backup codes.
  await b.row("login", "accounts");
  const cookie = await b.signIn();
  await b.row("login", "oidc");
  const r = await b.post("/api/backup-codes", cookie, { password: owner.password });
  expect([r.status, (await r.json()).code]).toEqual([403, "oidc_only"]);
  // Nor is a password member added: they could never enrol or sign in.
  const added = await b.post("/api/people", cookie, { email: "sam@example.com", name: "Sam", password: "another long password" });
  expect([added.status, (await added.json()).code]).toEqual([403, "oidc_only"]);
});

test("an existing OIDC owner signs in", async () => {
  const b = await setup();
  // The issuer is served over https from this process (the Board refuses plain http), with a certificate made for the test and trusted
  // for this test only.
  const dir = mkdtempSync(join(tmpdir(), "ahq-oidc-"));
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
  expect(made.status).toBe(0);
  const trusted = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
  process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
  const issuer = fakeIssuer({ clientId: CLIENT.clientId, clientSecret: vault("oidc_client_secret") }, { key: readFileSync(join(dir, "k.pem"), "utf8"), cert: readFileSync(join(dir, "c.pem"), "utf8") });
  cleanups.push(async () => {
    issuer.stop();
    if (trusted === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = trusted;
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [k, v] of Object.entries({ login: "oidc", oidc_issuer: issuer.url, oidc_client_id: CLIENT.clientId, oidc_owner_subject: "owner-sub", oidc_redirect_uri: `${b.base}/auth/oidc/callback`, oidc_require_mfa: false })) await b.set(k, v);
  // Start, let the provider sign `issuer.next` in, and return to the callback with the state cookie: the response.
  const attempt = async () => {
    const start = await b.at("/api/sign-in/oidc?next=/%23/tasks");
    expect(start.status).toBe(302);
    const state = cookieOf(start);
    const back = await fetch(start.headers.get("location") ?? "", { redirect: "manual" });
    // The provider returns to oidc_redirect_uri; a relay there forwards code and state to the instance's own callback.
    const search = new URL(back.headers.get("location") ?? "").search;
    const r = await b.at(`/auth/oidc/callback${search}`, { headers: { cookie: state } });
    return { r, replay: () => b.at(`/auth/oidc/callback${search}`, { headers: { cookie: state } }) };
  };
  const session = (r: Response) => r.headers.getSetCookie().filter((c) => c.startsWith("better-auth.") && !/Max-Age=0/.test(c));

  issuer.next.sub = "someone-else";
  const other = await attempt();
  expect([other.r.status, session(other.r)]).toEqual([403, []]);
  issuer.next.sub = "owner-sub";
  issuer.next.iss = "https://another-issuer.test";
  const wrongIssuer = await attempt();
  expect(wrongIssuer.r.status).toBeGreaterThanOrEqual(400);
  expect(session(wrongIssuer.r)).toEqual([]);
  delete issuer.next.iss;
  await b.set("oidc_require_mfa", true);
  issuer.next.amr = ["pwd"];
  const oneFactor = await attempt();
  expect([oneFactor.r.status, session(oneFactor.r)]).toEqual([403, []]);
  // A risk-based check beside a password is no second factor.
  issuer.next.amr = ["pwd", "rba"];
  const riskOnly = await attempt();
  expect([riskOnly.r.status, session(riskOnly.r)]).toEqual([403, []]);
  // An assurance profile or a bare level beside a password-only login is no evidence of a second factor.
  issuer.next.amr = ["pwd"];
  for (const acr of ["urn:mace:incommon:iap:silver", "urn:mace:incommon:iap:bronze", 2, "aal2", "urn:okta:loa:2fa:any:ifpossible"]) {
    issuer.next.acr = acr;
    const assured = await attempt();
    expect([acr, assured.r.status, session(assured.r)]).toEqual([acr, 403, []]);
  }
  delete issuer.next.acr;
  issuer.next.amr = ["pwd", "otp"];
  // The rows decide when the session is issued, not the view: a changed owner subject or a second factor turned back on
  // each refuse what the view still allows, and leave no linked account behind.
  await b.row("oidc_owner_subject", "new-owner");
  const moved = await attempt();
  expect([moved.r.status, session(moved.r)]).toEqual([403, []]);
  await b.row("oidc_owner_subject", "owner-sub");
  // A token checked against the old client, once the rows name another.
  await b.row("oidc_client_id", "another-client");
  const otherClient = await attempt();
  expect([otherClient.r.status, session(otherClient.r)]).toEqual([403, []]);
  await b.row("oidc_client_id", CLIENT.clientId);
  // The view holds the weaker setting while the committed row says MFA is required.
  await b.set("oidc_require_mfa", false);
  await b.row("oidc_require_mfa", true);
  issuer.next.amr = ["pwd"];
  const stale = await attempt();
  expect([stale.r.status, session(stale.r)]).toEqual([403, []]);
  await b.set("oidc_require_mfa", true);
  issuer.next.amr = ["pwd", "otp"];
  // A switch back to accounts closes the OIDC doors themselves at once: the committed rows, not the view, open them.
  await b.row("login", "accounts");
  expect((await b.at("/api/sign-in/oidc?next=/%23/tasks")).status).toBe(404);
  expect((await b.at("/auth/oidc/callback?code=x&state=y")).status).toBe(404);
  await b.row("login", "oidc");
  expect(await b.w.q(`select 1 from auth.account where "providerId" like 'oidc:%'`)).toEqual([]);

  const ok = await attempt();
  expect(ok.r.status).toBe(302);
  expect(ok.r.headers.get("location")).toBe("/#/tasks");
  expect(session(ok.r)).toHaveLength(1);
  const cookie = cookieOf(ok.r).split("; ").filter((c) => c.startsWith("better-auth.")).join("; ");
  expect(await (await b.at("/api/session", { headers: { cookie } })).json()).toMatchObject({ user: b.user, ready: true, login: "oidc" });
  // The same state and code again: refused, no cookie.
  const replay = await ok.replay();
  expect([replay.status, session(replay)]).toEqual([400, []]);
  // An OIDC session authorizes an MCP client like a TOTP one.
  expect((await callMcp(b, await mcpToken(b, cookie))).status).toBe(200);

  // Through a shared relay: the exchange uses the relay's redirect_uri, and the instance completes it itself.
  await b.set("oidc_redirect_uri", "https://relay.test/callback");
  const relayed = await attempt();
  expect([relayed.r.status, session(relayed.r).length]).toEqual([302, 1]);
  // A multi-factor profile is evidence on its own.
  issuer.next.amr = ["pwd"];
  issuer.next.acr = "https://refeds.org/profile/mfa";
  const refeds = await attempt();
  expect([refeds.r.status, session(refeds.r).length]).toEqual([302, 1]);
  issuer.next.acr = "urn:okta:loa:2fa:any";
  const okta = await attempt();
  expect([okta.r.status, session(okta.r).length]).toEqual([302, 1]);
  // The owner stays bound to the subject first linked: another one is never adopted, even once the settings name it.
  await b.set("oidc_owner_subject", "new-owner");
  issuer.next.sub = "new-owner";
  const rebound = await attempt();
  expect([rebound.r.status, session(rebound.r)]).toEqual([403, []]);
});

test("a backup code recovers the account once", async () => {
  const b = await setup();
  const { codes } = await (await b.post("/api/backup-codes", await b.signIn(), { password: owner.password })).json();
  const use = (backupCode: string) => b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: owner.email, password: owner.password, backupCode }) });
  // Refused by policy (a committed switch to OIDC the view hasn't seen): the code isn't spent.
  await b.row("login", "oidc");
  expect((await use(codes[0])).status).toBe(403);
  await b.row("login", "accounts");
  const first = await use(codes[0]);
  expect(first.status).toBe(200);
  expect((await b.at("/api/session", { headers: { cookie: cookieOf(first) } })).status).toBe(200);
  const replay = await use(codes[0]);
  expect([replay.status, replay.headers.getSetCookie()]).toEqual([401, []]);
  expect((await use("not-a-code")).status).toBe(401);
  expect((await use(codes[1])).status).toBe(200);
  // Committed but not yet in the view: refused as the session is issued.
  await b.row("login", "oidc");
  const late = await use(codes[2]);
  expect([late.status, late.headers.getSetCookie()]).toEqual([403, []]);
});

test("an account of another workspace signs in only on its own listener", async () => {
  const b = await setup();
  const other = WorkspaceId.parse(crypto.randomUUID());
  await b.w.db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [other]));
  const stranger = { email: "stranger@example.com", name: "Stranger", password: "another horse battery" };
  const made = await b.w.core.identity.signUp(other, stranger);
  if (typeof made !== "string") throw new Error(made.why);
  // Nor does it enrol here: the answer is a wrong password's, and its own listener still enrols it.
  const here = await b.at("/api/sign-in/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: stranger.email, password: stranger.password }) });
  expect([here.status, (await here.json()).code]).toEqual([401, "invalid_credentials"]);
  const enrolled = await b.w.core.identity.enrollTotp(stranger);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const r = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...stranger, totp }) });
  expect([r.status, (await r.json()).code, r.headers.getSetCookie()]).toEqual([401, "invalid_credentials", []]);
  expect(await b.w.core.identity.sessions(made)).toEqual([]);
});

test("a sender-bound token is refused at the bearer-only door", async () => {
  const b = await setup();
  await b.signIn();
  await b.w.db.owner.tx(async (tx) => {
    await tx.query(`insert into auth.oauth_client ("clientId", "redirectUris") values ('c1', '[]')`);
    await tx.query(`insert into auth.oauth_consent ("clientId", "userId", scopes, "createdAt", "updatedAt") values ('c1', $1, '[]', now(), now())`, [b.user]);
  });
  const mint = async (confirmation: string | null) => {
    const token = randomBytes(24).toString("base64url");
    await b.w.db.owner.tx((tx) =>
      tx.query(
        `insert into auth.oauth_access_token (token, "clientId", "userId", resources, "expiresAt", "createdAt", scopes, confirmation) values ($1, 'c1', $2, $3, now() + interval '1 hour', now(), '[]', $4)`,
        [createHash("sha256").update(token).digest("base64url"), b.user, JSON.stringify([`${b.base}/mcp`]), confirmation],
      ),
    );
    return token;
  };
  expect((await callMcp(b, await mint(JSON.stringify({ jkt: "0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I" })))).status).toBe(401);
  expect((await callMcp(b, await mint(null))).status).toBe(200);
});

test("a malformed decision id is not found, not a failure", async () => {
  const b = await setup();
  const paired = await phone(b, b.user);
  const r = await b.at("/api/decisions/not-a-uuid", { method: "POST", headers: { [DEVICE_HEADER]: paired.deviceKey, "content-type": "application/json" }, body: JSON.stringify({ digest: "d", decision: "approve" }) });
  expect(r.status).toBe(404);
});

test("a revoked session ends its live task stream", async () => {
  const b = await setup({ sse: { pingMs: 300 } });
  const cookie = await b.signIn();
  const task = await b.w.task(await b.w.agent("scout"));
  const res = await b.at(`/api/tasks/${task}/stream`, { headers: { cookie } });
  expect(res.status).toBe(200);
  expect(await nextPing(res)).toBe("ping");
  const [{ id }] = (await (await b.at("/api/sessions", { headers: { cookie } })).json()).sessions;
  expect((await b.post(`/api/sessions/${id}`, cookie, {}, "DELETE")).status).toBe(200);
  expect(await nextPing(res)).toBe("ended");
});

test("an attachment larger than ordinary bodies reaches its route; other routes keep the small bound", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const big = JSON.stringify({ name: "a.bin", mime: "application/octet-stream", data: "A".repeat(2 * 1024 * 1024) });
  const upload = await b.post(`/api/tasks/${crypto.randomUUID()}/attachments`, cookie, JSON.parse(big));
  // Past the listener: no such route here (Task 7's), so the gate answers, not the 1 MiB bound.
  expect(upload.status).not.toBe(413);
  expect((await b.post("/api/sign-out", cookie, JSON.parse(big))).status).toBe(413);
});

test("the owner adds a member, who enrols, signs in, and is shown nothing the board holds", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const member = { email: "sam@example.com", name: "Sam", password: "another long password" };
  const added = await b.post("/api/people", cookie, member);
  expect(added.status).toBe(200);
  expect((await b.post("/api/people", cookie, member)).status).toBe(422);
  const people = (await (await b.at("/api/people", { headers: { cookie } })).json()) as { people: { email: string; role: string; disabled: boolean }[] };
  expect(people.people.map((p) => [p.email, p.role, p.disabled])).toEqual([[owner.email, "owner", false], [member.email, "member", false]]);

  const json = { "content-type": "application/json" };
  const enroll = (body: unknown) => b.at("/api/sign-in/enroll", { method: "POST", headers: json, body: JSON.stringify(body) });
  expect((await enroll({ email: member.email, password: "wrong password here" })).status).toBe(401);
  const e = await enroll({ email: member.email, password: member.password });
  expect(e.status).toBe(200);
  const { uri } = (await e.json()) as { uri: string };
  const code = await createOTP(base32.decode(new URL(uri).searchParams.get("secret") ?? "")).totp();
  const signed = await b.at("/api/sign-in", { method: "POST", headers: json, body: JSON.stringify({ email: member.email, password: member.password, totp: code }) });
  expect(signed.status).toBe(200);
  // Enrolled, the door is closed to it.
  expect((await enroll({ email: member.email, password: member.password })).status).toBe(401);
  const theirs = cookieOf(signed);
  expect(await b.w.core.identity.session(theirs)).toMatchObject({ role: "member" });
  // A member holds a session, but the board is the owner's until roles grant more.
  for (const path of ["/api/session", "/api/people", "/api/sessions"]) expect((await b.at(path, { headers: { cookie: theirs } })).status).toBe(403);
  expect((await b.post("/api/people", theirs, { email: "x@example.com", name: "X", password: "yet another password" })).status).toBe(403);
  // They can still end their own session.
  expect((await b.post("/api/sign-out", theirs)).status).toBe(200);
  expect(await b.w.core.identity.session(theirs)).toBeUndefined();
});

// A member added by the owner, enrolled and signed in; `theirs` is their session cookie.
async function member(b: Board, who = { email: "sam@example.com", name: "Sam", password: "another long password" }) {
  const owned = await b.signIn();
  expect((await b.post("/api/people", owned, who)).status).toBe(200);
  const json = { "content-type": "application/json" };
  const { uri } = (await (await b.at("/api/sign-in/enroll", { method: "POST", headers: json, body: JSON.stringify({ email: who.email, password: who.password }) })).json()) as { uri: string };
  const totp = await createOTP(base32.decode(new URL(uri).searchParams.get("secret") ?? "")).totp();
  const signed = await b.at("/api/sign-in", { method: "POST", headers: json, body: JSON.stringify({ email: who.email, password: who.password, totp }) });
  expect(signed.status).toBe(200);
  const people = (await (await b.at("/api/people", { headers: { cookie: owned } })).json()) as { people: { id: string; email: string }[] };
  return { owned, theirs: cookieOf(signed), id: people.people.find((p) => p.email === who.email)?.id ?? "", who };
}

test("the owner resets a member's authenticator: their session ends, they enrol again with their password, and the owner's own cannot be reset", async () => {
  const b = await setup();
  const m = await member(b);
  const listed = async () => ((await (await b.at("/api/people", { headers: { cookie: m.owned } })).json()) as { people: { id: string; enrolled: boolean }[] }).people.find((p) => p.id === m.id)?.enrolled;
  expect(await listed()).toBe(true);
  expect((await b.post(`/api/people/${m.id}/reset`, m.owned)).status).toBe(200);
  expect(await b.w.core.identity.session(m.theirs)).toBeUndefined();
  expect(await listed()).toBe(false);
  // The password still stands: the member sets up a new authenticator at the sign-in page.
  const json = { "content-type": "application/json" };
  const e = await b.at("/api/sign-in/enroll", { method: "POST", headers: json, body: JSON.stringify({ email: m.who.email, password: m.who.password }) });
  expect(e.status).toBe(200);
  const ownerId = (await b.w.core.store.pool.query("select id from core.users where role = 'owner'")).rows[0].id;
  expect((await b.post(`/api/people/${ownerId}/reset`, m.owned)).status).toBe(403);
  expect((await b.post(`/api/people/${crypto.randomUUID()}/reset`, m.owned)).status).toBe(404);
});

test("the owner gives a member who lost their password a one-time link: it sets a new password, ends their sessions and is spent", async () => {
  const b = await setup();
  const m = await member(b);
  const made = await b.post(`/api/people/${m.id}/link`, m.owned);
  expect(made.status).toBe(200);
  const first = ((await made.json()) as { link: string }).link.split("/#/reset/")[1] ?? "";
  // A newer link replaces the older one.
  const second = ((await (await b.post(`/api/people/${m.id}/link`, m.owned)).json()) as { link: string }).link.split("/#/reset/")[1] ?? "";
  const reset = (code: string, password: string) => b.at("/api/password/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, password }) });
  expect((await reset(first, "a brand new password")).status).toBe(422);
  expect(await (await reset(second, "short")).json()).toMatchObject({ code: "weak_password" });
  expect((await reset(second, "a brand new password")).status).toBe(200);
  expect(await b.w.core.identity.session(m.theirs)).toBeUndefined();
  // The link is spent; the new password signs in (with the authenticator they already had, so the password step alone is checked).
  expect((await reset(second, "another password again")).status).toBe(422);
  expect(await b.w.core.identity.checkPassword({ email: m.who.email, password: "a brand new password" })).toMatchObject({ enrolled: true });
  expect(await b.w.core.identity.checkPassword({ email: m.who.email, password: m.who.password })).toMatchObject({ code: "invalid_credentials" });
  // An invitation is not a reset link, and a reset link is not an invitation.
  const invited = ((await (await b.post("/api/invites", m.owned, { email: m.who.email })).json()) as { link: string }).link.split("/#/invite/")[1] ?? "";
  expect((await reset(invited, "an invited password")).status).toBe(422);
  const again = ((await (await b.post(`/api/people/${m.id}/link`, m.owned)).json()) as { link: string }).link.split("/#/reset/")[1] ?? "";
  const accept = await b.at("/api/invites/accept", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: again, name: "X", password: "some long password" }) });
  expect(await accept.json()).toMatchObject({ code: "invalid_invite" });
  // The owner has no such link, and nobody else does either.
  const ownerId = (await b.w.core.store.pool.query("select id from core.users where role = 'owner'")).rows[0].id;
  expect((await b.post(`/api/people/${ownerId}/link`, m.owned)).status).toBe(403);
  expect((await b.post(`/api/people/${crypto.randomUUID()}/link`, m.owned)).status).toBe(404);
});

test("the owner disables and re-enables a member, and can't disable themselves", async () => {
  const b = await setup();
  const m = await member(b);
  // What the member holds before the disable: a session and a paired device.
  const paired = await phone(b, m.id);
  expect(await b.w.core.identity.device(paired.deviceKey)).toBeDefined();
  expect((await b.post(`/api/people/${m.id}`, m.owned, { disabled: true })).status).toBe(200);
  expect(await b.w.core.identity.session(m.theirs)).toBeUndefined();
  // Re-enabled, none of it comes back: the member signs in again and pairs again.
  expect((await b.post(`/api/people/${m.id}`, m.owned, { disabled: false })).status).toBe(200);
  expect(await b.w.core.identity.session(m.theirs)).toBeUndefined();
  expect(await b.w.core.identity.device(paired.deviceKey)).toBeUndefined();
  const owned = await b.w.core.store.pool.query("select id from core.users where role = 'owner'");
  const own = await b.post(`/api/people/${owned.rows[0].id}`, m.owned, { disabled: true });
  expect([own.status, (await own.json()).code]).toEqual([403, "forbidden"]);
  expect((await b.post(`/api/people/${crypto.randomUUID()}`, m.owned, { disabled: true })).status).toBe(404);
  expect((await b.post(`/api/people/${m.id}`, m.owned, {})).status).toBe(400);
  // Their old session ended with the disable.
  expect((await b.post(`/api/people/${m.id}`, m.theirs, { disabled: true })).status).toBe(401);
});

test("a person the owner demoted from owner can't change anyone", async () => {
  const b = await setup();
  const m = await member(b);
  await b.w.db.owner.tx((tx) => tx.query("update core.users set role = 'member' where email = $1", [owner.email]));
  const r = await b.post(`/api/people/${m.id}`, m.owned, { disabled: true });
  expect(r.status).toBe(403);
  expect(await b.w.core.identity.session(m.theirs)).toBeDefined();
});

test("an invitation link is one person's, once, expires, and a newer one for the address replaces it", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const made = await b.post("/api/invites", cookie, { email: "Pat@Example.com" });
  expect(made.status).toBe(200);
  const { link, expires } = (await made.json()) as { link: string; expires: string };
  expect(new Date(expires).getTime()).toBeGreaterThan(Date.now() + 71 * 3600_000);
  const code = decodeURIComponent(link.split("#/invite/")[1] ?? "");
  expect(link.startsWith(b.base)).toBe(true);
  expect((await b.post("/api/invites", "", { email: "x@example.com" })).status).toBe(401);
  const pat = { code, name: "Pat", password: "pat chose this one" };
  const accepted = await b.post("/api/invites/accept", "", pat);
  expect(accepted.status).toBe(200);
  const people = (await b.w.core.store.pool.query("select email, role from core.users order by email")).rows.map((r) => [r.email, r.role]);
  expect(people).toContainEqual(["pat@example.com", "member"]);
  // Spent: the address has its account.
  expect(await (await b.post("/api/invites/accept", "", pat)).json()).toMatchObject({ code: "email_taken" });
  expect((await b.post("/api/invites/accept", "", { ...pat, code: `${code}x` })).status).toBe(422);
  const old = await b.w.core.identity.invite(b.w.ws, "late@example.com", Date.now() - 4 * 86_400_000);
  if ("kind" in old) throw new Error(old.why);
  const late = await b.post("/api/invites/accept", "", { ...pat, code: old.code });
  expect([late.status, (await late.json()).code]).toEqual([422, "invalid_invite"]);
  // Pat then enrols and signs in as any member does.
  const json = { "content-type": "application/json" };
  expect((await b.at("/api/sign-in/enroll", { method: "POST", headers: json, body: JSON.stringify({ email: "pat@example.com", password: pat.password }) })).status).toBe(200);

  // A new invitation for an address replaces the older link, minted in the same millisecond or not; another address's is unaffected.
  const mint = async (email: string) => decodeURIComponent(((await (await b.post("/api/invites", cookie, { email })).json()) as { link: string }).link.split("#/invite/")[1] ?? "");
  const first = await mint("sam@example.com");
  const second = await mint("Sam@Example.com");
  expect(second).not.toBe(first);
  const sam = { name: "Sam", password: "sam chose this one" };
  const stale = await b.post("/api/invites/accept", "", { ...sam, code: first });
  expect([stale.status, (await stale.json()).code]).toEqual([422, "invalid_invite"]);
  expect((await b.post("/api/invites/accept", "", { ...sam, code: second })).status).toBe(200);
  const other = await mint("kit@example.com");
  await mint("sam@example.com");
  expect((await b.post("/api/invites/accept", "", { ...sam, code: other })).status).toBe(200);
});

test("a link replaced while its holder's account is being made creates no account", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const mint = async () => decodeURIComponent(((await (await b.post("/api/invites", cookie, { email: "ray@example.com" })).json()) as { link: string }).link.split("#/invite/")[1] ?? "");
  const old = await mint();
  // The owner's replacement holds the invitation's row; the old link's check passes (it takes no lock), its account
  // transaction then waits on that row (the barrier) and must find the replacement when the row is released.
  const held = await b.w.core.store.pool.connect();
  try {
    await held.query("begin");
    await held.query("select 1 from core.invites where email = 'ray@example.com' for update");
    const racing = b.post("/api/invites/accept", "", { code: old, name: "Ray", password: "ray chose this one" });
    // Hashing the password comes first and is slow on a loaded host: wait for the transaction to reach the lock, never go on without it.
    // The app role cannot see other sessions' queries, so the owner's pool looks.
    await until("the old link's account transaction to wait on the invitation row", async () => (await b.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%core.invites%for share%'")).rowCount === 1, 60_000);
    await held.query("update core.invites set issued = issued + 1 where email = 'ray@example.com'");
    await held.query("commit");
    const lost = await racing;
    expect([lost.status, (await lost.json()).code]).toEqual([422, "invalid_invite"]);
  } finally {
    // A failed wait leaves the row held: end the transaction (a harmless no-op after the commit) before the client goes back to the pool.
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect((await b.w.core.store.pool.query("select 1 from core.users where email = 'ray@example.com'")).rowCount).toBe(0);
}, 90_000);

test("a session used after updateAge is extended a year and its cookie re-sent with the long Max-Age", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const YEAR = 365 * 86_400;
  const expiry = async () => Number((await b.w.core.store.pool.query(`select extract(epoch from "expiresAt" - now()) as left from auth.session`)).rows[0].left);
  const resent = (r: Response) => r.headers.getSetCookie().filter((c) => c.startsWith("better-auth.session_token=") && !/Max-Age=0/.test(c));
  // Last used two days ago, 20 days left (a session from before this change).
  await b.w.core.store.pool.query(`update auth.session set "updatedAt" = now() - interval '2 days', "expiresAt" = now() + interval '20 days'`);
  const used = await b.at("/api/session", { headers: { cookie } });
  expect(used.status).toBe(200);
  expect(resent(used)).toHaveLength(1);
  expect(resent(used)[0]).toContain(`Max-Age=${YEAR}`);
  expect(await expiry()).toBeGreaterThan(YEAR - 60);
  // The re-sent cookie is the same session.
  expect((await b.at("/api/session", { headers: { cookie: cookieOf(used) } })).status).toBe(200);
});

test("a password change due for renewal answers with the new session's cookie only", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  await b.w.core.store.pool.query(`update auth.session set "updatedAt" = now() - interval '2 days'`);
  const changed = await b.post("/api/password", cookie, { current: owner.password, password: "a brand new password" });
  expect(changed.status).toBe(200);
  const tokens = changed.headers.getSetCookie().filter((c) => c.startsWith("better-auth.session_token=") && !/Max-Age=0/.test(c));
  expect(tokens).toHaveLength(1);
  expect((await b.at("/api/session", { headers: { cookie: cookieOf(changed) } })).status).toBe(200);
});

test("sessions mark this browser, the session names its build, and a new password ends other sessions", async () => {
  const b = await setup();
  const first = await b.signIn();
  // A code signs in once, so the second browser uses a backup code.
  const codes = ((await (await b.post("/api/backup-codes", first, { password: owner.password })).json()) as { codes: string[] }).codes;
  const again = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, backupCode: codes[0] }) });
  expect(again.status).toBe(200);
  const second = cookieOf(again);
  const list = async (cookie: string) => ((await (await b.at("/api/sessions", { headers: { cookie } })).json()) as { sessions: { current: boolean }[] }).sessions.map((s) => s.current);
  expect(await list(second)).toEqual([false, true]);
  expect(await list(first)).toEqual([true, false]);
  expect(await (await b.at("/api/session", { headers: { cookie: first } })).json()).toMatchObject({ build: "" });

  // A wrong current password is not "signed out": the web reads every 401 that way.
  const wrong = await b.post("/api/password", first, { current: "not it at all", password: "a brand new password" });
  expect([wrong.status, await wrong.json()]).toEqual([422, expect.objectContaining({ code: "wrong_password" })]);
  expect((await b.post("/api/password", first, { current: owner.password, password: "short" })).status).toBe(400);
  const changed = await b.post("/api/password", first, { current: owner.password, password: "a brand new password" });
  expect(changed.status).toBe(200);
  expect((await b.w.core.store.pool.query("select body from events.log where kind = 'account.password_changed' and actor->>'user' = $1", [b.user])).rows.map((r) => r.body)).toEqual([
    { target: owner.email, detail: "Password changed" },
  ]);
  const fresh = cookieOf(changed);
  expect((await b.at("/api/session", { headers: { cookie: fresh } })).status).toBe(200);
  for (const old of [first, second]) expect((await b.at("/api/session", { headers: { cookie: old } })).status).toBe(401);
  const r = await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, password: "a brand new password", backupCode: codes[1] }) });
  expect(r.status).toBe(200);
});

test("the session names the build: the web entry's hashed name, or none without one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  writeFileSync(join(dir, "index.html"), '<!doctype html><script type="module" crossorigin src="/assets/index-abc123.js"></script>');
  const build = async (webDir: string | undefined) => {
    const w = await boardWorld({ board: { listen: { port: 0, hostname: "127.0.0.1", ...(webDir ? { webDir } : {}) } } });
    try {
      return ((await w.call("GET", "/api/session")).body as { build: string }).build;
    } finally {
      await w.close();
    }
  };
  try {
    expect(await build(dir)).toBe("index-abc123.js");
    expect(await build(join(dir, "missing"))).toBe("");
    expect(await build(undefined)).toBe("");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// What an account holds besides its sessions: a paired device. `paired` asks the device.
async function holdings(b: Board, user: string) {
  const device = await phone(b, user);
  return { paired: async () => (await b.w.core.identity.device(device.deviceKey)) !== undefined };
}

// A member's MCP grant as rows (the /mcp door is the owner's, so a member's token can't be called): its token, refresh token and consent.
async function memberGrant(b: Board, user: string) {
  await b.w.db.owner.tx(async (tx) => {
    await tx.query(`insert into auth.oauth_client ("clientId", "redirectUris") values ('member-client', '[]') on conflict do nothing`);
    await tx.query(`insert into auth.oauth_access_token (token, "clientId", "userId", resources, "expiresAt", "createdAt", scopes) values ($1, 'member-client', $2, '[]', now() + interval '1 hour', now(), '[]')`, [randomBytes(8).toString("hex"), user]);
    await tx.query(`insert into auth.oauth_refresh_token (token, "clientId", "userId", "expiresAt", "createdAt", scopes) values ($1, 'member-client', $2, now() + interval '1 day', now(), '[]')`, [randomBytes(8).toString("hex"), user]);
    await tx.query(`insert into auth.oauth_consent ("clientId", "userId", scopes, "createdAt", "updatedAt") values ('member-client', $1, '[]', now(), now())`, [user]);
  });
  return async () =>
    Number((await b.w.db.owner.pool.query(
      `select (select count(*) from auth.oauth_access_token where "userId" = $1) + (select count(*) from auth.oauth_refresh_token where "userId" = $1) + (select count(*) from auth.oauth_consent where "userId" = $1) as n`,
      [user],
    )).rows[0].n);
}

test("a password change ends the account's devices and MCP grants, keeps this browser, and leaves the other account's", async () => {
  const b = await setup();
  const m = await member(b);
  const cookie = m.owned;
  const mine = await holdings(b, b.user);
  const grant = await mcpGrant(b, cookie);
  const theirs = await holdings(b, m.id);
  const theirGrant = await memberGrant(b, m.id);
  // Two more sessions (a code signs in once, so by backup codes); ending one is a logout of that session only.
  const codes = ((await (await b.post("/api/backup-codes", cookie, { password: owner.password })).json()) as { codes: string[] }).codes;
  const another = async (code: string) => cookieOf(await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, backupCode: code }) }));
  const [ended, kept] = [await another(codes[0] ?? ""), await another(codes[1] ?? "")];
  const { sessions } = (await (await b.at("/api/sessions", { headers: { cookie: ended } })).json()) as { sessions: { id: string; current: boolean }[] };
  expect((await b.post(`/api/sessions/${sessions.find((x) => x.current)?.id}`, cookie, {}, "DELETE")).status).toBe(200);
  expect([(await b.at("/api/session", { headers: { cookie: ended } })).status, (await b.at("/api/session", { headers: { cookie: kept } })).status]).toEqual([401, 200]);
  expect([await mine.paired(), (await callMcp(b, grant.access)).status]).toEqual([true, 200]);
  // A wrong current password changes nothing, and nor does the right one from a session that has ended.
  expect((await b.post("/api/password", cookie, { current: "not it at all", password: "a brand new password" })).status).toBe(422);
  expect(await b.w.core.identity.changePassword(ended, UserId.parse(b.user), { current: owner.password, password: "a brand new password" })).toMatchObject({ code: "invalid_credentials" });
  expect([await mine.paired(), (await callMcp(b, grant.access)).status]).toEqual([true, 200]);

  const changed = await b.post("/api/password", cookie, { current: owner.password, password: "a brand new password" });
  expect(changed.status).toBe(200);
  const fresh = cookieOf(changed);
  expect((await b.at("/api/session", { headers: { cookie: fresh } })).status).toBe(200);
  for (const old of [cookie, kept]) expect((await b.at("/api/session", { headers: { cookie: old } })).status).toBe(401);
  expect((await callMcp(b, grant.access)).status).toBe(401);
  expect(await grant.refreshes()).toBe(false);
  expect(await grant.asksConsent(fresh)).toBe(true);
  expect(await mine.paired()).toBe(false);
  // The member's are untouched.
  expect([await theirs.paired(), await theirGrant()]).toEqual([true, 3]);
  // New backup codes take the password through the same guess limit: locked, the right one is refused in the same words.
  for (let i = 0; i < 10; i++) expect((await b.post("/api/backup-codes", fresh, { password: `wrong password ${i}` })).status).toBe(422);
  expect(await (await b.post("/api/backup-codes", fresh, { password: "a brand new password" })).json()).toMatchObject({ code: "invalid_credentials" });
});

test("a member's password reset and authenticator reset each end their devices and MCP grants, and leave the owner's", async () => {
  const b = await setup();
  const m = await member(b);
  const mine = await holdings(b, b.user);
  const grant = await mcpGrant(b, m.owned);
  await b.w.db.owner.tx((tx) => tx.query("insert into core.push_subscriptions (workspace_id, id, endpoint, p256dh, auth, label) values ($1, gen_random_uuid(), 'https://push.example/1', 'k', 'a', 'Phone')", [b.w.ws]));
  let theirs = await holdings(b, m.id);
  let theirGrant = await memberGrant(b, m.id);
  const link = ((await (await b.post(`/api/people/${m.id}/link`, m.owned)).json()) as { link: string }).link.split("/#/reset/")[1] ?? "";
  const reset = await b.at("/api/password/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: link, password: "a brand new password" }) });
  expect(reset.status).toBe(200);
  expect([await theirs.paired(), await theirGrant()]).toEqual([false, 0]);
  theirs = await holdings(b, m.id);
  theirGrant = await memberGrant(b, m.id);
  expect((await b.post(`/api/people/${m.id}/reset`, m.owned)).status).toBe(200);
  expect([await theirs.paired(), await theirGrant()]).toEqual([false, 0]);
  // The owner's device, MCP grant and carried phone stand.
  expect([await mine.paired(), (await callMcp(b, grant.access)).status, await grant.refreshes()]).toEqual([true, 200, true]);
  expect((await b.w.db.owner.pool.query("select 1 from core.push_subscriptions")).rowCount).toBe(1);
});

test("`aidenhq reset` ends the owner's devices and MCP grants, and leaves a member's", async () => {
  const b = await setup();
  const m = await member(b);
  const mine = await holdings(b, b.user);
  const grant = await mcpGrant(b, m.owned);
  const theirs = await holdings(b, m.id);
  const theirGrant = await memberGrant(b, m.id);
  // A phone with no device of its own: the owner's.
  await b.w.db.owner.tx((tx) => tx.query("insert into core.push_subscriptions (workspace_id, id, endpoint, p256dh, auth, label) values ($1, gen_random_uuid(), 'https://push.example/1', 'k', 'a', 'Phone')", [b.w.ws]));
  // The install's vault, as the CLI opens it from its environment.
  const dir = mkdtempSync(join(tmpdir(), "ahq-files-"));
  const keyFile = join(mkdtempSync(join(tmpdir(), "ahq-key-")), "master.key");
  writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
  const v = await openVault({ store: b.w.db.owner, ws: b.w.ws, key: readMasterKey(keyFile), dir });
  for (const n of ["auth_secret", "agent_token_key"]) v.put(n, vault(n));
  await v.close();
  expect(await runReset({ DATABASE_URL: b.w.db.url, AIDENHQ_SECRETS: dir, AIDENHQ_MASTER_KEY_FILE: keyFile }, owner.email)).toContain("/setup?token=");
  await until("the reset reaches this process", async () => (await b.at("/api/session", { headers: { cookie: m.owned } })).status === 401);
  expect((await callMcp(b, grant.access)).status).toBe(401);
  expect(await grant.refreshes()).toBe(false);
  expect(await mine.paired()).toBe(false);
  expect((await b.w.db.owner.pool.query(`select 1 from auth.oauth_consent where "userId" = $1 union all select 1 from core.push_subscriptions`, [b.user])).rowCount).toBe(0);
  expect([await theirs.paired(), await theirGrant()]).toEqual([true, 3]);
  rmSync(dir, { recursive: true });
  rmSync(keyFile);
});

test("a password change cut off after its password write changes nothing, and repeated ends as an uninterrupted one", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const mine = await holdings(b, b.user);
  const grant = await mcpGrant(b, cookie);
  // The change fails at its last revocation, after the password is written, as a crash there would leave it.
  await b.w.db.owner.tx((tx) =>
    tx.query(`create function public.cut() returns trigger language plpgsql as $$ begin raise exception 'cut'; end $$;
      create trigger cut before update on core.devices for each row when (old.revoked_at is null and new.revoked_at is not null) execute function public.cut()`),
  );
  const cut = await b.post("/api/password", cookie, { current: owner.password, password: "a brand new password" });
  expect(cut.status).toBeGreaterThanOrEqual(500);
  // One transaction: the old password, this session, the device and the grant all stand.
  expect(await b.w.core.identity.checkPassword(owner)).toEqual({ enrolled: true });
  expect([(await b.at("/api/session", { headers: { cookie } })).status, await mine.paired(), (await callMcp(b, grant.access)).status]).toEqual([200, true, 200]);
  await b.w.db.owner.tx((tx) => tx.query("drop trigger cut on core.devices; drop function public.cut()"));
  const again = await b.post("/api/password", cookie, { current: owner.password, password: "a brand new password" });
  expect(again.status).toBe(200);
  expect((await b.at("/api/session", { headers: { cookie: cookieOf(again) } })).status).toBe(200);
  expect(await b.w.core.identity.checkPassword({ email: owner.email, password: "a brand new password" })).toEqual({ enrolled: true });
  expect(await b.w.core.identity.checkPassword(owner)).toMatchObject({ code: "invalid_credentials" });
  expect([await mine.paired(), (await callMcp(b, grant.access)).status, await grant.refreshes()]).toEqual([false, 401, false]);
});

test("a device being issued as a password change starts ends with the change", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  // A device's issue holds the account's row (as `holdSession` does) and commits once the change is waiting on it.
  const held = await b.w.db.owner.pool.connect();
  const key = `ahqd_${randomBytes(16).toString("base64url")}`;
  try {
    await held.query("begin");
    await held.query("select 1 from core.users where id = $1 for share", [b.user]);
    const pid = (await held.query("select pg_backend_pid() as pid")).rows[0].pid;
    const changing = b.post("/api/password", cookie, { current: owner.password, password: "a brand new password" });
    await until("the change to wait on the account row", async () => (await b.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and query like '%core.users%for no key update%'", [pid])).rowCount === 1, 30_000);
    await held.query("insert into core.devices (workspace_id, user_id, name, key_hash) values ($1, $2, 'phone', $3)", [b.w.ws, b.user, createHash("sha256").update(key).digest("hex")]);
    await held.query("commit");
    expect((await changing).status).toBe(200);
  } finally {
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect(await b.w.core.identity.device(key)).toBeUndefined();
}, 60_000);

test("a consent written after its session ended leaves no MCP grant", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  // The consent's write waits on its table; meanwhile a revocation ends the consenting session.
  const held = await b.w.db.owner.pool.connect();
  try {
    const grant = await mcpGrant(b, cookie, async () => undefined, async (post) => {
      await held.query("begin");
      await held.query("lock table auth.oauth_consent in exclusive mode");
      const pid = (await held.query("select pg_backend_pid() as pid")).rows[0].pid;
      const posting = post();
      await until("the consent to wait on its table", async () => (await b.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))", [pid])).rowCount === 1, 30_000);
      await b.w.db.owner.tx((tx) => tx.query(`delete from auth.session where "userId" = $1`, [b.user]));
      await held.query("commit");
      return posting;
    });
    expect(grant.access).toBe("");
  } finally {
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect((await b.w.db.owner.pool.query(`select 1 from auth.oauth_consent where "userId" = $1`, [b.user])).rowCount).toBe(0);
}, 60_000);

test("a password change whose session is being signed out changes nothing", async () => {
  const b = await setup();
  const cookie = await b.signIn();
  const mine = await holdings(b, b.user);
  // The sign-out's delete holds the session row; the change waits on it, then finds it gone.
  const held = await b.w.db.owner.pool.connect();
  try {
    await held.query("begin");
    await held.query(`delete from auth.session where "userId" = $1`, [b.user]);
    const pid = (await held.query("select pg_backend_pid() as pid")).rows[0].pid;
    const changing = b.w.core.identity.changePassword(cookie, UserId.parse(b.user), { current: owner.password, password: "a brand new password" });
    await until("the change to wait on its session row", async () => (await b.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and query like '%auth.session%for update%'", [pid])).rowCount === 1, 30_000);
    await held.query("commit");
    expect(await changing).toMatchObject({ code: "invalid_credentials" });
  } finally {
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect(await b.w.core.identity.checkPassword(owner)).toEqual({ enrolled: true });
  expect(await mine.paired()).toBe(true);
  expect((await b.w.db.owner.pool.query(`select 1 from auth.session where "userId" = $1`, [b.user])).rowCount).toBe(0);
}, 60_000);

// The seven sign-in and first-run doors, as the wire answers them: status, the body's keys and code, a retry hint and whether a
// session cookie is set. Each case runs on a fresh board (first run needs no owner yet; sign-in an enrolled one).
test("the sign-in, password and first-run doors answer the same statuses and bodies", async () => {
  type Ans = { status: number; keys: string[]; code: unknown; retry: string | null; cookie: boolean };
  const ans = async (r: Response): Promise<Ans> => {
    const body = (await r.json()) as Record<string, unknown>;
    return { status: r.status, keys: Object.keys(body).sort(), code: body.code ?? body.ok, retry: r.headers.get("retry-after"), cookie: r.headers.getSetCookie().some((c) => c.startsWith("better-auth.session_token=") && !c.includes("Max-Age=0")) };
  };
  const vaultKeys = new Map<string, string>();
  // First run on a workspace of its own, with no owner yet.
  const fresh = WorkspaceId.parse(crypto.randomUUID());
  const b = await setup({ routes: (w) => firstRunRoutes({ store: w.store, identity: w.identity, ws: fresh, vault: { get: (n) => vaultKeys.get(n) }, setKey: async (key) => (vaultKeys.set("openrouter_key", key), { connected: true as const }) }) });
  const json = (path: string, body: unknown, headers: Record<string, string> = {}) => b.at(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const got: Record<string, Ans> = {};

  // Sign-in and enrolment: the fixture's owner is enrolled by `setup`.
  got["sign-in from another site's form"] = await ans(await b.at("/api/sign-in", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ ...owner, totp: "000000" }) }));
  got["sign-in from another origin"] = await ans(await json("/api/sign-in", { ...owner, totp: "000000" }, { origin: "https://evil.test" }));
  got["sign-in, malformed"] = await ans(await json("/api/sign-in", { email: owner.email }));
  got["sign-in, wrong code"] = await ans(await json("/api/sign-in", { ...owner, totp: "000000" }));
  // Four sign-ins hold every password check (the cap) and four more were refused: a sign-in over the wire now is refused too.
  await burstHeld(8, 4, (i) => b.w.core.identity.signIn({ email: `nobody${i}@example.com`, password: "a wrong password", totp: "000000" }), async () => {
    got["sign-in, over the in-flight cap"] = await ans(await json("/api/sign-in", { email: "over@example.com", password: "a wrong password", totp: "000000" }));
  });
  const signed = await json("/api/sign-in", { ...owner, totp: await b.totp() });
  const cookie = cookieOf(signed.clone());
  got["sign-in, a script with no Origin"] = await ans(signed);
  got["enroll, malformed"] = await ans(await json("/api/sign-in/enroll", { email: owner.email }));
  got["enroll, wrong password"] = await ans(await json("/api/sign-in/enroll", { email: owner.email, password: "not the password" }));
  got["enroll, already enrolled"] = await ans(await json("/api/sign-in/enroll", { email: owner.email, password: owner.password }));

  // A password change needs the session and the board's own page.
  got["password, signed out"] = await ans(await json("/api/password", { current: owner.password, password: "a new longer password" }, { origin: b.origin }));
  got["password, malformed"] = await ans(await b.post("/api/password", cookie, { current: owner.password }));
  got["password, weak"] = await ans(await b.post("/api/password", cookie, { current: owner.password, password: "short" }));
  got["password, wrong current"] = await ans(await b.post("/api/password", cookie, { current: "not the password", password: "a new longer password" }));
  got["password, changed"] = await ans(await b.post("/api/password", cookie, { current: owner.password, password: "a new longer password" }));

  // First run: one link, its three steps.
  await b.w.db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [fresh]));
  const link = new URL(`http://x${(await issueSetupLink(b.w.core.store, fresh, { email: "first@example.com" })).path}`).searchParams.get("token") ?? "";
  const first = { token: link, email: "first@example.com", name: "First", password: "first horse battery" };
  got["state, unknown link"] = await ans(await b.at(`/v1/firstrun/state?token=${"u".repeat(20)}`));
  got["state, the link"] = await ans(await b.at(`/v1/firstrun/state?token=${link}`));
  got["account, malformed"] = await ans(await json("/v1/firstrun/account", { token: link }));
  got["totp, before the account"] = await ans(await json("/v1/firstrun/totp", { token: link, password: first.password }));
  got["account, another email"] = await ans(await json("/v1/firstrun/account", { ...first, email: "other@example.com" }));
  got["account, made"] = await ans(await json("/v1/firstrun/account", first));
  got["account, again with a wrong password"] = await ans(await json("/v1/firstrun/account", { ...first, password: "not the password" }));
  const t = (await (await json("/v1/firstrun/totp", { token: link, password: first.password })).json()) as { uri: string };
  got["totp, malformed"] = await ans(await json("/v1/firstrun/totp", { token: link }));
  const code = () => createOTP(base32.decode(new URL(t.uri).searchParams.get("secret") ?? "")).totp();
  got["finish from another site's form"] = await ans(await b.at("/v1/firstrun/finish", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ token: link, password: first.password, totp_code: "000000" }) }));
  got["finish, malformed"] = await ans(await json("/v1/firstrun/finish", { token: link }));
  got["finish, wrong code"] = await ans(await json("/v1/firstrun/finish", { token: link, password: first.password, totp_code: "000000", openrouter_key: "a-key-long-enough" }));
  got["finish, done"] = await ans(await json("/v1/firstrun/finish", { token: link, password: first.password, totp_code: await code(), openrouter_key: "a-key-long-enough" }));
  got["state, a spent link"] = await ans(await b.at(`/v1/firstrun/state?token=${link}`));

  const refused = (status: number, code: string, extra: string[] = []): Ans => ({ status, keys: ["code", "why", ...extra].sort(), code, retry: null, cookie: false });
  const ok = (keys: string[], cookie = false): Ans => ({ status: 200, keys: keys.sort(), code: keys.includes("ok") ? true : undefined, retry: null, cookie });
  expect(got).toEqual({
    "sign-in from another site's form": refused(403, "cross_site"),
    "sign-in from another origin": refused(403, "cross_site"),
    "sign-in, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "sign-in, over the in-flight cap": { ...refused(429, "rate_limited"), retry: "1" },
    "sign-in, wrong code": refused(401, "invalid_credentials"),
    "sign-in, a script with no Origin": ok(["ok"], true),
    "enroll, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "enroll, wrong password": refused(401, "invalid_credentials"),
    "enroll, already enrolled": refused(401, "invalid_credentials"),
    "password, signed out": refused(401, "signed_out"),
    "password, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "password, weak": refused(400, "weak_password"),
    "password, wrong current": refused(422, "wrong_password"),
    "password, changed": ok(["ok"], true),
    "state, unknown link": refused(410, "setup_link_used"),
    "state, the link": ok(["email", "name", "step"]),
    "account, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "totp, before the account": refused(422, "account_first"),
    "account, another email": refused(403, "email_bound"),
    "account, made": ok(["enrolled", "ok"]),
    "account, again with a wrong password": refused(401, "invalid_credentials"),
    "totp, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "finish from another site's form": refused(403, "cross_site"),
    "finish, malformed": refused(400, "invalid_input", MALFORMED_EXTRA),
    "finish, wrong code": refused(401, "invalid_credentials"),
    "finish, done": ok(["ok"], true),
    "state, a spent link": refused(410, "setup_link_used"),
  });
});
