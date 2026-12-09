// Connect mode's sign-in: the standard OAuth device grant (RFC 8628). Primer publishes no fixed public client
// id, so the connector registers one per Primer once (POST /oauth/register) and keeps its id in the state dir.
// Both the device endpoint and the registration endpoint come from the authorization server's metadata, with
// Primer's documented paths as the fallback; both are resolved on the first sign-in, never at startup.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { publicFetch, SignInError } from "@aidenhq/sdk/vendor/oauth";

export const DEVICE_SCOPES = ["read", "write", "share"] as const;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_FILE = "primer-oauth-client.json";
const Client = z.object({ issuer: z.string(), client_id: z.string().min(1) });
const Metadata = z.looseObject({
  issuer: z.string().optional(),
  device_authorization_endpoint: z.string().optional(),
  registration_endpoint: z.string().optional(),
  grant_types_supported: z.array(z.string()).optional(),
});

interface Endpoints { device: string; register: string }

const secure = (u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const url = new URL(u);
  return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
};

const bare = (u: string): string => u.replace(/\/$/, "");
const sameIssuer = (a: string, b: string): boolean => {
  try { return bare(new URL(a).href) === bare(new URL(b).href); } catch { return bare(a) === bare(b); }
};

/** Primer's device and registration endpoints: the authorization server's metadata, else its documented paths.
 * RFC 8414 §3.1 puts an issuer's path after `.well-known/oauth-authorization-server`, so an issuer such as
 * `https://example.com/tenant` is asked at `https://example.com/.well-known/oauth-authorization-server/tenant`
 * (the same URLs the SDK's own discovery tries). Metadata that doesn't name this issuer, or an endpoint that is
 * absent or not https, falls back to the vendor's own origin. */
async function discover(issuer: string, fetchImpl: typeof fetch): Promise<Endpoints> {
  const base = bare(issuer);
  const fallback = { device: `${base}/oauth/device_authorization`, register: `${base}/oauth/register` };
  let is: URL;
  try { is = new URL(issuer); } catch { return fallback; }
  const path = is.pathname.replace(/\/$/, "");
  const metadata = [
    `${is.origin}/.well-known/oauth-authorization-server${path}`,
    `${is.origin}${path}/.well-known/openid-configuration`,
    `${is.origin}/.well-known/oauth-authorization-server`,
  ];
  // A server that publishes its grants and leaves ours out cannot issue a device code: say that plainly, before a
  // registration or token request would answer a bare 400. One whose metadata is absent may still serve the documented path.
  let unsupported: string | undefined;
  for (const u of metadata) {
    try {
      const r = await fetchImpl(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) continue;
      const p = Metadata.safeParse(await r.json());
      if (!p.success || (p.data.issuer !== undefined && !sameIssuer(p.data.issuer, issuer))) continue;
      const device = p.data.device_authorization_endpoint, register = p.data.registration_endpoint;
      if (!device && p.data.grant_types_supported && !p.data.grant_types_supported.includes(DEVICE_GRANT)) {
        unsupported = `Primer at ${base} does not support the device sign-in grant yet (its OAuth metadata names ${p.data.grant_types_supported.join(", ") || "no grants"}); upgrade Primer to a release with RFC 8628 device authorization`;
        continue;
      }
      return {
        device: device && secure(device) ? device : fallback.device,
        register: register && secure(register) ? register : fallback.register,
      };
    } catch {
      // That URL didn't answer: try the next metadata location, then Primer's documented paths.
    }
  }
  if (unsupported) throw new SignInError(unsupported);
  return fallback;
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
    if (!r.ok) {
      const body = z.looseObject({ error: z.string().optional(), error_description: z.string().optional() }).safeParse(await r.json().catch(() => ({})));
      const said = body.success ? (body.data.error_description ?? body.data.error ?? "") : "";
      // Primer's current registration refuses a device client (it needs redirect_uris and names auth-code only): an owner on
      // that server is told to upgrade it, rather than left with a bare 400.
      if (r.status === 400 && /redirect_uris|grant_type/i.test(said)) {
        throw new SignInError(`Primer at ${bare(issuer)} does not support the device sign-in grant yet (registration: ${said.slice(0, 200)}); upgrade Primer to a release with RFC 8628 device authorization`);
      }
      throw new Error(`Primer refused to register the connector (${r.status})`);
    }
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
