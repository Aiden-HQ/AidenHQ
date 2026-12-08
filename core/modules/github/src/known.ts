import { z, type HostApi } from "@aidenhq/core-sdk";
import { parseRef } from "./client.ts";
import { entriesOf } from "./maintained.ts";
import { configOf } from "./source-op.ts";

// The repositories and organizations this install names in its settings: the product repo, the repos the feed and the
// Maintainer watch, the orgs it covers. A read that fails on a repository none of them names was most likely given a guessed
// name, so its error lists them.

const Row = z.object({ value: z.unknown() }).optional();
const KEYS = ["github_product_repo", "maintainer_repos", "github_orgs", "github_fleet_org"] as const;
const SLUG = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const strings = (v: unknown): string[] => z.array(z.string()).catch([]).parse(v);

async function knownRepos(ctx: HostApi): Promise<{ repos: string[]; orgs: string[] }> {
  const got = z.record(z.string(), Row).parse(await ctx.host("settings.read", { keys: [...KEYS] }));
  const v = (k: (typeof KEYS)[number]) => got[k]?.value;
  const maintained = entriesOf(v("maintainer_repos")).map((e) => (typeof e === "string" ? e : z.object({ repo: z.string() }).catch({ repo: "" }).parse(e).repo));
  const product = typeof v("github_product_repo") === "string" ? [String(v("github_product_repo")).trim()] : [];
  // The feed's repos: github_repos and those approval-carry is on for.
  const all = [...product, ...(await configOf(ctx).repos()), ...maintained].filter((r) => SLUG.test(r));
  const fleet = typeof v("github_fleet_org") === "string" ? [String(v("github_fleet_org"))] : [];
  const dedupe = (xs: string[]) => [...new Map(xs.filter(Boolean).map((x) => [x.toLowerCase(), x])).values()];
  return { repos: dedupe(all), orgs: dedupe([...strings(v("github_orgs")), ...fleet]) };
}

/** The repository a read's arguments name, as the read resolves it: a URL or owner/repo#n first, then `repo`, else a search's `repo:` qualifier. */
export function repoOf(input: unknown): string | undefined {
  const a = z.looseObject({ repo: z.string().optional(), url: z.string().optional(), number: z.number().optional(), query: z.string().optional() }).catch({}).parse(input);
  try {
    const r = parseRef(a);
    return `${r.owner}/${r.repo}`;
  } catch {
    // Not an issue or pull request reference: a repository read, or a search.
  }
  const named = a.repo?.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//, "").replace(/\/$/, "");
  if (named && SLUG.test(named)) return named;
  return a.query?.match(/(?:^|\s)repo:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)?.[1];
}

/** The words a failed read on `repo` adds when no setting names it or its org (matched case-insensitively, as GitHub does). */
export async function unknownRepoHint(ctx: HostApi, repo: string): Promise<string | undefined> {
  const { repos, orgs } = await knownRepos(ctx);
  const key = repo.toLowerCase();
  const org = key.split("/")[0];
  if (repos.some((r) => r.toLowerCase() === key) || orgs.some((o) => o.toLowerCase() === org)) return undefined;
  const list = [repos.length ? `repositories ${repos.join(", ")}` : "", orgs.length ? `organizations ${orgs.join(", ")}` : ""].filter(Boolean).join("; and the ");
  return `${repo} is not a repository this install names${list ? ` (it names the ${list})` : ""}: check the exact owner/name and read again.`;
}
