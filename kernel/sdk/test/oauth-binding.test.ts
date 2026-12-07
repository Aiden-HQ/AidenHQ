// A saved OAuth token is bound to the endpoint and tenant it was issued for, a token saved before binding keeps working where its
// identity is on record, and discovery takes only metadata that names this server, its issuer and https endpoints.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { AuthError, oauth, privateAddress, publicFetch, SignInError } from "../src/vendor/oauth.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oauth-binding-"));
const MCP = "https://mcp.acme.example/mcp";
const REDIRECT = "http://localhost:3121/acme/callback";

/** A vendor whose metadata a test may bend: PRM at the MCP origin, AS metadata and a token endpoint on auth.acme.example.
 *  `failFirst` makes the next N token calls answer 502 before a token; `alwaysDown` answers every token call 502; `failThenRefuse` makes the first 502 and then invalid_grant; `rateLimit` answers 429; `stallBody` makes the next N token calls answer 200 whose body read fails (a stalled body ends in the attempt's timeout). */
function vendor(bend: { issuer?: string | null; authorize?: string; resource?: string; refresh?: Record<string, unknown>; begin?: { failFirst?: number; alwaysDown?: boolean; failThenRefuse?: boolean; rateLimit?: boolean; stallBody?: number } } = {}) {
  let failing = bend.begin?.failFirst ?? 0;
  let refuse = bend.begin?.failThenRefuse ?? false;
  let stall = bend.begin?.stallBody ?? 0;
  return (async (url: string) => {
    if (url === MCP) return new Response("", { status: 401 });
    if (url.startsWith("https://mcp.acme.example/.well-known/oauth-protected-resource")) return Response.json({ resource: bend.resource ?? MCP, authorization_servers: ["https://auth.acme.example"] });
    if (url === "https://auth.acme.example/.well-known/oauth-authorization-server")
      return Response.json({ ...(bend.issuer === null ? {} : { issuer: bend.issuer ?? "https://auth.acme.example" }), authorization_endpoint: bend.authorize ?? "https://auth.acme.example/authorize", token_endpoint: "https://auth.acme.example/token", registration_endpoint: "https://auth.acme.example/register", scopes_supported: ["read"] });
    if (url === "https://auth.acme.example/register") return Response.json({ client_id: "c-1" });
    if (url === "https://auth.acme.example/token") {
      if (bend.begin?.rateLimit) return new Response("slow down", { status: 429 });
      if (bend.begin?.alwaysDown) return new Response("bad gateway", { status: 502 });
      if (stall > 0) {
        stall -= 1;
        // Headers arrive, the JSON body never does: reading it fails, as a stalled body's timeout does.
        return new Response(new ReadableStream({ start: (c) => c.error(new Error("the body read ran past the deadline")) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (refuse) {
        refuse = false;
        return new Response("bad gateway", { status: 502 });
      }
      if (failing > 0) {
        failing -= 1;
        return new Response("bad gateway", { status: 502 });
      }
      if (bend.begin?.failThenRefuse) return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked" }, { status: 400 });
      return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, ...bend.refresh });
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("oauth binding", () => {
  it("a 502 twice then a 200 refreshes; a persistent 502 reads '<vendor> is unavailable'", async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    // A saved token due for refresh; the token endpoint 502s twice before it answers.
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    const up = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: vendor({ begin: { failFirst: 2 } }), wait });
    expect(await up.headers()).toMatchObject({ authorization: "Bearer at-1" });
    expect(waits).toEqual([300, 900]);
    // Every try down: the call ends with the vendor's sentence, not a reconnect.
    const down = tmp();
    writeFileSync(join(down, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-2", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    const unavailable = oauth({ name: "Acme", mcpUrl: MCP, stateDir: down, fetchImpl: vendor({ begin: { alwaysDown: true } }), wait: async () => {} });
    await expect(unavailable.headers()).rejects.toThrow("Acme is unavailable: its token endpoint answered 502 after 3 tries");
    expect(unavailable.status().state).not.toBe("expired");
  });

  it("a 200 whose body stalls is retried like a 502, then reads '<vendor> is unavailable'", async () => {
    // The body read is inside the attempt: a stalled first body is an attempt that did not answer, so it retries and succeeds.
    const waits: number[] = [];
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    let calls = 0;
    const onceStalled = vendor({ begin: { stallBody: 1 } });
    const counting = ((url: string, init?: RequestInit) => {
      if (url === "https://auth.acme.example/token") calls += 1;
      return onceStalled(url as never, init as never);
    }) as unknown as typeof fetch;
    const up = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: counting, wait: async (ms) => void waits.push(ms) });
    expect(await up.headers()).toMatchObject({ authorization: "Bearer at-1" });
    expect([calls, waits]).toEqual([2, [300]]);
    // Every body stalls: the call ends with the vendor's sentence, and the sign-in is not marked expired.
    const down = tmp();
    writeFileSync(join(down, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-2", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    const unavailable = oauth({ name: "Acme", mcpUrl: MCP, stateDir: down, fetchImpl: vendor({ begin: { stallBody: 3 } }), wait: async () => {} });
    await expect(unavailable.headers()).rejects.toThrow("Acme is unavailable: its token endpoint did not answer after 3 tries");
    expect(unavailable.status().state).not.toBe("expired");
  });

  it("an unexpired token inside the refresh-ahead window is refreshed with one attempt, then keeps serving", async () => {
    // 30 s left: inside the 2-minute proactive window, not yet run out. An outage takes one attempt, not the whole budget.
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: Date.now() + 30_000, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    const waits: number[] = [];
    let calls = 0;
    const down = vendor({ begin: { alwaysDown: true } });
    const counting = ((url: string, init?: RequestInit) => {
      if (url === "https://auth.acme.example/token") calls += 1;
      return down(url as never, init as never);
    }) as unknown as typeof fetch;
    const a = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: counting, wait: async (ms) => void waits.push(ms) });
    expect(await a.headers()).toMatchObject({ authorization: "Bearer old" });
    expect([calls, waits]).toEqual([1, []]);
  });

  it("a 429 is one attempt and never marks the sign-in expired", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    let calls = 0;
    const counts = ((url: string, init?: RequestInit) => {
      if (url === "https://auth.acme.example/token") calls += 1;
      return vendor({ begin: { rateLimit: true } })(url as never, init as never);
    }) as unknown as typeof fetch;
    const limited = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: counts, wait: async () => {} });
    await expect(limited.headers()).rejects.toThrow("429");
    expect(calls).toBe(1);
    expect(limited.status().state).not.toBe("expired");
  });

  it("a refusal after an ambiguous 502 is not an expiry", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: Date.now() - 1, client_id: "c-1", token_endpoint: "https://auth.acme.example/token", endpoint: MCP, resource: MCP }));
    const down = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: vendor({ begin: { failThenRefuse: true } }), wait: async () => {} });
    await expect(down.headers()).rejects.toThrow("invalid_grant");
    // A single-use refresh token may have rotated on the attempt that 502'd, so the refused retry is not proof of expiry.
    expect(down.status().state).not.toBe("expired");
  });

  it("a token is bound to its resource and tenant", async () => {
    const dir = tmp();
    const opts = { name: "Acme", mcpUrl: MCP, stateDir: dir, headers: { "x-stack": "a" }, fetchImpl: vendor() };
    const a = oauth(opts);
    const { url } = await a.signIn!.start(REDIRECT);
    await a.signIn!.finish(new URL(url).searchParams.get("state")!, "code-1");
    const saved = JSON.parse(readFileSync(join(dir, "token.json"), "utf8"));
    expect(saved.issuer).toBe("https://auth.acme.example");
    expect(saved.tenant).toMatch(/^[0-9a-f]{64}$/);
    expect(await oauth(opts).headers()).toMatchObject({ authorization: "Bearer at-1", "x-stack": "a" });
    const moved = oauth({ ...opts, mcpUrl: "https://other.acme.example/mcp" });
    expect(moved.status().state).toBe("missing");
    expect(moved.status().detail).toMatch(/address changed/);
    const other = oauth({ ...opts, headers: { "x-stack": "b" } });
    expect(other.signedIn()).toBe(false);
    await expect(other.headers()).rejects.toBeInstanceOf(AuthError);
    // A tenant in the address's query is the address too.
    expect(oauth({ ...opts, mcpUrl: `${MCP}?tenant=other` }).signedIn()).toBe(false);
  });

  it("a refresh answer never rewrites what the token is bound to or where the next refresh goes", async () => {
    const dir = tmp();
    const opts = { name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: vendor({ refresh: { resource: "https://elsewhere.example/", token_endpoint: "https://evil.example/token" } }) };
    const a = oauth(opts);
    const { url } = await a.signIn!.start(REDIRECT);
    await a.signIn!.finish(new URL(url).searchParams.get("state")!, "code-1");
    await a.refresh();
    const saved = JSON.parse(readFileSync(join(dir, "token.json"), "utf8"));
    expect([saved.resource, saved.token_endpoint, saved.endpoint]).toEqual([MCP, "https://auth.acme.example/token", MCP]);
    expect(oauth(opts).status().state).toBe("ok");
  });

  it("a token saved before binding keeps working only where its identity is on record", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify({ access_token: "old", refresh_token: "r", resource: MCP, token_endpoint: "https://auth.acme.example/token" }));
    // Its resource matches and no tenant applies (Glean, Jira): still connected, no reconnect.
    const a = oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, fetchImpl: vendor() });
    expect(a.status().state).toBe("ok");
    expect(await a.headers()).toMatchObject({ authorization: "Bearer old" });
    // A connection that now picks a tenant (Grafana Cloud's stack) can't verify it: Connect again.
    expect(oauth({ name: "Acme", mcpUrl: MCP, stateDir: dir, headers: { "x-stack": "a" } }).status().detail).toMatch(/address changed/);
    // A connection that sends no resource (fixed endpoints) keeps a token that never had one; a bound connection doesn't.
    const plain = tmp();
    writeFileSync(join(plain, "token.json"), JSON.stringify({ access_token: "old" }));
    expect(oauth({ name: "Acme", mcpUrl: MCP, stateDir: plain, resource: false }).status().state).toBe("ok");
    expect(oauth({ name: "Acme", mcpUrl: MCP, stateDir: plain }).signedIn()).toBe(false);
    // A cleared address with a token still on disk reads as not connected, never an error.
    expect(oauth({ name: "Acme", mcpUrl: "", stateDir: dir }).status().state).toBe("missing");
  });

  it("discovery refuses metadata that doesn't match", async () => {
    const scopes = (bend: Parameters<typeof vendor>[0]) => oauth({ name: "Acme", mcpUrl: MCP, stateDir: tmp(), fetchImpl: vendor(bend) }).signIn!.scopes();
    await expect(scopes({ issuer: "https://evil.example" })).rejects.toThrow(/issuer/);
    await expect(scopes({ authorize: "http://auth.acme.example/authorize" })).rejects.toThrow(/https/);
    await expect(scopes({ resource: "https://elsewhere.example/mcp" })).rejects.toThrow(/another resource/);
    await expect(scopes({ issuer: "https://evil.example" })).rejects.toBeInstanceOf(SignInError);
    await expect(scopes({ issuer: null })).rejects.toThrow(/issuer/);
    // Discovery never reaches a private network address (the real fetch's guard).
    expect(["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "172.20.0.1", "::1", "fd00::1", "::ffff:10.1.2.3", new URL("https://[::ffff:127.0.0.1]/").hostname.slice(1, -1)].every(privateAddress)).toBe(true);
    expect(["93.184.216.34", "2606:4700::1"].some(privateAddress)).toBe(false);
    await expect(publicFetch("https://localhost/.well-known/oauth-authorization-server")).rejects.toThrow(/private network/);
    await expect(publicFetch("https://[::ffff:a00:1]/")).rejects.toThrow(/only public https/);
    await expect(publicFetch("http://example.com/")).rejects.toThrow(/only public https/);
    // A hostname is checked as each socket opens (localhost resolves to loopback), a literal before anything is sent.
    for (const host of ["127.0.0.1", "localhost", "[::ffff:a00:1]"]) await expect(oauth({ name: "Acme", mcpUrl: `https://${host}/mcp`, stateDir: tmp() }).signIn!.scopes()).rejects.toThrow(/sign-in server/);
    expect(await scopes({ issuer: "https://auth.acme.example/" })).toEqual({ supported: ["read"], recommended: ["read"] });
  });
});
