import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { boxServer } from "../../launcher/forward.ts";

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
