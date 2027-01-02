import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reportStatus } from "../../src/modhost/index.ts";
import { until } from "../until.ts";
import { closeSignin, setup, tokenFile } from "../signin-world.ts";

afterEach(closeSignin);

/** What the log says each of a connection's moves was, for product telemetry. */
const moves = async (s: Awaited<ReturnType<typeof setup>>, connection: string) =>
  (await s.w.q("select body from events.log where workspace_id = $1 and kind = 'connection.status' and body->>'connection' = $2 and body ? 'from' order by position", [s.w.ws, connection])).map((r) => {
    const { from, status, reason, by, signin, how, worked } = r.body as Record<string, unknown>; // as: the row's own JSON object
    return [from, status, reason, by, signin, how, worked === false ? "never worked" : null].filter((x) => x !== null && x !== undefined).join(" ");
  });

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
  // Each sign-in is a person's, and the one the owner's new app called for follows from it.
  expect(await moves(s, "sgn-bound")).toEqual(["needs_connect connected person first", "connected needs_connect app_changed", "needs_connect connected person again"]);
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
  const s = await setup({ kernelCredentials: true });
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  const first = await s.authorize("sgn-dyn");
  // Opened on the loopback address: the vendor returns to the board's loopback callback, which the tunnel lands on.
  expect(first.start.searchParams.get("redirect_uri")).toBe("http://localhost:3121/sgn-dyn/callback");
  expect(first.start.searchParams.get("code_challenge_method")).toBe("S256");
  expect((await s.land(first.back)).status).toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
  expect((statSync(tokenFile(s.w, "sgn-dyn", "default")).mode & 0o777).toString(8)).toBe("600");
  const before = await s.w.host.credentials.get("sgn-dyn");
  await s.connect("sgn-dyn");
  const after = await s.w.host.credentials.get("sgn-dyn");
  expect(before?.value).toBeTruthy();
  expect(after?.value).not.toBe(before?.value);
  expect((await s.w.host.credentials.headers({ connection: "sgn-dyn", account: "default" }))?.headers).toEqual({ authorization: `Bearer ${after?.value}` });
  // Signing in over a connection that still worked moves nothing, and is logged as that.
  expect(await moves(s, "sgn-dyn")).toEqual(["needs_connect connected person first", "connected connected person again"]);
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

test("the checkpoint's settle restamps a token saved under the folded borrower hash, once", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  const file = tokenFile(s.w, "sgn-lend", "default");
  const token = JSON.parse(readFileSync(file, "utf8"));
  const folded = createHash("sha256").update(JSON.stringify([token.tenant ?? "", [["sgn-use", `${s.v.base}/api`, ""]]])).digest("hex");
  writeFileSync(file, JSON.stringify({ ...token, tenant: folded, borrowers: undefined }));
  expect(await s.w.host.credentials.restampAll()).toBe(1);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ borrowers: s.w.host.credentials.binding("sgn-lend").borrowers });
  expect(JSON.parse(readFileSync(file, "utf8")).tenant).toBeUndefined();
  expect(await s.w.host.credentials.restampAll()).toBe(0);
  expect(await s.w.host.credentials.get("sgn-use")).toMatchObject({ account: "default" });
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

test("a connection that worked once and reads problem is rechecked, and its server answering brings it back", async () => {
  const s = await setup({ kernelCredentials: true });
  await s.connect("sgn-dyn");
  await s.w.q("update core.connections set status = 'problem', problem = 'its health probe failed' where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  // No probe declared: the MCP server's tool list is the proof, never the saved sign-in alone.
  const listed = s.v.stats.mcp.filter((m) => m.method === "tools/list").length;
  expect(await s.w.host.signin.recheckProblems()).toEqual(["sgn-dyn"]);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
  expect(s.v.stats.mcp.filter((m) => m.method === "tools/list").length).toBe(listed + 1);
  // A row the same pass already checked is skipped.
  await s.w.q("update core.connections set status = 'problem', problem = 'its health probe failed' where workspace_id = $1 and name = 'sgn-dyn'", [s.w.ws]);
  expect(await s.w.host.signin.recheckProblems({ skip: new Set(["sgn-dyn"]) })).toEqual([]);
  expect(await s.status("sgn-dyn")).toEqual({ status: "problem", problem: "its health probe failed" });
  // A server that does not answer its list leaves the problem, and the next recheck waits a minute.
  s.v.cfg.mcp = () => ({ status: 503 });
  const now = Date.now();
  expect(await s.w.host.signin.recheckProblems({ now })).toEqual(["sgn-dyn"]);
  expect(await s.status("sgn-dyn")).toMatchObject({ status: "problem" });
  expect(await s.w.host.signin.recheckProblems({ now: now + 30_000 })).toEqual([]);
});

test("rechecking a lender's problem leaves a borrower's own problem to its own check", async () => {
  const s = await setup({ kernelCredentials: true });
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
  for (const name of ["sgn-worker", "sgn-open"]) {
    expect((await s.w.host.signin.check(name)).ok).toBe(false);
    expect(await s.status(name)).toMatchObject({ status: "problem", problem: "keeps hanging" });
  }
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

test("a module that loads again gives back the sign-ins it holds: a refused module refused none of them", async () => {
  const s = await setup();
  await s.connect("sgn-lend");
  const marks = () => s.w.q("select name, status, connected_at, last_ok_at from core.connections where workspace_id = $1 and name = any($2) order by name", [s.w.ws, ["sgn-lend", "sgn-use"]]);
  const before = await marks();
  expect(before.map((r) => r.status)).toEqual(["connected", "connected"]);
  const manifest = join(s.w.host.registry.modules.get("sgnvendor")?.dir ?? "", "manifest.yaml");
  const good = readFileSync(manifest, "utf8");
  writeFileSync(manifest, good.replace("version: 1.0.0", "version: not-a-version"));
  await (await s.w.restart()).close();
  expect(await s.status("sgn-lend")).toMatchObject({ status: "problem", problem: expect.stringContaining("module refused") });
  // One never signed in to keeps saying so.
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  writeFileSync(manifest, good);
  const again = await s.w.restart();
  try {
    expect(await marks()).toEqual(before);
    expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
    expect(await moves(s, "sgn-lend")).toEqual(["needs_connect connected person first", "connected problem module_down", "problem connected module"]);
    // A problem the sign-in's own check found is not the loader's to clear.
    await s.w.q("update core.connections set status = 'problem', problem = 'its health probe failed' where workspace_id = $1 and name = 'sgn-lend'", [s.w.ws]);
    const host = again.modules;
    if (!host) throw new Error("the restarted core has no module host");
    expect(await host.publish({ ...host.registry.modules.get("sgnvendor")!, digest: "next" })).toEqual({ ok: true });
    expect(await s.status("sgn-lend")).toEqual({ status: "problem", problem: "its health probe failed" });
  } finally {
    await again.close();
  }
});
