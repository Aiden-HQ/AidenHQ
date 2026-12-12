import { afterEach, expect, test } from "bun:test";
import { boardModulesWorld, closeBoards } from "../board-world.ts";
import { until } from "../until.ts";

// The Board's devices card on the real gate: enroll, list, rename and remove a phone; the key pair made once; one channel's test.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeBoards();
});

// A module whose one connection is a notice channel, as the shipped transports declare theirs.
const channel = (name: string, order: number) => ({
  manifest: `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A notice channel written by a test.\nconnections:\n  ${name}:\n    transport: { kind: worker }\n    tools: { write: [send_notice] }\n    sends:\n      send_notice: { none: "a test notice" }\n    channel: { send: send_notice, order: ${order} }\nworker: { entry: src/main.ts }\n`,
  worker: `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ tools: { ${JSON.stringify(name)}: { send_notice: () => ({ ok: true }) } } });\n`,
});

async function setup() {
  const w = await boardModulesWorld({ slack: channel("slack", 10), "channel-push": channel("channel-push", 30) });
  cleanups.push(() => w.close());
  // The first channel can send; the second is not connected yet.
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [w.ws]);
  await w.q("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'channel-push'", [w.ws]);
  const cookie = await w.cookie();
  const at = (path: string, init: RequestInit = {}) => fetch(`${w.http.url}${path}`, { redirect: "manual", ...init });
  const send = (method: string, path: string, body?: unknown, c = cookie) => at(path, { method, headers: { cookie: c, origin: w.http.url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const sent = () => w.q("select connection, tool, state from core.writes where workspace_id = $1 and tool = 'send_notice' order by connection", [w.ws]);
  return { w, at, send, cookie, vault: w.vault.vault, sent };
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
  expect(JSON.parse(b.vault.get("vapid.json") ?? "{}")).toMatchObject({ subject: "mailto:owner@example.com", publicKey: first.key });
  expect(((await (await b.send("GET", "/api/push")).json()) as { key: string }).key).toBe(first.key);
  const added = (await (await b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel" })).json()) as { id: string };
  // The same browser enrolling again is the same device, with the new name.
  expect(((await (await b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel 9" })).json()) as { id: string }).id).toBe(added.id);
  await b.w.q("update core.push_subscriptions set last_ok = '2026-12-01T08:00:00Z' where id = $1", [added.id]);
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
  expect(await (await b.send("POST", "/api/notify/test", { transport: "nowhere" })).json()).toEqual({ sent: false, off: true, reason: "that channel isn't installed" });
  // Only the connected channel was written to.
  expect(await b.sent()).toEqual([{ connection: "slack", tool: "send_notice", state: "delivered" }]);
});

test("the channels read says which transport can send now", async () => {
  const b = await setup();
  expect(await (await b.send("GET", "/api/notify/channels")).json()).toEqual({ channels: [{ module: "slack", up: true }, { module: "channel-push", up: false }] });
  expect((await b.at("/api/notify/channels")).status).toBe(401);
});

test("an enrolment whose session a revocation ends meanwhile issues no device", async () => {
  const b = await setup();
  const user = b.w.ownerId;
  // A revocation holds the account's row; the enrolment, past the gate, waits on it, and finds its session gone once it commits.
  const held = await b.w.db.owner.pool.connect();
  try {
    await held.query("begin");
    await held.query("select 1 from core.users where id = $1 for update", [user]);
    const pid = (await held.query("select pg_backend_pid() as pid")).rows[0].pid;
    const enrolling = b.send("POST", "/api/push", { subscription: sub(1), label: "Pixel" });
    await until("the enrolment to wait on the account row", async () => (await b.w.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and query like '%core.users%for share%'", [pid])).rowCount === 1, 30_000);
    await held.query(`delete from auth.session where "userId" = $1`, [user]);
    await held.query("commit");
    expect((await enrolling).status).toBe(403);
  } finally {
    await held.query("rollback").catch(() => undefined);
    held.release();
  }
  expect(await b.w.q("select 1 from core.devices")).toEqual([]);
}, 60_000);

// Built, not written out: a key-shaped literal in source reads as a leaked secret to the scanners.
const ts = (kind: string) => ["tskey", kind, "x".repeat(12)].join("-");

test("the owner keeps a tailnet auth key in the vault for the switch to the tailnet; the board only learns whether one is kept", async () => {
  const b = await setup();
  expect((await b.at("/api/access/tailnet-key")).status).toBe(401);
  expect(await (await b.send("GET", "/api/access/tailnet-key")).json()).toEqual({ set: false });
  // Something that is not a Tailscale key is refused and kept nowhere.
  expect((await b.send("POST", "/api/access/tailnet-key", { key: "not-a-key" })).status).toBe(400);
  expect(b.vault.get("tailscale_authkey")).toBeUndefined();
  expect((await b.send("POST", "/api/access/tailnet-key", { key: `  ${ts("auth")}  ` })).status).toBe(200);
  expect(b.vault.get("tailscale_authkey")).toBe(ts("auth"));
  // An API token is no auth key: it is refused and the key kept stays.
  expect((await b.send("POST", "/api/access/tailnet-key", { key: ts("api") })).status).toBe(400);
  expect(b.vault.get("tailscale_authkey")).toBe(ts("auth"));
  const state = await b.send("GET", "/api/access/tailnet-key");
  expect(await state.json()).toEqual({ set: true });
});
