// A session's terminal (ttyd): ANY /session/<lease>/term/* (and WebSocket upgrade) proxied to the box with ttyd's credential. Bearer `computer_session_key` (board only) opens nothing else; box credentials never reach the board. Unknown or released lease: 404.
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

export interface LeaseTarget { host: string; ports: { serve: number; term: number }; secrets: { serve: string; term: string } }

const ROUTE = /^\/session\/(l-[0-9a-f]{8})\/(term)(\/[^?]*)?(\?.*)?$/;
export const isSessionRoute = (url: string | undefined) => ROUTE.test(url ?? "");

export const termCredential = (secret: string) => `aidenhq:${secret}`;
const b64 = (v: string) => Buffer.from(v).toString("base64");
const basic = (secrets: LeaseTarget["secrets"]) => `Basic ${b64(termCredential(secrets.term))}`;

/** ttyd wants its page's `token` (base64 credential) echoed in the first WebSocket frame; the browser never holds it: `/term/token` answers empty and the masked first frame (JSON `AuthToken`) is rewritten to the real one. Returns the rewritten frame and the bytes after it. */
export function withAuthToken(buf: Buffer, token: string): { frame: Buffer; rest: Buffer } | undefined {
  if (buf.length < 2) return undefined;
  let len = buf[1]! & 0x7f, at = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    (len = buf.readUInt16BE(2)), (at = 4);
  }
  if (len === 127 || !(buf[1]! & 0x80)) return { frame: buf, rest: Buffer.alloc(0) };
  if (buf.length < at + 4 + len) return undefined;
  const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]!);
  const rest = buf.subarray(at + 4 + len);
  let json: Record<string, unknown>;
  try { json = JSON.parse(Buffer.from(data).toString("utf8")); } catch { return { frame: buf.subarray(0, at + 4 + len), rest }; }
  const body = Buffer.from(JSON.stringify({ ...json, AuthToken: b64(token) }));
  const key = randomBytes(4), head = body.length < 126 ? Buffer.from([0x80 | (buf[0]! & 0x0f), 0x80 | body.length]) : Buffer.from([0x80 | (buf[0]! & 0x0f), 0x80 | 126, body.length >> 8, body.length & 0xff]);
  return { frame: Buffer.concat([head, key, body.map((b, i) => b ^ key[i % 4]!)]), rest };
}

export function createSessionProxy({ key, lease }: { key: string; lease: (id: string) => Promise<LeaseTarget | undefined> }) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  const keyed = (req: IncomingMessage) => Boolean(key) && timingSafeEqual(digest(String(req.headers.authorization ?? "")), digest(`Bearer ${key}`));
  const aim = async (req: IncomingMessage) => {
    const m = ROUTE.exec(req.url ?? "");
    const t = m && (await lease(m[1]!));
    if (!m || !t) return undefined;
    const port = t.ports.term;
    const headers = { ...req.headers, host: `${t.host}:${port}`, authorization: basic(t.secrets) };
    return { t, port, path: `${m[3] ?? "/"}${m[4] ?? ""}`, headers };
  };
  const refuse = (res: ServerResponse, status: number, error: string) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
  return {
    async http(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      if (!isSessionRoute(req.url)) return false;
      if (!keyed(req)) return refuse(res, 401, "unauthorized"), true;
      const to = await aim(req);
      if (!to) return refuse(res, 404, "no such session"), true;
      if (to.path.split("?")[0] === "/token") return res.writeHead(200, { "content-type": "application/json" }).end('{"token":""}'), true;
      const up = request({ host: to.t.host, port: to.port, method: req.method, path: to.path, headers: to.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
        r.on("aborted", () => res.destroy());
        r.on("error", () => res.destroy());
      });
      res.on("close", () => up.destroy());
      up.on("error", () => (res.headersSent ? res.destroy() : refuse(res, 502, "the session did not answer")));
      req.pipe(up);
      return true;
    },
    async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
      if (!isSessionRoute(req.url)) return false;
      // Before any await: attach error/end handlers so a client reset can't be unhandled, and note an early end (`destroyed` flips only on close) so the lease lookup never opens an upstream for a gone client.
      let gone = false;
      const left = () => ((gone = true), undefined);
      socket.on("error", () => socket.destroy());
      socket.on("end", left);
      socket.on("close", left);
      const end = (status: number, why: string) => void socket.end(`HTTP/1.1 ${status} ${why}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      if (!keyed(req)) return end(401, "Unauthorized"), true;
      const to = await aim(req);
      socket.off("end", left);
      socket.off("close", left);
      // The client may close while aim() waits on Docker: no client, no upstream.
      if (gone || socket.destroyed) return true;
      if (!to) return end(404, "Not Found"), true;
      const up = connect(to.port, to.t.host);
      const fail = () => (socket.destroy(), up.destroy());
      up.on("error", fail);
      socket.on("error", fail);
      up.on("close", () => socket.destroy());
      socket.on("close", () => up.destroy());
      up.on("connect", () => {
        // No permessage-deflate: the first frame is rewritten, so it must arrive uncompressed.
        const headers = Object.entries(to.headers).filter(([k]) => k.toLowerCase() !== "sec-websocket-extensions");
        up.write([`${req.method} ${to.path} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${[v].flat().join(", ")}`), "", ""].join("\r\n"));
        if (head.length) up.write(head);
        up.pipe(socket);
        let first = Buffer.alloc(0);
        const onFirst = (chunk: Buffer) => {
          first = Buffer.concat([first, chunk]);
          const done = withAuthToken(first, termCredential(to.t.secrets.term));
          if (!done) return first.length > 16_384 ? fail() : undefined;
          socket.off("data", onFirst);
          up.write(Buffer.concat([done.frame, done.rest]));
          socket.pipe(up);
        };
        socket.on("data", onFirst);
      });
      return true;
    },
  };
}
