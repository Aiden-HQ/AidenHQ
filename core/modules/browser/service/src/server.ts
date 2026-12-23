// A browser service's only way in: every request and the screen's WebSocket carry the install's credential, which the kernel adds.
import type { ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { ViewerId } from "../../src/contract.ts";
import { SCREEN_SOCKET } from "./browser.ts";
import { authorization, PORT } from "./credential.ts";
import { viewerFilter } from "./rfb.ts";

type Viewer = { viewer: string; screen?: Socket; filter?: (chunk: Buffer) => Buffer };

/**
 * Serves `/screen` (the live screen, whose input passes only from a viewer that `controls` names) and `route`'s own paths, which
 * answers undefined for one it does not have. `stop` runs once before the container ends.
 */
export function serve(o: { maxBody: number; controls(viewer: string): boolean; route(req: Request, url: URL): Promise<Response> | undefined; stop(): Promise<void> }): void {
  const expected = Buffer.from(authorization());
  const allowed = (header: string | null) => {
    const got = Buffer.from(header ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const viewers = new Map<string, ServerWebSocket<Viewer>>();

  Bun.serve<Viewer>({
    hostname: "0.0.0.0",
    port: PORT,
    maxRequestBodySize: o.maxBody,
    idleTimeout: 120, // a command may take 60 s
    async fetch(req, server) {
      if (!allowed(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/screen") {
        const viewer = ViewerId.safeParse(url.searchParams.get("viewer"));
        if (!viewer.success) return new Response("A viewer id is needed", { status: 400 });
        return server.upgrade(req, { data: { viewer: viewer.data } }) ? undefined : new Response("A WebSocket is needed", { status: 400 });
      }
      return (await o.route(req, url)) ?? new Response("Not found", { status: 404 });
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
        ws.data.filter = viewerFilter(() => viewers.get(viewer) === ws && o.controls(viewer));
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
      void o.stop().finally(() => process.exit(0));
    });
}
