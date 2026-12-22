import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { boardModulesWorld, closeBoards } from "../board-world.ts";
import { until } from "../until.ts";

// The Board's WebSocket relay through the running Board: an official module's declared service endpoint, reached with the
// owner's session from the Board's own origin, and everything that refuses or ends it.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeBoards();
});

const MANIFEST = `protocol: 2
version: 1.0.0
core: ^3.25.0
name: screen
title: Screen
description: A module written by a test.
requires:
  - board
services:
  box:
    image: registry.example/box@sha256:${"1".repeat(64)}
    port: 7000
    credential: true
    sockets:
      screen: { path: /screen, query: [viewer] }
    limits: { memory: 128m, cpus: 0.25, pids: 64 }
`;
const CREDENTIAL = "service-bearer-0123456789";
const VIEWER = "viewer-0000000001";

type Seen = { path: string; authorization: string | null; cookie: string | null; origin: string | null };
/** The module's service: records each upgrade, echoes what it is sent, and can flood or close. */
function fakeService() {
  const seen: Seen[] = [];
  const closed: number[] = [];
  const open = new Set<Bun.ServerWebSocket<undefined>>();
  const server = Bun.serve<undefined>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      seen.push({ path: `${url.pathname}${url.search}`, authorization: req.headers.get("authorization"), cookie: req.headers.get("cookie"), origin: req.headers.get("origin") });
      return srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        open.add(ws);
        ws.send("hello");
      },
      message(ws, data) {
        ws.send(data);
      },
      close(ws, code) {
        open.delete(ws);
        closed.push(code);
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  return { server, seen, closed, open };
}

async function world(o: { local?: boolean; limits?: Record<string, number> } = {}) {
  const service = fakeService();
  const mods = { screen: { manifest: MANIFEST } };
  const w = await boardModulesWorld(o.local ? {} : mods, {
    serviceUrl: () => `http://127.0.0.1:${service.server.port}`,
    listen: { relayLimits: { checkMs: 100, ...o.limits } },
  });
  cleanups.push(() => w.close());
  // What the updater makes per install for a service with a credential (serviceTokenFile).
  w.vault.put("screen_box_token", CREDENTIAL);
  const cookie = await w.cookie();
  const base = w.http.url.replace(/^http/, "ws");
  const path = `/api/sockets/screen/box/screen?viewer=${VIEWER}`;
  /** The page's socket: what it received, and how it closed. */
  const dial = (at = path, headers: Record<string, string> = { cookie, origin: w.http.url }) => {
    const ws: Bun.WebSocket = Reflect.construct(WebSocket, [`${base}${at}`, { headers }]);
    ws.binaryType = "arraybuffer";
    const got: unknown[] = [];
    let code: number | undefined;
    ws.addEventListener("message", (e) => got.push(e.data));
    ws.addEventListener("close", (e) => (code = e.code));
    cleanups.push(() => ws.terminate());
    return {
      ws,
      got,
      message: (n: number) => until(`${n} frames`, async () => (got.length >= n ? got : undefined)),
      closed: () => until("the socket closed", async () => code),
    };
  };
  /** The status a refused upgrade answers, over plain HTTP with the upgrade headers. */
  const status = async (at = path, headers: Record<string, string> = { cookie, origin: w.http.url }) =>
    (await fetch(`${w.http.url}${at}`, { headers: { ...headers, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") } })).status;
  return { w, service, cookie, path, dial, status };
}

test("frames pass both ways; the service gets its credential and only the declared query, never the browser's cookie", async () => {
  const b = await world();
  const page = b.dial(`${b.path}&extra=1`);
  await page.message(1);
  page.ws.send(new Uint8Array([1, 2, 3]));
  const [hello, echoed] = await page.message(2);
  expect(hello).toBe("hello");
  expect(echoed instanceof ArrayBuffer && [...new Uint8Array(echoed)]).toEqual([1, 2, 3]);
  expect(b.service.seen).toEqual([{ path: `/screen?viewer=${VIEWER}`, authorization: `Bearer ${CREDENTIAL}`, cookie: null, origin: null }]);
  // Either side closing closes the other.
  page.ws.close(1000);
  await until("the service's side closed", async () => b.service.closed.length === 1 || undefined);
  const second = b.dial();
  await second.message(1);
  for (const s of b.service.open) s.close(4000, "bye");
  expect(await second.closed()).toBe(4000);
});

test("another origin, no session, an undeclared endpoint and a malformed query are refused before the service is dialled", async () => {
  const b = await world();
  const cookie = b.cookie;
  const own = b.w.http.url;
  expect(await b.status(b.path, { cookie, origin: "http://evil.example" })).toBe(403);
  expect(await b.status(b.path, { cookie })).toBe(403);
  expect(await b.status(b.path, { origin: own })).toBe(401);
  for (const at of ["/api/sockets/screen/box/other", "/api/sockets/screen/other/screen", "/api/sockets/board/box/screen", "/api/sockets/screen/box/toString"]) expect([at, await b.status(`${at}?viewer=${VIEWER}`)]).toEqual([at, 404]);
  expect(await b.status("/api/sockets/screen/box/screen")).toBe(400);
  expect(await b.status("/api/sockets/screen/box/screen?viewer=a%20b")).toBe(400);
  expect(b.service.seen).toEqual([]);
});

test("signing out closes the open socket and refuses the next", async () => {
  const b = await world();
  const page = b.dial();
  await page.message(1);
  await b.w.core.identity.signOut(b.cookie);
  expect(await page.closed()).toBe(4001);
  await until("the service's side closed", async () => b.service.closed.length === 1 || undefined);
  expect(await b.status()).toBe(401);
});

test("turning the module off closes its sockets and refuses the next", async () => {
  const b = await world();
  const page = b.dial();
  await page.message(1);
  const saved = await b.w.core.settings.ownerSave(b.w.ws, b.w.ownerId, [{ subject: { kind: "module", module: "screen" }, value: { on: false }, base: await moduleRev(b.w) }], "board");
  expect(await page.closed()).toBe(4001);
  expect(await b.status()).toBe(404);
});

async function moduleRev(w: Awaited<ReturnType<typeof world>>["w"]) {
  const [row] = await w.core.settings.read(w.ws, [{ kind: "module", module: "screen" }]);
  return row?.rev ?? 0;
}

test("a frame over the cap closes both sides", async () => {
  const b = await world({ limits: { fromBrowser: 1024, fromService: 2048 } });
  const up = b.dial();
  await up.message(1);
  up.ws.send(new Uint8Array(4096));
  await up.closed();
  await until("the service's side closed", async () => b.service.closed.length === 1 || undefined);
  const down = b.dial();
  await down.message(1);
  for (const s of b.service.open) s.send(new Uint8Array(4096));
  expect(await down.closed()).toBe(1009);
  expect(down.got).toEqual(["hello"]);
});

test("a browser that stops reading stops the service being read, and both close when it stays stuck", async () => {
  const limits = { high: 256 * 1024, low: 64 * 1024, hard: 64 * 1024 * 1024, stallMs: 1500 };
  const b = await world({ limits });
  const page = b.dial();
  await page.message(1);
  page.ws.pause();
  const [service] = b.service.open;
  if (!service) throw new Error("no service socket");
  const chunk = new Uint8Array(64 * 1024);
  let sent = 0;
  // Send until the service's own queue backs up: the relay has stopped reading it.
  await until("the service sees backpressure", async () => {
    while (service.getBufferedAmount() < 1024 * 1024 && sent < 128 * 1024 * 1024) sent += service.send(chunk) === 0 ? 0 : chunk.length;
    return service.getBufferedAmount() >= 1024 * 1024 || undefined;
  });
  expect(sent).toBeLessThan(32 * 1024 * 1024);
  await until("the relay gave up", async () => b.service.closed.length === 1 || undefined, 15_000);
  page.ws.resume();
  await page.closed();
});

test("one socket over the limit closes the oldest", async () => {
  const b = await world({ limits: { sockets: 2 } });
  const first = b.dial();
  await first.message(1);
  const second = b.dial();
  await second.message(1);
  const third = b.dial();
  await third.message(1);
  expect(await first.closed()).toBe(1013);
  second.ws.send("still here");
  expect((await second.message(2))[1]).toBe("still here");
});
