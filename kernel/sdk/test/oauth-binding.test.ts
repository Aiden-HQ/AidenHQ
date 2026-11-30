// A saved OAuth token is bound to the endpoint and tenant it was issued for, a token saved before binding keeps working where its
// identity is on record, and discovery takes only metadata that names this server, its issuer and https endpoints.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { AuthError, oauth, SignInError } from "../src/vendor/oauth.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oauth-binding-"));
const MCP = "https://mcp.acme.example/mcp";
const REDIRECT = "http://localhost:3121/acme/callback";

/** A vendor whose metadata a test may bend: PRM at the MCP origin, AS metadata and a token endpoint on auth.acme.example. */
function vendor(bend: { issuer?: string; authorize?: string; resource?: string } = {}) {
  return (async (url: string) => {
    if (url === MCP) return new Response("", { status: 401 });
    if (url.startsWith("https://mcp.acme.example/.well-known/oauth-protected-resource")) return Response.json({ resource: bend.resource ?? MCP, authorization_servers: ["https://auth.acme.example"] });
    if (url === "https://auth.acme.example/.well-known/oauth-authorization-server")
      return Response.json({ issuer: bend.issuer ?? "https://auth.acme.example", authorization_endpoint: bend.authorize ?? "https://auth.acme.example/authorize", token_endpoint: "https://auth.acme.example/token", registration_endpoint: "https://auth.acme.example/register", scopes_supported: ["read"] });
    if (url === "https://auth.acme.example/register") return Response.json({ client_id: "c-1" });
    if (url === "https://auth.acme.example/token") return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 });
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("oauth binding", () => {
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
    // A cleared address with a token still on disk reads as not set up, never an error.
    expect(() => oauth({ name: "Acme", mcpUrl: "", stateDir: dir }).status()).not.toThrow();
  });

  it("discovery refuses metadata that doesn't match", async () => {
    const scopes = (bend: Parameters<typeof vendor>[0]) => oauth({ name: "Acme", mcpUrl: MCP, stateDir: tmp(), fetchImpl: vendor(bend) }).signIn!.scopes();
    await expect(scopes({ issuer: "https://evil.example" })).rejects.toThrow(/issuer/);
    await expect(scopes({ authorize: "http://auth.acme.example/authorize" })).rejects.toThrow(/https/);
    await expect(scopes({ resource: "https://elsewhere.example/mcp" })).rejects.toThrow(/another resource/);
    await expect(scopes({ issuer: "https://evil.example" })).rejects.toBeInstanceOf(SignInError);
    expect(await scopes({ issuer: "https://auth.acme.example/" })).toEqual({ supported: ["read"], recommended: ["read"] });
  });
});
