import { z, type HostApi, type HttpRequest, type HttpResponse } from "@aidenhq/core-sdk";

// One organization refusing the owner's sign-in (its SAML single sign-on not authorized, or OAuth App access restricted)
// is a need on the connection, one line per organization, told to the owner once; the next answer the sign-in gets from
// that organization clears it. Only the sign-in's own answers count: the App's say nothing about it.

const SAML_SEARCH = /Access to the requested organization \(([A-Za-z0-9][A-Za-z0-9-]*)\) is blocked by SAML(?: single sign-on)?/i;
const RESTRICTED = /OAuth App access restrictions/i;
const ORG_OF = /^\/(?:repos|orgs)\/([A-Za-z0-9][A-Za-z0-9-]{0,38})(?:\/|$)/;
const Refusal = z.object({ message: z.string().optional(), errors: z.array(z.unknown()).optional() }).loose();
const Keys = z.object({ keys: z.array(z.string()) });

type Need = { key: string; label: string; value: string; hint: string };
type Answer = Pick<HttpResponse, "status" | "headers" | "body">;

// GitHub's own words: a 422 says only "Validation Failed" at the top, the cause is in errors[].
function words(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body.slice(0, 1000);
  }
  const b = Refusal.safeParse(parsed);
  if (!b.success) return "";
  const each = (b.data.errors ?? []).map((e) => (typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e)));
  return [b.data.message ?? "", ...each].join("; ").slice(0, 1000);
}

const sso = (org: string, url: string): Need => ({ key: `sso:${org.toLowerCase()}`, label: org, value: `GitHub: the ${org} organization needs you to authorize single sign-on for AidenHQ's sign-in`, hint: url });

/** The need GitHub's answer to a request on `path` names, if any. */
export function needOf(path: string, r: Answer): Need | undefined {
  const said = words(r.body);
  const header = r.headers["x-github-sso"] ?? "";
  const url = /^required/i.test(header) ? /\burl=(https:\/\/\S+)/.exec(header)?.[1] : undefined;
  if (r.status === 403 && url) {
    const org = /\/orgs\/([^/]+)\/sso/.exec(url)?.[1] ?? ORG_OF.exec(path)?.[1];
    if (org) return sso(org, url);
  }
  const saml = r.status === 422 && path.startsWith("/search/issues") ? SAML_SEARCH.exec(said) : null;
  if (saml?.[1]) return sso(saml[1], `https://github.com/orgs/${saml[1]}/sso`);
  if (r.status === 403 && RESTRICTED.test(said)) {
    const org = /the [`'"]?([A-Za-z0-9-]+)[`'"]? organization/i.exec(said)?.[1] ?? ORG_OF.exec(path)?.[1];
    if (org) return { key: `restricted:${org.toLowerCase()}`, label: org, value: `GitHub: the ${org} organization restricts outside apps, so AidenHQ's sign-in can't reach it until its owners approve AidenHQ`, hint: "https://github.com/settings/applications" };
  }
  return undefined;
}

// The needs raised on each connection, as this worker last read them from the kernel: a success clears only what is raised,
// so the common answer costs no host call.
const raised = new Map<string, Set<string>>();

/** Raises the need an answer names, or clears its organization's needs when the sign-in got through. Never fails the call it reports. */
export async function noteAnswer(ctx: HostApi, path: string, r: Answer): Promise<void> {
  const connection = ctx.call.bound?.connection;
  if (!connection) return;
  try {
    const need = needOf(path, r);
    if (need) {
      raised.set(connection, new Set(Keys.parse(await ctx.host("connection.need", need)).keys));
      return;
    }
    // A search answers whatever an org's sign-on filters, and `partial-results` says it filtered: neither proves access.
    const org = ORG_OF.exec(path)?.[1]?.toLowerCase();
    if (r.status < 200 || r.status > 299 || !org || /^partial-results/i.test(r.headers["x-github-sso"] ?? "")) return;
    let keys = raised.get(connection);
    if (!keys) raised.set(connection, (keys = new Set(Keys.parse(await ctx.host("connection.need", {})).keys)));
    for (const key of [`sso:${org}`, `restricted:${org}`]) {
      if (keys.has(key)) raised.set(connection, (keys = new Set(Keys.parse(await ctx.host("connection.need", { key, clear: true })).keys)));
    }
  } catch (err) {
    process.stderr.write(`github: the connection need could not be reported: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** The host's fetch, with each answer to the sign-in noted. */
export function watched(ctx: HostApi): (req: HttpRequest) => Promise<HttpResponse> {
  return async (req) => {
    const r = await ctx.http.fetch(req);
    if (req.credential && !r.app) await noteAnswer(ctx, new URL(req.url).pathname, r);
    return r;
  };
}
