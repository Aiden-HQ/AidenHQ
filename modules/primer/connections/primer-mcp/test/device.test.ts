import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { DEVICE_SCOPES, clientId, primerDevice } from "../src/device.js";

const dir = () => mkdtempSync(join(tmpdir(), "primer-device-"));
const ISSUER = "https://primer.example.com";
const DEVICE = "https://primer.example.com/oauth/device_authorization";
const REGISTER = "https://primer.example.com/oauth/register";
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

interface Call { url: string; body?: Record<string, unknown> }

function vendor(bend: { metadata?: unknown | null; device?: string; register?: string; registerStatus?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) });
    if (url.includes("/.well-known/oauth-authorization-server")) {
      if (bend.metadata === null) return new Response("{}", { status: 404 });
      const u = new URL(url);
      // RFC 8414: an issuer's path follows the well-known segment.
      const issuer = u.origin + (u.pathname.split("/.well-known/oauth-authorization-server")[1] ?? "");
      return Response.json(bend.metadata ?? {
        issuer,
        device_authorization_endpoint: bend.device ?? `${issuer}/oauth/device_authorization`,
        registration_endpoint: bend.register ?? `${issuer}/oauth/register`,
        token_endpoint: `${issuer}/oauth/token`,
      });
    }
    if (url.endsWith("/oauth/register")) return Response.json({ client_id: "client-1" }, { status: bend.registerStatus ?? 201 });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch: fetchImpl };
}

describe("Primer's device sign-in configuration", () => {
  it("takes both endpoints from the authorization server's metadata and asks for read, write and share only", async () => {
    const { fetch } = vendor({
      device: "https://auth.primer.example.com/device",
      register: "https://auth.primer.example.com/register",
    });
    const d = primerDevice(dir(), fetch);
    expect(await d.endpoint(ISSUER)).toBe("https://auth.primer.example.com/device");
    expect(d.scopes).toEqual([...DEVICE_SCOPES]);
    expect(d.scopes).toEqual(["read", "write", "share"]);
  });

  it("registers the connector once, caches its client id, and makes no redirect allowlist", async () => {
    const home = dir();
    const { calls, fetch } = vendor();
    const d = primerDevice(home, fetch);
    expect(await d.client_id(ISSUER)).toBe("client-1");
    expect(await d.client_id(ISSUER)).toBe("client-1");
    const posts = calls.filter((c) => c.url === REGISTER);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ client_name: "AidenHQ", grant_types: [GRANT, "refresh_token"], token_endpoint_auth_method: "none" });
    const saved = JSON.parse(readFileSync(join(home, "primer-oauth-client.json"), "utf8"));
    expect(saved).toEqual({ issuer: "https://primer.example.com", client_id: "client-1" });
    expect(statSync(join(home, "primer-oauth-client.json")).mode & 0o777).toBe(0o600);
  });

  it("falls back to Primer's documented paths when metadata is absent or names an insecure endpoint", async () => {
    const missing = vendor({ metadata: null });
    expect(await primerDevice(dir(), missing.fetch).endpoint(ISSUER)).toBe(DEVICE);
    const insecure = vendor({ device: "http://evil.example.com/device", register: "http://evil.example.com/register" });
    const d = primerDevice(dir(), insecure.fetch);
    expect(await d.endpoint(ISSUER)).toBe(DEVICE);
    expect(await d.client_id(ISSUER)).toBe("client-1");
    expect(insecure.calls.filter((c) => c.url === REGISTER)).toHaveLength(1);
    // Metadata that names another issuer is not this Primer's, even over https.
    const foreign = vendor({ metadata: { issuer: "https://other.example.com", device_authorization_endpoint: "https://other.example.com/device", registration_endpoint: "https://other.example.com/register" } });
    const f = primerDevice(dir(), foreign.fetch);
    expect(await f.endpoint(ISSUER)).toBe(DEVICE);
    expect(await f.client_id(ISSUER)).toBe("client-1");
    expect(foreign.calls.filter((c) => c.url === REGISTER)).toHaveLength(1);
  });

  it("does not cache a fallback taken while metadata is down", async () => {
    let down = true;
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/.well-known/oauth-authorization-server")) {
        return down ? new Response("{}", { status: 503 }) : Response.json({ issuer: ISSUER, device_authorization_endpoint: "https://auth.primer.example.com/device", registration_endpoint: REGISTER });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const d = primerDevice(dir(), fetchImpl);
    expect(await d.endpoint(ISSUER)).toBe(DEVICE);
    down = false;
    expect(await d.endpoint(ISSUER)).toBe("https://auth.primer.example.com/device");
  });

  it("uses the issuer the SDK discovered, not the MCP origin", async () => {
    const auth = "https://auth.primer.example.com";
    const { calls, fetch } = vendor();
    const d = primerDevice(dir(), fetch);
    expect(await d.endpoint(auth)).toBe(`${auth}/oauth/device_authorization`);
    expect(await d.client_id(auth)).toBe("client-1");
    expect(calls.some((c) => c.url === `${auth}/.well-known/oauth-authorization-server`)).toBe(true);
    expect(calls.some((c) => c.url === `${auth}/oauth/register`)).toBe(true);
    expect(calls.some((c) => c.url === `${ISSUER}/.well-known/oauth-authorization-server`)).toBe(false);
  });

  it("finds an issuer's metadata when the issuer has a path (RFC 8414 puts the path after .well-known)", async () => {
    const issuer = "https://primer.example.com/tenant";
    const { calls, fetch } = vendor();
    const d = primerDevice(dir(), fetch);
    expect(await d.endpoint(issuer)).toBe(`${issuer}/oauth/device_authorization`);
    expect(await d.client_id(issuer)).toBe("client-1");
    expect(calls.some((c) => c.url === "https://primer.example.com/.well-known/oauth-authorization-server/tenant")).toBe(true);
    expect(calls.some((c) => c.url === `${issuer}/.well-known/oauth-authorization-server`)).toBe(false);
    expect(calls.some((c) => c.url === `${issuer}/oauth/register`)).toBe(true);
  });

  it("names the upgrade when Primer's metadata omits the device grant", async () => {
    const old = vendor({
      metadata: {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        registration_endpoint: REGISTER,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
      },
    });
    await expect(primerDevice(dir(), old.fetch).endpoint(ISSUER)).rejects.toThrow(/does not support the device sign-in grant.*RFC 8628/);
  });

  it("names the upgrade when Primer's registration refuses a device client", async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/.well-known/oauth-authorization-server")) {
        return Response.json({ issuer: ISSUER, device_authorization_endpoint: DEVICE, registration_endpoint: REGISTER, grant_types_supported: [GRANT, "refresh_token"] });
      }
      if (String(url) === REGISTER) {
        return Response.json({ error: "invalid_client_metadata", error_description: "grant_type not supported: urn:ietf:params:oauth:grant-type:device_code" }, { status: 400 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    await expect(primerDevice(dir(), fetchImpl).client_id(ISSUER)).rejects.toThrow(/does not support the device sign-in grant.*RFC 8628/);
  });

  it("shares one registration between concurrent first sign-ins and retries a failed one", async () => {
    const home = dir();
    let fail = 1;
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.endsWith("/.well-known/oauth-authorization-server")) return Response.json({ device_authorization_endpoint: DEVICE, registration_endpoint: REGISTER });
      if (url === REGISTER) return fail-- > 0 ? new Response("nope", { status: 503 }) : Response.json({ client_id: "client-2" });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const id = clientId("https://primer.example.com", home, async () => REGISTER, fetchImpl);
    await expect(id()).rejects.toThrow(/503/);
    // A failed registration is not cached: the next Connect retries it.
    expect(await id()).toBe("client-2");
    const [a, b] = await Promise.all([id(), id()]);
    expect([a, b]).toEqual(["client-2", "client-2"]);
    expect(calls.filter((u) => u === REGISTER)).toHaveLength(2);
  });

  it("signs in with a client it could not cache, without registering another", async () => {
    const { calls, fetch } = vendor();
    const id = clientId(ISSUER, join(tmpdir(), `primer-device-missing-${Date.now()}`), async () => REGISTER, fetch);
    expect(await id()).toBe("client-1");
    expect(await id()).toBe("client-1");
    expect(calls.filter((c) => c.url === REGISTER)).toHaveLength(1);
  });
});
