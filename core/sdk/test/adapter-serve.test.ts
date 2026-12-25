import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, test } from "bun:test";
import { adapterBearer, serveAdapter } from "../src/adapter-serve.ts";

test("an adapter serves /healthz open, and /mcp only behind the kernel's bearer, one server per request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-serve-"));
  writeFileSync(join(dir, "adapter_chat-live_key"), "k3y\n");
  process.env.SECRETS_DIR = dir;
  expect(() => adapterBearer("other-live")).toThrow("adapter_other-live_key is missing");
  let built = 0;
  const http = serveAdapter({ name: "t", bearer: adapterBearer("chat-live"), port: 0, close: async () => undefined, build: () => (built++, new McpServer({ name: "t", version: "0" })) });
  await new Promise((r) => http.once("listening", r));
  try {
    const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/mcp`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/other`, { headers: { authorization: "Bearer k3y" } })).status).toBe(404);
    expect(built).toBe(0);
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c", version: "0" } } };
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer k3y", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(init) });
    expect(r.status).toBe(200);
    expect(built).toBe(1);
  } finally {
    http.close();
    delete process.env.SECRETS_DIR;
  }
});

test("an adapter exits on SIGTERM as soon as its close ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-serve-"));
  writeFileSync(join(dir, "adapter_chat-live_key"), "k3y\n");
  const src = join(import.meta.dir, "../src/adapter-serve.ts");
  const code = `import { serveAdapter } from ${JSON.stringify(src)}; import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; serveAdapter({ name: "t", bearer: "k", port: 0, close: async () => undefined, build: () => new McpServer({ name: "t", version: "0" }) });`;
  const p = Bun.spawn(["bun", "-e", code], { cwd: join(import.meta.dir, ".."), env: { ...process.env, SECRETS_DIR: dir }, stdout: "pipe", stderr: "pipe" });
  try {
    const reader = p.stdout.getReader();
    let seen = "";
    while (!seen.includes("listening")) {
      const r = await reader.read();
      if (r.done) throw new Error(`the adapter exited before it listened (${await p.exited}): ${await new Response(p.stderr).text()}`);
      seen += new TextDecoder().decode(r.value);
    }
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
  } finally {
    p.kill("SIGKILL");
  }
});
