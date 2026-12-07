import type { HttpResponse } from "@aidenhq/core-sdk";

// GitHub's rate limits as this worker last saw them, one record per identity and resource (the owner's sign-in, or the
// App's installation on one account; core, graphql, search), shared by every read the module makes: the warehouse walks
// (api.ts) and the tools Ship and the agents call (client.ts). The kernel picks the credential per request, so a request's
// identity is the one its kind last answered with: GraphQL and non-repository reads go as the owner, a repository's REST
// reads as whatever last answered for that account (the App where it is installed).
//   bulk  the warehouse walks (org and velocity scopes) yield at half of a limit, so a backfill never
//         eats the headroom Ship's merge decisions and the agents' tools read from (in legacy a backfill that spent 97%
//         of the owner's budget held every merge decision to the hourly reset).
//   call  tools and the change feed read down to the last request; a read the budget can't serve is refused at once.

export type Tier = "bulk" | "call";
const SHARE: Record<Tier, number> = { bulk: 0.5, call: 0 };

type Budget = { limit: number; remaining: number; reset: number };
const REPO = /^\/repos\/([^/]+)\/[^/]+(?:[/?#]|$)/;

export class Rates {
  private readonly budgets = new Map<string, Budget>();
  // A repository owner's account -> the identity its repository reads last went as.
  private readonly via = new Map<string, string>();

  /** The budget a request to `path` (from the API root) will most likely spend. */
  keyOf(path: string, graphql: boolean): string {
    if (graphql) return "owner/graphql";
    if (path.startsWith("/search/")) return "owner/search";
    const account = REPO.exec(path)?.[1]?.toLowerCase();
    return `${(account && this.via.get(account)) ?? "owner"}/core`;
  }

  /** Records what GitHub's answer says of its budget; returns the key it was recorded under (undefined without the headers). */
  note(path: string, graphql: boolean, r: Pick<HttpResponse, "headers" | "app">): string | undefined {
    const account = REPO.exec(path)?.[1]?.toLowerCase();
    const who = r.app ? `app:${r.app}:${account ?? ""}` : "owner";
    if (account && !graphql) this.via.set(account, who);
    const limit = Number(r.headers["x-ratelimit-limit"]);
    const remaining = Number(r.headers["x-ratelimit-remaining"]);
    const reset = Number(r.headers["x-ratelimit-reset"]);
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining) || !Number.isFinite(reset)) return undefined;
    const resource = r.headers["x-ratelimit-resource"] || (graphql ? "graphql" : path.startsWith("/search/") ? "search" : "core");
    const key = `${who}/${resource}`;
    this.budgets.set(key, { limit, remaining, reset: reset * 1000 });
    return key;
  }

  /** To when `tier` holds off the budget under `key` (its reset), or undefined when it may read now. */
  heldTo(key: string, tier: Tier, now: number): number | undefined {
    const b = this.budgets.get(key);
    if (!b || b.reset <= now) return undefined;
    return b.remaining <= b.limit * SHARE[tier] ? b.reset : undefined;
  }
}

/** The worker's one record: every module call in this process reads and updates it. */
export const rates = new Rates();

/** GitHub's budget can't serve a read before its reset: refused at once, never waited out (the caller has a deadline). */
export class RateLimitedRead extends Error {
  readonly resetAt: number;
  constructor(resetAt: number, what: string) {
    super(`rate_limited: ${what}; GitHub's rate limit resets at ${new Date(resetAt).toISOString()}`);
    this.resetAt = resetAt;
  }
}
