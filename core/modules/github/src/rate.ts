import { backoff, RetryAt, retryAfterMs, type HttpRequest, type HttpResponse } from "@aidenhq/core-sdk";
import { dig, list, parse, str } from "./json.ts";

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
export class RateLimitedRead extends RetryAt {
  readonly resetAt: number;
  constructor(resetAt: number, what: string) {
    super(`rate_limited: ${what}; GitHub's rate limit resets at ${new Date(resetAt).toISOString()}`, resetAt);
    this.resetAt = resetAt;
  }
}

export type Http = (req: HttpRequest) => Promise<HttpResponse>;
/** The headers every read sends. */
export const HEADERS = { accept: "application/vnd.github+json", "user-agent": "aidenhq", "x-github-api-version": "2022-11-28" };

const EDGE_FAILURE = new Set([408, 500, 502, 503, 504]);
export const READ_ATTEMPTS = 3;
const EDGE_BACKOFF_MS = 200;

/** The pause before a read GitHub's edge failed is sent again: 200ms after the first attempt, 400ms after the second. */
export const edgeWait = (attempt: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, backoff(attempt - 1, { firstMs: EDGE_BACKOFF_MS, maxMs: 2 * EDGE_BACKOFF_MS })));

/** A read GitHub's edge failed as a whole (a 502 or 504 on a heavy page, a request-level GraphQL 5xx) sent again, a bounded
 *  number of times, a short backoff between: a read creates nothing, and one blink must not cut a whole pass. Never for a write. */
export async function readAgain(send: () => Promise<HttpResponse>): Promise<HttpResponse> {
  for (let attempt = 1; ; attempt++) {
    const r = await send();
    if (!EDGE_FAILURE.has(r.status) || attempt >= READ_ATTEMPTS) return r;
    await edgeWait(attempt);
  }
}

/** When GitHub says to send again: its Retry-After, else the window's reset (with `spent`, only once the budget is used up). */
function againAt(h: Record<string, string>, now: number, spent: boolean): number | undefined {
  const retry = retryAfterMs(h, now);
  if (retry !== undefined) return now + retry;
  const reset = Number(h["x-ratelimit-reset"]);
  return Number.isFinite(reset) && (!spent || h["x-ratelimit-remaining"] === "0") ? reset * 1000 : undefined;
}

/** GitHub refused a request for its rate limit: when to send again (undefined when it named no time), its words, the budget. */
export type Limit = { at: number | undefined; now: number; status: number; said: string; key: string | undefined; inBody: boolean };
export type Answer = { status: number; headers: Record<string, string>; body: unknown; etag: string; response: HttpResponse };

/**
 * Every GitHub read goes through here, as a tool call (`call`) or a warehouse walk (`bulk`): the budget it spends is held
 * off at the tier's floor (`held`; a walk checks only before its first request, `once`, since a page once begun is read to
 * its end), an edge failure is sent again, the budget GitHub names is recorded against `who`, and a refusal for the rate limit
 * (a 429, a 403 that says so, or a GraphQL RATE_LIMITED) is thrown as the face's own error (`limited`).
 */
export function transport(http: Http, rates: Rates, o: { who: string; tier: Tier; now(): number; once?: boolean; held(resetAt: number): Error; limited(l: Limit): Error }) {
  const touched = new Set<string>();
  let sent = false;
  return {
    touched,
    async send(req: HttpRequest, path: string, graphql: boolean): Promise<Answer> {
      const key = rates.keyOf(path, graphql);
      if (key) touched.add(key);
      let spent: string | undefined;
      // Each attempt is a request: the budget is checked before it (a walk only before its first) and recorded after it.
      const r = await readAgain(async () => {
        const resetAt = !key || (o.once && sent) ? undefined : rates.heldTo(key, o.tier, o.now());
        if (resetAt !== undefined) throw o.held(resetAt);
        sent = true;
        const got = await http(req);
        spent = rates.note(path, graphql, got);
        // A 304 spends nothing (GitHub doesn't count it), so a walk whose reads were all 304s has no budget to pause for.
        if (spent && got.status !== 304) {
          touched.add(spent);
          rates.spend(spent, o.who);
        }
        return got;
      });
      const body = parse(r.body);
      const h = r.headers;
      const now = o.now();
      const said = str(dig(body, "message"));
      if (r.status === 429 || (r.status === 403 && (h["x-ratelimit-remaining"] === "0" || h["retry-after"] !== undefined || /rate limit|abuse/i.test(r.body.slice(0, 500)))))
        throw o.limited({ at: againAt(h, now, false), now, status: r.status, said, key: spent, inBody: false });
      const errors = graphql ? list(dig(body, "errors")) : [];
      if (errors.some((e) => str(dig(e, "type")) === "RATE_LIMITED"))
        throw o.limited({ at: againAt(h, now, true), now, status: r.status, said: JSON.stringify(errors).slice(0, 120), key: "owner/graphql", inBody: true });
      return { status: r.status, headers: h, body, etag: h["etag"] ?? "", response: r };
    },
  };
}
