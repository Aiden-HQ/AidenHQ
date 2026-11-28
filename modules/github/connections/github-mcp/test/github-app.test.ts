import { expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHubApp } from "../src/github-app.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

it("an anonymous refusal (the server's shared IP is spent) never blocks the App: its bot is read as an installation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const calls: string[] = [];
  const reset = String(Math.floor(Date.now() / 1000) + 1800);
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, auth = (init.headers as Record<string, string>).authorization;
    calls.push(`${auth ? (auth === "Bearer ghs_app" ? "ghs" : "jwt") : "anon"} ${init.method} ${path}`);
    if (!auth) return json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset });
    if (path === "/app") return json(200, { id: 7, slug: "aiden" });
    if (path === "/app/installations") return json(200, [{ id: 5, permissions: {}, html_url: "", account: { login: "acme" } }]);
    if (path.startsWith("/app/installations/5/access_tokens")) return json(201, { token: "ghs_app", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    if (path.startsWith("/repos/acme/repo/installation")) return json(200, { id: 5, permissions: { contents: "write" }, html_url: "", account: { login: "acme" } });
    return json(200, { id: 99, login: "aiden[bot]" });
  }) as unknown as typeof fetch;
  try {
    let clock = Date.now();
    const app = gitHubApp({ dir, fetchImpl, now: () => clock });
    // The anonymous lookup is spent: identity() falls back to an installation token, so the bot is still read.
    expect(await app.identity()).toMatchObject({ login: "aiden[bot]", botId: 99 });
    expect(calls).toEqual(["jwt GET /app", "anon GET /users/aiden%5Bbot%5D", "jwt GET /app/installations", "jwt POST /app/installations/5/access_tokens", "ghs GET /users/aiden%5Bbot%5D"]);
    // After the 10 minute identity cache expires the anonymous lookup is still spent: identity() reads as the installation
    // (its cached token) and never the anonymous budget, so App writes (client.ts appActor) keep working until it resets.
    clock += 11 * 60_000;
    const before = calls.length;
    expect(await app.identity()).toMatchObject({ login: "aiden[bot]", botId: 99 });
    expect(calls.slice(before)).toEqual(["jwt GET /app", "ghs GET /users/aiden%5Bbot%5D"]);
    expect((await app.installed("acme/repo"))?.id).toBe(5);
    expect(await app.token(5)).toBe("ghs_app");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("a replaced App finds its own installation again, not the old App's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const seen: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, auth = (init.headers as Record<string, string>).authorization;
    seen.push(`${init.method} ${path}`);
    if (!auth) return json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
    if (path === "/app") return json(200, { id: 7, slug: "aiden" });
    if (path === "/app/installations") return json(200, [{ id: 5 }]);
    if (path.startsWith("/app/installations/5/access_tokens")) return json(201, { token: "ghs_app", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    return json(200, { id: 99, login: "aiden[bot]" });
  }) as unknown as typeof fetch;
  try {
    let clock = Date.now();
    const app = gitHubApp({ dir, fetchImpl, now: () => clock });
    expect(await app.identity()).toMatchObject({ botId: 99 });
    // The owner replaces the App (new id) without a restart; the identity cache and the cached installation go with it.
    writeFileSync(join(dir, "app_id"), "8");
    clock += 11 * 60_000;
    const before = seen.length;
    expect(await app.identity()).toMatchObject({ botId: 99 });
    expect(seen.slice(before).filter((c) => c.endsWith("/app/installations")).length).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("an installation that stops minting a token is replaced by another, not kept failing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  let listed = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, auth = (init.headers as Record<string, string>).authorization;
    if (!auth) return json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
    if (path === "/app") return json(200, { id: 7, slug: "aiden" });
    if (path === "/app/installations") { listed++; return json(200, [{ id: listed === 1 ? 5 : 6 }]); }
    // The fifth is gone by the time its token is minted; the sixth works.
    if (path.startsWith("/app/installations/5/access_tokens")) return json(404, { message: "Not Found" });
    if (path.startsWith("/app/installations/6/access_tokens")) return json(201, { token: "ghs_six", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    return json(200, { id: 99, login: "aiden[bot]" });
  }) as unknown as typeof fetch;
  try {
    let clock = Date.now();
    const app = gitHubApp({ dir, fetchImpl, now: () => clock });
    // The first listing names the gone installation, so it is dropped and the next one is found in the same read.
    expect(await app.identity()).toMatchObject({ botId: 99 });
    expect(listed).toBe(2);
    // After the identity cache expires the working installation is reused: no further listing.
    clock += 11 * 60_000;
    expect(await app.identity()).toMatchObject({ botId: 99 });
    expect(listed).toBe(2);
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
