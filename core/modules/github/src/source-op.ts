import { readOwn, z, type HostApi } from "@aidenhq/core-sdk";
import type { Config } from "./api.ts";
import { HttpError, type GitHub } from "./client.ts";
import { dig, str } from "./json.ts";
import { entriesOf } from "./maintained.ts";
import { watched } from "./needs.ts";
import { rates } from "./rate.ts";
import { githubSource, repoCovered } from "./source.ts";

// The github source's ops (decl, scopes, start, fetch), answered from the source mapping over the host's http.fetch.
// What to cover comes from the module's settings.
const list = (v: unknown): string[] => z.array(z.string()).catch([]).parse(v);
const Row = z.object({ value: z.unknown() });

// Whether the change feed reports a repository's events: one the settings name, or one the fleet org's feed lists — a live,
// non-fork repo of that org. The fleet-org rule is read one repo at a time (`repoCovered`, the same rule the feed's scopes
// list with) rather than enumerating the org on every call.
export async function feedWatches(gh: GitHub, ctx: HostApi, full: string): Promise<boolean> {
  const cfg = configOf(ctx);
  const key = full.toLowerCase();
  if ((await cfg.repos()).some((x) => x.toLowerCase() === key)) return true;
  const [owner = ""] = full.split("/");
  const fleetOrg = (await cfg.fleetOrg?.()) ?? "";
  if (!fleetOrg || owner.toLowerCase() !== fleetOrg.toLowerCase()) return false;
  try {
    const repo = await gh.get<unknown>(`/repos/${full}`);
    return repoCovered(repo) && str(dig(repo, "full_name")).toLowerCase() === key && str(dig(repo, "owner", "login")).toLowerCase() === fleetOrg.toLowerCase();
  } catch (err) {
    // Not there (private, gone): the feed has no scope for it either, so it is not watched. Any other refusal is the read's
    // own and travels as one: a lost grant is never reported as a repo the feed doesn't watch.
    if (err instanceof HttpError && err.status === 404) return false;
    throw err;
  }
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
    return typeof v === "string" ? v : "";
  };
  const noEmail = async (after: string) => z.array(z.object({ user_id: z.string(), handle: z.string() })).parse(await readOwn(ctx, "no_email", [after]));
  return { noEmail, fleetOrg, orgs: () => get("github_orgs"), coverage: () => get("github_warehouse_coverage"), repos: async () => [...new Map([...(await named()), ...(await get("github_repos")), ...Object.keys(await enabled())].map((r) => [r.toLowerCase(), r])).values()], queued: enabled, deployBranches };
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
  const source = githubSource({ http: watched(ctx), now: () => (kernelNow ? Date.parse(kernelNow) : Date.now()), config: configOf(ctx), appLogin: async () => z.object({ login: z.string() }).nullable().parse(await ctx.host("app.identity", {}))?.login, rates, warn: (m) => process.stderr.write(`${m}\n`) });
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
