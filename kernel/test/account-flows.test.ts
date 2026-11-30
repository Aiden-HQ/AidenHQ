// Account flows in the kernel (ported from services/board/test/accounts.test.ts): the owner's setup link (operator route),
// enrolment, TOTP at sign-in, links, the lockout hold, users on the my-apps sign-in host and the gate's one-time handoffs.
// One accounts file for the whole file, as the old test had; the tests run in order and share state.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAccounts } from "../src/accounts.ts";
import { createSignin } from "../src/signin.ts";
import { createModelStep } from "../src/model-step.ts";
import { PASSWORD, authApiServer, jsonBrowser, reqWith, silent, stepListener, totp } from "./auth-helpers.ts";
import { serve } from "./helpers.ts";

const GATE_SECRET = "g".repeat(64);
const HOST = { admin: "localhost:3120", gate: "127.0.0.1:3129", signin: "apps.example.com" };
const gate = () => ({ password: true, myAppsHost: "apps.example.com", appHosts: ["crm.example.com"] });
const tokenOf = (url) => url.split(/[?&]token=|#/).pop();

let accounts, admin, signin, api, gateAccountsFile;
before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "accounts-"));
  mkdirSync(join(dir, "gate"));
  gateAccountsFile = join(dir, "gate", "accounts.json");
  accounts = await openAccounts({ dataDir: ":memory:", hosts: [HOST.admin, HOST.gate], adminUrl: "http://localhost:3120", gate, gateAccountsFile, gateSecret: () => GATE_SECRET, edgeSecret: () => "", notify: () => {}, log: silent });
  admin = await stepListener(accounts);
  signin = await serve(createSignin({ accounts, hosts: [HOST.gate], gate, log: silent }));
  api = await authApiServer(accounts);
});
after(() => { admin.close(); signin.s.close(); api.close(); accounts.close(); });

/** A browser on the admin listener (Better Auth's JSON steps, http), and one on the sign-in listener (the gate's https host). */
const onAdmin = (jar) => jsonBrowser(admin.url, HOST.admin, { jar });
const onSignin = (jar, host = HOST.signin) => jsonBrowser(signin.url, host, { https: true, jar });
const ops = (extra = {}) => ({ "x-operator-key": api.operatorKey, ...extra });
const sessionOf = (b) => accounts.sessionOf(reqWith(b.jar));

let ownerUri = "", spent = "", ownerB;

test("sets up the owner with a single-use link (the operator route), then enrolment through the admin steps", async () => {
  assert.equal((await api.post("/v1/operator/setup", { email: "Owner@Example.com", name: "Owner" })).status, 401); // no operator key
  assert.equal((await api.post("/v1/operator/setup", { email: "Owner@Example.com", name: "Owner" }, { "x-operator-key": "wrong" })).status, 401);
  assert.equal((await api.post("/v1/operator/setup", { email: "Owner@Example.com", name: "Owner" }, { authorization: `Bearer ${api.boardKey}` })).status, 401); // the board's key is not the operator's
  const setup = await api.post("/v1/operator/setup", { email: "Owner@Example.com", name: "Owner" }, ops());
  assert.equal(setup.status, 200, setup.body);
  assert.deepEqual({ email: setup.json.account.email, role: setup.json.account.role, owner: setup.json.account.owner }, { email: "owner@example.com", role: "admin", owner: true });
  // Admin links open on the kernel's admin listener.
  assert.match(setup.json.url, /^http:\/\/localhost:3120\/auth\/set-password\?token=/);
  assert.equal((await api.post("/v1/operator/setup", { email: "x@example.com" }, ops())).status, 409);
  const token = tokenOf(setup.json.url);
  const b = onAdmin();
  assert.equal((await b("POST", "/api/auth/reset-password", { token, newPassword: PASSWORD })).status, 200);
  assert.equal((await b("POST", "/api/auth/reset-password", { token, newPassword: PASSWORD })).status, 400); // one use

  assert.equal((await b("POST", "/api/auth/sign-in/email", { email: "owner@example.com", password: PASSWORD })).status, 200);
  // Password alone: a session, but not a ready admin (no authenticator yet), so no approvals and no module handoff.
  const early = await sessionOf(b);
  assert.deepEqual([early.account.owner, early.ready], [true, false]);

  const enable = await b("POST", "/api/auth/two-factor/enable", { password: PASSWORD });
  assert.equal(enable.status, 200);
  ownerUri = enable.json.totpURI;
  spent = totp(ownerUri);
  assert.equal((await b("POST", "/api/auth/two-factor/verify-totp", { code: spent })).status, 200);
  const ready = await sessionOf(b);
  assert.deepEqual([ready.account.owner, ready.ready], [true, true]);
  ownerB = b;
});

test("the sign-in listener serves no sign-in page, no Better Auth route of its own and no admin route; the operator key is not a session", async () => {
  const s = onSignin();
  assert.equal((await s("GET", "/.auth/sign-in")).status, 404); // the gate serves the pages now
  assert.equal((await s("GET", "/.auth/two-factor")).status, 404);
  assert.equal((await s("GET", "/.auth/set-password")).status, 404);
  assert.equal((await s("GET", "/.auth/assets/auth.js")).status, 404);
  assert.equal((await s("GET", "/api/board")).status, 404);
  assert.equal((await s("GET", "/approvals")).status, 404);
  assert.equal((await s("POST", "/api/auth/sign-in/email", { email: "owner@example.com", password: PASSWORD })).status, 404);
  assert.equal((await s("POST", "/api/accounts", { email: "x@example.com", role: "user" })).status, 404);
  assert.equal((await s("GET", "/healthz")).status, 200);
  // The operator key and the board's key open no admin session.
  assert.equal((await api.post("/v1/auth/session", { token: "x" }, ops())).status, 401);
  assert.equal((await api.post("/v1/accounts/list", { token: "ahqu_bogus" }, ops({ authorization: `Bearer ${api.boardKey}` }))).status, 401); // needs a live session token
});

test("a write whose Origin differs in scheme or host is refused on the sign-in listener", async () => {
  const s = onSignin();
  const body = { email: "owner@example.com", password: "wrong password!!" };
  assert.equal((await s("POST", "/.auth/api/sign-in/email", body, { origin: "http://apps.example.com" })).status, 403); // http origin on an https host
  assert.equal((await s("POST", "/.auth/api/sign-in/email", body, { origin: "https://evil.example.org" })).status, 403);
  assert.equal((await s("POST", "/.auth/api/sign-in/email", body, { origin: "null" })).status, 403);
  assert.equal((await s("POST", "/.auth/api/sign-in/email", body, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await onSignin(undefined, "evil.example.org")("POST", "/.auth/api/sign-in/email", body)).status, 403); // unknown host
});

// The model step (model-step.ts) with a fake plan provider: a sign-in that declares a privacy notice, an adapter that bills to the plan.
function planStep() {
  let st = { provider: "openrouter", picks: {} }, paused, signed = false, answers = true;
  const pick = (model) => ({ model, effort: "" });
  const adapter = { id: "plan", billing: "plan", probe: async () => answers || { message: "quota spent" }, catalog: async () => [{ id: "m-1", tools: true }, { id: "m-2", tools: true }], suggest: () => ({ default: pick("m-1"), checker: pick("m-1"), advisor: pick("m-2") }) };
  const signin = { id: "plan", label: "Plan", blurb: "", privacy: { text: "Prompts go to the vendor.", links: [] }, begin: async () => ({ url: "", paste: "code" }), finish: async () => ((signed = true), { ok: true, account: "me@example.com" }), signedIn: () => signed };
  const gw = { provider: () => st, setProvider: (v) => { st = v; }, paused: () => paused, unpause: () => { paused = undefined; } };
  const step = createModelStep({ signins: () => [signin], adapters: () => [adapter], gw });
  return { step, gw, state: () => st, pause: (p) => { paused = p; }, expire: () => { signed = false; }, quiet: (q) => { answers = !q; }, get signed() { return signed; } };
}

test("model_state is separate: a quota pause and an auth pause leave ready true", async () => {
  const t = planStep();
  assert.deepEqual(t.step.status(), { ready: false, model_state: "ready" });
  assert.deepEqual(await t.step.finish("plan", "a", "code"), { ok: true }); // signed in and probed: finished, no confirm step
  assert.deepEqual(t.step.status(), { ready: true, model_state: "ready" });
  t.pause({ kind: "quota", at: "2026-11-28T00:00:00Z" });
  assert.deepEqual(t.step.status(), { ready: true, model_state: "quota" });
  t.pause(undefined);
  t.expire(); // a lost sign-in: the credential no longer works, the step stays finished
  t.pause({ kind: "auth", at: "2026-11-28T00:00:00Z" });
  assert.deepEqual(t.step.status(), { ready: true, model_state: "auth" });
});

test("a sign-in finishes with the suggestion once its probe answers; picks are written through one validated path and survive a reconnect", async () => {
  const t = planStep();
  t.quiet(true); // signed in, but the account can't answer (its quota spent): not ready, nothing written
  assert.match(String((await t.step.finish("plan", "a", "code")).why), /didn't answer a test call with m-1: quota spent/);
  assert.deepEqual([t.state().provider, t.step.ready()], ["openrouter", false]);
  t.quiet(false);
  assert.deepEqual(await t.step.finish("plan", "a", "code"), { ok: true });
  let s = t.state();
  assert.deepEqual([s.provider, s.account, s.picks.plan.default.model, s.picks.plan.advisor.model, typeof s.privacy_ack, typeof s.ready], ["plan", "me@example.com", "m-1", "m-2", "string", "string"]);
  // Settings: a model the account doesn't list is refused; a listed one is saved, the other roles kept.
  assert.match(String((await t.step.setPicks({ checker: "nope" })).why), /nope isn't one of Plan's models/);
  assert.equal((await t.step.setPicks({ checker: "m-2", advisor: "m-1" })).ok, true);
  s = t.state();
  assert.deepEqual([s.picks.plan.default.model, s.picks.plan.checker.model, s.picks.plan.advisor.model], ["m-1", "m-2", "m-1"]);
  // A reconnect keeps the saved picks, the advisor's too.
  assert.deepEqual(await t.step.finish("plan", "a", "code"), { ok: true });
  s = t.state();
  assert.deepEqual([s.picks.plan.checker.model, s.picks.plan.advisor.model], ["m-2", "m-1"]);
});

test("the model step clears only the pause its probe saw, never one another login set while the probe ran", async () => {
  let st = { provider: "openrouter", picks: {} }, release = () => {}, started = false;
  let paused;
  const cleared = [];
  const pick = (model) => ({ model, effort: "" });
  const adapter = { id: "plan", billing: "plan", probe: async () => { started = true; await new Promise((ok) => (release = ok)); return true; }, catalog: async () => [{ id: "m-1", tools: true }], suggest: () => ({ default: pick("m-1"), checker: pick("m-1"), advisor: pick("m-1") }) };
  const signin = { id: "plan", label: "Plan", blurb: "", begin: async () => ({ url: "", paste: "code" }), finish: async () => ({ ok: true, account: "me@example.com" }), signedIn: () => true };
  const raw = () => ({ ...st, ...(paused ? { paused } : {}) });
  const gw = { provider: () => raw(), setProvider: (v) => { st = v; }, paused: () => paused, unpause: (credential, was) => { cleared.push([credential, was]); } };
  const step = createModelStep({ signins: () => [signin], adapters: () => [adapter], gw });
  // The pause the probe answers for: login A's.
  const mine = { kind: "quota", at: "2026-11-30T00:00:00Z", credential: "gen-a" };
  paused = mine;
  const done = step.finish("plan", "a", "code");
  for (let i = 0; i < 200 && !started; i++) await new Promise((ok) => setTimeout(ok, 5));
  // A reconnect in another tab, and the new login's own pause, land while the probe runs.
  const theirs = { kind: "quota", at: "2026-11-30T00:05:00Z", credential: "gen-b" };
  paused = theirs;
  release();
  assert.deepEqual(await done, { ok: true });
  // The step passes the pause it saw (`was`), so the gateway's own check leaves B's pause standing.
  assert.deepEqual(cleared, [["gen-a", mine]]);
});

test("a device sign-in: kept for the session that began it, pending until approved, then finished; it expires", async () => {
  let now = 1_000, approved = false;
  const pick = (model) => ({ model, effort: "" });
  let st = { provider: "none", picks: {} };
  const adapter = { id: "dev", billing: "plan", probe: async () => true, catalog: async () => [{ id: "m-1", tools: true }], suggest: () => ({ default: pick("m-1"), checker: pick("m-1"), advisor: pick("m-1") }) };
  const signin = { id: "dev", label: "Dev", blurb: "", begin: async () => ({ url: "https://vendor.example/device", paste: null, device: { code: "ABCD-EFGH", expiresAt: now + 900_000 } }), poll: async () => (approved ? { ok: true, account: "acct-1" } : "pending"), finish: async () => ({ ok: false, why: "no" }), signedIn: () => approved };
  const step = createModelStep({ signins: () => [signin], adapters: () => [adapter], gw: { provider: () => st, setProvider: (v) => { st = v; }, paused: () => undefined, unpause() {} }, now: () => now });
  const via = await step.begin("dev", "owner", "", "session-a");
  assert.equal(via.device.code, "ABCD-EFGH");
  assert.deepEqual(await step.poll("session-b", "ABCD-EFGH"), { state: "lost" }); // another session never sees it
  assert.equal((await step.poll("session-a", "ABCD-EFGH")).state, "pending");
  assert.deepEqual(await step.poll("session-a", "OLD-CODE"), { state: "none" }); // a tab still showing a replaced code polls nothing
  approved = true;
  assert.deepEqual(await step.poll("session-a", "ABCD-EFGH"), { state: "done", id: "dev", outcome: { ok: true } });
  assert.deepEqual([st.provider, st.account], ["dev", "acct-1"]);
  assert.deepEqual(await step.poll("session-a", "ABCD-EFGH"), { state: "lost" });
  await step.begin("dev", "owner", "", "session-a");
  now += 900_001;
  const late = await step.poll("session-a", "ABCD-EFGH");
  assert.equal(late.state === "done" && !late.outcome.ok && /expired/.test(late.outcome.why), true);
});
