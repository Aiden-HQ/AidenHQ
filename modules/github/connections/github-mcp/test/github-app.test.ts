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

it("a suspended installation is skipped for a usable one, and the usable one is reused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  let listed = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, auth = (init.headers as Record<string, string>).authorization;
    if (!auth) return json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
    if (path === "/app") return json(200, { id: 7, slug: "aiden" });
    // The first listed installation is suspended and never mints a token; the second one works.
    if (path === "/app/installations") { listed++; return json(200, [{ id: 5 }, { id: 6 }]); }
    if (path.startsWith("/app/installations/5/access_tokens")) return json(403, { message: "This installation has been suspended" });
    if (path.startsWith("/app/installations/6/access_tokens")) return json(201, { token: "ghs_six", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    return json(200, { id: 99, login: "aiden[bot]" });
  }) as unknown as typeof fetch;
  try {
    let clock = Date.now();
    const app = gitHubApp({ dir, fetchImpl, now: () => clock });
    expect(await app.identity()).toMatchObject({ botId: 99 });
    expect(listed).toBe(1);
    // After the identity cache expires the working installation is reused: no further listing.
    clock += 11 * 60_000;
    expect(await app.identity()).toMatchObject({ botId: 99 });
    expect(listed).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("GitHub rate-limiting the App's own JWT still blocks its calls until the reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const fetchImpl = (async () => json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) })) as unknown as typeof fetch;
  try {
    const app = gitHubApp({ dir, fetchImpl });
    // A quota read as a 429: transient, so the kernel waits the reset out instead of holding the write as a 403 refusal.
    const first = await app.installed("acme/repo").catch((e) => e);
    expect(first.message).toMatch(/429/);
    expect(first.status).toBe(429);
    await expect(app.installed("acme/other")).rejects.toThrow(/rate limited until/);
    expect((await app.installed("acme/other").catch((e) => e)).status).toBe(429);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("GitHub's own 5xx (or no answer at all) keeps its transient status on the App error; a 404 stays the gone installation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const answer = (status: number) => (async (url: string, init: RequestInit) => (new URL(url).pathname === "/app"
    ? json(200, { id: 7, slug: "aiden" })
    : init.method === "POST"
      ? json(status, { message: "GitHub is sad" })
      : json(404, { message: "Not Found" }))) as unknown as typeof fetch;
  try {
    // A 503 minting the installation token is transient: the AppError carries the status.
    const down = gitHubApp({ dir, fetchImpl: answer(503) });
    const e1 = await down.token(5).catch((e) => e);
    expect(e1.message).toMatch(/GitHub said 503/);
    expect(e1.status).toBe(503);
    // No answer at all is transient too (503), never a local, permanent fault.
    const reset = gitHubApp({ dir, fetchImpl: (async () => { throw Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }); }) as unknown as typeof fetch });
    const e2 = await reset.token(5).catch((e) => e);
    expect(e2.message).toMatch(/didn't answer/);
    expect(e2.status).toBe(503);
    // A gone installation stays its own definite refusal.
    const gone = gitHubApp({ dir, fetchImpl: answer(404) });
    const e3 = await gone.token(5).catch((e) => e);
    expect(e3.message).toMatch(/is gone/);
    expect(e3.status).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("a rate limit still in effect is transient (429) whether it came as 403 or 429, and a body cut off after 200 headers is 503", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghapp-"));
  writeFileSync(join(dir, "app_id"), "7");
  writeFileSync(join(dir, "key.pem"), privateKey);
  const reset = String(Math.floor(Date.now() / 1000) + 1800);
  try {
    // 403 with the quota spent: the cooldown that follows is a 429, not a refusal.
    const quota = gitHubApp({ dir, fetchImpl: (async (url: string, init: RequestInit) => (new URL(url).pathname === "/app"
      ? json(200, { id: 7, slug: "aiden" })
      : json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }))) as unknown as typeof fetch });
    await quota.token(5).catch(() => undefined);
    const held = await quota.token(5).catch((e) => e);
    expect(held.message).toMatch(/rate limited until/);
    expect(held.status).toBe(429);
    // 429 from GitHub itself, likewise.
    const r429 = gitHubApp({ dir, fetchImpl: (async (url: string) => (new URL(url).pathname === "/app" ? json(200, { id: 7, slug: "aiden" }) : json(429, { message: "slow down" }))) as unknown as typeof fetch });
    expect((await r429.token(5).catch((e) => e)).status).toBe(429);
    // 200 headers, then the body read resets: transient (503), never an empty installation read as a refusal.
    const cut = gitHubApp({ dir, fetchImpl: (async (url: string) => (new URL(url).pathname === "/app"
      ? json(200, { id: 7, slug: "aiden" })
      : new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{\"id\":")); c.error(new TypeError("terminated")); } }), { status: 200 }))) as unknown as typeof fetch });
    const e = await cut.installed("acme/repo").catch((err) => err);
    expect(e.message).toMatch(/cut off/);
    expect(e.status).toBe(503);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
