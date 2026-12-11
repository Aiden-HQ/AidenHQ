import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountIdentityFns, redirectOf, reportStatus, resolveRoute, SIGNIN_LOOPBACK, SignInUnavailable, type LiveCall, type RouteInput } from "../../src/modhost/index.ts";
import { z } from "zod";
import { until } from "../until.ts";
import { closeSignin, PROBE, setup, tokenFile } from "../signin-world.ts";

afterEach(closeSignin);

test("a client-bound grant reads as signed out once the owner pastes another app's client id, and Connect again signs in with the new one", async () => {
  const s = await setup();
  await s.connect("sgn-bound");
  expect(await s.status("sgn-bound")).toEqual({ status: "connected", problem: null });
  expect((await s.w.host.credentials.get("sgn-bound"))?.value).toBeTruthy();
  // The same id pasted again changes nothing.
  expect(await s.w.host.saveSecret("sgnvendor", "bound_id", "app-one")).toEqual({ ok: true });
  expect((await s.status("sgn-bound"))?.status).toBe("connected");
  // Another app: the old grant is never sent, and the tile says why.
  expect(await s.w.host.saveSecret("sgnvendor", "bound_id", "app-two")).toEqual({ ok: true });
  expect(await s.status("sgn-bound")).toEqual({ status: "needs_connect", problem: "Your Sign-in vendor app changed since it was connected: Connect again" });
  expect(await s.w.host.credentials.get("sgn-bound")).toBeUndefined();
  // Connect again signs in as the new app, and the connection is whole again.
  const again = await s.authorize("sgn-bound");
  expect(again.start.searchParams.get("client_id")).toBe("app-two");
  expect((await s.land(again.back)).status).toBe(200);
  expect(await s.status("sgn-bound")).toEqual({ status: "connected", problem: null });
  // A tab opened for the app the owner has since replaced never saves over the new grant.
  const staleTab = await s.authorize("sgn-bound");
  await s.w.host.saveSecret("sgnvendor", "bound_id", "app-three");
  const stale = await s.land(staleTab.back);
  expect(stale.status).not.toBe(200);
  expect(await s.status("sgn-bound")).toMatchObject({ status: "needs_connect" });
  // A connection that is not client-bound keeps its grant when its client id changes (the app it was granted with still refreshes it).
  await s.connect("sgn-google");
  s.w.vault.put("secrets/sgnvendor/google_id", "another-google-client");
  expect((await s.w.host.credentials.get("sgn-google"))?.value).toBeTruthy();
});

test("fresh connect and reconnect", async () => {
  const s = await setup();
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  const first = await s.authorize("sgn-dyn");
  // Opened on the loopback address: the vendor returns to the board's loopback callback, which the tunnel lands on.
  expect(first.start.searchParams.get("redirect_uri")).toBe(`${SIGNIN_LOOPBACK}/sgn-dyn/callback`);
  expect(first.start.searchParams.get("code_challenge_method")).toBe("S256");
  expect((await s.land(first.back)).status).toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
  expect((statSync(tokenFile(s.w, "sgn-dyn", "default")).mode & 0o777).toString(8)).toBe("600");
  const before = await s.w.host.credentials.get("sgn-dyn");
  await s.connect("sgn-dyn");
  const after = await s.w.host.credentials.get("sgn-dyn");
  expect(before?.value).toBeTruthy();
  expect(after?.value).not.toBe(before?.value);
  expect(await s.w.host.credentials.headers({ connection: "sgn-dyn", account: "default" })).toEqual({ authorization: `Bearer ${after?.value}` });
  // The registered client is reused while its redirect stands.
  expect(s.v.stats.register).toBe(1);
  expect(await (await s.post("/c/sgn-dyn/auth/check", {})).json()).toEqual({ ok: true });
});

test("a sign-in that was only expired while the kernel was held refreshes and reads connected on open", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  expect(await s.status("sgn-use")).toEqual({ status: "connected", problem: null });
  // As a held kernel leaves it: the token ran out, the check wrote `needs_connect`, and nothing refreshed.
  const file = tokenFile(s.w, "sgn-lend", "default");
  const token = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...token, expires_at: Date.now() - 1000 }));
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  const before = s.v.stats.refresh;
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: ["sgn-lend"], retry: [] });
  expect(s.v.stats.refresh).toBe(before + 1);
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  // The borrower has no account of its own: it reads connected with the lending sign-in.
  expect(await s.status("sgn-use")).toEqual({ status: "connected", problem: null });
  expect(await s.w.host.credentials.get("sgn-use")).toMatchObject({ account: "default" });
  // The vendor's refusal is the owner's to fix: the row stays signed out.
  const refreshed = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...refreshed, expires_at: Date.now() - 1000 }));
  s.v.cfg.revoked = true;
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: [], retry: [] });
  expect(await s.status("sgn-lend")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "needs_connect", problem: null });
});

test("a sign-in legacy itself had signed out is not resumed on open", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  await s.w.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'connection', 'sgn-lend/default', 'legacy itself had it signed out (expired): carried as it was; connect it again', 'tail')", [s.w.ws]);
  await s.w.q("update core.connections set status = 'needs_connect', problem = 'legacy itself had it signed out: connect it again', unbound = false where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  const before = s.v.stats.refresh;
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: [], retry: [] });
  expect(s.v.stats.refresh).toBe(before);
  expect(await s.status("sgn-lend")).toEqual({ status: "needs_connect", problem: "legacy itself had it signed out: connect it again" });
  expect(await s.status("sgn-use")).toEqual({ status: "needs_connect", problem: "legacy itself had it signed out: connect it again" });
});

test("a sign-in started before the upgrade completes while its folded binding still names the same destination", async () => {
  const s = await setup();
  const { back } = await s.authorize("sgn-lend");
  const [state] = await s.w.q("select state_hash, binding from core.signin_states where workspace_id = $1 and connection = 'sgn-lend'", [s.w.ws]);
  if (!state) throw new Error("the sign-in state was not saved");
  // The binding a sign-in saved before borrowers were hashed on their own: the folded tenant, no borrower fingerprint.
  const current = JSON.parse(String(state.binding));
  const legacy = createHash("sha256").update(JSON.stringify([current.tenant ?? "", [["sgn-use", `${s.v.base}/api`, ""]]])).digest("hex");
  await s.w.q("update core.signin_states set binding = $3 where workspace_id = $1 and state_hash = $2", [s.w.ws, state.state_hash, JSON.stringify({ ...current, tenant: legacy, borrowers: undefined })]);
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "connected", problem: null });
});

test("resuming a lapsed lending sign-in leaves a borrower signed out for its own reason", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  const file = tokenFile(s.w, "sgn-lend", "default");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at: Date.now() - 1000 }));
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = 'sgn-lend'", [s.w.ws]);
  await s.w.q("update core.connections set status = 'needs_connect', problem = 'its own check refused it', unbound = false where workspace_id = $1 and name = 'sgn-use'", [s.w.ws]);
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: ["sgn-lend"], retry: [] });
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "needs_connect", problem: "its own check refused it" });
});

test("a sign-in whose destination moves while it refreshes is not restored as connected", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  const file = tokenFile(s.w, "sgn-lend", "default");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at: Date.now() - 1000 }));
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  let release!: () => void;
  s.v.cfg.hold = new Promise<void>((resolve) => (release = resolve));
  const pass = s.w.host.signin.resumeSignins();
  await until("the refresh reached the vendor", async () => s.v.stats.refresh > 0);
  // A borrower's declared hosts widen while the lender's token is being refreshed: the saved grant no longer names it.
  const use = s.w.host.registry.modules.get("sgnvendor")?.manifest.connections?.["sgn-use"];
  if (!use) throw new Error("sgn-use is not loaded");
  use.hosts = ["api.example"];
  release();
  expect(await pass).toEqual({ resumed: [], retry: [] });
  expect(await s.status("sgn-lend")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "needs_connect", problem: null });
});

test("a saved sign-in that cannot be read is retried and does not stop the pass", async () => {
  const s = await setup();
  await s.connect("sgn-dyn");
  await s.connect("sgn-lend");
  const dyn = tokenFile(s.w, "sgn-dyn", "default");
  const saved = JSON.parse(readFileSync(dyn, "utf8"));
  writeFileSync(dyn, JSON.stringify({ ...saved, expires_at: Date.now() - 1000 }));
  const lend = tokenFile(s.w, "sgn-lend", "default");
  writeFileSync(lend, JSON.stringify({ ...JSON.parse(readFileSync(lend, "utf8")), expires_at: Date.now() - 1000 }));
  // A token that cannot be read is not a vendor outage: its name is retried while the connections after it still resume.
  rmSync(dyn);
  mkdirSync(dyn);
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-dyn", "sgn-lend", "sgn-use"]]);
  const before = s.v.stats.refresh;
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: ["sgn-lend"], retry: ["sgn-dyn"] });
  expect(s.v.stats.refresh).toBe(before + 1);
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "connected", problem: null });
  // Readable again, the next pass refreshes it.
  rmSync(dyn, { recursive: true });
  writeFileSync(dyn, JSON.stringify({ ...saved, expires_at: Date.now() - 1000 }));
  expect(await s.w.host.signin.resumeSignins({ only: ["sgn-dyn"] })).toEqual({ resumed: ["sgn-dyn"], retry: [] });
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
});

test("a vendor outage during the open-time re-check is tried again, not read as a sign-out", async () => {
  const s = await setup();
  await s.connect("sgn-dyn");
  const file = tokenFile(s.w, "sgn-dyn", "default");
  const token = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...token, expires_at: Date.now() - 1000 }));
  await s.w.q("update core.connections set status = 'needs_connect', problem = null, unbound = false where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  // The vendor answers with an outage, not a refusal: the row stays put and the name is handed back for a later pass.
  s.v.cfg.failStatus = 500;
  s.v.cfg.failRefresh = 1;
  expect(await s.w.host.signin.resumeSignins()).toEqual({ resumed: [], retry: ["sgn-dyn"] });
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.w.host.signin.resumeSignins({ only: ["sgn-dyn"] })).toEqual({ resumed: ["sgn-dyn"], retry: [] });
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
});

test("a new revision that adds a borrower's declared host asks for a sign-in instead of sending the saved sign-in there", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "connected", problem: null });
  // A saved token whose borrower fingerprint is folded into the lender's tenant.
  const file = tokenFile(s.w, "sgn-lend", "default");
  const token = JSON.parse(readFileSync(file, "utf8"));
  const legacy = createHash("sha256").update(JSON.stringify(["", [["sgn-use", `${s.v.base}/api`, ""]]])).digest("hex");
  writeFileSync(file, JSON.stringify({ ...token, tenant: legacy, borrowers: undefined }));
  const saved = readFileSync(file, "utf8");
  const dir = s.w.host.registry.modules.get("sgnvendor")?.dir;
  if (!dir) throw new Error("sgnvendor has no folder");
  const manifest = join(dir, "manifest.yaml");
  const before = readFileSync(manifest, "utf8");
  const after = before.replace(
    'auth: { credential: sgn-lend } }, accounts: many, tools: { read: [], write: [], destructive: [] }',
    'auth: { credential: sgn-lend } }, accounts: many, tools: { read: [], write: [], destructive: [] }, hosts: ["api.example"]',
  );
  expect(after).not.toBe(before);
  writeFileSync(manifest, after);
  const again = await s.w.restart();
  try {
    expect(await s.status("sgn-lend")).toEqual({ status: "needs_connect", problem: null });
    const host = again.modules;
    if (!host) throw new Error("the restarted core has no module host");
    // A credentialed read may reach the newly declared host: the saved grant is never sent there.
    expect(await host.credentials.get("sgn-use")).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(saved);
  } finally {
    await again.close();
  }
});

test("disconnect revokes the grant at the vendor; a vendor that refuses still disconnects", async () => {
  const s = await setup();
  await s.connect("sgn-dyn", { account: "a" });
  await s.connect("sgn-dyn", { account: "b" });
  const held = z.object({ access_token: z.string(), refresh_token: z.string() }).parse(JSON.parse(readFileSync(tokenFile(s.w, "sgn-dyn", "a"), "utf8")));
  expect(await (await s.post("/c/sgn-dyn/auth/disconnect", { account: "a" })).json()).toEqual({ ok: true, revoked: true });
  // The refresh token and the access token both went to the vendor's revocation endpoint.
  expect([...s.v.stats.revoked].sort()).toEqual([held.refresh_token, held.access_token].sort());
  expect(await s.w.host.credentials.get("sgn-dyn", "a")).toBeUndefined();
  s.v.cfg.revokeStatus = 503;
  expect(await (await s.post("/c/sgn-dyn/auth/disconnect", { account: "b" })).json()).toEqual({ ok: true, revoked: false });
  expect(await s.w.host.credentials.get("sgn-dyn", "b")).toBeUndefined();
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
});

test("refresh happens once under concurrency", async () => {
  const s = await setup({ expiresIn: 30 });
  await s.connect("sgn-dyn");
  let release = () => {};
  s.v.cfg.hold = new Promise<void>((r) => (release = r));
  // A caller's account lookup is its only await before it reads the expired token and joins (or starts) the refresh.
  const pool = s.w.core.store.pool;
  const query = pool.query.bind(pool) as (...a: unknown[]) => Promise<unknown>;
  let looked = 0;
  (pool as { query: unknown }).query = async (...a: unknown[]) => {
    const r = await query(...a);
    if (String(typeof a[0] === "string" ? a[0] : "").includes("core.connection_accounts")) looked++;
    return r;
  };
  const pending = Promise.all(Array.from({ length: 5 }, () => s.w.host.credentials.get("sgn-dyn")));
  // The vendor holds the first refresh until all five callers are past the lookup, so none can start a second one.
  try {
    await until("all five callers are inside get()", async () => looked === 5 && s.v.stats.refresh === 1);
  } finally {
    release();
  }
  const got = await pending;
  expect(s.v.stats.refresh).toBe(1);
  expect(new Set(got.map((c) => c?.value)).size).toBe(1);
  expect(got[0]?.value).toBe("at-2");
});

test("a refused refresh of a second account marks it expired for the agents' context, the main stays connected, and its next sign-in clears the mark", async () => {
  const s = await setup({ expiresIn: 30 });
  await s.connect("sgn-dyn");
  await s.connect("sgn-dyn", { account: "work" });
  s.v.cfg.revoked = true;
  expect(await s.w.host.credentials.get("sgn-dyn", "work")).toBeUndefined();
  const row = async () => (await s.w.db.owner.pool.query("select status, accounts from core.connections where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws])).rows[0];
  expect((await row())?.status).toBe("connected");
  expect((await row())?.accounts).toEqual([
    { id: "default", label: "default", state: "ok" },
    { id: "work", label: "work", state: "expired" },
  ]);
  // A refresh the vendor accepts again clears it; an account added later joins the list, and a disconnected one leaves it.
  s.v.cfg.revoked = false;
  expect((await s.w.host.credentials.get("sgn-dyn", "work"))?.value).toBeDefined();
  expect((await row())?.accounts).toEqual([
    { id: "default", label: "default", state: "ok" },
    { id: "work", label: "work", state: "ok" },
  ]);
  s.v.cfg.revoked = true;
  expect(await s.w.host.credentials.get("sgn-dyn", "work")).toBeUndefined();
  s.v.cfg.revoked = false;
  await s.connect("sgn-dyn", { account: "backup" });
  expect((await row())?.accounts?.map((a: { id: string; state: string }) => [a.id, a.state])).toEqual([["backup", "ok"], ["default", "ok"], ["work", "expired"]]);
  await s.w.host.credentials.remove("sgn-dyn", "work");
  expect((await row())?.accounts?.map((a: { id: string; state: string }) => [a.id, a.state])).toEqual([["backup", "ok"], ["default", "ok"]]);
});

// A connected sign-in whose refresh the vendor answers in a way the SDK must not misread: a dead grant asks to connect again,
// a lenient 2xx keeps the sign-in, a redirect is never followed.
const refreshReplies: { reply: string; vendor?: Parameters<typeof setup>[0]; cfg?: { revoked?: boolean; redirect?: boolean }; token: "none" | "refreshed"; status?: "needs_connect" | "connected" }[] = [
  { reply: "a revoked refresh token asks to reconnect", cfg: { revoked: true }, token: "none", status: "needs_connect" },
  { reply: "a revoked refresh answered with HTTP 200 and an error still asks to reconnect", vendor: { revoked200: true }, cfg: { revoked: true }, token: "none", status: "needs_connect" },
  { reply: "a refresh answer missing token_type keeps the sign-in instead of ending it", vendor: { noTokenType: true }, token: "refreshed", status: "connected" },
  { reply: "a token endpoint's redirect is never followed", cfg: { redirect: true }, token: "none" },
];

test.each(refreshReplies)("$reply", async ({ vendor, cfg, token, status }) => {
  const s = await setup({ expiresIn: 30, ...vendor });
  await s.connect("sgn-dyn");
  Object.assign(s.v.cfg, cfg);
  const before = s.v.stats.tokens;
  const got = await s.w.host.credentials.get("sgn-dyn");
  if (token === "refreshed") expect(got?.value).toMatch(/^at-/);
  else expect(got).toBeUndefined();
  if (status) expect(await s.status("sgn-dyn")).toEqual({ status, problem: null });
  if (cfg?.redirect) {
    expect(s.v.stats.tokens).toBe(before + 1);
    expect(s.v.stats.followed).toBe(0);
  } else expect(s.v.stats.refresh).toBe(1);
});

test("a malformed token answer never reaches the owner", async () => {
  const s = await setup();
  for (const body of ["not json SECRET-MARKER", JSON.stringify({ note: "SECRET-MARKER" })]) {
    const { back } = await s.authorize("sgn-dyn");
    s.v.cfg.tokenBody = body;
    const page = await returned(await s.land(back));
    expect(page.why).toContain("not a valid OAuth answer");
    expect(page.why).not.toContain("SECRET-MARKER");
  }
});

test("an expired sign-in whose refresh answer can't be read is kept and reads as the vendor unavailable, never as signed out", async () => {
  const s = await setup({ expiresIn: 1 });
  await s.connect("sgn-dyn");
  const held = readFileSync(tokenFile(s.w, "sgn-dyn", "default"), "utf8");
  await Bun.sleep(1_100);
  s.v.cfg.tokenBody = JSON.stringify({ ok: true });
  expect(await s.w.host.credentials.get("sgn-dyn").catch((err: unknown) => err)).toBeInstanceOf(SignInUnavailable);
  // The check says so and asks for no reconnect; the saved grant and the connected status stay for the next refresh.
  expect(await s.w.host.signin.check("sgn-dyn")).toMatchObject({ ok: false, outage: true });
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
  expect(readFileSync(tokenFile(s.w, "sgn-dyn", "default"), "utf8")).toBe(held);
  delete s.v.cfg.tokenBody;
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toMatch(/^at-/);
});

test("a vendor's discovery document missing a field the sign-in never needs still connects", async () => {
  // No response_types_supported: the old code read only issuer and the endpoints, so this worked before the SDK schemas.
  const s = await setup({ sparse: true });
  const { back } = await s.authorize("sgn-dyn");
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
});

test("account routing never crosses accounts", async () => {
  const s = await setup();
  await s.connect("sgn-dyn", { account: "a" });
  await s.connect("sgn-dyn", { account: "b" });
  const a = await s.w.host.credentials.get("sgn-dyn", "a");
  const b = await s.w.host.credentials.get("sgn-dyn", "b");
  expect(a?.value).not.toBe(b?.value);
  expect(b?.account).toBe("b");
  // The first account connected is the default: no account named, or "default", means it and only it.
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toBe(a?.value);
  expect(await s.w.host.credentials.headers({ connection: "sgn-dyn", account: "default" })).toEqual({ authorization: `Bearer ${a?.value}` });
  expect(await s.w.host.credentials.get("sgn-dyn", "c")).toBeUndefined();
  expect(await s.w.host.credentials.headers({ connection: "sgn-dyn", account: "c" })).toBeUndefined();
  // A sign-in naming no account reconnects the default, never a second account called "default".
  await s.connect("sgn-dyn");
  expect((await s.w.host.credentials.accounts("sgn-dyn")).map((x) => x.account)).toEqual(["a", "b"]);
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).not.toBe(a?.value);
  // With the default disconnected, nothing stands in for it.
  // Disconnecting the default spends its open sign-ins too, and nothing stands in for it.
  const open = await s.authorize("sgn-dyn", { account: "a" });
  expect(await (await s.post("/c/sgn-dyn/auth/disconnect", { account: "a" })).json()).toEqual({ ok: true, revoked: true });
  expect((await s.land(open.back)).status).toBe(303);
  expect(await s.w.host.credentials.get("sgn-dyn")).toBeUndefined();
  // Calls naming no account now get nothing, and status says so while b stays connected.
  const st: unknown = await (await fetch(`${s.http.url}/c/sgn-dyn/auth/status`, { headers: { cookie: s.cookie } })).json();
  expect(st).toMatchObject({ status: "needs_connect", accounts: [{ account: "b", isDefault: false }] });
  expect((await s.w.host.credentials.get("sgn-dyn", "b"))?.value).toBe(b?.value);
});

test("the owner makes another saved account the main one: calls naming none follow it, and an unknown account is refused", async () => {
  const s = await setup();
  await s.connect("sgn-dyn", { account: "a" });
  await s.connect("sgn-dyn", { account: "b" });
  const a = await s.w.host.credentials.get("sgn-dyn", "a");
  const b = await s.w.host.credentials.get("sgn-dyn", "b");
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toBe(a?.value);
  expect(await s.w.host.signin.primary("sgn-dyn", "b")).toEqual({ ok: true });
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toBe(b?.value);
  expect((await s.w.host.credentials.accounts("sgn-dyn")).filter((x) => x.isDefault).map((x) => x.account)).toEqual(["b"]);
  expect(await s.w.host.signin.primary("sgn-dyn", "nobody")).toMatchObject({ kind: "refused", code: "unknown_account" });
  expect((await s.w.host.signin.access("sgn-dyn")).accounts).toEqual(["a", "b"]);
  expect((await s.w.host.signin.access("sgn-dyn")).defaultAccount).toBe("b");
});

test("Make main keeps the account literally named default addressable, and the connection's status follows the new main", async () => {
  const s = await setup();
  // The first sign-in saves "default"; a second account is added and made main.
  await s.connect("sgn-dyn");
  await s.connect("sgn-dyn", { account: "work" });
  expect(await s.w.host.signin.primary("sgn-dyn", "work")).toEqual({ ok: true });
  // The board names the original by its row id: disconnecting "default" removes it, never the main account.
  expect(await (await s.post("/c/sgn-dyn/auth/disconnect", { account: "default" })).json()).toMatchObject({ ok: true });
  expect((await s.w.host.credentials.accounts("sgn-dyn")).map((x) => [x.account, x.isDefault])).toEqual([["work", true]]);
  // A disconnect naming no account is the main one's.
  await s.connect("sgn-dyn", { account: "backup" });
  expect(await s.w.host.signin.disconnect("sgn-dyn")).toMatchObject({ ok: true });
  expect((await s.w.host.credentials.accounts("sgn-dyn")).map((x) => x.account)).toEqual(["backup"]);
  // The lapsed main raised the banner; a healthy account made main clears it.
  await s.w.db.owner.pool.query("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  expect(await s.w.host.signin.primary("sgn-dyn", "backup")).toEqual({ ok: true });
  expect((await s.w.db.owner.pool.query("select status from core.connections where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws])).rows[0]?.status).toBe("connected");
});

test("the callback paths are listed for the updater alone, by its probe key, and a callback with no state answers 400", async () => {
  const s = await setup({ probeKey: PROBE });
  const ask = (headers: Record<string, string> = {}) => fetch(`${s.http.url}/v1/signin/routes`, { headers });
  const r = await ask({ "x-aidenhq-probe": PROBE });
  expect(r.status).toBe(200);
  const { callbacks } = (await r.json()) as { callbacks: string[] };
  expect(callbacks).toContain("/callback");
  for (const path of callbacks) expect((await fetch(`${s.http.url}${path}?probe=1`)).status).toBe(400);
  // Nobody else learns which sign-ins this install has: no key, a wrong key, or a loopback Host with no key.
  for (const headers of [{}, { "x-aidenhq-probe": "x".repeat(PROBE.length) }, { "x-aidenhq-probe": "short" }, { host: "localhost:3121" }]) expect((await ask(headers)).status).toBe(404);
});

test("without a probe key the inventory route answers nothing", async () => {
  const s = await setup();
  expect((await fetch(`${s.http.url}/v1/signin/routes`, { headers: { "x-aidenhq-probe": PROBE } })).status).toBe(404);
});

/** Where a failed sign-in sent the tab: the board's Connections, naming the connection (when known) and the reason. */
async function returned(r: Response): Promise<{ status: number; connect: string | null; why: string; path: string }> {
  const to = new URL(r.headers.get("location") ?? "http://x/", "http://x");
  const q = new URLSearchParams(to.hash.split("?")[1] ?? "");
  return { status: r.status, connect: q.get("connect"), why: q.get("error") ?? "", path: to.hash.split("?")[0] ?? "" };
}

test("callback state is single use", async () => {
  const s = await setup();
  const { back } = await s.authorize("sgn-dyn");
  expect((await s.land(back)).status).toBe(200);
  // A failed sign-in returns the tab to the board's Connections with the reason; a spent state names no connection.
  const again = await returned(await s.land(back));
  expect(again).toMatchObject({ status: 303, connect: null, path: "#/connections" });
  expect(again.why).toContain("expired or was already used");
  // A state redeemed on another sign-in's path is spent and refused.
  const other = await s.authorize("sgn-dyn");
  const wrong = await returned(await fetch(`${s.http.url}/callback${other.back.search}`, { redirect: "manual" }));
  expect(wrong).toMatchObject({ status: 303, connect: "sgn-dyn" });
  expect((await s.land(other.back)).status).toBe(303);
  // A vendor's refusal comes back the same way, long reasons cut.
  const refused = await s.authorize("sgn-dyn");
  const denied = await returned(await s.land(new URL(`${refused.back.origin}${refused.back.pathname}?state=${refused.back.searchParams.get("state")}&error=access_denied`)));
  expect(denied).toMatchObject({ status: 303, connect: "sgn-dyn" });
  expect(denied.why).toContain("access_denied");
  // The paste way redeems the same single-use state from the address the owner pastes.
  const pasted = await s.authorize("sgn-dyn");
  // Pasted into another connection's dialog, it is refused and stays redeemable for its own.
  expect((await s.post("/c/sgn-glean/auth/finish", { url: pasted.back.toString() })).status).toBe(409);
  expect(await (await s.post("/c/sgn-dyn/auth/finish", { url: pasted.back.toString() })).json()).toEqual({ ok: true, account: "default" });
  expect((await s.post("/c/sgn-dyn/auth/finish", { url: pasted.back.toString() })).status).toBe(409);
  // The owner routes need the owner's session; the callback never does.
  expect((await s.post("/c/sgn-dyn/auth/start", {}, "")).status).toBe(401);
});


test("the token file is written in place", async () => {
  const s = await setup({ expiresIn: 30 });
  await s.connect("sgn-dyn");
  const file = tokenFile(s.w, "sgn-dyn", "default");
  const before = statSync(file).ino;
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toBe("at-2");
  expect(s.v.stats.refresh).toBe(1);
  expect(statSync(file).ino).toBe(before);
  expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
});

test("a device sign-in connects without a redirect", async () => {
  const s = await setup();
  const r: unknown = await (await s.post("/c/sgn-device/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-device"))?.status === "connected");
  expect((await s.w.host.credentials.get("sgn-device"))?.kind).toBe("bearer");
});

test("a shipped public client signs in by device, and a sibling connection sends that one token", async () => {
  const s = await setup();
  expect((await (await s.post("/c/sgn-borrow/auth/start", {})).json()) as unknown).toMatchObject({ code: "no_signin" });
  const r: unknown = await (await s.post("/c/sgn-public/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  // The id comes from the module's setting (its declared default here), with nothing pasted.
  expect(s.v.stats.deviceClients).toEqual(["public-client"]);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-public"))?.status === "connected");
  expect(await s.status("sgn-borrow")).toEqual({ status: "connected", problem: null });
  const own = await s.w.host.credentials.get("sgn-public");
  expect((await s.w.host.credentials.get("sgn-borrow"))?.value).toBe(own?.value);
  expect(await s.w.host.credentials.headers({ connection: "sgn-borrow", account: "default" })).toEqual({ authorization: `Bearer ${own?.value}` });
  // Signing out of the lender signs the borrower out with it.
  expect(await (await s.post("/c/sgn-public/auth/disconnect", { account: "default" })).json()).toEqual({ ok: true, revoked: true });
  expect(await s.status("sgn-borrow")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.w.host.credentials.get("sgn-borrow")).toBeUndefined();
});

test("a shared sign-in's status waits for a row another report holds instead of deadlocking on the event head", async () => {
  const s = await setup();
  const ws = s.w.ws;
  let release = () => {};
  const released = new Promise<void>((r) => (release = r));
  let locked = (_pid: number) => {};
  const isLocked = new Promise<number>((r) => (locked = r));
  // Another report holds the lender's row (after the borrower in name order), then appends its own event.
  const other = s.w.core.store.tx(async (tx) => {
    const { rows } = await tx.query("select pg_backend_pid() as pid from core.connections where workspace_id = $1 and name = 'sgn-public' for update", [ws]);
    locked(Number(rows[0]?.pid));
    await released;
    await reportStatus(tx, ws, "sgn-public", { status: "problem", problem: "a racing check" });
  });
  const holder = await isLocked;
  let shared: Promise<void> | undefined;
  try {
    shared = s.w.host.credentials.setStatus("sgn-public", "connected");
    // Once the shared report waits on the lender's row, it must not hold the event head while it waits.
    await until("the shared report waits on the lender's row", async () => (await s.w.q("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [holder])).length > 0);
  } finally {
    release();
  }
  await Promise.all([other, shared]);
  expect(await s.status("sgn-borrow")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-public")).toEqual({ status: "connected", problem: null });
});

test("a device endpoint found only in OpenID metadata, past a catch-all page, signs in", async () => {
  const s = await setup({ openid: true });
  const r: unknown = await (await s.post("/c/sgn-device/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-device"))?.status === "connected");
});

test("a declared callback path routes and is reported", async () => {
  const s = await setup();
  const status: unknown = await (await fetch(`${s.http.url}/c/sgn-glean/auth/status`, { headers: { cookie: s.cookie } })).json();
  expect(status).toMatchObject({ status: "needs_connect", signin: { id: "glean", callback_path: "/callback", via: "loopback", redirect: `${SIGNIN_LOOPBACK}/callback` } });
  const { start, back } = await s.authorize("sgn-glean");
  expect(start.searchParams.get("redirect_uri")).toBe(`${SIGNIN_LOOPBACK}/callback`);
  expect(back.pathname).toBe("/callback");
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-glean")).toEqual({ status: "connected", problem: null });
});

// What the owner is told when the vendor will not register the board's redirect: the redirect to allow, and a hint only when it is a refusal.
const registrationHints: { reply: string; vendor: Parameters<typeof setup>[0]; host?: string; redirect: string; has: string[]; lacks: string[] }[] = [
  { reply: "a refused registration names the redirect a vendor administrator must allow", vendor: { board: "https://127.0.0.1", refuseRegistration: "redirect_uri ... is not permitted by administrator policy" }, redirect: "https://127.0.0.1/callback", has: ["a vendor administrator must allow it"], lacks: [] },
  { reply: "a registration outage that names the redirect is not reported as a refusal", vendor: { board: "https://127.0.0.1", outageRegistration: "redirect URI validation service unavailable" }, redirect: "https://127.0.0.1/callback", has: [], lacks: ["a vendor administrator must allow it", "may be blocked by policy"] },
  { reply: "a refused registration on a *.ts.net board names the Tailscale policy hint", vendor: { board: "https://board.ts.net", refuseRegistration: "Not allowed by policy" }, host: "board.ts.net", redirect: "https://board.ts.net/callback", has: ["a *.ts.net board address may be blocked by policy"], lacks: [] },
];

test.each(registrationHints)("$reply", async ({ vendor, host, redirect, has, lacks }) => {
  const s = await setup(vendor);
  const r: unknown = host ? await s.w.core.modules?.signin.start("sgn-glean", { host }) : await (await s.post("/c/sgn-glean/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("why" in r) || typeof r.why !== "string") throw new Error(`no refusal: ${JSON.stringify(r)}`);
  expect(r).toMatchObject({ code: "vendor" });
  expect(r.why).toContain(redirect);
  for (const t of has) expect(r.why).toContain(t);
  for (const t of lacks) expect(r.why).not.toContain(t);
});

// The sign-in spike's matrix (research/2026-12-06-core-rebuild/signin-spike.md): provider variants by exposure row.
const providers: Record<string, Pick<RouteInput, "redirect" | "namedHost" | "alsoLoopback">> = {
  googleWeb: { redirect: "register", namedHost: true },
  googleDesktop: { redirect: "loopback", namedHost: true },
  register: { redirect: "register" },
  hubspot: { redirect: "preregistered", namedHost: true },
  slackSocket: { redirect: "preregistered", namedHost: true, alsoLoopback: true },
  slackHttp: { redirect: "https" },
};
const tail = new URL("https://agents.example-tail.ts.net");
const pub = new URL("https://203.0.113.7");
const cf = new URL("https://aiden.example.com");
const rows: { row: string; board?: URL; host: string; expect(p: string): ["callback" | "loopback" | "none", string?] }[] = [
  { row: "local, SSH tunnel", host: "localhost:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", SIGNIN_LOOPBACK]) },
  { row: "local, LAN-published 3121", host: "192.168.1.20:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", SIGNIN_LOOPBACK]) },
  { row: "tailscale on its https name", board: tail, host: tail.host, expect: (p) => (p === "googleDesktop" ? ["loopback", SIGNIN_LOOPBACK] : ["callback", tail.origin]) },
  { row: "public on its https address", board: pub, host: pub.host, expect: (p) => (p === "googleDesktop" ? ["loopback", SIGNIN_LOOPBACK] : ["callback", ["googleWeb", "hubspot", "slackSocket"].includes(p) ? "https://0-signin.203-0-113-7.sslip.io" : pub.origin]) },
  { row: "cloudflare or gateway", board: cf, host: cf.host, expect: (p) => (p === "googleDesktop" ? ["loopback", SIGNIN_LOOPBACK] : ["callback", cf.origin]) },
  { row: "tailscale through the SSH tunnel", board: tail, host: "localhost:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", SIGNIN_LOOPBACK]) },
];

test("routes match the spike's matrix", async () => {
  for (const r of rows) {
    for (const [p, input] of Object.entries(providers)) {
      const got = resolveRoute({ ...input, host: r.host, signedBefore: false, ...(r.board ? { board: r.board } : {}) });
      const [via, origin] = r.expect(p);
      expect({ row: r.row, provider: p, via: got.via, origin: got.origin }).toEqual({ row: r.row, provider: p, via, origin });
    }
  }
  // A preregistered client keeps the loopback redirect it last worked with, even on the board's https name.
  expect(resolveRoute({ redirect: "preregistered", namedHost: true, board: tail, host: tail.host, remembered: SIGNIN_LOOPBACK, signedBefore: true })).toMatchObject({ via: "loopback", origin: SIGNIN_LOOPBACK });
  // The owner's paste choice on LAN-published 3121 is the loopback way.
  expect(resolveRoute({ redirect: "register", host: "192.168.1.20:3121", signedBefore: false, paste: true })).toMatchObject({ via: "loopback", why: "you chose the paste way" });

  // Live: the local Google start sends the registered loopback callback, and that callback completes with no session.
  const s = await setup();
  const { start, back } = await s.authorize("sgn-google");
  expect(start.searchParams.get("redirect_uri")).toBe("http://localhost:3121/google/callback");
  expect(start.searchParams.get("client_id")).toBe("google-client");
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-google")).toEqual({ status: "connected", problem: null });
  expect((await s.w.q("select origin from core.signin_redirects where workspace_id = $1 and connection = 'sgn-google'", [s.w.ws]))[0]?.origin).toBe(SIGNIN_LOOPBACK);
});

test("a vendor's sign-in dialect: comma scopes, opt-in groups, extra parameters, a nested user token refreshed flat", async () => {
  const s = await setup({ nested: true, expiresIn: 30 });
  const first = await s.authorize("sgn-dialect");
  expect(first.start.searchParams.get("scope")).toBe("read,more,offline_access");
  expect(first.start.searchParams.get("access_type")).toBe("offline");
  // An extra parameter never replaces one the flow sets.
  expect(first.start.searchParams.get("state")).not.toBe("forged");
  expect((await s.land(first.back)).status).toBe(200);
  // The token is inside its refresh window: Slack answers the refresh with the token at the top level, not under
  // authed_user, and the sign-in keeps serving on it.
  expect((await s.w.host.credentials.get("sgn-dialect"))?.value).toBe("at-2");
  expect(s.v.stats.refresh).toBe(1);
  expect(await s.status("sgn-dialect")).toEqual({ status: "connected", problem: null });
  const more = await s.authorize("sgn-dialect", { groups: ["write"] });
  expect(more.start.searchParams.get("scope")).toBe("read,more,post,offline_access");
});

test("a vendor that nests its user token but answers the sign-in flat still connects", async () => {
  const s = await setup({ nested: true, flatSignIn: true });
  const first = await s.authorize("sgn-dialect");
  expect((await s.land(first.back)).status).toBe(200);
  expect((await s.w.host.credentials.get("sgn-dialect"))?.value).toBe("at-1");
  expect(await s.status("sgn-dialect")).toEqual({ status: "connected", problem: null });
});

test("access() says which optional groups the saved grant already holds, read as saved", async () => {
  const s = await setup();
  const { signin, credentials } = s.w.host;
  // No grant, nothing to start the picker from.
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false });
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24), scope: "read,more,offline_access" });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, granted: { default: [] }, defaultAccount: "default", accounts: ["default"] });
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24), scope: "read,more,post,offline_access" });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, granted: { default: ["write"] }, defaultAccount: "default", accounts: ["default"] });
  // A grant that records no scopes says nothing (the recommended set stands in).
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24) });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, defaultAccount: "default", accounts: ["default"] });
});

// The vendor's own name for an account (a GitHub login) is what the module reports with that account's credential: the account is
// the kernel's record of the call, it is the calling module's own connection, and a new sign-in clears it until it reports again.
test("account.identify records the login of the account the call is bound to, and a reconnect clears it", async () => {
  const s = await setup();
  await s.connect("sgn-glean");
  const identify = accountIdentityFns({ store: s.w.core.store, ws: s.w.ws })["account.identify"];
  if (!identify) throw new Error("no account.identify");
  const call = (bound: { connection: string; account: string } | undefined) => ({ module: { name: "sgnvendor", manifest: { connections: { "sgn-glean": {} } } }, ...(bound ? { bound } : {}) }) as unknown as LiveCall;
  const identity = async () => (await s.w.q("select identity from core.connection_accounts where workspace_id = $1 and connection = 'sgn-glean'", [s.w.ws]))[0]?.identity;
  expect(await identity()).toBeNull();
  expect(await identify.run(call({ connection: "sgn-glean", account: "default" }), { identity: "octo-owner" })).toEqual({ recorded: true });
  expect(await identity()).toBe("octo-owner");
  // A call with no account, or one bound to another module's connection, records nothing; neither may a name be longer than 200.
  await expect(identify.run(call(undefined), { identity: "x" })).rejects.toThrow(/has none/);
  await expect(identify.run(call({ connection: "sgn-dyn", account: "default" }), { identity: "x" })).rejects.toThrow(/not a connection of module/);
  expect(() => identify.args.parse({ identity: "x".repeat(201) })).toThrow();
  expect(await identity()).toBe("octo-owner");
  // The web hosts the vendor serves the account under come with their vendor ids, apart from the name; a name alone leaves them.
  const hosts = async () => (await s.w.q("select link_hosts from core.connection_accounts where workspace_id = $1 and connection = 'sgn-glean'", [s.w.ws]))[0]?.link_hosts;
  const bound = call({ connection: "sgn-glean", account: "default" });
  expect(await hosts()).toBeNull();
  expect(await identify.run(bound, { hosts: { "acme.example.com": "T012AB" } })).toEqual({ recorded: true });
  expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
  // A change of hosts is an event the open boards read; the same report again, or a name alone, is not.
  const hostEvents = async () => (await s.w.q("select count(*)::int as n from events.log where workspace_id = $1 and kind = 'connection.hosts'", [s.w.ws]))[0]?.n;
  expect(await hostEvents()).toBe(1);
  await identify.run(bound, { hosts: { "acme.example.com": "T012AB" } });
  expect(await hostEvents()).toBe(1);
  expect(await identity()).toBe("octo-owner");
  await identify.run(bound, { identity: "octo-owner" });
  expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
  expect(() => identify.args.parse({})).toThrow();
  expect(() => identify.args.parse({ hosts: { "not a host/": "T1" } })).toThrow();
  // The account's name is the module's report: the one it reports for a reconnect replaces it, and signing in again clears it first.
  await s.connect("sgn-glean");
  expect(await identity()).toBeNull();
  // The hosts stay until the module reports them again: the report follows each reconcile, and a cached one would not repeat.
  expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
});

test("registration states its application_type, and a callback naming another issuer is refused", async () => {
  const s = await setup();
  const first = await s.authorize("sgn-dyn");
  // Opened on the loopback address: a native client.
  expect(s.v.stats.registered[0]).toMatchObject({ application_type: "native" });
  // RFC 9207: an `iss` that isn't the server the sign-in started with is a mix-up; the state is spent and nothing saved.
  const forged = new URL(first.back);
  forged.searchParams.set("iss", "https://evil.example");
  expect((await s.land(forged)).status).not.toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  expect((await s.land(first.back)).status).not.toBe(200);
  // The issuer it did start with (a trailing slash is the same issuer) connects.
  const good = await s.authorize("sgn-dyn");
  const named = new URL(good.back);
  named.searchParams.set("iss", `${s.v.base}/`);
  expect((await s.land(named)).status).toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
});

// Slack's one consent: the user token and, in the app AidenHQ made, the bot's install. The bot rides along only on an https
// redirect (Slack refuses bot scopes on a localhost one for a PKCE app), and its token is the default account's alone.
test("an install rides along an https sign-in of the module's own app and saves its token on the default account", async () => {
  const BOT = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const s = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = BOT;
  const first = await s.authorize("sgn-install");
  expect(first.start.searchParams.get("redirect_uri")).toBe("https://127.0.0.1/sgn-install/callback");
  // The user's scopes go under `user_scope`; `scope` is the install's own (the bot's).
  expect([first.start.searchParams.get("user_scope"), first.start.searchParams.get("scope")]).toEqual(["read,offline_access", "bot:a,bot:b"]);
  expect((await s.land(first.back)).status).toBe(200);
  expect((await s.w.host.credentials.get("sgn-install"))?.value).toBe("at-1");
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // A second workspace signs in too, and never replaces the default account's bot.
  s.v.cfg.bot = `xoxb-${"2".repeat(12)}-${"b".repeat(24)}`;
  const other = await s.authorize("sgn-install", { account: "other" });
  // A second workspace asks for the user's scopes only: no admin has to approve a bot there.
  expect(other.start.searchParams.get("scope")).toBeNull();
  expect((await s.land(other.back)).status).toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // The shape is checked on a value, never on clearing one.
  expect(await s.w.host.saveSecret("sgnvendor", "bot_token", "")).toEqual({ ok: true });
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
});

test("a bot token from a tab opened before the app was replaced is never saved", async () => {
  const BOT = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const s = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = BOT;
  await s.connect("sgn-install");
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // The tab was opened for the old app; Create replaces the client id while it is in flight.
  const stale = await s.authorize("sgn-install");
  s.w.vault.put("secrets/sgnvendor/google_id", "google-client-2");
  s.v.cfg.bot = `xoxb-${"3".repeat(12)}-${"c".repeat(24)}`;
  expect((await s.land(stale.back)).status).not.toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
});

test("no install through the localhost address, nor before the module's app is known; a rotating bot token is never saved", async () => {
  const s = await setup({ nested: true, settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const local = await s.authorize("sgn-install");
  expect(local.start.searchParams.get("redirect_uri")?.startsWith("http://localhost")).toBe(true);
  expect([local.start.searchParams.get("user_scope"), local.start.searchParams.get("scope")]).toEqual(["read,offline_access", null]);
  // A token the vendor answers anyway is not the install's: nothing asked for it, so nothing is saved.
  expect((await s.land(local.back)).status).toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
  await closeSignin();
  const t = await setup({ nested: true, board: "https://127.0.0.1" });
  expect((await t.authorize("sgn-install")).start.searchParams.get("scope")).toBeNull();
  await closeSignin();
  // Token rotation on: Slack answers an expiring `xoxe.xoxb-`, which doesn't fit the lasting bot token's shape.
  const r = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  r.v.cfg.bot = `xoxe.xoxb-1-${"a".repeat(24)}`;
  expect((await r.land((await r.authorize("sgn-install")).back)).status).toBe(200);
  expect(r.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
});

// The redirect a dynamic sign-in registers with the vendor, by the board's address: Primer's `loopback_only` and its reserved platform
// domain (`callback_under`). The vendor is told that one redirect and no other.
const registeredRedirects: { reply: string; connection: string; board: string; settings?: Record<string, string>; redirect: string }[] = [
  { reply: "a loopback_only sign-in registers the loopback redirect on an https board", connection: "sgn-loop", board: "https://127.0.0.1", redirect: "http://localhost:3121/loop/callback" },
  { reply: "a callback_under sign-in on a board under the domain registers only the board's https callback", connection: "sgn-plat", board: "https://acme.platform.test", settings: { plat_domain: "platform.test" }, redirect: "https://acme.platform.test/plat/callback" },
  { reply: "a callback_under sign-in on a board outside the domain registers only the loopback callback", connection: "sgn-plat", board: "https://acme.example.test", settings: { plat_domain: "platform.test" }, redirect: "http://localhost:3121/plat/callback" },
];

test.each(registeredRedirects)("$reply", async ({ connection, board, settings, redirect }) => {
  const s = await setup({ board, ...(settings ? { settings } : {}) });
  const started = await s.w.core.modules?.signin.start(connection, { host: new URL(board).host });
  if (!started || !("url" in started)) throw new Error(`start failed: ${JSON.stringify(started)}`);
  const start = new URL(started.url);
  expect(start.searchParams.get("redirect_uri")).toBe(redirect);
  expect(s.v.stats.registered).toEqual([expect.objectContaining({ redirect_uris: [redirect] })]);
  const back = new URL((await fetch(start, { redirect: "manual" })).headers.get("location") ?? "");
  if (new URL(redirect).protocol === "https:" || connection === "sgn-loop") {
    expect(back.origin + back.pathname).toBe(redirect);
    expect((await s.land(back)).status).toBe(200);
    expect(await s.status(connection)).toEqual({ status: "connected", problem: null });
  }
});

test("only a board exactly one label under the domain, on https with no port, takes its own callback", () => {
  const at = (board: string, domain = "platform.test") => redirectOf({ loopback_only: true, callback_under: "d" }, "dynamic", new URL(board), () => domain);
  expect(at("https://acme.platform.test")).toBe("register");
  expect(at("https://Acme.Platform.Test/board")).toBe("register");
  for (const board of ["https://a.b.platform.test", "https://platform.test", "https://acme.platform.test:8443", "https://acme.xplatform.test", "http://acme.platform.test"]) expect([board, at(board)]).toEqual([board, "loopback"]);
  expect(at("https://acme.platform.test", "")).toBe("loopback");
});
