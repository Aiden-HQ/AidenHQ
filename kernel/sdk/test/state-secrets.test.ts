import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore } from "../src/vendor/oauth.ts";
import { saveState } from "../src/state-secrets.ts";

async function kernel(status: number) {
  const seen: { url?: string; auth?: string; body: string }[] = [];
  const s = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? { version: "3" } : { error: { message: "down" } }));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, close: () => s.close() };
}

test("saveState posts the text under the module's key and resolves with the committed version", async (t) => {
  const k = await kernel(200);
  t.after(k.close);
  assert.equal(await saveState("token.json", '{"a":1}', { url: k.url, key: "svc-key" }), "3");
  assert.deepEqual(k.seen, [{ url: "/v1/state/token.json", auth: "Bearer svc-key", body: '{"a":1}' }]);
  await assert.rejects(saveState("a/b", "x", { url: k.url, key: "svc-key" }), /one path segment/);
});

test("a refused or failed save rejects, and the token store keeps its old token", async (t) => {
  const k = await kernel(503);
  t.after(k.close);
  await assert.rejects(saveState("token.json", "{}", { url: k.url, key: "svc-key" }), /did not save token\.json \(503: down\)/);
  // The oauth token store writes through the kernel when the service has a key, and holds nothing the kernel did not persist.
  const prev = { url: process.env.AIDENHQ_KERNEL_URL, key: process.env.MCP_SERVICE_TOKEN_FILE };
  process.env.AIDENHQ_KERNEL_URL = k.url;
  const keyFile = join(mkdtempSync(join(tmpdir(), "state-key-")), "key");
  writeFileSync(keyFile, "svc-key\n");
  process.env.MCP_SERVICE_TOKEN_FILE = keyFile;
  t.after(() => { for (const [n, v] of [["AIDENHQ_KERNEL_URL", prev.url], ["MCP_SERVICE_TOKEN_FILE", prev.key]] as const) v === undefined ? delete process.env[n] : (process.env[n] = v); });
  const store = fileStore("/nonexistent/state/token.json");
  await assert.rejects(Promise.resolve(store.write({ access_token: "new" })), /did not save/);
  assert.equal(store.read(), undefined);
});

test("a saved token stays read until its file shows, and is dropped only once the file was there and is gone", async (t) => {
  const k = await kernel(200);
  t.after(k.close);
  const dir = mkdtempSync(join(tmpdir(), "sdk-store-"));
  const prev = { url: process.env.AIDENHQ_KERNEL_URL, key: process.env.MCP_SERVICE_TOKEN_FILE };
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, "svc-key\n");
  process.env.AIDENHQ_KERNEL_URL = k.url;
  process.env.MCP_SERVICE_TOKEN_FILE = keyFile;
  t.after(() => { for (const [n, v] of [["AIDENHQ_KERNEL_URL", prev.url], ["MCP_SERVICE_TOKEN_FILE", prev.key]] as const) v === undefined ? delete process.env[n] : (process.env[n] = v); });
  const path = join(dir, "token.json");
  const store = fileStore(path);
  await store.write({ access_token: "first" });
  assert.equal(store.read()?.access_token, "first", "the mount has not projected the file yet: still signed in");
  writeFileSync(path, JSON.stringify({ access_token: "first" }));
  assert.equal(store.read()?.access_token, "first");
  rmSync(path);
  assert.equal(store.read(), undefined, "the file was there and is gone: signed out");
});
