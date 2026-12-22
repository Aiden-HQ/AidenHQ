// The service's only way in: every request and the screen's WebSocket carry the install's credential, which the kernel adds.
import type { ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import type { z } from "zod";
import { CommandRequest, ControlRequest, ResetRequest, ViewerId } from "../../src/contract.ts";
import { bridge } from "./bridge.ts";
import { SCREEN_SOCKET, startScreen } from "./browser.ts";
import { authorization, PORT } from "./credential.ts";
import { viewerFilter } from "./rfb.ts";

const expected = Buffer.from(authorization());
const allowed = (header: string | null) => {
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
};

await startScreen();
const b = bridge();

type Viewer = { viewer: string; screen?: Socket; filter?: (chunk: Buffer) => Buffer };
const viewers = new Map<string, ServerWebSocket<Viewer>>();

async function post<T>(req: Request, schema: z.ZodType<T>, act: (body: T) => Promise<unknown>): Promise<Response> {
  const body = schema.safeParse(await req.json().catch(() => null));
  if (!body.success) return Response.json({ ok: false, code: "failed", message: body.error.message.slice(0, 2_000) }, { status: 400 });
  return Response.json(await act(body.data));
}

Bun.serve<Viewer>({
  hostname: "0.0.0.0",
  port: PORT,
  maxRequestBodySize: 256 * 1024,
  idleTimeout: 120, // a command may take 60 s
  async fetch(req, server) {
    if (!allowed(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/state") return Response.json(await b.state());
    if (req.method === "GET" && url.pathname === "/screen") {
      const viewer = ViewerId.safeParse(url.searchParams.get("viewer"));
      if (!viewer.success) return new Response("A viewer id is needed", { status: 400 });
      return server.upgrade(req, { data: { viewer: viewer.data } }) ? undefined : new Response("A WebSocket is needed", { status: 400 });
    }
    if (req.method === "POST" && url.pathname === "/command") return post(req, CommandRequest, b.command);
    if (req.method === "POST" && url.pathname === "/control") return post(req, ControlRequest, b.control);
    if (req.method === "POST" && url.pathname === "/reset") return post(req, ResetRequest, b.reset);
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    maxPayloadLength: 2 * 1024 * 1024,
    backpressureLimit: 64 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      const { viewer } = ws.data;
      // A reconnect replaces the older socket, whose late close then changes nothing.
      viewers.get(viewer)?.close(4000, "replaced");
      viewers.set(viewer, ws);
      ws.data.filter = viewerFilter(() => viewers.get(viewer) === ws && b.controls(viewer));
      const screen = createConnection(SCREEN_SOCKET);
      ws.data.screen = screen;
      screen.on("data", (d: Buffer<ArrayBuffer>) => {
        if (ws.sendBinary(d) === -1) screen.pause();
      });
      screen.on("error", (e) => console.error("the screen connection failed", e));
      screen.on("close", () => ws.close());
    },
    message(ws, message) {
      if (typeof message === "string") return ws.close(1003, "binary only");
      try {
        const pass = ws.data.filter!(message);
        if (pass.length) ws.data.screen!.write(pass);
      } catch (e) {
        ws.close(1002, e instanceof Error ? e.message : "not RFB");
      }
    },
    drain(ws) {
      ws.data.screen?.resume();
    },
    close(ws) {
      ws.data.screen?.destroy();
      if (viewers.get(ws.data.viewer) === ws) viewers.delete(ws.data.viewer);
    },
  },
});

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void b.stop().finally(() => process.exit(0));
  });

await b.start();
