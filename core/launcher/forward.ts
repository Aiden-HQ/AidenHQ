import http from "node:http";
import { BOX_BODY_MAX, LAUNCHER_HEADER } from "./protocol.ts";

// The box-side listener: the only address a box can reach on the host. It passes the box's calls to the kernel under
// `/sandbox/` with the box's bearer unchanged and the launcher's key beside it. The launcher verifies no token: the kernel does.
const ROUTES: [string, RegExp][] = [
  ["POST", /^\/api\/v1\/(responses|chat\/completions|messages)$/],
  ["GET", /^\/api\/v1\/models$/],
  ["*", /^\/mcp$/],
  ["GET", /^\/git\/[\w.-]+\/[\w.-]+\/bundle$/],
  ["POST", /^\/git-token$/],
  ["GET", /^\/input$/],
  ["POST", /^\/input\/ack$/],
  ["POST", /^\/v1\/jobtools\/module\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9-]{0,39}$/],
];
const PASS = ["authorization", "content-type", "accept", "anthropic-version", "anthropic-beta", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

const HELD_MAX = 256 * 1024 * 1024;
// A kernel restart: the old listener closed, the next not yet bound.
const WAIT_MS = 2 * 60_000;

type Opts = { kernelUrl: string; key: string; waitMs?: number; retryMs?: number; heldMax?: number };

export function boxServer({ kernelUrl, key, waitMs = WAIT_MS, retryMs = 1000, heldMax = HELD_MAX }: Opts) {
  const target = new URL(kernelUrl);
  let held = 0;
  const fail = (res: http.ServerResponse, status: number, type: string, message: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: status, type, message } }));
  };

  return http.createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://box");
    if (!url) return fail(res, 400, "bad_request", "malformed request target");
    if (!ROUTES.some(([m, p]) => (m === "*" || m === req.method) && p.test(url.pathname))) return fail(res, 404, "not_found", "no such route");
    const headers: Record<string, string> = Object.fromEntries(PASS.flatMap((h) => (typeof req.headers[h] === "string" ? [[h, req.headers[h]]] : [])));
    headers[LAUNCHER_HEADER] = key;

    // The body is read whole first so it can be resent while the kernel restarts; the rest of a refused one is read and dropped.
    const chunks: Buffer[] = [];
    let size = 0, mine = 0, refused: 413 | 503 | undefined, hungUp = false, up: http.ClientRequest | undefined;
    const release = () => ((chunks.length = 0), (held -= mine), (mine = 0));
    res.on("close", () => {
      if (res.writableFinished) return release();
      hungUp = true;
      up?.destroy();
      release();
    });
    req.on("error", () => res.destroy());
    req.on("data", (c: Buffer) => {
      if (refused) return;
      size += c.length;
      refused = size > BOX_BODY_MAX ? 413 : held + c.length > heldMax ? 503 : undefined;
      if (refused) return release();
      held += c.length;
      mine += c.length;
      chunks.push(c);
    });
    req.on("end", () => {
      if (refused === 413) return fail(res, 413, "request_too_large", `a request is at most ${BOX_BODY_MAX} bytes`);
      if (refused) return fail(res, 503, "launcher_busy", "the launcher holds as many requests as it may while the kernel restarts; try again shortly");
      const body = Buffer.concat(chunks);
      const giveUpAt = Date.now() + waitMs;
      const send = () => {
        if (hungUp) return;
        up = http.request(
          { host: target.hostname, port: target.port, path: `/sandbox${url.pathname}${url.search}`, method: req.method, headers: { ...headers, "content-length": String(body.length) } },
          (ur) => {
            release();
            res.writeHead(ur.statusCode ?? 502, ur.headers);
            ur.pipe(res);
            ur.on("error", () => res.destroy());
          },
        );
        up.on("error", (e: NodeJS.ErrnoException) => {
          if (hungUp) return;
          // Nothing reached the kernel on a refused connection, so resending is safe; a read (GET) cut before its answer
          // began (the kernel died mid-request) is resent too, since reading twice changes nothing.
          const again = e.code === "ECONNREFUSED" || (req.method === "GET" && !res.headersSent && (e.code === "ECONNRESET" || e.code === "EPIPE"));
          if (again && Date.now() < giveUpAt) return void setTimeout(send, retryMs);
          fail(res, 502, "kernel_unreachable", `the kernel is unreachable (${e.message})`);
        });
        up.end(body);
      };
      send();
    });
  });
}
