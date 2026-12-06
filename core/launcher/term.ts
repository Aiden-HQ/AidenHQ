import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

// A session's terminal (ttyd in the box): `/runs/:id/term/*` and WebSocket upgrades proxied to the box's address.
const TTYD_PORT = 7681;
export const TERM_ROUTE = /^\/runs\/([a-z0-9_-]{1,64})\/term(\/[^?]*)?(\?.*)?$/;

// Where a run's ttyd is: the box's address and ttyd's own Basic credential, read from the run's term.json.
type TermTarget = { host: string; authorization: string };

// The control key opens the route and never reaches the box: ttyd gets its own credential instead.
const forwarded = (req: IncomingMessage, to: TermTarget) => {
  const { authorization: _key, ...rest } = req.headers;
  return { ...rest, host: `${to.host}:${TTYD_PORT}`, authorization: to.authorization };
};

export function termProxy(target: (id: string) => Promise<TermTarget | undefined>) {
  const aim = async (url: string | undefined) => {
    const m = TERM_ROUTE.exec(url ?? "");
    const to = m && (await target(m[1] ?? ""));
    return to ? { ...to, path: `${m?.[2] ?? "/"}${m?.[3] ?? ""}` } : undefined;
  };
  return {
    async http(req: IncomingMessage, res: ServerResponse) {
      const to = await aim(req.url);
      if (!to) return void res.writeHead(404, { "content-type": "application/json" }).end('{"error":"no such session"}');
      const up = request({ host: to.host, port: TTYD_PORT, method: req.method, path: to.path, headers: forwarded(req, to) }, (r) => {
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
        const headers = Object.entries(forwarded(req, to));
        up.write([`${req.method} ${to.path} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${[v].flat().join(", ")}`), "", ""].join("\r\n"));
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
    },
  };
}
