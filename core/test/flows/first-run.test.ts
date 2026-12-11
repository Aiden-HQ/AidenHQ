import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { connectionStatusPort, firstRunRoutes, hashToken, issueSetupLink, isRaw, providerSignin, type FirstRunDeps } from "../../src/board/index.ts";
import { createIdentity } from "../../src/identity/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { newMasterKey } from "../../src/modhost/index.ts";
import { seedProviders } from "../../src/runtime/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { withDb } from "../harness.ts";

const EMAIL = "owner@example.com";
const PASSWORD = "correct horse battery";
const KEY = "fake-openrouter-key";
const code = async (uri: string) => createOTP(base32.decode(new URL(uri).searchParams.get("secret") ?? "")).totp();

type World = Awaited<ReturnType<typeof setup>>;
let w: World | undefined;
afterEach(async () => {
  await w?.db.drop();
  w = undefined;
});

async function setup(o: { after?: FirstRunDeps["after"]; now?: () => Date; verifyKey?: FirstRunDeps["verifyKey"]; setKey?: FirstRunDeps["setKey"]; keyCheck?: (key: string) => Promise<true | { kind: "auth" | "transient"; message: string }> } = {}) {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const identity = createIdentity(db.store, (n) => `${n}-test-secret-0123456789abcdef0123456789`);
  const vault = new Map<string, string>();
  const puts: string[] = [];
  // The provider's own key path, on the same vault and store, as the kernel hands it to first run.
  const check = o.keyCheck;
  const setKey = o.setKey ?? (check ? async (key: string) => {
    const signin = providerSignin({ store: db.store, credentials: { secret: (n) => vault.get(n), saveSecret: (n, v) => void vault.set(n, v) }, now: () => (o.now ?? (() => new Date()))().getTime(), log: () => undefined, keys: { openrouter: { secret: "openrouter_key", check } } });
    const r = await signin.setKey(ws, "openrouter", key);
    return "kind" in r ? r : { connected: true as const };
  } : async (key: string) => (vault.set("openrouter_key", key), puts.push("openrouter_key"), { connected: true as const }));
  const routes = firstRunRoutes({ store: db.store, identity, ws, vault: { put: (n, v) => (vault.set(n, v), puts.push(n)), get: (n) => vault.get(n) }, ...(o.verifyKey ? { verifyKey: o.verifyKey } : {}), setKey, ...(o.after ? { after: o.after } : {}), ...(o.now ? { now: o.now } : {}) });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = routes.find((x) => x.method === method && x.path === path);
    if (!r || !isRaw(r)) throw new Error(`no route ${method} ${path}`);
    const url = `http://localhost:3121${path}${method === "GET" && body ? `?token=${(body as { token: string }).token}` : ""}`;
    const req = new Request(url, { method, ...(method === "GET" ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    const res = await r.raw(req, { ws, via: "board", params: {}, req });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, cookie: res.headers.get("set-cookie") };
  };
  const link = async (extra: { email?: string; name?: string; now?: Date } = {}) => {
    const l = await issueSetupLink(db.store, ws, extra);
    return new URL(`http://x${l.path}`).searchParams.get("token") ?? "";
  };
  const owners = async () => (await db.owner.pool.query("select id, email, two_factor_enabled from core.users where workspace_id = $1", [ws])).rows;
  const account = (token: string, over: Record<string, unknown> = {}) => call("POST", "/v1/firstrun/account", { token, email: EMAIL, name: "Owner", password: PASSWORD, ...over });
  const totp = (token: string, password = PASSWORD) => call("POST", "/v1/firstrun/totp", { token, password });
  const finish = (token: string, totp_code: string, over: Record<string, unknown | undefined> = {}) => call("POST", "/v1/firstrun/finish", { token, password: PASSWORD, totp_code, openrouter_key: KEY, ...over });
  // The whole flow with a fresh code; returns the finish answer.
  const run = async (token: string) => {
    expect((await account(token)).status).toBe(200);
    const t = await totp(token);
    return finish(token, await code(String(t.body.uri)));
  };
  return { db, ws, identity, vault, puts, call, link, owners, account, totp, finish, run };
}

test("a valid token, through the three steps, makes exactly one owner and a session", async () => {
  w = await setup();
  const token = await w.link();
  expect(await w.call("GET", "/v1/firstrun/state", { token })).toMatchObject({ status: 200, body: { step: "account", email: null } });
  expect((await w.account(token)).body).toEqual({ ok: true, enrolled: false });
  expect((await w.call("GET", "/v1/firstrun/state", { token })).body.step).toBe("totp");
  const t = await w.totp(token);
  expect(String(t.body.uri)).toStartWith("otpauth://totp/");
  const done = await w.finish(token, await code(String(t.body.uri)));
  expect(done.status).toBe(200);
  expect(done.cookie).toContain("better-auth.");
  const session = await w.identity.session(String(done.cookie).split(";")[0] ?? "");
  expect(session).toMatchObject({ role: "owner", workspace: w.ws });
  expect(await w.owners()).toHaveLength(1);
  // The key is in the vault and never echoed back.
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  expect(JSON.stringify(done.body)).not.toContain(KEY);
  // No connection exists at any point.
  expect((await w.db.owner.pool.query("select 1 from core.connections where workspace_id = $1", [w.ws])).rowCount).toBe(0);
}, 60_000);

test("a valid key at finish reports OpenRouter connected, so Home's model fact is ready", async () => {
  w = await setup({ keyCheck: async () => true });
  await seedProviders(w.db.store, w.ws);
  const status = connectionStatusPort(w.db.store, createSettings(w.db.store, NO_MODULES));
  const token = await w.link();
  const done = await w.run(token);
  expect(done.status).toBe(200);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  const row = (await w.db.owner.pool.query("select status from core.connections where workspace_id = $1 and name = 'openrouter'", [w.ws])).rows[0];
  expect(row?.status).toBe("connected");
  expect((await status.facts(w.ws)).model.ready).toBe(true);
  // A recovery finishes with no key typed: the connection row it already had stays as it was.
  expect(await w.identity.resetAuthenticator(EMAIL)).toBe(true);
  const user = (await w.owners())[0]?.id;
  const again = await issueSetupLink(w.db.store, w.ws, { email: EMAIL, pendingUser: user });
  const t2 = await w.totp(new URL(`http://x${again.path}`).searchParams.get("token") ?? "");
  const recovery = await w.finish(new URL(`http://x${again.path}`).searchParams.get("token") ?? "", await code(String(t2.body.uri)), { openrouter_key: undefined });
  expect(recovery.status).toBe(200);
  expect((await w.db.owner.pool.query("select status from core.connections where workspace_id = $1 and name = 'openrouter'", [w.ws])).rows[0]?.status).toBe("connected");
  expect(w.vault.get("openrouter_key")).toBe(KEY);
}, 60_000);

test("a key the installer seeded in the vault is recorded at finish with no key typed, so Home's model fact is ready", async () => {
  w = await setup({ keyCheck: async () => true });
  w.vault.set("openrouter_key", KEY);
  await seedProviders(w.db.store, w.ws);
  const status = connectionStatusPort(w.db.store, createSettings(w.db.store, NO_MODULES));
  expect((await status.facts(w.ws)).model.ready).toBe(false);
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  expect((await w.finish(token, await code(String(t.body.uri)), { openrouter_key: undefined })).status).toBe(200);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  expect((await status.facts(w.ws)).model.ready).toBe(true);
}, 60_000);

test("an unreachable OpenRouter at finish keeps the key, reports problem, and still finishes", async () => {
  w = await setup({ keyCheck: async () => ({ kind: "transient", message: "OpenRouter couldn't be reached" }) });
  await seedProviders(w.db.store, w.ws);
  const token = await w.link();
  const done = await w.run(token);
  expect(done.status).toBe(200);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  const row = (await w.db.owner.pool.query("select status, problem from core.connections where workspace_id = $1 and name = 'openrouter'", [w.ws])).rows[0];
  expect(row?.status).toBe("problem");
  expect(row?.problem).toBe("OpenRouter couldn't be reached");
}, 60_000);

test("a replacement key that fails while a working one is kept is refused, not reported as saved", async () => {
  let check: true | { kind: "transient"; message: string } = true;
  w = await setup({ keyCheck: async () => check });
  await seedProviders(w.db.store, w.ws);
  const token = await w.link();
  expect((await w.run(token)).status).toBe(200);
  check = { kind: "transient", message: "OpenRouter couldn't be reached" };
  // A recovery link with a replacement key: the working key stays, and first run says the new one wasn't saved.
  expect(await w.identity.resetAuthenticator(EMAIL)).toBe(true);
  const user = (await w.owners())[0]?.id;
  const again = await issueSetupLink(w.db.store, w.ws, { email: EMAIL, pendingUser: user });
  const t2 = await w.totp(new URL(`http://x${again.path}`).searchParams.get("token") ?? "");
  const r = await w.finish(new URL(`http://x${again.path}`).searchParams.get("token") ?? "", await code(String(t2.body.uri)), { openrouter_key: "another-openrouter-key" });
  expect(r.status).toBe(422);
  expect(r.body.code).toBe("signin_failed");
  expect(w.vault.get("openrouter_key")).toBe(KEY);
}, 60_000);

test("a key the provider's path refuses at finish is key_rejected, stores nothing and spends no token", async () => {
  w = await setup({ keyCheck: async () => ({ kind: "auth", message: "rejected" }) });
  await seedProviders(w.db.store, w.ws);
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const bad = await w.finish(token, await code(String(t.body.uri)));
  expect([bad.status, bad.body.code, bad.cookie]).toEqual([422, "key_rejected", null]);
  expect(w.vault.get("openrouter_key")).toBeUndefined();
  expect((await w.db.owner.pool.query("select consumed_at from core.setup_tokens where hash = $1", [hashToken(token)])).rows[0]?.consumed_at).toBeNull();
  expect((await w.db.owner.pool.query("select 1 from auth.session")).rowCount).toBe(0);
}, 60_000);

test("the token is refused after finish, after its 24 h expiry, and once an enrolled owner exists", async () => {
  const clock = { t: new Date("2026-12-07T00:00:00Z") };
  w = await setup({ now: () => clock.t });
  const token = await w.link({ now: clock.t });
  expect((await w.run(token)).status).toBe(200);
  for (const r of [await w.account(token), await w.totp(token), await w.finish(token, "123456")]) expect([r.status, r.body.code]).toEqual([410, "setup_link_used"]);
  expect((await w.call("GET", "/v1/firstrun/state", { token })).status).toBe(410);
  // A fresh token cannot take over an enrolled owner.
  const second = await w.link({ now: clock.t });
  expect((await w.account(second, { email: "other@example.com" })).status).toBe(410);
  expect(await w.owners()).toHaveLength(1);
  // Expiry.
  const old = await w.link({ now: new Date(clock.t.getTime() - 25 * 3_600_000) });
  expect((await w.account(old)).status).toBe(410);
});

test("a wrong TOTP code consumes nothing and creates no session; the right code then succeeds", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const bad = await w.finish(token, "000000");
  expect([bad.status, bad.body.code, bad.cookie]).toEqual([401, "invalid_credentials", null]);
  expect(w.puts).toEqual([]);
  expect((await w.db.owner.pool.query("select 1 from auth.session")).rowCount).toBe(0);
  expect((await w.finish(token, await code(String(t.body.uri)))).status).toBe(200);
  expect(w.puts).toEqual(["openrouter_key"]);
});

test("a finish with a wrong password writes no vault key", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const r = await w.finish(token, await code(String(t.body.uri)), { password: "not the password" });
  expect(r.status).toBe(401);
  expect(w.puts).toEqual([]);
});

test("a bound email is shown and refuses any other email", async () => {
  w = await setup();
  const token = await w.link({ email: "Bound@Example.com" });
  expect((await w.call("GET", "/v1/firstrun/state", { token })).body.email).toBe("bound@example.com");
  expect((await w.account(token, { email: "other@example.com" })).body.code).toBe("email_bound");
  expect(await w.owners()).toHaveLength(0);
  expect((await w.account(token, { email: "bound@example.com" })).status).toBe(200);
});

test("the name given at install is carried to the state answer, and the account takes an edited one", async () => {
  w = await setup();
  const token = await w.link({ email: "me@example.com", name: "  Alex Doe " });
  expect((await w.call("GET", "/v1/firstrun/state", { token })).body).toMatchObject({ step: "account", email: "me@example.com", name: "Alex Doe" });
  expect((await w.account(token, { email: "me@example.com", name: "Alex D." })).status).toBe(200);
  expect((await w.db.owner.pool.query("select name from core.users where role = 'owner'")).rows[0]?.name).toBe("Alex D.");
  // A link with no name says so.
  expect((await w.call("GET", "/v1/firstrun/state", { token: await w.link({}) })).body.name).toBeNull();
});

test("a repeat of the totp call replaces the pending enrolment, and only the latest verifies", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token);
  const first = await w.totp(token);
  const second = await w.totp(token);
  expect(second.body.uri).not.toBe(first.body.uri);
  expect((await w.finish(token, await code(String(first.body.uri)))).status).toBe(401);
  expect((await w.finish(token, await code(String(second.body.uri)))).status).toBe(200);
});

// A crash after each durable step: the resubmission, with the same token and a fresh code, ends with one owner, one confirmed
// enrolment, the key in the vault and the token consumed once.
for (const step of ["signUpOwner", "pending", "enrollTotp", "signIn", "vault"] as const) {
  test(`interrupted after ${step}: resubmitting finishes with one owner`, async () => {
    let armed = true;
    w = await setup({
      after: (s) => {
        if (armed && s === step) {
          armed = false;
          throw new Error(`crash after ${s}`);
        }
      },
    });
    const token = await w.link();
    let uri = "";
    // The page's own sequence: account, authenticator (the secret is kept as scanned), then finish with a code from it.
    const attempt = async () => {
      const a = await w!.account(token);
      if (a.status !== 200) return a;
      const t = await w!.totp(token);
      if (typeof t.body.uri === "string") uri = t.body.uri;
      return w!.finish(token, await code(uri));
    };
    await attempt().catch(() => undefined);
    // Reopening the link after the crash (the page's first request) still finds the unfinished account, never "used".
    expect((await w.call("GET", "/v1/firstrun/state", { token })).status).toBe(200);
    // A code the crashed attempt already spent is not valid again: the next window's is.
    const { setSystemTime } = await import("bun:test");
    setSystemTime(new Date(Date.now() + 31_000));
    try {
      const done = await attempt();
      expect(done.status).toBe(200);
    } finally {
      setSystemTime();
    }
    expect(await w.owners()).toEqual([expect.objectContaining({ email: EMAIL, two_factor_enabled: true })]);
    expect(w.vault.get("openrouter_key")).toBe(KEY);
    expect((await w.db.owner.pool.query("select consumed_at from core.setup_tokens where hash = $1", [hashToken(token)])).rows[0]?.consumed_at).not.toBeNull();
    expect((await w.finish(token, "123456")).status).toBe(410);
  }, 60_000);
}

test("two account submissions at once make one owner", async () => {
  w = await setup();
  const token = await w.link();
  const [a, b] = await Promise.all([w.account(token), w.account(token)]);
  // One makes the account; the other is refused at once (409) or resumes it (200).
  expect([a.status, b.status].filter((x) => x === 200).length).toBeGreaterThanOrEqual(1);
  expect([a.status, b.status].every((x) => x === 200 || x === 409)).toBe(true);
  expect(await w.owners()).toHaveLength(1);
}, 60_000);

test("two finish submissions at once close the token once", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const c = await code(String(t.body.uri));
  const [a, b] = await Promise.all([w.finish(token, c), w.finish(token, c)]);
  // The loser is refused at once (409, the token's row is locked) or finds the token spent (410).
  expect([a.status, b.status].filter((x) => x === 200)).toHaveLength(1);
  expect([a.status, b.status].filter((x) => x === 409 || x === 410)).toHaveLength(1);
  expect(w.puts).toEqual(["openrouter_key"]);
}, 60_000);

test("a new setup link for an owner who never enrolled starts over; an enrolled owner's link is refused", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token, { password: "a forgotten password" });
  // The new link replaces the old one and removes the owner its first run began, in one transaction.
  const fresh = await w.link();
  expect(await w.owners()).toHaveLength(0);
  expect((await w.account(token)).body.code).toBe("setup_link_used");
  expect((await w.run(fresh)).status).toBe(200);
  // An enrolled owner is never touched, and only one link stays open.
  const third = await w.link();
  expect(await w.owners()).toHaveLength(1);
  expect((await w.db.owner.pool.query("select 1 from core.setup_tokens where consumed_at is null")).rowCount).toBe(1);
  expect((await w.account(third, { email: "other@example.com" })).status).toBe(410);
});

test("a reset ends sessions and clears the authenticator; a bound link re-enrols the same account", async () => {
  w = await setup();
  const token = await w.link();
  const done = await w.run(token);
  const user = (await w.owners())[0]?.id;
  expect(await w.identity.session(String(done.cookie).split(";")[0] ?? "")).toBeDefined();
  expect(await w.identity.resetAuthenticator(EMAIL)).toBe(true);
  expect(await w.identity.session(String(done.cookie).split(";")[0] ?? "")).toBeUndefined();
  expect((await w.owners())[0]?.two_factor_enabled).toBe(false);
  const again = await issueSetupLink(w.db.store, w.ws, { email: EMAIL, pendingUser: user });
  const t2 = new URL(`http://x${again.path}`).searchParams.get("token") ?? "";
  expect((await w.account(t2)).status).toBe(200);
  const t = await w.totp(t2);
  expect((await w.finish(t2, await code(String(t.body.uri)))).status).toBe(200);
  expect(await w.owners()).toHaveLength(1);
}, 60_000);

test("a one-click link stores only the hash the caller supplied", async () => {
  w = await setup();
  const raw = "one-click-raw-token-0123456789";
  const l = await issueSetupLink(w.db.store, w.ws, { hash: hashToken(raw) });
  expect(l.path).toBeUndefined();
  expect((await w.account(raw)).status).toBe(200);
  await expect(issueSetupLink(w.db.store, w.ws, { hash: "nothex" })).rejects.toThrow("64 hex");
});

// The CLI entries run as their own processes, as `docker compose exec kernel aidenhq …` does.
async function cli(db: { url: string }, args: string[]) {
  // The secrets as files the vault takes in at its first open, as an install leaves them.
  const secrets = mkdtempSync(join(tmpdir(), "ahq-secrets-"));
  for (const n of ["auth_secret", "agent_token_key"]) writeFileSync(join(secrets, n), `${n}-test-secret-0123456789abcdef0123456789`);
  const key = join(secrets, "..", `${secrets.split("/").pop()}.key`);
  writeFileSync(key, newMasterKey());
  const bin = new URL("../../bin/aidenhq.ts", import.meta.url).pathname;
  const p = Bun.spawn(["bun", bin, ...args], { env: { ...process.env, DATABASE_URL: db.url, AIDENHQ_SECRETS: secrets, AIDENHQ_MASTER_KEY_FILE: key }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

test("aidenhq setup-link prints a path that opens first run, binds an email, and takes a caller's own hash", async () => {
  w = await setup();
  const plain = await cli(w.db, ["setup-link"]);
  expect([plain.code, plain.out]).toEqual([0, expect.stringMatching(/^\/setup\?token=[A-Za-z0-9_-]{43}$/)]);
  const token = new URL(`http://x${plain.out}`).searchParams.get("token") ?? "";
  expect((await w.account(token)).status).toBe(200);
  // A bound link refuses another email; a one-click hash prints nothing secret.
  const bound = await cli(w.db, ["setup-link", "--email", "Me@Example.com"]);
  const t2 = new URL(`http://x${bound.out}`).searchParams.get("token") ?? "";
  expect((await w.account(t2, { email: "other@example.com" })).body.code).toBe("email_bound");
  // The install-given name rides the link to the state answer.
  const named = await cli(w.db, ["setup-link", "--email", "me@example.com", "--name", "Alex Doe"]);
  const t3 = new URL(`http://x${named.out}`).searchParams.get("token") ?? "";
  expect((await w.call("GET", "/v1/firstrun/state", { token: t3 })).body.name).toBe("Alex Doe");
  const raw = "one-click-raw-token-0123456789";
  const hashed = await cli(w.db, ["setup-link", "--hash", hashToken(raw)]);
  expect([hashed.code, hashed.out]).toEqual([0, "stored"]);
  expect(JSON.stringify(hashed)).not.toContain(raw);
  expect((await cli(w.db, ["setup-link", "--hash", "short"])).code).not.toBe(0);
}, 60_000);

test("aidenhq setup-link starts over for an owner who never enrolled, and leaves an enrolled one alone; reset re-enrols", async () => {
  w = await setup();
  const first = await cli(w.db, ["setup-link"]);
  const token = new URL(`http://x${first.out}`).searchParams.get("token") ?? "";
  await w.account(token, { password: "forgotten password" });
  expect(await w.owners()).toHaveLength(1);
  const again = await cli(w.db, ["setup-link"]);
  expect(await w.owners()).toHaveLength(0);
  const t2 = new URL(`http://x${again.out}`).searchParams.get("token") ?? "";
  expect((await w.run(t2)).status).toBe(200);
  // Enrolled now: a new link never removes the owner.
  await cli(w.db, ["setup-link"]);
  expect(await w.owners()).toHaveLength(1);
  const reset = await cli(w.db, ["reset", EMAIL]);
  expect([reset.code, reset.out]).toEqual([0, expect.stringMatching(/^\/setup\?token=/)]);
  expect((await w.owners())[0]?.two_factor_enabled).toBe(false);
  const t3 = new URL(`http://x${reset.out}`).searchParams.get("token") ?? "";
  const done = await w.account(t3);
  expect(done.status).toBe(200);
  expect((await cli(w.db, ["reset", "nobody@example.com"])).code).not.toBe(0);
  // A member is never reset into a first-run link: only the workspace's owner has that path back in.
  await w.db.owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'member@example.com', 'Member', 'member')", [w.ws]);
  expect((await cli(w.db, ["reset", "member@example.com"])).code).not.toBe(0);
}, 90_000);

test("a key OpenRouter rejects keeps setup open and spends no code; a recovery keeps the key already stored", async () => {
  w = await setup({ verifyKey: async (k) => k !== "fake-revoked-key-xx" });
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const bad = await w.finish(token, await code(String(t.body.uri)), { openrouter_key: "fake-revoked-key-xx" });
  expect([bad.status, bad.body.code, bad.cookie]).toEqual([422, "key_rejected", null]);
  expect(w.puts).toEqual([]);
  // Nothing stored and none sent: a first run needs a key.
  expect((await w.finish(token, await code(String(t.body.uri)), { openrouter_key: undefined })).body.code).toBe("key_needed");
  expect((await w.finish(token, await code(String(t.body.uri)))).status).toBe(200);
  // A recovery link: the owner re-enrols and finishes with no key typed; the stored one stays.
  expect(await w.identity.resetAuthenticator(EMAIL)).toBe(true);
  const user = (await w.owners())[0]?.id;
  const l = await issueSetupLink(w.db.store, w.ws, { email: EMAIL, pendingUser: user });
  const again = new URL(`http://x${l.path}`).searchParams.get("token") ?? "";
  const t2 = await w.totp(again);
  const done = await w.finish(again, await code(String(t2.body.uri)), { openrouter_key: undefined });
  expect(done.status).toBe(200);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  // A plain link issued while the recovery one is open stays a recovery link for the same account: the owner is never deleted.
  await w.identity.resetAuthenticator(EMAIL);
  await issueSetupLink(w.db.store, w.ws, { email: EMAIL, pendingUser: user });
  await w.link();
  await w.link();
  expect(await w.owners()).toHaveLength(1);
}, 60_000);
