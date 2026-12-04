// The byte-moving half of the gate and the test listener: header hygiene, the HTTP pipe and the WebSocket tunnel. Who may
// be proxied, and with which headers, stays in each caller.
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, RequestOptions, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

export const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
/** Headers only the front door or the gate may set: cf-access-jwt-assertion, -authenticated-user-email, -client-id… */
export const STRIP = /^(x-aidenhq-|tailscale-|cf-access-)/;

export const cookies = (req: IncomingMessage) => String(req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter(Boolean);
export const cookieName = (c: string) => c.split("=")[0]!.trim();

const REASON: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 503: "Service Unavailable" };

/** Refuses an upgrade with a plain-text status line. */
export const refuseSocket = (socket: Duplex, status: number, msg: string) =>
  void socket.end(`HTTP/1.1 ${status} ${REASON[status] ?? "Forbidden"}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${msg.length + 1}\r\n\r\n${msg}\n`);

const bare = (socket: Duplex, status: number | undefined, message: string | undefined) =>
  void socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

/**
 * Pipes `req` to the upstream and its answer back. `adjust` edits the response headers `h` (hop headers are already gone)
 * and returns true when it has answered `res` itself. `bad` answers when the upstream fails before any byte went out.
 */
export function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  options: RequestOptions,
  { adjust, bad = (r) => r.writeHead(502, { "content-type": "text/plain" }).end("bad gateway\n") }: {
    adjust?: (r: IncomingMessage, h: IncomingHttpHeaders) => boolean;
    bad?: (res: ServerResponse) => unknown;
  } = {},
) {
  const up = httpRequest(options);
  up.on("response", (r) => {
    const h = { ...r.headers };
    for (const k of HOP) delete h[k];
    if (adjust?.(r, h)) return;
    res.writeHead(r.statusCode ?? 502, r.statusMessage, h as OutgoingHttpHeaders);
    res.flushHeaders(); // SSE: the client sees the response before the first event
    r.on("error", () => res.destroy());
    r.pipe(res);
    r.on("close", () => r.complete || res.destroy()); // the upstream died mid-body: close the client's stream so it reconnects
  });
  up.on("error", () => (res.headersSent ? res.destroy() : bad(res)));
  res.on("close", () => up.destroy());
  req.pipe(up);
}

/**
 * Tunnels an upgraded connection both ways. `head` returns the status line and headers to send the client (ending in a blank
 * line) once the app accepts, or undefined to refuse with 503 (the caller could not decide); an app that declines has its
 * status passed on. The browser leaving first cancels the upstream request, so no late 101 leaves an orphan socket.
 */
export function proxyUpgrade(
  socket: Duplex,
  clientHead: Buffer,
  options: RequestOptions,
  head: (r: IncomingMessage) => string | undefined,
) {
  if (socket.destroyed) return;
  const up = httpRequest(options);
  let gone = false;
  const leave = () => {
    gone = true;
    up.destroy();
    socket.destroy(); // a FIN leaves the half-open socket up: nothing else would close it
  };
  socket.on("close", leave);
  socket.on("end", leave); // a FIN while the handshake is pending: no `close` follows until the socket is written to
  up.on("upgrade", (r, usock, uhead) => {
    if (gone) return void usock.destroy();
    socket.off("end", leave);
    usock.on("error", () => socket.destroy());
    usock.on("close", () => socket.destroy());
    socket.on("close", () => usock.destroy());
    const lines = head(r);
    if (lines === undefined) {
      usock.destroy();
      return bare(socket, 503, "Service Unavailable");
    }
    socket.write(lines);
    if (uhead.length) socket.write(uhead);
    if (clientHead.length) usock.write(clientHead);
    usock.pipe(socket).pipe(usock);
  });
  up.on("response", (r) => { // the app declined the upgrade: pass its status on, nothing more
    r.resume();
    bare(socket, r.statusCode, r.statusMessage);
  });
  up.on("error", () => socket.destroy());
  up.end();
}
