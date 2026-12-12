import { readOwn, z, type HostApi } from "@aidenhq/core-sdk";
import { entriesOf } from "@aidenhq/core-sdk/official";
import { client as sourceClient, type Config } from "./api.ts";
import type { GitHub } from "./client.ts";
import { watched } from "./needs.ts";
import { rates } from "./rate.ts";
import { signatureOf } from "./signed.ts";
import { githubSource, watchedRepos } from "./source.ts";

// The github source's ops (decl, scopes, start, fetch), answered from the source mapping over the host's http.fetch.
// What to cover comes from the module's settings.
const list = (v: unknown): string[] => z.array(z.string()).catch([]).parse(v);
const Row = z.object({ value: z.unknown() });
const Echoed = z.object({ echo: z.enum(["own", "pending", "none"]) });

// Whether the change feed reports a repository's events: the same definition its scopes come from (source.ts `watchedRepos`).
export async function feedWatches(gh: GitHub, ctx: HostApi, full: string): Promise<boolean> {
  const source = sourceClient({ http: watched(ctx), now: () => Date.now() }, rates, "call", "tool", gh.api.rest);
  return (await watchedRepos(source, configOf(ctx), undefined, full)).some((r) => r.toLowerCase() === full.toLowerCase());
}

// settings.read answers { key: { value, rev } } for the module's own keys (an unset one reads as its declared default).
export function configOf(ctx: HostApi): Config {
  const get = async (key: string) => list(z.record(z.string(), Row).parse(await ctx.host("settings.read", { keys: [key] }))[key]?.value);
  // A feature's setting (read_by: [github]) whose module is not installed is refused, and reads as unset; any other failure throws,
  // so the pass keeps the scopes it has rather than retire a feed on a passing error.
  const one = async (key: string): Promise<unknown> => {
    try {
      return z.record(z.string(), Row).parse(await ctx.host("settings.read", { keys: [key] }))[key]?.value;
    } catch (err) {
      if (err instanceof Error && /reads only its own settings/.test(err.message)) return undefined;
      throw err;
    }
  };
  // The repos approval-carry turned on are read by the feed too: the module takes its events from it.
  const enabled = async (): Promise<Record<string, string>> => {
    const row = await one("approval_carry");
    const repos = z.object({ repos: z.record(z.string(), z.object({ enabled: z.boolean().optional(), mode: z.string().optional(), model: z.string().optional() }).loose()) }).safeParse(row);
    return repos.success ? Object.fromEntries(Object.entries(repos.data.repos).filter(([, v]) => v.enabled === true).map(([k, v]) => [k.toLowerCase(), `${v.mode ?? ""}:${v.model ?? ""}`])) : {};
  };
  // The repos the install's features name (legacy watched them as the code host's managed repos and the subscribers' resources):
  // the product repo, the Maintainer's, and those code review and Ship list.
  const named = async (): Promise<string[]> => {
    const [product, maintained, review, ship] = await Promise.all(["github_product_repo", "maintainer_repos", "code_review", "ship"].map(one));
    const reviewed = z.object({ repos: z.array(z.object({ repo: z.string() }).loose().catch({ repo: "" })) }).loose().safeParse(review).data?.repos.map((r) => r.repo) ?? [];
    const shipped = Object.keys(z.object({ repos: z.record(z.string(), z.unknown()) }).loose().safeParse(ship).data?.repos ?? {});
    const listed = entriesOf(maintained).map((e) => (typeof e === "string" ? e : z.object({ repo: z.string() }).loose().catch({ repo: "" }).parse(e).repo));
    return [...(typeof product === "string" ? [product] : []), ...listed, ...reviewed, ...shipped].map((r) => r.trim()).filter(Boolean);
  };
  const deployBranches = async () => z.array(z.object({ repo: z.string(), branch: z.string() })).parse(await ctx.host("codehost.deploy_branches", {}));
  const fleetOrg = async () => {
    const v = z.record(z.string(), Row).parse(await ctx.host("settings.read", { keys: ["github_fleet_org"] }))["github_fleet_org"]?.value;
    return typeof v === "string" ? v.trim() : "";
  };
  // Ship's fleet entries (`owner/name` or `org/*`; Ship works them with no entry of its own): an exact repo is watched like a
  // named one, an org's repos like the fleet org's. A `*/…` pattern names no account to list: said, and not watched.
  const shipFleet = async (): Promise<{ repos: string[]; orgs: string[] }> => {
    const out: { repos: string[]; orgs: string[] } = { repos: [], orgs: [] };
    for (const e of list(await one("ship_fleet")).map((x) => x.trim()).filter(Boolean)) {
      const [owner = "", name = ""] = e.split("/");
      if (owner === "*") process.stderr.write(`github: Ship's fleet entry ${e} names no account, so no feed watches it\n`);
      else if (name === "*") out.orgs.push(owner);
      else out.repos.push(e);
    }
    return out;
  };
  const noEmail = async (after: string) => z.array(z.object({ user_id: z.string(), handle: z.string() })).parse(await readOwn(ctx, "no_email", [after]));
  const jobsRead = async (repo: string, runIds: string[]) => z.array(z.object({ run_id: z.string(), jobs_attempt: z.number() })).parse(await readOwn(ctx, "jobs_read", [repo, runIds]));
  const activity = async () => z.array(z.object({ repo: z.string(), baselined: z.boolean(), last_at: z.coerce.date().nullable().transform((d) => d?.toISOString() ?? null) })).parse(await readOwn(ctx, "activity", []));
  return {
    activity,
    noEmail,
    jobsRead,
    watchedOrgs: async () => [await fleetOrg(), ...(await shipFleet()).orgs].filter(Boolean),
    orgs: () => get("github_orgs"),
    coverage: () => get("github_warehouse_coverage"),
    repos: async () => [...new Map([...(await named()), ...(await get("github_repos")), ...Object.keys(await enabled()), ...(await shipFleet()).repos].map((r) => [r.toLowerCase(), r])).values()],
    queued: enabled,
    signature: () => signatureOf(ctx),
    deployBranches,
  };
}

const Scoped = z.object({ account: z.string().optional(), scope: z.string() });
const Start = Scoped.extend({ since: z.string(), now: z.string().optional() });
// Where the host asks a fetch to read from (decided by the kernel; the module only reads it).
const From = z.union([
  z.strictObject({ since: z.string(), until: z.string(), page: z.string().exactOptional() }),
  z.strictObject({ since: z.string(), page: z.string().exactOptional() }),
  z.strictObject({ token: z.string(), repair: z.strictObject({ since: z.string(), page: z.string().exactOptional() }) }),
  z.strictObject({ token: z.string(), page: z.string().exactOptional() }),
]);
const Fetch = Scoped.extend({ from: From, mode: z.enum(["live", "history"]), state: z.record(z.string(), z.unknown()), now: z.string().optional() });

export async function sourceOp(rest: string, input: unknown, ctx: HostApi): Promise<unknown> {
  const op = rest.slice(rest.indexOf(".") + 1);
  // "now" is the kernel's (a start's live_since, a fetch's read time), so a replay at another time asks what its tape holds and
  // names its events as the recording did.
  const kernelNow = op === "start" ? Start.parse(input).now : op === "fetch" ? Fetch.parse(input).now : undefined;
  const source = githubSource({ http: watched(ctx), now: () => (kernelNow ? Date.parse(kernelNow) : Date.now()), config: configOf(ctx), appLogin: async () => z.object({ login: z.string() }).nullable().parse(await ctx.host("app.identity", {}))?.login, echo: async (target, text) => Echoed.parse(await ctx.host("writes.echo", { target, text })).echo, rates, warn: (m) => process.stderr.write(`${m}\n`) });
  if (op === "decl") return { decl: source.decl, listen: false };
  if (op === "scopes") return source.scopes(z.object({ account: z.string() }).parse(input).account);
  if (op === "start") {
    const a = Start.parse(input);
    return source.start(a.scope, a.since === "now" ? "now" : new Date(a.since));
  }
  if (op === "fetch") {
    const a = Fetch.parse(input);
    return source.fetch(a.scope, a.from, a.mode, a.state);
  }
  throw new Error(`the github source has no op ${op}`);
}
