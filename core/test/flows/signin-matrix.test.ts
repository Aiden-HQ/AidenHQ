import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reportStatus, SIGNIN_LOOPBACK, SignInUnavailable } from "../../src/modhost/index.ts";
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
  expect(await s.w.host.secrets.ownerSave("sgnvendor", "bound_id", "app-one")).toEqual({ ok: true });
  expect((await s.status("sgn-bound"))?.status).toBe("connected");
  // Another app: the old grant is never sent, and the tile says why.
  expect(await s.w.host.secrets.ownerSave("sgnvendor", "bound_id", "app-two")).toEqual({ ok: true });
  expect(await s.status("sgn-bound")).toEqual({ status: "needs_connect", problem: "Your Sign-in vendor app changed since it was connected: Connect again" });
  expect(await s.w.host.credentials.get("sgn-bound")).toBeUndefined();
  // Connect again signs in as the new app, and the connection is whole again.
  const again = await s.authorize("sgn-bound");
  expect(again.start.searchParams.get("client_id")).toBe("app-two");
  expect((await s.land(again.back)).status).toBe(200);
  expect(await s.status("sgn-bound")).toEqual({ status: "connected", problem: null });
  // A tab opened for the app the owner has since replaced never saves over the new grant.
  const staleTab = await s.authorize("sgn-bound");
  await s.w.host.secrets.ownerSave("sgnvendor", "bound_id", "app-three");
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

test("a token saved under the folded borrower hash is restamped to the current shape when it is read", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  // The binding an older sign-in saved: the borrowing connection's fingerprint folded into the lender's tenant, with no
  // borrower hash of its own, and the grant still reads for the borrower once it is restamped.
  const file = tokenFile(s.w, "sgn-lend", "default");
  const token = JSON.parse(readFileSync(file, "utf8"));
  const folded = createHash("sha256").update(JSON.stringify([token.tenant ?? "", [["sgn-use", `${s.v.base}/api`, ""]]])).digest("hex");
  writeFileSync(file, JSON.stringify({ ...token, tenant: folded, borrowers: undefined }));
  expect(await s.w.host.credentials.get("sgn-use")).toMatchObject({ account: "default" });
  const restamped = JSON.parse(readFileSync(file, "utf8"));
  expect(restamped.tenant).toBeUndefined();
  expect(restamped.borrowers).toBe(s.w.host.credentials.binding("sgn-lend").borrowers);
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
  s.w.host.registry.resolve();
  release();
  expect(await pass).toEqual({ resumed: [], retry: [] });
  expect(await s.status("sgn-lend")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "needs_connect", problem: null });
});

test("a connection that worked once and reads problem is rechecked and comes back connected", async () => {
  const s = await setup();
  await s.connect("sgn-dyn");
  await s.w.q("update core.connections set status = 'problem', problem = 'its health probe failed' where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  expect(await s.w.host.signin.recheckProblems()).toEqual(["sgn-dyn"]);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
  // A row the same pass already checked is skipped.
  await s.w.q("update core.connections set status = 'problem', problem = 'its health probe failed' where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  expect(await s.w.host.signin.recheckProblems({ skip: new Set(["sgn-dyn"]) })).toEqual([]);
  expect(await s.status("sgn-dyn")).toEqual({ status: "problem", problem: "its health probe failed" });
});

test("rechecking a lender's problem leaves a borrower's own problem to its own check", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  await s.w.q("update core.connections set status = 'problem', problem = 'its own endpoint failed', last_ok_at = now() where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  // The borrower is skipped (it borrows the sign-in, so only its own check can prove it), and the lender coming back
  // connected clears only the lender's row.
  expect(await s.w.host.signin.recheckProblems()).toEqual(["sgn-lend"]);
  expect(await s.status("sgn-lend")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-use")).toEqual({ status: "problem", problem: "its own endpoint failed" });
});

test("a problem no check can probe is left for its module", async () => {
  const s = await setup();
  // The loader marks a worker connection with no probe, and an HTTP route with neither sign-in nor probe (the App-only
  // github_approve): rechecking either would only restate its own problem as health.
  await s.w.q("update core.connections set status = 'problem', problem = 'keeps hanging', last_ok_at = now() where workspace_id = $1 and name = any($2)", [s.w.ws, ["sgn-worker", "sgn-open"]]);
  expect(await s.w.host.signin.recheckProblems()).toEqual([]);
  expect(await s.status("sgn-worker")).toMatchObject({ status: "problem", problem: "keeps hanging" });
  expect(await s.status("sgn-open")).toMatchObject({ status: "problem", problem: "keeps hanging" });
});

test("a refresh refused after a newer success does not sign the connection out", async () => {
  const s = await setup();
  await s.connect("sgn-dyn");
  const file = tokenFile(s.w, "sgn-dyn", "default");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at: Date.now() - 1000 }));
  s.v.cfg.revoked = true;
  let release!: () => void;
  s.v.cfg.hold = new Promise<void>((resolve) => (release = resolve));
  const check = s.w.host.signin.check("sgn-dyn");
  await until("the refresh reached the vendor", async () => s.v.stats.refresh > 0);
  // A newer check wrote connected while the older one was waiting on the vendor's answer.
  const newer = new Date();
  await s.w.core.store.tx((tx) => reportStatus(tx, s.w.ws, "sgn-dyn", { status: "connected", at: newer }));
  release();
  expect((await check).ok).toBe(false);
  const [row] = await s.w.q("select status, problem, last_ok_at from core.connections where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  expect(row).toMatchObject({ status: "connected", problem: null });
  expect(new Date(row.last_ok_at).getTime()).toBe(newer.getTime());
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
    'auth: { kind: credential, credential: sgn-lend } }, accounts: many, tools: { read: [], write: [], destructive: [] }',
    'auth: { kind: credential, credential: sgn-lend } }, accounts: many, tools: { read: [], write: [], destructive: [] }, hosts: ["api.example"]',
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
  const row = async () => (await s.w.db.owner.pool.query("select c.status, l.accounts from core.connections c join core.connection_account_list l on l.workspace_id = c.workspace_id and l.name = c.name where c.workspace_id = $1 and c.name = 'sgn-dyn'", [s.w.ws])).rows[0];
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

// A database made before the upgrade held the lapsed mark in `core.connections.accounts` (written to every borrower's row); the
// migration moves it onto the account's own row, and the list a connection shows is derived from those rows, a borrower's included.
test("an expired account from before the upgrade keeps its mark on its own row, and a borrowing connection lists its lender's accounts", async () => {
  const s = await setup({ expiresIn: 30 });
  await s.connect("sgn-dyn");
  await s.connect("sgn-dyn", { account: "work" });
  const q = (sql: string, args: unknown[] = []) => s.w.db.owner.pool.query(sql, [s.w.ws, ...args]).then((r) => r.rows);
  await q("update core.connections set accounts = $2::jsonb where workspace_id = $1 and name = 'sgn-dyn'", [JSON.stringify([{ id: "default", label: "default", state: "ok" }, { id: "work", label: "work", state: "expired" }])]);
  const migration = await Bun.file(new URL("../../migrations/202612121600_connection_account_state.sql", import.meta.url)).text();
  await s.w.db.owner.pool.query(/update core\.connection_accounts[^;]*;/.exec(migration)?.[0] ?? "");
  const list = async (name: string) => ((await q("select accounts from core.connection_account_list where workspace_id = $1 and name = $2", [name]))[0]?.accounts ?? []).map((a: { id: string; state: string }) => [a.id, a.state]);
  expect(await list("sgn-dyn")).toEqual([["default", "ok"], ["work", "expired"]]);
  await q(
    "insert into core.connections (workspace_id, name, module, transport, status) select workspace_id, 'sgn-borrower', module, '{\"kind\":\"http\",\"base\":\"https://x.example\",\"auth\":{\"credential\":\"sgn-dyn\"}}', 'connected' from core.connections where workspace_id = $1 and name = 'sgn-dyn'",
  );
  expect(await list("sgn-borrower")).toEqual([["default", "ok"], ["work", "expired"]]);
});
