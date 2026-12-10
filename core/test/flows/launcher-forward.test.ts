import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { boxServer } from "../../launcher/forward.ts";
import { KERNEL_ANSWER } from "../../launcher/protocol.ts";

// The box-side forwarder against a kernel that dies mid-request: a read is sent again, a write never is.
const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
const listen = async (s: http.Server) => {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

test("a read cut before its answer is sent again; a cut write is not", async () => {
  const seen: string[] = [];
  // The kernel drops each route's first request without answering (as a killed kernel does), then answers.
  const kernel = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (seen.filter((s) => s === `${req.method} ${req.url}`).length === 1) return void req.socket.destroy();
    res.end("ok");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "k", retryMs: 20 }));
  const read = await fetch(`http://127.0.0.1:${box}/git/local/demo/bundle`);
  expect([read.status, await read.text()]).toEqual([200, "ok"]);
  const write = await fetch(`http://127.0.0.1:${box}/api/v1/responses`, { method: "POST", body: "{}" });
  expect(write.status).toBe(502);
  expect(seen).toEqual(["GET /sandbox/git/local/demo/bundle", "GET /sandbox/git/local/demo/bundle", "POST /sandbox/api/v1/responses"]);
});

test("the git token route passes as a write: sent once, with the bearer", async () => {
  const seen: { line: string; auth: string | undefined }[] = [];
  const kernel = http.createServer((req, res) => {
    seen.push({ line: `${req.method} ${req.url}`, auth: req.headers.authorization });
    res.end("{}");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "k", retryMs: 20 }));
  const r = await fetch(`http://127.0.0.1:${box}/git-token`, { method: "POST", headers: { authorization: "Bearer t" }, body: '{"repo":"acme/app"}' });
  expect(r.status).toBe(200);
  expect(seen).toEqual([{ line: "POST /sandbox/git-token", auth: "Bearer t" }]);
  expect((await fetch(`http://127.0.0.1:${box}/git-token`)).status).toBe(404);
});

test("a box's browser at <app>.app-session.localhost reaches the kernel's relay read-only, with its cookies and nothing AidenHQ-named", async () => {
  const seen: { method: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
  const kernel = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "theme=dark" }).end("<h1>app</h1>");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "launcher-key" }));
  // fetch can't set Host: a raw request names the app's host as Chrome would.
  const ask = (method: string, host: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((ok, no) => {
      const r = http.request({ host: "127.0.0.1", port: box, method, path, headers: { host, ...headers } }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => ok({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      r.on("error", no);
      r.end(method === "POST" ? "{}" : undefined);
    });
  const r = await ask("GET", `roadmap.app-session.localhost:${box}`, "/plans?week=2", { cookie: "aidenhq-app-session=t; theme=light", authorization: "Bearer box-token", "x-aidenhq-launcher": "forged", "x-aidenhq-identity": "forged", accept: "text/html" });
  expect([r.status, r.body, r.headers["set-cookie"]]).toEqual([200, "<h1>app</h1>", ["theme=dark"]]);
  expect(seen[0]?.method).toBe("GET");
  expect(seen[0]?.url).toBe("/sandbox/app-session/roadmap/plans?week=2");
  // The launcher's own key, the browser's cookies and headers; never the box's bearer or a header the box named AidenHQ.
  expect(seen[0]?.headers).toMatchObject({ "x-aidenhq-launcher": "launcher-key", cookie: "aidenhq-app-session=t; theme=light", accept: "text/html" });
  expect(seen[0]?.headers.authorization).toBeUndefined();
  expect(seen[0]?.headers["x-aidenhq-identity"]).toBeUndefined();
  expect((await ask("HEAD", "roadmap.app-session.localhost", "/")).status).toBe(200);
  // A write never leaves the box listener; a host that isn't an app's is the ordinary routes' (none here).
  expect((await ask("POST", "roadmap.app-session.localhost", "/x")).status).toBe(405);
  expect((await ask("GET", "Roadmap.evil.localhost", "/")).status).toBe(404);
  expect(seen).toHaveLength(2);
});

test("while a proxy answers for a restarting kernel, a read is held until the kernel answers; a write is told to retry and never resent", async () => {
  const seen: string[] = [];
  let down = 3;
  // A proxy in front of the kernel: its own 502 (no kernel header) while the kernel is down, then the kernel's answers.
  const proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === "/sandbox/git-token") return void res.writeHead(502, { [KERNEL_ANSWER]: "1" }).end("the kernel's own 502");
    if (down-- > 0) return void res.writeHead(502).end();
    res.writeHead(200, { [KERNEL_ANSWER]: "1" }).end("ok");
  });
  const port = await listen(proxy);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${port}`, key: "k", retryMs: 10 }));
  const read = await fetch(`http://127.0.0.1:${box}/input`);
  expect([read.status, await read.text()]).toEqual([200, "ok"]);
  expect(seen.filter((s) => s === "GET /sandbox/input")).toHaveLength(4);
  down = 1;
  const write = await fetch(`http://127.0.0.1:${box}/api/v1/responses`, { method: "POST", body: "{}" });
  expect(write.status).toBe(503);
  expect(write.headers.get("retry-after")).toBe("5");
  expect(await write.json()).toMatchObject({ error: { type: "kernel_unreachable" } });
  expect(seen.filter((s) => s === "POST /sandbox/api/v1/responses")).toHaveLength(1);
  // The kernel's own 502 is its answer: passed on as it is.
  const own = await fetch(`http://127.0.0.1:${box}/git-token`, { method: "POST", body: "{}" });
  expect([own.status, await own.text()]).toEqual([502, "the kernel's own 502"]);
  expect(seen.filter((s) => s === "POST /sandbox/git-token")).toHaveLength(1);
});
