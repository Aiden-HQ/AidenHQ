import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

// A session's terminal (ttyd in the box): `/runs/:id/term/*` and WebSocket upgrades proxied to the box's address.
const TTYD_PORT = 7681;
export const TERM_ROUTE = /^\/runs\/([a-z0-9_-]{1,64})\/term(\/[^?]*)?(\?.*)?$/;

type Address = (id: string) => Promise<string | undefined>;

// The control key opens the route; it never reaches the box.
const forwarded = (req: IncomingMessage, host: string) => {
  const { authorization: _key, ...rest } = req.headers;
  return { ...rest, host: `${host}:${TTYD_PORT}` };
};

export function termProxy(address: Address) {
  const aim = async (url: string | undefined) => {
    const m = TERM_ROUTE.exec(url ?? "");
    const host = m && (await address(m[1] ?? ""));
    return host ? { host, path: `${m?.[2] ?? "/"}${m?.[3] ?? ""}` } : undefined;
  };
  return {
    async http(req: IncomingMessage, res: ServerResponse) {
      const to = await aim(req.url);
      if (!to) return void res.writeHead(404, { "content-type": "application/json" }).end('{"error":"no such session"}');
      const up = request({ host: to.host, port: TTYD_PORT, method: req.method, path: to.path, headers: forwarded(req, to.host) }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
        r.on("error", () => res.destroy());
      });
      res.on("close", () => up.destroy());
      up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      req.pipe(up);
    },
    async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      socket.on("error", () => socket.destroy());
      const to = await aim(req.url);
      if (!to) return void socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      const up = connect(TTYD_PORT, to.host);
      up.on("error", () => (socket.destroy(), up.destroy()));
      up.on("close", () => socket.destroy());
      socket.on("close", () => up.destroy());
      up.on("connect", () => {
        const headers = Object.entries(forwarded(req, to.host));
        up.write([`${req.method} ${to.path} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${[v].flat().join(", ")}`), "", ""].join("\r\n"));
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
    },
  };
}
