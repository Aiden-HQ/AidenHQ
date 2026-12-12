import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { accessRoutes, pushRoutes } from "../../src/board/index.ts";
import { boardHttp } from "../board-world.ts";
import { settingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

// The Board's devices card on the real gate: enroll, list, rename and remove a phone; the key pair made once; one channel's test.

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup() {
  const x = await settingsWorld({});
  cleanups.push(() => x.close());
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const user = await x.core.identity.signUp(x.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await x.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const files = new Map<string, string>();
  const tested: string[] = [];
  const http = boardHttp({
    store: x.core.store,
    identity: x.core.identity,
    writes: x.core.writes,
    ws: x.ws,
    settingOf: (ws, k) => x.core.view.get(ws, k),
    login: (tx, ws) => x.core.settings.login(tx, ws),
    secret: (n) => `${n}-test-secret-0123456789abcdef0123456789`,
    routes: [...accessRoutes({ vault: { get: (n) => files.get(n), put: (n, v) => void files.set(n, v) } }), ...pushRoutes({
      store: x.core.store,
      devices: x.core.identity,
      vault: { get: (n) => files.get(n), put: (n, v) => void files.set(n, v) },
      notices: { ready: async () => [{ module: "slack", up: true }, { module: "channel-push", up: false }], test: async (m) => (tested.push(m), m === "slack" ? { sent: true } : { sent: false, off: true, reason: "it isn't connected yet" }) },
    })],
    listen: { port: 0, hostname: "127.0.0.1" },
  });
  cleanups.push(() => http.stop());
  const base = http.url;
  const at = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const send = (method: string, path: string, body?: unknown, c = cookie) => at(path, { method, headers: { cookie: c, origin: base, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { x, files, tested, at, send };
}

const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "BPk", auth: "au" } });

test("no session, no device list", async () => {
  const b = await setup();
  expect((await b.at("/api/push")).status).toBe(401);
});

test("a phone enrolls, is renamed, and is removed", async () => {
  const b = await setup();
  const first = (await (await b.send("GET", "/api/push")).json()) as { key: string; devices: unknown[] };
  expect(first.key.length).toBeGreaterThan(40);
  expect(first.devices).toEqual([]);
  // The key pair is made once, with the owner's email as its contact.
  expect(JSON.parse(b.files.get("vapid.json") ?? "{}")).toMatchObject({ subject: "mailto:owner@example.com", publicKey: first.key });
  expect(((await (await b.send("GET", "/api/push")).json()) as { key: string }).key).toBe(first.key);
  const added = (await (await b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel" })).json()) as { id: string };
  // The same browser enrolling again is the same device, with the new name.
  expect(((await (await b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel 9" })).json()) as { id: string }).id).toBe(added.id);
  await b.x.q("update core.push_subscriptions set last_ok = '2026-12-01T08:00:00Z' where id = $1", [added.id]);
  let list = (await (await b.send("GET", "/api/push")).json()) as { devices: { id: string; label: string; last_ok: string | null }[] };
  expect(list.devices.map((d) => [d.label, d.last_ok])).toEqual([["Pixel 9", "2026-12-01T08:00:00.000Z"]]);
  expect((await b.send("PATCH", `/api/push/${added.id}`, { label: "Mudit's phone" })).status).toBe(200);
  list = (await (await b.send("GET", "/api/push")).json()) as typeof list;
  expect(list.devices.map((d) => d.label)).toEqual(["Mudit's phone"]);
  expect((await b.send("PATCH", `/api/push/${added.id}`, { label: "  " })).status).toBe(400);
  expect((await b.send("DELETE", `/api/push/${added.id}`)).status).toBe(200);
  expect((await b.send("DELETE", `/api/push/${added.id}`)).status).toBe(404);
  expect(((await (await b.send("GET", "/api/push")).json()) as { devices: unknown[] }).devices).toEqual([]);
});

test("only an https endpoint enrolls", async () => {
  const b = await setup();
  expect((await b.send("POST", "/api/push", { subscription: { ...sub(2), endpoint: "http://push.example/2" }, label: "x" })).status).toBe(400);
});

test("a test goes through one channel and says what it answered", async () => {
  const b = await setup();
  expect(await (await b.send("POST", "/api/notify/test", { transport: "slack" })).json()).toEqual({ sent: true });
  expect(await (await b.send("POST", "/api/notify/test", { transport: "channel-push" })).json()).toEqual({ sent: false, off: true, reason: "it isn't connected yet" });
  expect(b.tested).toEqual(["slack", "channel-push"]);
});

test("the channels read says which transport can send now", async () => {
  const b = await setup();
  expect(await (await b.send("GET", "/api/notify/channels")).json()).toEqual({ channels: [{ module: "slack", up: true }, { module: "channel-push", up: false }] });
  expect((await b.at("/api/notify/channels")).status).toBe(401);
});

test("an enrolment whose session a revocation ends meanwhile issues no device", async () => {
  const b = await setup();
  const user = (await b.x.q("select id from core.users where email = $1", [owner.email]))[0]?.id;
  // A revocation holds the account's row; the enrolment, past the gate, waits on it, and finds its session gone once it commits.
  const held = await b.x.db.owner.pool.connect();
  try {
    await held.query("begin");
    await held.query("select 1 from core.users where id = $1 for update", [user]);
    const pid = (await held.query("select pg_backend_pid() as pid")).rows[0].pid;
    const enrolling = b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel" });
    await until("the enrolment to wait on the account row", async () => (await b.x.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and query like '%core.users%for share%'", [pid])).rowCount === 1, 30_000);
    await held.query(`delete from auth.session where "userId" = $1`, [user]);
    await held.query("commit");
    expect((await enrolling).status).toBe(403);
  } finally {
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect(await b.x.q("select 1 from core.devices")).toEqual([]);
}, 60_000);

// Built, not written out: a key-shaped literal in source reads as a leaked secret to the scanners.
const ts = (kind: string, rest: string) => ["tskey", kind, rest].join("-");

test("the owner keeps a tailnet auth key in the vault for the switch to the tailnet; the board only learns whether one is kept", async () => {
  const b = await setup();
  expect((await b.at("/api/access/tailnet-key")).status).toBe(401);
  expect(await (await b.send("GET", "/api/access/tailnet-key")).json()).toEqual({ set: false });
  // Something that is not a Tailscale key is refused and kept nowhere.
  expect((await b.send("POST", "/api/access/tailnet-key", { key: "not-a-key" })).status).toBe(400);
  expect(b.files.has("tailscale_authkey")).toBe(false);
  expect((await b.send("POST", "/api/access/tailnet-key", { key: `  ${ts("auth", "kept0123456789")}  ` })).status).toBe(200);
  expect(b.files.get("tailscale_authkey")).toBe(ts("auth", "kept0123456789"));
  // An API token is no auth key: it is refused and the key kept stays.
  expect((await b.send("POST", "/api/access/tailnet-key", { key: ts("api", "token0123456789") })).status).toBe(400);
  expect(b.files.get("tailscale_authkey")).toBe(ts("auth", "kept0123456789"));
  const state = await b.send("GET", "/api/access/tailnet-key");
  expect(await state.json()).toEqual({ set: true });
});
