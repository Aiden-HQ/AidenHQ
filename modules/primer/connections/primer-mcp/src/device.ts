// Connect mode's sign-in: the standard OAuth device grant (RFC 8628). Primer publishes no fixed public client
// id, so the connector registers one per Primer once (POST /oauth/register) and keeps its id in the state dir.
// Both the device endpoint and the registration endpoint come from the authorization server's metadata, with
// Primer's documented paths as the fallback; both are resolved on the first sign-in, never at startup.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { publicFetch } from "@aidenhq/sdk/vendor/oauth";

export const DEVICE_SCOPES = ["read", "write", "share"] as const;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_FILE = "primer-oauth-client.json";
const Client = z.object({ issuer: z.string(), client_id: z.string().min(1) });
const Metadata = z.looseObject({
  issuer: z.string().optional(),
  device_authorization_endpoint: z.string().optional(),
  registration_endpoint: z.string().optional(),
});

interface Endpoints { device: string; register: string }

const secure = (u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const url = new URL(u);
  return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
};

/** Primer's device and registration endpoints: the authorization server's metadata, else its documented paths.
 * Metadata that doesn't name this issuer, or an endpoint that is absent or not https, falls back to the vendor's
 * own origin. */
async function discover(issuer: string, fetchImpl: typeof fetch): Promise<Endpoints> {
  const fallback = { device: `${issuer}/oauth/device_authorization`, register: `${issuer}/oauth/register` };
  try {
    const r = await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return fallback;
    const p = Metadata.safeParse(await r.json());
    if (!p.success || (p.data.issuer !== undefined && p.data.issuer.replace(/\/$/, "") !== issuer)) return fallback;
    const device = p.data.device_authorization_endpoint, register = p.data.registration_endpoint;
    return {
      device: device && secure(device) ? device : fallback.device,
      register: register && secure(register) ? register : fallback.register,
    };
  } catch {
    return fallback;
  }
}

function save(dir: string, value: { issuer: string; client_id: string }): void {
  const file = join(dir, CLIENT_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

function cached(dir: string, issuer: string): string | undefined {
  const file = join(dir, CLIENT_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const p = Client.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return p.success && p.data.issuer === issuer ? p.data.client_id : undefined;
  } catch {
    return undefined;
  }
}

/** Primer's cached connector client for this issuer, else one registered now. A failed registration is not
 * cached, so the next Connect retries it; concurrent first sign-ins share one registration. */
export function clientId(issuer: string, stateDir: string, register: () => Promise<string>, fetchImpl: typeof fetch = publicFetch): () => Promise<string> {
  let pending: Promise<string> | undefined;
  const resolve = async (): Promise<string> => {
    const had = cached(stateDir, issuer);
    if (had) return had;
    const href = await register();
    const r = await fetchImpl(href, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_name: "AidenHQ", grant_types: [DEVICE_GRANT, "refresh_token"], token_endpoint_auth_method: "none" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`Primer refused to register the connector (${r.status})`);
    const p = z.looseObject({ client_id: z.string().min(1) }).safeParse(await r.json());
    if (!p.success) throw new Error("Primer's client registration answered no client_id");
    save(stateDir, { issuer, client_id: p.data.client_id });
    return p.data.client_id;
  };
  return () => {
    pending ??= resolve().catch((e) => {
      pending = undefined;
      throw e;
    });
    return pending;
  };
}

export interface PrimerDevice {
  endpoint: (issuer: string) => Promise<string>;
  client_id: (issuer: string) => Promise<string>;
  scopes: string[];
}

/** Connect mode's device-grant configuration (the SDK's oauth device option). Nothing is fetched until the
 * owner's first Connect, so a primer-mcp that starts before its Primer isn't held up or failed by it. */
export function primerDevice(stateDir: string, fetchImpl: typeof fetch = publicFetch): PrimerDevice {
  // The SDK's discovery names the issuer it polls the token at; every endpoint and client below is that issuer's, even
  // when an MCP resource names a separate authorization server.
  const found = new Map<string, Promise<Endpoints>>();
  const endpoints = (issuer: string): Promise<Endpoints> => {
    let p = found.get(issuer);
    if (!p) {
      p = discover(issuer, fetchImpl).catch((e) => {
        found.delete(issuer);
        throw e;
      });
      found.set(issuer, p);
    }
    return p;
  };
  const clients = new Map<string, () => Promise<string>>();
  const clientFor = (issuer: string): Promise<string> => {
    let c = clients.get(issuer);
    if (!c) {
      c = clientId(issuer, stateDir, () => endpoints(issuer).then((e) => e.register), fetchImpl);
      clients.set(issuer, c);
    }
    return c();
  };
  return {
    endpoint: (issuer) => endpoints(issuer).then((e) => e.device),
    client_id: clientFor,
    scopes: [...DEVICE_SCOPES],
  };
}
