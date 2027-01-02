import http from "node:http";
import { BOX_BODY_MAX, KERNEL_ANSWER, KERNEL_WAIT_MS, LAUNCHER_HEADER } from "./protocol.ts";

// The box-side listener: the only address a box can reach on the host. It passes the box's calls to the kernel under
// `/sandbox/` with the box's bearer unchanged and the launcher's key beside it. The launcher verifies no token: the kernel does.
const ROUTES: [string, RegExp][] = [
  ["POST", /^\/api\/v1\/(responses|chat\/completions|messages)$/],
  ["GET", /^\/api\/v1\/models$/],
  ["*", /^\/mcp$/],
  ["GET", /^\/git\/[\w.-]+\/[\w.-]+\/bundle$/],
  ["POST", /^\/git\/[\w.-]+\/[\w.-]+\/publish$/],
  ["POST", /^\/git-token$/],
  ["GET", /^\/input$/],
  ["POST", /^\/input\/ack$/],
  ["POST", /^\/stream$/],
  ["POST", /^\/v1\/jobtools\/module\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9-]{0,39}$/],
];
const PASS = ["authorization", "content-type", "accept", "anthropic-version", "anthropic-beta", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

// A box's browser at an app it holds a session for (the kernel's runtime/app-sessions.ts): the app is served at the root of
// <app>.app-session.localhost (the box's Chrome maps it to this listener), read-only. Every end-to-end header goes on, the
// browser's cookies included, but nothing AidenHQ-named; the kernel checks the session's own cookie on every request.
const APP_HOST = /^([a-z][a-z0-9-]{1,30})\.app-session\.localhost(?::\d{1,5})?$/;
const APP_DROP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "content-length"]);

const HELD_MAX = 256 * 1024 * 1024;
// Resends back off from `retryMs`, doubling, to this.
const RETRY_MAX_MS = 15_000;
// What a proxy in front of the kernel answers while the kernel is down: without the kernel's own header, the kernel never gave it.
const PROXY_DOWN = new Set([502, 503, 504]);

type Opts = { kernelUrl: string; key: string; waitMs?: number; retryMs?: number; heldMax?: number };

export function boxServer({ kernelUrl, key, waitMs = KERNEL_WAIT_MS, retryMs = 1000, heldMax = HELD_MAX }: Opts) {
  const target = new URL(kernelUrl);
  let held = 0;
  const fail = (res: http.ServerResponse, status: number, type: string, message: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: status, type, message } }));
  };

  const appSession = (req: http.IncomingMessage, res: http.ServerResponse, app: string, url: URL) => {
    req.resume();
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" }).end("read-only: this session may only GET and HEAD\n");
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !APP_DROP.has(k) && !k.startsWith("x-aidenhq-") && k !== LAUNCHER_HEADER) headers[k] = v;
    headers[LAUNCHER_HEADER] = key;
    const up = http.request({ host: target.hostname, port: target.port, path: `/sandbox/app-session/${app}${url.pathname}${url.search}`, method: req.method, headers }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
      ur.on("error", () => res.destroy());
    });
    res.on("close", () => up.destroy());
    up.on("error", (e) => fail(res, 502, "kernel_unreachable", `the kernel is unreachable (${e.message})`));
    up.end();
  };

  return http.createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://box");
    if (!url) return fail(res, 400, "bad_request", "malformed request target");
    const app = APP_HOST.exec(String(req.headers.host ?? "").toLowerCase())?.[1];
    if (app) return appSession(req, res, app, url);
    if (!ROUTES.some(([m, p]) => (m === "*" || m === req.method) && p.test(url.pathname))) return fail(res, 404, "not_found", "no such route");
    const headers: Record<string, string> = Object.fromEntries(PASS.flatMap((h) => (typeof req.headers[h] === "string" ? [[h, req.headers[h]]] : [])));
    headers[LAUNCHER_HEADER] = key;

    // The body is read whole first so it can be resent while the kernel restarts; the rest of a refused one is read and dropped.
    const chunks: Buffer[] = [];
    let size = 0, mine = 0, refused: 413 | 503 | undefined, hungUp = false, holding = false, up: http.ClientRequest | undefined;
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
      let delay = retryMs;
      // Nothing the kernel acted on is ever sent twice: the caller is held and the call resent with backoff until the kernel answers.
      const resend = (why: string) => {
        if (Date.now() >= giveUpAt) return false;
        if (!holding) console.error(`launcher: ${why} for ${req.method} ${url.pathname}: holding the call until it answers`);
        holding = true;
        setTimeout(send, Math.min(delay, giveUpAt - Date.now()));
        delay = Math.min(delay * 2, RETRY_MAX_MS);
        return true;
      };
      // For a write that may have reached the kernel before it died: never resent here, the box's harness owns its retry or resume.
      const restarting = () => {
        release();
        res.writeHead(503, { "content-type": "application/json", "retry-after": "5" }).end(JSON.stringify({ error: { code: 503, type: "kernel_unreachable", message: "the kernel is restarting; try again shortly" } }));
      };
      const send = () => {
        if (hungUp) return;
        up = http.request(
          { host: target.hostname, port: target.port, path: `/sandbox${url.pathname}${url.search}`, method: req.method, headers: { ...headers, "content-length": String(body.length) } },
          (ur) => {
            const status = ur.statusCode ?? 502;
            if (PROXY_DOWN.has(status) && ur.headers[KERNEL_ANSWER] === undefined) {
              // A proxy's answer while the kernel restarts. A read is resent (reading twice changes nothing); a write is not.
              ur.on("error", () => undefined);
              ur.resume();
              if (req.method === "GET" && resend("the kernel is down")) return;
              return restarting();
            }
            release();
            res.writeHead(status, ur.headers);
            ur.pipe(res);
            ur.on("error", () => res.destroy());
          },
        );
        up.on("error", (e: NodeJS.ErrnoException) => {
          if (hungUp) return;
          // Nothing reached the kernel on a refused connection, so resending is safe; a read (GET) cut before its answer
          // began (the kernel died mid-request) is resent too, since reading twice changes nothing.
          const cut = !res.headersSent && (e.code === "ECONNRESET" || e.code === "EPIPE");
          if ((e.code === "ECONNREFUSED" || (cut && req.method === "GET")) && resend(`the kernel refused the connection (${e.code})`)) return;
          if (cut && req.method !== "GET") return restarting();
          fail(res, 502, "kernel_unreachable", `the kernel is unreachable (${e.message})`);
        });
        up.end(body);
      };
      send();
    });
  });
}
