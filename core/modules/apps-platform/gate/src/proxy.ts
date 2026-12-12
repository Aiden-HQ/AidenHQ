// The byte-moving half of the gate (ported from the legacy gate's proxy.ts): header hygiene, the HTTP pipe and the WebSocket
// tunnel. Who may be proxied, and with which headers, stays with the caller.
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, RequestOptions, ServerResponse } from "node:http";
import type { Duplex, Transform } from "node:stream";

export const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
/** Headers only Caddy, a front door or the gate may set: cf-access-jwt-assertion, x-aidenhq-*, tailscale-*. */
export const STRIP = /^(x-aidenhq-|tailscale-|cf-access-)/;

export const cookies = (req: IncomingMessage) => String(req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter(Boolean);
export const cookieName = (c: string) => (c.split("=")[0] ?? "").trim();

const REASON: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 503: "Service Unavailable" };

/** Refuses an upgrade with a plain-text status line. */
export const refuseSocket = (socket: Duplex, status: number, msg: string) =>
  void socket.end(`HTTP/1.1 ${status} ${REASON[status] ?? "Forbidden"}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg) + 1}\r\n\r\n${msg}\n`);

const bare = (socket: Duplex, status: number | undefined, message: string | undefined) =>
  void socket.end(`HTTP/1.1 ${status ?? 502} ${message ?? "Bad Gateway"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

/** The request's headers without hop-by-hop ones (an upgrade keeps `connection` and `upgrade`). */
export function forwardable(h: IncomingHttpHeaders, upgrade: boolean): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    if (upgrade ? ["proxy-connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding"].includes(k) : HOP.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Pipes `req` to the upstream and its answer back. `adjust` edits the response headers (hop headers are already gone).
 * An upstream that fails before any byte went out answers 502; one that dies mid-body closes the client's stream. `through`:
 * streams the body passes through on its way back, in order; with them the status line carries the standard reason, never the app's.
 */
export function proxyHttp(req: IncomingMessage, res: ServerResponse, options: RequestOptions, adjust?: (h: IncomingHttpHeaders) => void, through?: () => Transform[]) {
  const up = httpRequest(options);
  up.on("response", (r) => {
    const h = { ...r.headers };
    for (const k of HOP) delete h[k];
    adjust?.(h);
    res.writeHead(r.statusCode ?? 502, through ? undefined : r.statusMessage, forwardable(h, false));
    res.flushHeaders(); // SSE: the client sees the response before the first event
    r.on("error", () => res.destroy());
    const ts = through?.() ?? [];
    for (const t of ts) t.on("error", () => res.destroy());
    ts.reduce<NodeJS.ReadableStream>((from, t) => from.pipe(t), r).pipe(res);
    r.on("close", () => r.complete || res.destroy());
  });
  up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway\n")));
  res.on("close", () => up.destroy());
  req.pipe(up);
}

/**
 * Tunnels an upgraded connection both ways. `head` returns the status line and headers for the client (ending in a blank
 * line) once the upstream accepts; an upstream that declines has its status passed on.
 */
export function proxyUpgrade(socket: Duplex, clientHead: Buffer, options: RequestOptions, head: (r: IncomingMessage) => string) {
  if (socket.destroyed) return;
  const up = httpRequest(options);
  let gone = false;
  const leave = () => {
    gone = true;
    up.destroy();
    socket.destroy();
  };
  socket.on("close", leave);
  socket.on("end", leave);
  up.on("upgrade", (r, usock, uhead) => {
    if (gone) return void usock.destroy();
    socket.off("end", leave);
    usock.on("error", () => socket.destroy());
    usock.on("close", () => socket.destroy());
    socket.on("close", () => usock.destroy());
    socket.write(head(r));
    if (uhead.length) socket.write(uhead);
    if (clientHead.length) usock.write(clientHead);
    usock.pipe(socket).pipe(usock);
  });
  up.on("response", (r) => {
    r.resume();
    bare(socket, r.statusCode, r.statusMessage);
  });
  up.on("error", () => socket.destroy());
  up.end();
}
