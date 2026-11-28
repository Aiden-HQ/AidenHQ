import { expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHubApp } from "../src/github-app.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

it("an anonymous refusal (the server's shared IP is spent) never blocks the App's own calls, and its lookup waits for the reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, anon = !(init.headers as Record<string, string>).authorization;
    calls.push(`${anon ? "anon" : "app"} ${path}`);
    if (anon) return json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
    return path === "/app" ? json(200, { id: 7, slug: "aiden" }) : json(200, { id: 5, permissions: {}, html_url: "", account: { login: "acme" } });
  }) as unknown as typeof fetch;
  try {
    const app = gitHubApp({ dir, fetchImpl });
    await expect(app.identity()).rejects.toThrow(/couldn't read its bot/);
    expect((await app.installed("acme/repo"))?.id).toBe(5);
    const before = calls.length;
    await expect(app.identity()).rejects.toThrow(/anonymous GitHub requests are rate limited until/);
    expect(calls.length).toBe(before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("GitHub rate-limiting the App's own JWT still blocks its calls until the reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const fetchImpl = (async () => json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) })) as unknown as typeof fetch;
  try {
    const app = gitHubApp({ dir, fetchImpl });
    await expect(app.installed("acme/repo")).rejects.toThrow(/403/);
    await expect(app.installed("acme/other")).rejects.toThrow(/rate limited until/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
