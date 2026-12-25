import { randomBytes } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { boardPart, firstRunRoutes, issueSetupLink } from "../../src/board/index.ts";
import { PROVIDER_CONNECTIONS, providerSignin } from "../../src/models/index.ts";
import { seedKernelModule, statusWriter } from "../../src/modhost/index.ts";
import { world } from "../fixture.ts";

const EMAIL = "owner@example.com";
const PASSWORD = "correct horse battery";
const KEY = "fake-openrouter-key";
const code = async (uri: string) => createOTP(base32.decode(new URL(uri).searchParams.get("secret") ?? "")).totp();

type World = Awaited<ReturnType<typeof setup>>;
let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");
type Deps = Parameters<typeof firstRunRoutes>[0];

async function setup(o: { after?: Deps["after"]; now?: () => Date; verifyKey?: Deps["verifyKey"]; setKey?: Deps["setKey"]; keyCheck?: (key: string) => Promise<true | { kind: "auth" | "transient"; message: string }> } = {}) {
  const vault = new Map<string, string>();
  const puts: string[] = [];
  // The kernel's own start with the Board, first run mounted as the kernel mounts it (core/src/lifecycle/kernel.ts).
  const x = await world({
    parts: { board: boardPart },
    board: {
      listen: { port: 0, hostname: "127.0.0.1" },
      routes: (p) => {
        // The provider's own key path, on the same vault and store, as the kernel hands it to first run.
        const check = o.keyCheck;
        const setKey: Deps["setKey"] =
          o.setKey ??
          (check
            ? async (key) => {
                const signin = providerSignin({ store: p.store, report: statusWriter(p.store), credentials: { secret: (n) => vault.get(n), saveSecret: (n, v) => void vault.set(n, v) }, now: () => (o.now ?? (() => new Date()))().getTime(), log: () => undefined, keys: { openrouter: { secret: "openrouter_key", check } } });
                const r = await signin.setKey(p.ws, "openrouter", key);
                return "kind" in r ? r : { connected: true as const };
              }
            : async (key) => (vault.set("openrouter_key", key), puts.push("openrouter_key"), { connected: true as const }));
        return firstRunRoutes({ store: p.store, identity: p.identity, ws: p.ws, vault: { get: (n) => vault.get(n) }, ...(o.verifyKey ? { verifyKey: o.verifyKey } : {}), setKey, ...(o.after ? { after: o.after } : {}), ...(o.now ? { now: o.now } : {}) });
      },
    },
  });
  // A fresh install has no owner yet: the fixture's is removed, first run makes the real one.
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const http = x.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const { ws, db, core } = x;
  const identity = core.identity;
  const call = async (method: string, path: string, body?: unknown) => {
    // As the first-run page calls it: no session, no Origin.
    const url = `${http.url}${path}${method === "GET" && body ? `?token=${(body as { token: string }).token}` : ""}`;
    const res = await fetch(url, { method, ...(method === "GET" ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, cookie: res.headers.get("set-cookie") };
  };
  const link = async (extra: { email?: string; name?: string; now?: Date } = {}) => {
    const l = await issueSetupLink(core.store, ws, extra);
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
  return { db, http, ws, identity, core, vault, puts, call, link, owners, account, totp, finish, run, close: () => x.close() };
}

test("a link opened before it is stored says the server is starting; a used one still says used", async () => {
  w = await setup();
  const early = "e".repeat(43);
  const asked = await w.call("GET", "/v1/firstrun/state", { token: early });
  expect([asked.status, asked.body.code]).toEqual([503, "setup_starting"]);
  await issueSetupLink(w.core.store, w.ws, { hash: hashToken(early) });
  expect((await w.call("GET", "/v1/firstrun/state", { token: early })).status).toBe(200);
  const account = await w.account(early);
  expect(account.status).toBe(200);
  const t = await w.totp(early);
  expect((await w.finish(early, await code(String(t.body.uri)))).status).toBe(200);
  for (const token of [early, "u".repeat(43)]) {
    const r = await w.call("GET", "/v1/firstrun/state", { token });
    expect([r.status, r.body.code]).toEqual([410, "setup_link_used"]);
  }
});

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
  // First run connects nothing: the key is stored, no connection reads connected.
  expect((await w.db.owner.pool.query("select 1 from core.connections where workspace_id = $1 and status <> 'needs_connect'", [w.ws])).rowCount).toBe(0);
}, 60_000);

// The key step at a fresh install's finish: the provider's own check decides what is stored and reported, and whether first run ends.
type KeyCheck = true | { kind: "auth" | "transient"; message: string };
test.each<[string, KeyCheck, { seeded: boolean }, { status: number; code?: string; vault: string | undefined; row?: { status: string; problem: string | null }; ready?: boolean; spent: boolean }]>([
  ["a valid key at finish reports OpenRouter connected, so Home's model fact is ready", true, { seeded: false }, { status: 200, vault: KEY, row: { status: "connected", problem: null }, ready: true, spent: true }],
  ["a key the installer seeded in the vault is recorded at finish with no key typed, so Home's model fact is ready", true, { seeded: true }, { status: 200, vault: KEY, row: { status: "connected", problem: null }, ready: true, spent: true }],
  ["an unreachable OpenRouter at finish keeps the key, reports problem, and still finishes", { kind: "transient", message: "OpenRouter couldn't be reached" }, { seeded: false }, { status: 200, vault: KEY, row: { status: "problem", problem: "OpenRouter couldn't be reached" }, spent: true }],
  ["a key the provider's path refuses at finish is key_rejected, stores nothing and spends no token", { kind: "auth", message: "rejected" }, { seeded: false }, { status: 422, code: "key_rejected", vault: undefined, spent: false }],
])("%s", async (_name, check, o, want) => {
  w = await setup({ keyCheck: async () => check });
  if (o.seeded) w.vault.set("openrouter_key", KEY);
  await seedKernelModule(w.core.store, w.ws, "models", PROVIDER_CONNECTIONS);
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const done = await w.finish(token, await code(String(t.body.uri)), o.seeded ? { openrouter_key: undefined } : {});
  expect([done.status, done.body.code]).toEqual([want.status, want.code]);
  expect(w.vault.get("openrouter_key")).toBe(want.vault);
  if (want.row) expect((await w.db.owner.pool.query("select status, problem from core.connections where workspace_id = $1 and name = 'openrouter'", [w.ws])).rows[0]).toEqual(want.row);
  // Home's model fact, read with the session first run ended with.
  if (done.status === 200) {
    const home = await fetch(`${w.http.url}/api/home`, { headers: { cookie: String(done.cookie).split(";")[0] ?? "" } });
    expect(((await home.json()) as { getStarted: { model: { ready: boolean } } }).getStarted.model.ready).toBe(Boolean(want.ready));
  }
  expect((await w.db.owner.pool.query("select consumed_at from core.setup_tokens where hash = $1", [hashToken(token)])).rows[0]?.consumed_at !== null).toBe(want.spent);
  // A refused key leaves no session either.
  if (!want.spent) expect([done.cookie, (await w.db.owner.pool.query("select 1 from auth.session")).rowCount]).toEqual([null, 0]);
}, 60_000);

test("a recovery finishes with no key typed and keeps the connection; a replacement key that fails is refused, not reported as saved", async () => {
  let check: KeyCheck = true;
  w = await setup({ keyCheck: async () => check });
  await seedKernelModule(w.core.store, w.ws, "models", PROVIDER_CONNECTIONS);
  expect((await w.run(await w.link())).status).toBe(200);
  const recover = async (key: string | undefined) => {
    expect(await w!.identity.resetAuthenticator(EMAIL)).toBe(true);
    const l = await issueSetupLink(w!.core.store, w!.ws, { email: EMAIL, pendingUser: (await w!.owners())[0]?.id });
    const token = new URL(`http://x${l.path}`).searchParams.get("token") ?? "";
    const t = await w!.totp(token);
    return w!.finish(token, await code(String(t.body.uri)), { openrouter_key: key });
  };
  const row = async () => (await w!.db.owner.pool.query("select status from core.connections where workspace_id = $1 and name = 'openrouter'", [w!.ws])).rows[0]?.status;
  expect((await recover(undefined)).status).toBe(200);
  expect([await row(), w.vault.get("openrouter_key")]).toEqual(["connected", KEY]);
  // A replacement key the provider can't check while a working one is kept: the working key stays, and first run says the new one wasn't saved.
  check = { kind: "transient", message: "OpenRouter couldn't be reached" };
  const r = await recover("another-openrouter-key");
  expect([r.status, r.body.code]).toEqual([422, "signin_failed"]);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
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
  const again = await issueSetupLink(w.core.store, w.ws, { email: EMAIL, pendingUser: user });
  const t2 = new URL(`http://x${again.path}`).searchParams.get("token") ?? "";
  expect((await w.account(t2)).status).toBe(200);
  const t = await w.totp(t2);
  expect((await w.finish(t2, await code(String(t.body.uri)))).status).toBe(200);
  expect(await w.owners()).toHaveLength(1);
}, 60_000);

test("a one-click link stores only the hash the caller supplied", async () => {
  w = await setup();
  const raw = "one-click-raw-token-0123456789";
  const l = await issueSetupLink(w.core.store, w.ws, { hash: hashToken(raw) });
  expect(l.path).toBeUndefined();
  expect((await w.account(raw)).status).toBe(200);
  await expect(issueSetupLink(w.core.store, w.ws, { hash: "nothex" })).rejects.toThrow("64 hex");
});

// The CLI entries run as their own processes, as `docker compose exec kernel aidenhq …` does.
async function cli(db: { url: string }, args: string[]) {
  // The secrets as files the vault takes in at its first open, as an install leaves them.
  const secrets = mkdtempSync(join(tmpdir(), "ahq-secrets-"));
  for (const n of ["auth_secret", "agent_token_key"]) writeFileSync(join(secrets, n), `${n}-test-secret-0123456789abcdef0123456789`);
  const key = join(secrets, "..", `${secrets.split("/").pop()}.key`);
  writeFileSync(key, randomBytes(32).toString("base64"));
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

test("setup asks for no model: account and authenticator finish it", async () => {
  w = await setup();
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const done = await w.finish(token, await code(String(t.body.uri)), { openrouter_key: undefined });
  expect([done.status, done.body]).toEqual([200, { ok: true }]);
  expect(await w.identity.session(String(done.cookie).split(";")[0] ?? "")).toMatchObject({ role: "owner" });
  expect(w.puts).toEqual([]);
}, 60_000);

test("a key OpenRouter rejects keeps setup open and spends no code; a recovery keeps the key already stored", async () => {
  w = await setup({ verifyKey: async (k) => k !== "fake-revoked-key-xx" });
  const token = await w.link();
  await w.account(token);
  const t = await w.totp(token);
  const bad = await w.finish(token, await code(String(t.body.uri)), { openrouter_key: "fake-revoked-key-xx" });
  expect([bad.status, bad.body.code, bad.cookie]).toEqual([422, "key_rejected", null]);
  expect(w.puts).toEqual([]);
  expect((await w.finish(token, await code(String(t.body.uri)))).status).toBe(200);
  // A recovery link: the owner re-enrols and finishes with no key typed; the stored one stays.
  expect(await w.identity.resetAuthenticator(EMAIL)).toBe(true);
  const user = (await w.owners())[0]?.id;
  const l = await issueSetupLink(w.core.store, w.ws, { email: EMAIL, pendingUser: user });
  const again = new URL(`http://x${l.path}`).searchParams.get("token") ?? "";
  const t2 = await w.totp(again);
  const done = await w.finish(again, await code(String(t2.body.uri)), { openrouter_key: undefined });
  expect(done.status).toBe(200);
  expect(w.vault.get("openrouter_key")).toBe(KEY);
  // A plain link issued while the recovery one is open stays a recovery link for the same account: the owner is never deleted.
  await w.identity.resetAuthenticator(EMAIL);
  await issueSetupLink(w.core.store, w.ws, { email: EMAIL, pendingUser: user });
  await w.link();
  await w.link();
  expect(await w.owners()).toHaveLength(1);
}, 60_000);
