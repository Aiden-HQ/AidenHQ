import type { HttpResponse } from "@aidenhq/core-sdk";

// GitHub's rate limits as this worker last saw them, one record per identity and resource (the owner's sign-in, or the
// App's installation on one account; core, graphql, search), shared by every read the module makes: the warehouse walks
// (api.ts) and the tools Ship and the agents call (client.ts). The kernel picks the credential per request: GraphQL, search
// and non-repository reads go as the owner, so their budget is known before sending; a repository's REST read may go as the
// App, so it is checked only after GitHub answered (its headers name the budget it spent).
//   bulk  the warehouse walks (org and velocity scopes) yield at half of a limit, so a backfill never
//         eats the headroom Ship's merge decisions and the agents' tools read from (in legacy a backfill that spent 97%
//         of the owner's budget held every merge decision to the hourly reset).
//   call  tools and the change feed read down to the last request; a read the budget can't serve is refused at once.

export type Tier = "bulk" | "call";
const SHARE: Record<Tier, number> = { bulk: 0.5, call: 0 };

type Budget = { limit: number; remaining: number; reset: number; spent: Map<string, number> };
const REPO = /^\/repos\/([^/]+)\/[^/]+(?:[/?#]|$)/;

export class Rates {
  private readonly budgets = new Map<string, Budget>();
  /** The budget a request to `path` (from the API root) spends, when it is known before sending (undefined: the kernel picks). */
  keyOf(path: string, graphql: boolean): string | undefined {
    if (graphql) return "owner/graphql";
    if (path.startsWith("/search/")) return "owner/search";
    return REPO.test(path) ? undefined : "owner/core";
  }

  /** Records what GitHub's answer says of its budget; returns the key it was recorded under (undefined without the headers). */
  note(path: string, graphql: boolean, r: Pick<HttpResponse, "headers" | "app">): string | undefined {
    const account = REPO.exec(path)?.[1]?.toLowerCase();
    const who = r.app ? `app:${r.app}:${account ?? ""}` : "owner";
    const limit = Number(r.headers["x-ratelimit-limit"]);
    const remaining = Number(r.headers["x-ratelimit-remaining"]);
    const reset = Number(r.headers["x-ratelimit-reset"]);
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining) || !Number.isFinite(reset)) return undefined;
    const resource = r.headers["x-ratelimit-resource"] || (graphql ? "graphql" : path.startsWith("/search/") ? "search" : "core");
    const key = `${who}/${resource}`;
    // What each reader spent is counted per window: a new reset starts the count over.
    const was = this.budgets.get(key);
    this.budgets.set(key, { limit, remaining, reset: reset * 1000, spent: was && was.reset === reset * 1000 ? was.spent : new Map() });
    return key;
  }

  /** One request by `who` (a scope, or the tools) spent the budget under `key`. */
  spend(key: string, who: string): void {
    const spent = this.budgets.get(key)?.spent;
    spent?.set(who, (spent.get(who) ?? 0) + 1);
  }

  /** Who spent the budgets under `keys` this window, most first, for a refusal's words. */
  spenders(keys: Iterable<string>): string {
    const total = new Map<string, number>();
    for (const k of keys) for (const [who, n] of this.budgets.get(k)?.spent ?? []) total.set(who, (total.get(who) ?? 0) + n);
    return [...total].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([who, n]) => `${who} ${n}`).join(", ");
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
