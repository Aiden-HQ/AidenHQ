import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { WebSocketServer } from "ws";
import { netPolicy } from "../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// A fake vendor socket server on loopback, reachable as vendor.test only on its own port.
const received: string[] = [];
const upgrades: { path: string; auth: string | null }[] = [];
let vendor: ReturnType<typeof Bun.serve<{ path: string }>>;
beforeAll(() => {
  vendor = Bun.serve<{ path: string }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === "/who") return Response.json({ auth: req.headers.get("authorization") });
      upgrades.push({ path, auth: req.headers.get("authorization") });
      if (path === "/refuse") return new Response("no", { status: 403 });
      return server.upgrade(req, { data: { path } }) ? undefined : new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ hello: ws.data.path }));
      },
      message(ws, m) {
        received.push(String(m));
        // The envelope ack Slack's Socket Mode expects, echoed as a later frame.
        ws.send(JSON.stringify({ echo: String(m) }));
        if (ws.data.path === "/once") ws.close(4000, "bye");
      },
    },
  });
});
afterAll(() => vendor.stop(true));
const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });
const at = (path: string, scheme = "ws") => `${scheme}://vendor.test:${vendor.port}${path}`;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  received.length = 0;
  upgrades.length = 0;
});

// A renewable call, as a source's `listen` is: the only kind that may hold a stream.
const listen = (w: HostWorld, steps: unknown[], account = "a") =>
  w.host.workers.invoke("probe", "source:probe.listen", { steps }, 10_000, { bound: { connection: "probe-vendor", account }, renew: { everyMs: 500, extendMs: 10_000, holds: () => true } });
const out = (r: Awaited<ReturnType<typeof listen>>) => {
  if (!("ok" in r) || !Array.isArray(r.value)) throw new Error(`the probe did not answer: ${JSON.stringify(r)}`);
  return r.value as Record<string, unknown>[];
};
const open = (path: string, extra: Record<string, unknown> = {}) => ({ stream: { kind: "websocket", url: at(path), ...extra } });

test("frames flow both ways on a credential-free socket", async () => {
  h = await hostWorld({ net: net() });
  const r = out(await listen(h, [open("/live"), { frames: 1 }, { send: { envelope_id: "e1" } }, { send: "plain text" }, { frames: 2 }]));
  expect(r.map((x) => x.frames)).toEqual([['{"hello":"/live"}'], ['{"echo":"{\\"envelope_id\\":\\"e1\\"}"}', '{"echo":"plain text"}']]);
  expect(received).toEqual(['{"envelope_id":"e1"}', "plain text"]);
}, 30_000);

test("a server close is told to the worker, which opens again", async () => {
  h = await hostWorld({ net: net() });
  const r = out(await listen(h, [open("/once"), { frames: 1 }, { send: "a" }, { frames: 2 }, open("/once"), { frames: 1 }]));
  const frames = r.filter((x) => "frames" in x).map((x) => x.frames);
  expect(frames[1]).toEqual(['{"echo":"a"}', { closed: expect.stringContaining("4000: bye") }]);
  expect(frames[2]).toEqual(['{"hello":"/once"}']);
  expect(upgrades).toHaveLength(2);
}, 30_000);

test("an open that fails or is refused is loud, and policy decides the host", async () => {
  h = await hostWorld({ net: net() });
  const r = out(await listen(h, [open("/refuse"), { stream: { kind: "websocket", url: `ws://elsewhere.test:${vendor.port}/live` } }, { send: "x" }]));
  expect(r[0]).toEqual({ error: expect.stringContaining("the websocket did not open: the server answered 403") });
  expect(r[1]).toEqual({ error: expect.stringContaining("is not a declared host") });
  expect(r[2]).toEqual({ error: "this call holds no stream" });
  // A private address is refused at the socket whatever the module declares.
  const locked = await hostWorld({ net: netPolicy({ lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }) });
  try {
    const p = out(await listen(locked, [open("/live")]));
    expect(p[0]).toEqual({ error: expect.stringContaining("private, local or metadata") });
  } finally {
    await locked.close();
  }
  expect(upgrades.map((u) => u.path)).toEqual(["/refuse"]);
}, 30_000);

test("a socket holds only on a renewable call and only one at a time", async () => {
  h = await hostWorld({ net: net() });
  const plain = await h.host.workers.invoke("probe", "tool:probe.run", { steps: [open("/live")] }, 5_000);
  expect(plain).toEqual({ ok: true, value: [{ error: "only a renewable call may open a stream" }] });
  // The refused second open leaves the first socket's handler in place: its frames still arrive.
  const twice = out(await listen(h, [open("/live"), { frames: 1 }, open("/live"), { send: "a" }, { frames: 1 }]));
  expect(twice.map((x) => x.error ?? x.frames)).toEqual([['{"hello":"/live"}'], "this call already holds a stream", ['{"echo":"a"}']]);
}, 30_000);

test("a credentialed socket only receives, and a failed construction frees the call to retry", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor-secret" } } });
  const r = out(await listen(h, [open("/live", { credential: true }), { frames: 1 }, { send: "mutate" }]));
  expect(r[1]).toEqual({ error: expect.stringContaining("takes no frames back") });
  expect(received).toEqual([]);
  // The vendor saw the credential; nothing the worker could read did.
  expect(upgrades).toEqual([{ path: "/live", auth: "Bearer vendor-secret" }]);
  expect(JSON.stringify(r)).not.toContain("vendor-secret");
  const retry = out(await listen(h, [open("/live#frag"), open("/live"), { frames: 1 }]));
  expect(retry[0]).toEqual({ error: expect.stringContaining("the websocket did not open") });
  expect(retry[1]).toEqual({ frames: ['{"hello":"/live"}'] });
}, 30_000);

test("a peer that goes silent without closing is dropped, and the worker is told", async () => {
  // A server that never answers a ping, as a vanished network path behaves.
  const quiet = new WebSocketServer({ port: 0, host: "127.0.0.1", autoPong: false });
  await new Promise<void>((resolve) => quiet.once("listening", resolve));
  const bound = quiet.address();
  if (typeof bound !== "object" || bound === null) throw new Error("the test server did not bind");
  const port = bound.port;
  try {
    h = await hostWorld({ net: netPolicy({ allow: [`127.0.0.1:${port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true, heartbeatMs: 150 }) });
    const r = out(await listen(h, [{ stream: { kind: "websocket", url: `ws://vendor.test:${port}/quiet` } }, { frames: 1 }]));
    expect(r[0]).toEqual({ frames: [{ closed: expect.stringContaining("closed with code") }] });
  } finally {
    quiet.close();
  }
}, 30_000);

test("one call holds several named streams, each with its own frames and its own acks", async () => {
  h = await hostWorld({ net: net() });
  const r = out(await listen(h, [open("/a", { name: "one" }), open("/b", { name: "two" }), { frames: 2 }, { send: "to-one", name: "one" }, { send: "to-two", name: "two" }, { frames: 2 }, open("/c", { name: "one" }), { send: "x", name: "three" }, { send: "unnamed" }]));
  const hello = r[0]?.frames as { stream: string; frame: string }[];
  expect(hello.map((f) => [f.stream, f.frame]).sort()).toEqual([["one", '{"hello":"/a"}'], ["two", '{"hello":"/b"}']]);
  const echoes = (r[1]?.frames as { stream: string; frame: string }[]).map((f) => [f.stream, f.frame]).sort();
  expect(echoes).toEqual([["one", '{"echo":"to-one"}'], ["two", '{"echo":"to-two"}']]);
  expect(r[2]).toEqual({ error: "this call already holds a stream named one" });
  expect(r[3]).toEqual({ error: "this call holds no stream named three" });
  expect(r[4]).toEqual({ error: "this call holds no stream" });
  expect(received.sort()).toEqual(["to-one", "to-two"]);
}, 30_000);

test("a secret map sends one entry's field (cut out of what the vendor echoes), and only a request that names both", async () => {
  h = await hostWorld({ net: net() });
  h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" }, bo: { app_token: "xapp-bo" } }));
  const fetchAs = (extra: Record<string, unknown>) => ({ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/who`, secret: "app_keys", ...extra } });
  const r = out(await listen(h, [fetchAs({ secret_key: "ada", secret_field: "bot_token" }), fetchAs({}), fetchAs({ secret_key: "ada", secret_field: "nope" }), fetchAs({ secret_key: "bo", secret_field: "bot_token" }), fetchAs({ secret_key: "ghost", secret_field: "app_token" }), fetchAs({ secret_key: "constructor", secret_field: "app_token" })]));
  // The vendor echoes what it was sent; the module sees the secret cut out of the answer.
  expect(JSON.parse(((r[0] as { ok: { body: string } }).ok).body)).toEqual({ auth: "Bearer <redacted>" });
  expect(r[1]).toEqual({ error: expect.stringContaining("is a map: name its entry") });
  expect(r[2]).toEqual({ error: expect.stringContaining("has no field nope") });
  expect(r[3]).toEqual({ error: expect.stringContaining("has no bot_token for bo") });
  expect(r[4]).toEqual({ error: expect.stringContaining("has no app_token for ghost") });
  expect(r[5]).toEqual({ error: expect.stringContaining("has no app_token for constructor") });
}, 30_000);

test("a secret's fingerprint says whether it changed, never what it is", async () => {
  h = await hostWorld({ net: net() });
  const fp = (args: Record<string, unknown>) => ({ fn: "secret.fingerprint", args: { name: "app_keys", ...args } });
  const read = async () => out(await listen(h as HostWorld, [fp({ key: "ada" }), fp({ key: "nobody" }), fp({}), { fn: "secret.fingerprint", args: { name: "hook_key", key: "ada" } }]));
  h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" } }));
  const [first, none, nokey, plainKey] = await read();
  const was = (first as { ok: { fingerprint: string } }).ok.fingerprint;
  expect(was).toMatch(/^[0-9a-f]{16}$/);
  expect(was).not.toContain("xoxb");
  expect(none).toEqual({ ok: { fingerprint: null } });
  // Only an entry of a map, by name: never a plain secret, and never the whole file.
  expect(nokey).toEqual({ error: expect.stringContaining("key Invalid input") });
  expect(plainKey).toEqual({ error: expect.stringContaining("is not a map") });
  // One field replaced is a different fingerprint; the same value again is the same.
  h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada2" } }));
  expect(((await read())[0] as { ok: { fingerprint: string } }).ok.fingerprint).not.toBe(was);
  h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" } }));
  expect(((await read())[0] as { ok: { fingerprint: string } }).ok.fingerprint).toBe(was);
}, 30_000);
