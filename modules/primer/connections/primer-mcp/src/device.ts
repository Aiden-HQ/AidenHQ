// Connect mode's sign-in: the OAuth device grant (RFC 8628), with one client registered per Primer and cached.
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
interface Discovery { endpoints: Endpoints; cacheable: boolean }

const secure = (u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const url = new URL(u);
  return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
};

const bare = (u: string): string => u.replace(/\/$/, "");
const sameIssuer = (a: string, b: string): boolean => {
  try { return bare(new URL(a).href) === bare(new URL(b).href); } catch { return bare(a) === bare(b); }
};

/** Primer's device and registration endpoints: the server's RFC 8414 metadata (path-aware), else its documented paths. */
async function discover(issuer: string, fetchImpl: typeof fetch): Promise<Discovery> {
  const base = bare(issuer);
  const fallback = { device: `${base}/oauth/device_authorization`, register: `${base}/oauth/register` };
  let is: URL;
  try { is = new URL(issuer); } catch { return { endpoints: fallback, cacheable: true }; }
  const path = is.pathname.replace(/\/$/, "");
  const metadata = [
    `${is.origin}/.well-known/oauth-authorization-server${path}`,
    `${is.origin}${path}/.well-known/openid-configuration`,
    `${is.origin}/.well-known/oauth-authorization-server`,
  ];
  // A server that publishes its grants and omits ours cannot issue a device code: say why before a bare 400.
  let unsupported: string | undefined;
  let transient = false;
  for (const u of metadata) {
    try {
      const r = await fetchImpl(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) { if (r.status === 429 || r.status >= 500) transient = true; continue; }
      const p = Metadata.safeParse(await r.json());
      if (!p.success || (p.data.issuer !== undefined && !sameIssuer(p.data.issuer, issuer))) continue;
      const device = p.data.device_authorization_endpoint, register = p.data.registration_endpoint;
      if (!device && p.data.grant_types_supported && !p.data.grant_types_supported.includes(DEVICE_GRANT)) {
        unsupported = `Primer at ${base} does not support the device sign-in grant yet (its OAuth metadata names ${p.data.grant_types_supported.join(", ") || "no grants"}); upgrade Primer to a release with RFC 8628 device authorization`;
        continue;
      }
      return { endpoints: {
        device: device && secure(device) ? device : fallback.device,
        register: register && secure(register) ? register : fallback.register,
      }, cacheable: true };
    } catch {
      transient = true;
      // That URL didn't answer: try the next metadata location, then the documented paths.
    }
  }
  if (unsupported) throw new SignInError(unsupported);
  return { endpoints: fallback, cacheable: !transient };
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

/** Primer's cached connector client for this issuer, else one registered now (a refusal is not cached). */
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
      // Primer's current registration names auth-code only: tell the owner to upgrade rather than show a bare 400.
      if (r.status === 400 && /redirect_uris|grant_type/i.test(said)) {
        throw new SignInError(`Primer at ${bare(issuer)} does not support the device sign-in grant yet (registration: ${said.slice(0, 200)}); upgrade Primer to a release with RFC 8628 device authorization`);
      }
      throw new Error(`Primer refused to register the connector (${r.status})`);
    }
    const p = z.looseObject({ client_id: z.string().min(1) }).safeParse(await r.json());
    if (!p.success) throw new Error("Primer's client registration answered no client_id");
    // A state dir that can't be written must not fail the sign-in; the client stays cached in memory for this process.
    try { save(stateDir, { issuer, client_id: p.data.client_id }); } catch { /* register again after a restart */ }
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

/** Connect's device-grant configuration: nothing is fetched until the owner's first Connect. */
export function primerDevice(stateDir: string, fetchImpl: typeof fetch = publicFetch): PrimerDevice {
  // The SDK names the issuer it polls; every endpoint and client here is that issuer's, even behind a separate MCP origin.
  const found = new Map<string, Promise<Endpoints>>();
  const endpoints = (issuer: string): Promise<Endpoints> => {
    let p = found.get(issuer);
    if (!p) {
      p = discover(issuer, fetchImpl).then((d) => {
        if (!d.cacheable) found.delete(issuer);
        return d.endpoints;
      }).catch((e) => {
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
