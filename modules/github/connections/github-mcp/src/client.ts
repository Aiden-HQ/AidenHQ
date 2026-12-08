// The one client for every GitHub call in this process (docs/design/github-identity.md). Every write names its actor, chosen by `actorFor(target, op)`: the instance's App where installed on the target with every permission the op needs accepted (OPS), else the owner's sign-in; nothing else switches it (no fallback on an error or rate limit; a broken App throws). A write with no actor, or a GraphQL mutation outside MUTATIONS, is refused. Reads go as the App where its installation holds the read's permission (readerFor), else the owner.
// One rate limiter: an interactive call (a tool) fails at once as a typed `rate_limited` need when a limit blocks it, since a tool can't sleep past its timeout; a background call (a job) waits while REST or GraphQL is below a 20% reserve (the warehouse ingest below half, so its backfills never hold the other jobs) and keeps waiting a limit out. Content-creating writes go one at a time per identity (the owner, or one App installation: separate limits and queues), at least a second apart, waiting out GitHub's secondary limit only inside the write's budget: one tool invocation's writes share one 240 s budget fixed at its start (so its reads spend it too; below the kernel's 300 s allowance), and a write that can't start in what is left fails at once as `rate_limited` (with `until`) or `write_busy` (queue too deep).
// Typed needs name the cause and the one fix: an owner-fixable refusal (connect, reconnect, a scope, an org's SSO or app restriction) is needs_owner (vendor/needs.ts), routed by the kernel. The token never leaves this process: token() is for git children only.
import { AsyncLocalStorage } from "node:async_hooks";
import { needsOwner } from "@aidenhq/sdk/vendor/needs";
import type { Auth } from "@aidenhq/sdk/vendor/oauth";
import { AppError, AppGone, covers as levelCovers, type GitHubApp, type Installation } from "./github-app.js";

const API = "https://api.github.com";

/** What a write does and the installation permissions it needs to go as the App (GitHub's "Permissions required for GitHub Apps"). `null`: never the App, always the owner. `push` always needs `workflows`, so who pushes depends on the repo, never on the diff. */
export const OPS = {
  push: { contents: "write", workflows: "write" },
  merge: { contents: "write" },
  /** Ship's branch sweep: the PR list it re-reads and the branch delete (UPDATE_REFS), as one actor. */
  branch_sweep: { contents: "write", pull_requests: "read" },
  update_branch: { pull_requests: "write", contents: "write" },
  pr: { pull_requests: "write" },
  dequeue: { pull_requests: "write" },
  issue: { issues: "write" },
  status: { statuses: "write" },
  actions: { actions: "write" },
  actions_read: { actions: "read" },
  contents: { contents: "write" },
  /** A release's graduation: the release write, the run and issue it is checked against, and the issues it closes (one actor for all of it). */
  release: { contents: "write", actions: "read", issues: "write" },
  project: { organization_projects: "write" },
  create_repo: null,
  runner_token: null,
} as const satisfies Record<string, Record<string, "read" | "write"> | null>;
export type Op = keyof typeof OPS;
export type Target = { repo: string } | { org: string };

/** The GraphQL mutations this process may send, each with the variable that names its target (the write's actor is chosen for it). */
export const MUTATIONS = {
  /** target: input.branch.repositoryNameWithOwner */
  CREATE_COMMIT: `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid tree { oid } } } }`,
  /** target: input.repositoryId (a ref update bound to its current sha; an all-zero afterOid deletes it) */
  UPDATE_REFS: `mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }`,
  /** target: the PR `id` */
  DEQUEUE: `mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { state } } }`,
  /** target: input.pullRequestId (the queue entry is bound to input.expectedHeadOid; an App can't use the async merge REST API for the queue) */
  ENQUEUE: `mutation($input: EnqueuePullRequestInput!) { enqueuePullRequest(input: $input) { mergeQueueEntry { id } } }`,
  /** target: the org project `project` */
  ADD_PROJECT_ITEM: `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`,
  /** target: the org project `project` */
  SET_PROJECT_FIELD: `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }`,
} as const;
type Mutation = keyof typeof MUTATIONS;
export const RESOLVE_MAX = 100;
/** RESOLVE_THREAD for `n` threads (target: the threads' PR): aliased mutations `t0..t<n-1>`, each with its own `$t<i>`. */
export const resolveThreadsDoc = (n: number) => `mutation(${Array.from({ length: n }, (_, i) => `$t${i}: ID!`).join(", ")}) { ${Array.from({ length: n }, (_, i) => `t${i}: resolveReviewThread(input: { threadId: $t${i} }) { thread { id isResolved } }`).join(" ")} }`;
const REGISTERED = new Set<string>([...Object.values(MUTATIONS), ...Array.from({ length: RESOLVE_MAX }, (_, i) => resolveThreadsDoc(i + 1))]);

export type Need =
  | { cause: "not_connected" }
  | { cause: "expired" }
  | { cause: "scope"; scope: string }
  | { cause: "sso"; org: string; url: string; /** GitHub's own words, in full, when it gave them (a GraphQL refusal). */ message?: string }
  | { cause: "restricted"; org: string; url: string; message?: string }
  | { cause: "unreachable"; repo: string }
  | { cause: "rate_limited"; until: string; /** GitHub itself refused the request (not this process's reserve). */ by?: "github" }
  | { cause: "write_busy" }
  | { cause: "app_broken"; detail: string }
  /** GitHub refused the App a call its installation's accepted permissions should allow: the installation is read again next time. */
  | { cause: "app_refused"; target: string; message: string };

const OWNER_FIXABLE = new Set<Need["cause"]>(["not_connected", "expired", "scope", "sso", "restricted"]);

export function needText(n: Need): string {
  switch (n.cause) {
    case "not_connected": return "GitHub isn't connected";
    case "expired": return "GitHub's sign-in stopped working: reconnect GitHub on the board (Settings, Connections)";
    case "scope": return `GitHub needs the \`${n.scope}\` permission: reconnect GitHub on the board (Settings, Connections)`;
    case "sso": return `The ${n.org} organization needs you to authorize single sign-on for AidenHQ: ${n.url}`;
    case "restricted": return `The ${n.org} organization restricts OAuth apps: open ${n.url} and press Grant next to ${n.org} (anyone but an owner of ${n.org} presses Request and an owner approves)`;
    case "unreachable": return `${n.repo} isn't reachable with your GitHub account`;
    case "rate_limited": return `GitHub's rate limit is used up until ${n.until}`;
    case "write_busy": return "This GitHub write can't finish in time right now: run the call again in a minute";
    case "app_broken": return `AidenHQ's GitHub App isn't working (${n.detail}): replace it on its setup page (/setup/github-app)`;
    case "app_refused": return `GitHub refused AidenHQ's GitHub App on ${n.target} (${n.message}): its installation is read again, and the next attempt chooses again`;
  }
}

export const needError = (n: Need) => (n.cause === "rate_limited" ? "github_rate_limited" : n.cause === "write_busy" ? "github_write_busy" : n.cause === "app_broken" ? "github_app_broken" : n.cause === "app_refused" ? "github_app_refused" : "github_unreachable");

export class GitHubNeed extends Error {
  readonly need: Need;
  readonly ownerFixable: boolean;
  constructor(need: Need, detail?: string) {
    super(detail ?? needText(need));
    this.need = need;
    this.ownerFixable = OWNER_FIXABLE.has(need.cause);
  }
}

/** A read retry the client declined because another account signed in while it waited: the retry would go out, and answer, under the
 *  new account, showing its private data to a caller that asked under the old one. A caller that would otherwise recover (the velocity
 *  batch split) must stop instead of continuing under the new identity. */
export class GitHubSignInChanged extends Error {
  readonly signInChanged = true;
  constructor(message = "the GitHub sign-in changed before a retry could be sent") {
    super(message);
    this.name = "GitHubSignInChanged";
  }
}

export function needResult(e: GitHubNeed): { isError: true; content: { type: "text"; text: string }[] } {
  const n = e.need;
  if (n.cause === "unreachable" || n.cause === "rate_limited" || n.cause === "write_busy" || n.cause === "app_broken" || n.cause === "app_refused") {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: needError(n), need: n, detail: e.message }) }] };
  }
  return needsOwner({ cause: n.cause, detail: e.message, ...(n.cause === "scope" ? { scope: n.scope } : {}), ...(n.cause === "sso" || n.cause === "restricted" ? { org: n.org, url: n.url } : {}) });
}

/** One row of the board's sign-in card (what works, or what is wrong and its one fix), rendered as given. `time`: ISO instant shown after `value` in local time; `href`: GitHub's page, a board path (`#/...`) or an `admin` path on the kernel's admin listener. A suggestion (`hint` and its action) carries a `dismiss` key: once dismissed the board drops both for good. */
export type StatusLine = { label: string; value: string; time?: string; state: "ok" | "warn" | "error"; hint?: string; dismiss?: string; action?: { label: string; href?: string; admin?: string; reconnect?: true } };

type GitHubStatus = {
  login?: string;
  scopes: string[];
  problems: { org: string; cause: "sso" | "restricted"; url: string; message?: string }[];
  rate?: { remaining: number; limit: number; reset: string };
  lines: StatusLine[];
};

type Identity = {
  key: string;
  token(fresh?: boolean): Promise<string>;
  target: string;
  /** Each call's outcome (a refusal's words, or undefined), so the card sees when it stops working. */
  wrote?(refusal?: string): void;
};
type Rest = (method: string, path: string, body?: unknown, o?: Omit<CallOpts, "actor">) => Promise<{ status: number; body: any; headers: Headers }>;
/** Who one write attempt goes as (actorFor): every call of the attempt (deciding reads, git token, mutation, later reads) goes through it, so the identity never changes part-way. */
export type Actor = {
  kind: "app" | "owner";
  key: string;
  botId?: number;
  identity(): Promise<{ login: string; name: string; email: string }>;
  rest: Rest;
  graphql(query: string, variables: Record<string, unknown>, o?: { background?: boolean; deadline?: number }): Promise<any>;
  mutate(name: Mutation, variables: Record<string, unknown>, o?: { deadline?: number }): Promise<{ status: number; body: any; headers: Headers }>;
  /** A token for one git child's env here (never returned by any route). */
  gitToken(): Promise<string>;
};
type CallOpts = {
  background?: boolean; accept?: string;
  actor?: Actor;
  /** A conditional read with the caller's own ETag (the change feed's): a 304 is answered as the 304. Every other GET goes through the shared ETag cache (`cached`). */
  etag?: string;
  /** Who is calling, for the hourly count by caller and status. The change feed ("feed") skips the background reserve down to a small floor: its 304s are free and its 200s are the changes every consumer needs. */
  caller?: string;
  /** The latest this call may spend waiting out a rate limit (read) or quota (write retry); past it the call refuses at once as a typed rate_limited need, for background scans that can defer. On a read it bounds the wait, not the request. A write that can't see its attempt through inside it fails: a write must never land after its caller was told it failed. */
  deadline?: number;
  owner?: true;
};

export type AppSource = Pick<GitHubApp, "installed" | "installedOn" | "evict" | "token" | "identity" | "wrote">;

export interface GitHubAccess {
  connected(): boolean;
  identity(): Promise<{ login: string; name: string; email: string }>;
  /** The owner's token, for git children inside this process only (a fetch; a push takes its actor's gitToken). */
  token(): Promise<string>;
  actorFor(target: Target, op: Op): Promise<Actor>;
  actorByKey(key: string): Promise<Actor>;
  rest(method: string, path: string, body?: unknown, o?: CallOpts): Promise<{ status: number; body: any; headers: Headers }>;
  graphql(query: string, variables: Record<string, unknown>, o?: { background?: boolean; actor?: Actor; deadline?: number }): Promise<any>;
  scopes(): string[];
  status(): GitHubStatus;
  /** Calls `fn` with GitHub's answer (its status and parsed body) to each content-creating write this process sends (any identity):
   * the change feed reads that repo again soon and announces what the write made. */
  onWrite(fn: (method: string, path: string, status: number, body: any) => void): void;
  /** Runs `fn` with every GitHub call it makes counted under `caller` in the hourly count (a call's own `caller` wins). */
  withCaller<T>(caller: string, fn: () => T): T;
  /** Runs `fn` with `deadline` on every read it makes that names none: a read whose rate-limit wait would pass it refuses at once
   * (rate_limited, with `until`) instead of sleeping. For a caller that answers someone waiting on it (ship's round decision). */
  withReadDeadline<T>(deadline: number, fn: () => T): T;
}

const IMPLIES: Record<string, string[]> = {
  repo: ["repo:status", "repo_deployment", "public_repo", "repo:invite", "security_events"],
  "admin:org": ["write:org", "read:org", "manage_runners:org"],
  "write:org": ["read:org"],
  project: ["read:project"],
  user: ["read:user", "user:email", "user:follow"],
};
const covers = (have: string[], want: string) => have.some((h) => h === want || IMPLIES[h]?.includes(want));
const split = (h: string | null) => (h ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const repoOf = (path: string) => /^\/repos\/([^/?#]+)\/([^/?#]+)(?:[?#].*)?$/.exec(path);
const inRepo = (path: string) => /^\/repos\/([\w.-]+)\/([\w.-]+)(\/[^?#]*)?(?:[?#].*)?$/.exec(path);
/** The installation permission a repo read needs, by the path after `/repos/o/r` (GitHub's per-endpoint tables); none: the owner reads. An installation without it would not see the read, or (an issue list without `issues`) a filtered list, so a read goes as the App only where it holds it. */
const PERMISSIONS: [RegExp, string][] = [
  [/^$/, "metadata"],
  [/^\/collaborators\//, "metadata"],
  [/^\/actions\//, "actions"],
  [/^(?:\/commits\/[^/]+)?\/check-(?:runs|suites)\b/, "checks"],
  // Classic branch protection is an Administration read, which the App never asks for: the owner reads it.
  [/^\/branches\/.+\/protection\b/, "administration"],
  [/^\/commits\/[^/]+\/(?:status|statuses)$/, "statuses"],
  [/^\/pulls\b/, "pull_requests"],
  [/^\/(?:issues|labels|milestones)\b/, "issues"],
  [/^\/(?:contents|git|commits|compare|branches|readme|tags|releases)\b/, "contents"],
];
const permissionOf = (rest: string) => PERMISSIONS.find(([re]) => re.test(rest))?.[1];
const NOT_ACCESSIBLE = /not accessible by integration/i;
const CACHE_BYTES = 32 * 1024 * 1024, CACHE_ENTRY_BYTES = 1024 * 1024;
const ownerOf = (path: string) => /^\/(?:repos|orgs)\/([^/?#]+)/.exec(path)?.[1];
/** A search for one org, refused by that org's SAML SSO: GitHub's search validator answers 422 and names the org rather than sending the 403 an endpoint read gets. */
const SAML_SEARCH = /Access to the requested organization \(([A-Za-z0-9][A-Za-z0-9-]*)\) is blocked by SAML(?: single sign-on)?/i;
/** GitHub's own words for a refusal: the `errors[]` entries' messages (a 422's `message` alone is only "Validation Failed"), else its top-level message. */
const refusalText = (body: any): string => {
  const errors = (Array.isArray(body?.errors) ? body.errors : []).map((e: any) => String(e?.message ?? "")).filter(Boolean);
  return (errors.length ? errors : [String(body?.message ?? "")]).filter(Boolean).join("; ").slice(0, 1000);
};

type Rate = { remaining: number; limit: number; reset: number };
/** One identity's limits (the owner, or one App installation): GitHub counts each separately, so each has its own rate limits, serial write queue and secondary-limit backoff; a new installation token keeps its identity's. */
type Pace = {
  rates: Map<string, Rate>;
  /** After a refusal on one rate-limit resource (core, graphql, search): calls to that resource wait until then (epoch ms); the identity's other resources have their own quota and go on. */
  blocked: Map<string, number>;
  /** After a secondary-limit refusal of a content-creating call: no content-creating call goes before this (epoch ms); reads are unaffected. */
  writeBlockedUntil: number;
  secondaryStreak: number;
  lastWriteEnd: number;
  writeTail: Promise<unknown>;
  hour: { at: number; writes: number };
  /** Background reads on the wire (see READ_SLOTS) and those waiting for a slot. */
  reading: number;
  readQueue: (() => void)[];
};
const newPace = (): Pace => ({ rates: new Map(), blocked: new Map(), writeBlockedUntil: 0, secondaryStreak: 0, lastWriteEnd: 0, writeTail: Promise.resolve(), hour: { at: 0, writes: 0 }, reading: 0, readQueue: [] });
/** Background reads in flight per identity: the warehouse sync reads repos side by side, and GitHub's secondary limit counts concurrent requests (its guidance: few). Interactive calls never wait for a slot. */
const READ_SLOTS = 8;
/** The slot passes straight to the next waiting read, so `reading` only drops when nobody waits. */
const release = (p: Pace) => { const next = p.readQueue.shift(); if (next) next(); else p.reading--; };
type Sleep = (ms: number) => Promise<void>;
type Timer = (ms: number, fire: () => void) => () => void;

const FEED_FLOOR = 100;
/** The share of a limit the warehouse ingest (caller "sync": its backfills read until a reserve stops them) leaves for the other
 * background jobs, above the 20% they leave for tools: a backfill that ran each hour down to 20% held every other job's read (ship's
 * merge decision) until the reset. */
const BULK_RESERVE = 0.5;
type Tier = "feed" | "bulk" | "job";
const tierOf = (caller: string | undefined, context: string | undefined): Tier => (caller === "feed" ? "feed" : (caller ?? context) === "sync" ? "bulk" : "job");
/** GitHub: content-creating requests go serially, at least this far apart (its secondary-limit guidance). */
const WRITE_GAP_MS = 1000;
/** A secondary-limit refusal without retry-after waits this long, doubling per refusal in a row. */
const SECONDARY_BASE_MS = 60_000;
/** One attempt's own fetch limit; a write starts no attempt with less than this left in its budget. */
const ATTEMPT_TIMEOUT_MS = 30_000;
/** A content-creating call's whole budget, fixed at its start: the kernel gives a tool 300 s plus 30 s more (kernel/src/proxy.ts:156,239) and the tool timeout is 300 s (services/computer/lib.ts:28), so a write waits and retries only inside this. The module can't read its own allowance: this is the conservative constant. */
const WRITE_BUDGET_MS = 240_000;
/** A read's request-level failures (GitHub's edge, or its own overload) are sent again this many times in all, after a backoff that doubles from the base and never passes the cap. */
const READ_ATTEMPTS = 3;
const READ_BACKOFF_BASE_MS = 250;
const READ_BACKOFF_CAP_MS = 4_000;
/** The answers that are a refused request rather than an answer: no body to read, and a read creates nothing, so it may be sent again. */
const REQUEST_FAILURE = new Set([408, 500, 502, 503, 504]);
const SECONDARY = /secondary rate limit|abuse detection|submitted too quickly/i;
const invocation = new AsyncLocalStorage<{ deadline: number; owner: boolean }>();
const callers = new AsyncLocalStorage<string>();
const readDeadlines = new AsyncLocalStorage<number>();

/** Runs `fn` as one tool invocation (main.ts's tool wrapper): its writes share one 240 s budget fixed at the start, so a preflight read and a later write spend the same budget and no write is sent after it. */
export function withWriteBudget<T>(fn: () => Promise<T>, at: () => number = Date.now): Promise<T> {
  return invocation.run({ deadline: at() + WRITE_BUDGET_MS, owner: false }, fn);
}
/** Runs `fn` as one tool invocation (withWriteBudget) and says whether the owner's sign-in answered any call: a tool whose reads the App all served proves nothing about the sign-in. */
export async function withOwnerTrace<T>(fn: () => Promise<T>, at: () => number = Date.now): Promise<{ value: T; owner: boolean }> {
  const store = { deadline: at() + WRITE_BUDGET_MS, owner: false };
  const value = await invocation.run(store, fn);
  return { value, owner: store.owner };
}
export function writeBudgetDeadline(): number | undefined {
  return invocation.getStore()?.deadline;
}
/** Whether what is left of this invocation's budget can still start a write attempt. A caller waiting on another write past this point must fail fast: its reads and writes would run after it was told it failed. False outside a tool call (no budget). */
export function writeBudgetSpent(at: number = Date.now()): boolean {
  const deadline = writeBudgetDeadline();
  return deadline !== undefined && at + ATTEMPT_TIMEOUT_MS > deadline;
}
const createsContent = (method: string, path: string, body: unknown) =>
  !["GET", "HEAD", "OPTIONS"].includes(method) && (path !== "/graphql" || /^\s*mutation\b/.test(String((body as { query?: unknown } | undefined)?.query ?? "")));

export function createAccess(o: {
  auth: Auth;
  /** The OAuth App's client ID: an org's restriction is lifted on its page (Grant, or Request) in the owner's GitHub settings. */
  clientId?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: Sleep;
  timer?: Timer;
  reserve?: number;
  env?: Record<string, string | undefined>;
  log?: (msg: string, f: Record<string, unknown>) => void;
  onOrgOk?: (org: string) => void;
  app?: AppSource;
}): GitHubAccess {
  const fetchImpl = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const sleep: Sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timer: Timer = o.timer ?? ((ms, fire) => {
    const t = setTimeout(fire, ms);
    return () => clearTimeout(t);
  });
  const reserve = o.reserve ?? 0.2;
  const paces = new Map<string, Pace>([["owner", newPace()]]);
  const owner = paces.get("owner")!;
  const paceOf = (as?: Identity) => { const k = as?.key ?? "owner"; let p = paces.get(k); if (!p) paces.set(k, (p = newPace())); return p; };
  let granted: string[] | undefined;
  /** The sign-in's scopes as they stood when the API gave `granted`: a reconnect that changes them makes the cache stale. */
  let grantedFor: string | undefined;
  /** `at`: when a refusal last came (those warnings expire, see PROBLEM_TTL_MS). `search`: a `/search/issues` 422, which a public GraphQL read in the org doesn't clear (search answers regardless of SSO). */
  const problems = new Map<string, { org: string; cause: "sso" | "restricted"; url: string; message?: string; at?: number; search?: true }>();
  let me: { login: string; name: string; email: string; for: string } | undefined;

  const connected = () => o.auth.signedIn() && o.auth.status().state !== "expired";

  const orgOk = (org: string) => {
    // A public GraphQL read works while an org's SSO filters search, so it never clears a search-derived warning: that one waits for its TTL.
    if (problems.get(org.toLowerCase())?.search) return;
    problems.delete(org.toLowerCase());
    try { o.onOrgOk?.(org); } catch { /* ignore: a report never breaks the call it reports */ }
  };

  async function token(): Promise<string> {
    if (!o.auth.signedIn()) fail({ cause: "not_connected" });
    if (o.auth.status().state === "expired") fail({ cause: "expired" }); // the sign-in heals itself when GitHub answers the token again
    const t = String((await o.auth.headers()).authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!t) fail({ cause: "not_connected" });
    return t;
  }

  function fail(n: Need, refusedAt?: number, search = false): never {
    if (n.cause === "sso" || n.cause === "restricted") {
      problems.set(n.org.toLowerCase(), { org: n.org, cause: n.cause, url: n.url, ...(n.message ? { message: n.message } : {}), ...(refusedAt ? { at: refusedAt } : {}), ...(search ? { search: true as const } : {}) });
    }
    throw new GitHubNeed(n, (n.cause === "sso" || n.cause === "restricted") && n.message ? `${needText(n)}. GitHub said: ${n.message}` : undefined);
  }

  /** When `admit` would sleep to before the request can go out: a blocked identity, or a background read's depleted reserve. 0 when it wouldn't wait. */
  const admissionUntil = (p: Pace, resource: string, background: boolean, tier: Tier, read: boolean): number => {
    const t = now();
    const r = p.rates.get(resource);
    const floor = r ? (tier === "feed" ? Math.min(FEED_FLOOR, r.limit * reserve) : r.limit * (tier === "bulk" ? Math.max(reserve, BULK_RESERVE) : reserve)) : 0;
    const low = r && r.limit > 0 && r.remaining < floor && r.reset > t ? r.reset : 0;
    const held = Math.max(p.blocked.get(resource) ?? 0, read ? p.blocked.get(`${resource}:read`) ?? 0 : 0);
    const until = Math.max(held > t ? held : 0, background ? low : 0);
    return until > t ? until : 0;
  };

  /** Waits out a rate-limit refusal (background) or refuses (interactive: a tool can't sleep past its timeout). A background call sleeps on the reserve and on a refusal alike, only where a write can still see its attempt through inside its budget; anything it can't wait out is the same typed need. A read's `deadline` bounds the wait, never the attempt. */
  async function admit(p: Pace, resource: string, background: boolean, deadline?: number, read = false, tier: Tier = "job"): Promise<void> {
    for (;;) {
      const until = admissionUntil(p, resource, background, tier, read);
      if (!until) return;
      const canWait = read ? deadline === undefined || until <= deadline : fits(deadline, until);
      if (!background || (deadline !== undefined && !canWait)) fail({ cause: "rate_limited", until: new Date(until).toISOString() });
      await sleep(until - now());
    }
  }

  /** `sentFor`: the sign-in's scopes when the request went out: a call started under the old grant and answered after a reconnect still carries the old grant's header, so it is labelled with the sign-in it was sent under. */
  function observe(p: Pace, res: Response, sentFor: string): void {
    const s = res.headers.get("x-oauth-scopes");
    if (s !== null && p === owner) {
      granted = split(s);
      grantedFor = sentFor;
    }
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0 && Number.isFinite(reset)) {
      // Reads in flight answer out of order: within one window the lowest count seen stands, so a late, older answer can't reopen the reserve.
      const key = res.headers.get("x-ratelimit-resource") ?? "core";
      const prev = p.rates.get(key);
      p.rates.set(key, { remaining: prev && prev.reset === reset * 1000 ? Math.min(prev.remaining, remaining) : remaining, limit, reset: reset * 1000 });
    }
  }

  /** The need a refusal means, or undefined when it's just an answer. For another identity (`app`) only rate limits are needs: its 401/403s are its own errors, never the owner's sign-in to fix. */
  function classify(p: Pace, path: string, res: Response, answer: unknown, app: boolean, resource: string, creates: boolean): Need | undefined {
    const body = (typeof answer === "object" && answer !== null ? answer : {}) as { errors?: unknown; message?: unknown }; // as: GitHub's JSON error body, read for two optional fields
    const hold = (until: number, key = resource) => p.blocked.set(key, Math.max(p.blocked.get(key) ?? 0, until));
    // A secondary limit is GitHub's refusal of the request's rate or concurrency, not a spent quota: a refused content-creating call escalates the write backoff and holds every write of the identity (writes share one content-creation limit, over REST and GraphQL); a refused read holds only the reads of its resource, so background reads can never keep an interactive write refused.
    const secondary = (retry: number): Need => {
      if (creates) {
        const until = now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : SECONDARY_BASE_MS * 2 ** Math.min(p.secondaryStreak, 6));
        p.secondaryStreak++;
        p.writeBlockedUntil = Math.max(p.writeBlockedUntil, until);
        return { cause: "rate_limited", until: new Date(until).toISOString() };
      }
      const until = now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : SECONDARY_BASE_MS);
      hold(until, `${resource}:read`);
      return { cause: "rate_limited", until: new Date(until).toISOString() };
    };
    if (res.status === 401 && !app) return { cause: "expired" };
    // A GraphQL answer carries its refusal at HTTP 200 inside `errors`: a rate limit there is REST's 429, and its window
    // (Retry-After, the reset while the quota is out, else a minute) holds this identity's next calls, the reconciliation
    // read after a refused mutation included.
    const gqlErrors = Array.isArray(body.errors) ? (body.errors as { type?: unknown; message?: unknown }[]) : []; // as: GitHub's GraphQL errors array, each read for two optional fields
    if (path === "/graphql" && res.status < 300 && gqlErrors.some((e) => e?.type === "RATE_LIMITED" || /rate limit/i.test(String(e?.message ?? "")))) {
      const retry = Number(res.headers.get("retry-after"));
      if (res.headers.get("x-ratelimit-remaining") !== "0" && gqlErrors.some((e) => SECONDARY.test(String(e?.message ?? "")))) return secondary(retry);
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
      const quotaOut = res.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > now();
      const until = Math.max(Number.isFinite(retry) && retry > 0 ? now() + retry * 1000 : quotaOut ? 0 : now() + SECONDARY_BASE_MS, quotaOut ? reset : 0);
      hold(until);
      return { cause: "rate_limited", until: new Date(until).toISOString() };
    }
    // One org's SAML SSO can block its search alone, while every other org answers: the org is the one GitHub's message names.
    const saml = !app && res.status === 422 && path.startsWith("/search/issues") ? SAML_SEARCH.exec(refusalText(body)) : null;
    if (saml) {
      const org = saml[1]!;
      return { cause: "sso", org, url: `https://github.com/orgs/${org}/sso`, message: refusalText(body) };
    }
    if (res.status !== 403 && res.status !== 404 && res.status !== 429) return undefined;
    const message = String(body?.message ?? "");
    const retry = Number(res.headers.get("retry-after"));
    // A secondary limit: its words, or a 429 while the primary quota isn't used up (with or without Retry-After).
    const primaryOut = res.headers.get("x-ratelimit-remaining") === "0";
    if ((res.status === 403 || res.status === 429) && (SECONDARY.test(message) || (res.status === 429 && !primaryOut))) {
      return secondary(retry);
    }
    if (res.status === 429 || (res.status === 403 && (Number.isFinite(retry) && retry > 0 || res.headers.get("x-ratelimit-remaining") === "0"))) {
      const until = Number.isFinite(retry) && retry > 0 ? now() + retry * 1000 : Number(res.headers.get("x-ratelimit-reset")) * 1000 || now() + 60_000;
      hold(until);
      return { cause: "rate_limited", until: new Date(until).toISOString() };
    }
    if (app) return undefined;
    const sso = res.headers.get("x-github-sso") ?? "";
    const ssoUrl = /\burl=(\S+)/.exec(sso)?.[1];
    if (res.status === 403 && /^required/i.test(sso) && ssoUrl) {
      return { cause: "sso", org: /\/orgs\/([^/]+)\/sso/.exec(ssoUrl)?.[1] ?? ownerOf(path) ?? "", url: ssoUrl };
    }
    if (res.status === 403 && /OAuth App access restrictions/i.test(message)) {
      const org = /the [`'"]?([A-Za-z0-9-]+)[`'"]? organization/i.exec(message)?.[1] ?? ownerOf(path) ?? "";
      return { cause: "restricted", org, url: `https://github.com/settings/connections/applications/${o.clientId ?? ""}` };
    }
    const accepted = split(res.headers.get("x-accepted-oauth-scopes"));
    if (accepted.length && !accepted.some((a) => covers(scopes(), a))) return { cause: "scope", scope: accepted[0]! };
    const repo = res.status === 404 ? repoOf(path) : null;
    if (repo) return { cause: "unreachable", repo: `${repo[1]}/${repo[2]}` };
    return undefined;
  }

  /** Whether an attempt starting at `at` still sees its 30 s through inside the write's budget. A background write has no deadline: it is a job and may wait as long as it must. */
  const fits = (deadline: number | undefined, at = now()) => deadline === undefined || at + ATTEMPT_TIMEOUT_MS <= deadline;

  function noBudget(p: Pace): never {
    if (p.writeBlockedUntil > now()) fail({ cause: "rate_limited", until: new Date(p.writeBlockedUntil).toISOString() });
    fail({ cause: "write_busy" });
  }

  function send(method: string, path: string, body: unknown, resource: string, background: boolean, accept?: string, as?: Identity, etag?: string, readDeadline?: number, caller?: string, ownerOnly = false) {
    const p = paceOf(as);
    if (!createsContent(method, path, body)) return read(method, path, body, resource, background, accept, as, etag, readDeadline, caller, ownerOnly);
    // One budget per tool invocation, fixed at its entry so preflight reads and earlier writes (and the queue wait) have already spent it; outside a tool call each write gets its own. A background write waits a limit out inside the queue unless its caller gave a `deadline` (a recovery write that must not hold the scan).
    const deadline = readDeadline ?? (background ? undefined : invocation.getStore()?.deadline ?? now() + WRITE_BUDGET_MS);
    return queued(p, deadline, () => paced(p, deadline, () => attempt(p, method, path, body, resource, background, accept, deadline, as, false, undefined, caller)));
  }

  /** An App answer as a typed need: a broken App is `app_broken`, never a reason to call as the owner instead. */
  const appCall = async <T>(go: () => Promise<T>): Promise<T> => {
    try { return await go(); } catch (e) {
      // A gone installation is a definite refusal (app_refused); any other App failure may pass (app_broken).
      if (e instanceof AppGone) throw Object.assign(new GitHubNeed({ cause: "app_refused", target: "installation", message: e.message }), { status: 404 });
      // The App's own error keeps GitHub's status when it carried one (a 5xx, a 429): the kernel retries those, never a refusal.
      if (e instanceof AppError) { const n = new GitHubNeed({ cause: "app_broken", detail: e.message }); throw e.status !== undefined ? Object.assign(n, { status: e.status }) : n; }
      throw e;
    }
  };
  const installationOf = (app: AppSource, inst: Installation, target: string): Identity => ({ key: `app:${inst.id}`, target, token: (fresh) => app.token(inst.id, fresh), wrote: (refusal) => app.wrote(refusal) });

  /** Who reads a repo when the caller named nobody: the App's installation where installed on the repo and holding the read's permission (PERMISSIONS), else the owner (undefined). REST only: GraphQL reads stay the owner's unless an actor makes them. A broken App throws (app_broken); a read GitHub refuses the App is `app_refused`. */
  async function readerFor(method: string, path: string): Promise<Identity | undefined> {
    if (!o.app || method !== "GET") return undefined;
    const m = inRepo(path);
    const permission = m && permissionOf(m[3] ?? "");
    if (!m || !permission || [m[1], m[2]].some((x) => /^\.+$/.test(x!))) return undefined;
    const r = `${m[1]}/${m[2]}`.toLowerCase();
    const app = o.app;
    const inst = await appCall(() => app.installed(r));
    if (!inst || !levelCovers(inst.permissions[permission], "read")) return undefined;
    return installationOf(app, inst, r);
  }

  async function read(method: string, path: string, body: unknown, resource: string, background: boolean, accept?: string, as?: Identity, etag?: string, deadline = readDeadlines.getStore(), caller?: string, ownerOnly = false) {
    const who = as ?? (ownerOnly ? undefined : await readerFor(method, path));
    return cached(method, path, body, resource, background, accept, who, etag, deadline, caller);
  }

  const ownerActor: Actor = {
    kind: "owner", key: "owner",
    identity: () => identity(),
    // The owner's actor reads as the owner too (one identity per attempt), never as the App through readerFor.
    rest: (method, path, body, opts = {}) => restAs(undefined, method, path, body, { ...opts, owner: true }),
    graphql: (query, variables, opts = {}) => graphqlAs(undefined, query, variables, opts),
    mutate: (name, variables, o) => restAs(undefined, "POST", "/graphql", { query: MUTATIONS[name], variables }, { deadline: o?.deadline }),
    gitToken: () => token(),
  };
  const appActor = async (app: AppSource, inst: Installation, target: string): Promise<Actor> => {
    const id = installationOf(app, inst, target);
    const bot = await appCall(() => app.identity());
    if (!bot) fail({ cause: "app_broken", detail: "the GitHub App's identity couldn't be read" });
    return {
      kind: "app", key: id.key, botId: bot.botId,
      identity: async () => ({ login: bot.login, name: bot.login, email: `${bot.botId}+${bot.login}@users.noreply.github.com` }),
      rest: (method, path, body, opts = {}) => restAs(id, method, path, body, opts),
      graphql: (query, variables, opts = {}) => graphqlAs(id, query, variables, opts),
      mutate: (name, variables, o) => restAs(id, "POST", "/graphql", { query: MUTATIONS[name], variables }, { deadline: o?.deadline }),
      gitToken: () => appCall(() => app.token(inst.id)),
    };
  };
  async function actorFor(target: Target, op: Op): Promise<Actor> {
    const needs = OPS[op];
    const app = o.app;
    if (!app || !needs) return ownerActor;
    const at = "repo" in target ? target.repo.toLowerCase() : target.org.toLowerCase();
    const inst = await appCall(() => ("repo" in target ? app.installed(target.repo) : app.installedOn(target.org)));
    if (!inst || !Object.entries(needs).every(([p, level]) => levelCovers(inst.permissions[p], level))) return ownerActor;
    return appActor(app, inst, at);
  }
  async function actorByKey(key: string): Promise<Actor> {
    const m = /^app:([0-9]{1,12})$/.exec(key);
    if (!m) return ownerActor;
    // The App is gone: a definite answer, so a caller drops what that identity holds (never a transient app_broken).
    if (!o.app) throw Object.assign(new GitHubNeed({ cause: "app_refused", target: key, message: "the GitHub App that made this isn't set up any more" }), { status: 404 });
    return appActor(o.app, { id: Number(m[1]), permissions: {}, html_url: "", account: "" }, "");
  }

  /** The shared ETag cache, least recently used first: per identity (the owner's per sign-in), accept header and path. */
  const etags = new Map<string, { etag: string; status: number; text: string }>();
  let etagBytes = 0;
  const forget = (k: string) => { const e = etags.get(k); if (e) { etagBytes -= e.text.length; etags.delete(k); } };
  /** A GET through the shared ETag cache: sent with the kept ETag, a 304 (free of the rate limit) answers with the kept body (parsed afresh, so no caller shares an object). A call with its own `etag` bypasses it. */
  async function cached(method: string, path: string, body: unknown, resource: string, background: boolean, accept: string | undefined, as: Identity | undefined, etag: string | undefined, deadline: number | undefined, caller: string | undefined) {
    const p = paceOf(as);
    if (method !== "GET" || etag !== undefined) return attempt(p, method, path, body, resource, background, accept, deadline, as, false, etag, caller);
    const key = `${as?.key ?? `owner#${o.auth.signInCount?.() ?? 0}`} ${accept ?? ""} ${path}`;
    const hit = etags.get(key);
    const r = await attempt(p, method, path, body, resource, background, accept, deadline, as, false, hit?.etag, caller);
    if (r.status === 304 && hit) {
      // Most recently used, unless another read replaced or evicted it meanwhile (that one's answer stands).
      if (etags.get(key) === hit) { etags.delete(key); etags.set(key, hit); }
      return { status: hit.status, body: JSON.parse(hit.text), headers: r.headers };
    }
    forget(key);
    const tag = r.headers.get("etag");
    if (r.status === 200 && tag) {
      const text = JSON.stringify(r.body ?? null);
      if (text.length <= CACHE_ENTRY_BYTES) {
        etags.set(key, { etag: tag, status: r.status, text });
        etagBytes += text.length;
        for (const k of etags.keys()) { if (etagBytes <= CACHE_BYTES) break; forget(k); }
      }
    }
    return r;
  }

  /** Runs a write behind its identity's queue: one at a time, a gap apart, the whole queue waiting out a refusal. A write still queued at the deadline fails there and is marked dead (the pre-attempt check keeps it from being sent), so none lands after its caller was told it failed. Once it takes its turn its own budget checks and fetch timeout govern: the timer never reports a failure for a request already in flight, which GitHub may have completed. */
  function queued<T>(p: Pace, deadline: number | undefined, go: () => Promise<T>): Promise<T> {
    let expired = false;
    let cancel = () => {};
    const run = p.writeTail.then(() => {
      cancel(); // its turn: the queue wait is over, so the queue timer cannot fire into the running request
      if (expired || !fits(deadline)) noBudget(p);
      return go();
    });
    // ignore: the lock's tail ignores a failed step; its own caller gets the error
    p.writeTail = run.catch(() => {});
    // A background write has no deadline, so nothing to expire it.
    if (deadline === undefined) return run.finally(() => cancel());
    const expiry = new Promise<never>((_, reject) => {
      cancel = timer(Math.max(deadline - now(), 0), () => {
        expired = true;
        try { noBudget(p); } catch (e) { reject(e); }
      });
    });
    // ignore: background work; a failure is picked up by the next pass
    void expiry.catch(() => {});
    return Promise.race([run, expiry]).finally(() => cancel());
  }


  async function paced<T>(p: Pace, deadline: number | undefined, go: () => Promise<T>): Promise<T> {
    for (;;) {
      const until = Math.max(p.lastWriteEnd + WRITE_GAP_MS, p.writeBlockedUntil);
      const wait = until - now();
      // The queue's wait counts against the call's budget: no sleeping into a moment where no attempt can start.
      if (wait > 0 && !fits(deadline, until)) noBudget(p);
      if (wait > 0) await sleep(wait);
      if (!fits(deadline)) noBudget(p);
      try {
        const r = await go();
        p.secondaryStreak = 0;
        return r;
      } catch (e) {
        if (!(e instanceof GitHubNeed) || e.need.cause !== "rate_limited") throw e;
        // Refused before it created anything: wait out the limit and send the same request again, inside the budget.
        const retryAt = Math.max(Date.parse(e.need.until), p.writeBlockedUntil);
        if (!fits(deadline, retryAt)) fail({ cause: "rate_limited", until: new Date(retryAt).toISOString() });
        await sleep(Math.max(retryAt - now(), 0));
      } finally {
        p.lastWriteEnd = now();
      }
    }
  }

  const writeListeners: ((method: string, path: string, status: number, body: any) => void)[] = [];
  /** Calls answered this hour, by caller, identity, resource (GraphQL and search have their own limits) and status ("feed owner
   * 304"; a 304 is free), logged as the hour turns with the owner's REST limit left: what each reader really costs. */
  let calls = { at: now(), n: new Map<string, number>() };
  const count = (caller: string | undefined, as: Identity | undefined, resource: string, status: number) => {
    if (now() - calls.at >= 3_600_000) {
      const core = owner.rates.get("core");
      if (calls.n.size) o.log?.("github calls this hour", { since: new Date(calls.at).toISOString(), calls: Object.fromEntries([...calls.n].sort((a, b) => b[1] - a[1])), ...(core ? { owner_core_left: core.remaining, owner_core_limit: core.limit } : {}) });
      calls = { at: now(), n: new Map() };
    }
    const k = `${caller ?? callers.getStore() ?? "other"} ${as ? "app" : "owner"}${resource === "core" ? "" : ` ${resource}`} ${status}`;
    calls.n.set(k, (calls.n.get(k) ?? 0) + 1);
  };

  async function attempt(p: Pace, method: string, path: string, body: unknown, resource: string, background: boolean, accept?: string, deadline?: number, as?: Identity, retried = false, etag?: string, caller?: string, since?: number, failures = 0): Promise<{ status: number; body: any; headers: Headers }> {
    // Only the path asked for: a `.` or `..` segment (encodeURIComponent leaves them) would move the request elsewhere.
    if (!path.startsWith("/") || new URL(path, API).pathname !== path.split("?")[0]) throw new Error(`refused a GitHub path that resolves elsewhere: ${path.slice(0, 200)}`);
    // A read's `deadline` bounds only its rate-limit wait (admit); the attempt has its own timeout, and a read creates nothing, so nothing lands after a caller was told it failed.
    const read = !createsContent(method, path, body);
    const tier = tierOf(caller, callers.getStore());
    await admit(p, resource, background, deadline, read, tier);
    // A retry was captured under `since`; if another account signed in while admission waited, the retry would carry the new account's
    // token and return its private data to the caller who asked under the old one, so it is refused instead of sent.
    if (since !== undefined && o.auth.signInCount?.() !== since) throw new GitHubSignInChanged("the GitHub sign-in changed while a retry waited to be admitted");
    // The sign-in this request belongs to: a 401 is retried only within it (see `replaced`); a retry keeps the count its first attempt captured, so a sign-in landing between the two isn't mistaken for the same one.
    const signedInAt = as ? undefined : (since ?? o.auth.signInCount?.());
    const t = as ? await appCall(() => as.token(retried)) : await token();
    // token() may itself wait (a refresh): recheck once more before the request goes out.
    if (since !== undefined && o.auth.signInCount?.() !== since) throw new GitHubSignInChanged("the GitHub sign-in changed while a retry fetched its token");
    const sentFor = signInScopes();
    // Never a fetch once the write's budget has run out: nothing lands after the caller was told it failed.
    if (!read && deadline !== undefined && !fits(deadline)) noBudget(p);
    const slot = read && background && caller !== "feed";
    // Under withReadDeadline a read waits for a slot only until the deadline: its caller stops waiting there.
    const scoped = readDeadlines.getStore();
    if (slot && p.reading >= READ_SLOTS) await new Promise<void>((go, no) => {
      let cancel = () => {};
      const turn = () => { cancel(); go(); };
      p.readQueue.push(turn);
      if (scoped !== undefined) cancel = timer(Math.max(scoped - now(), 0), () => {
        const i = p.readQueue.indexOf(turn);
        if (i >= 0) { p.readQueue.splice(i, 1); no(new Error("the caller's deadline passed while this GitHub read waited for a slot")); }
      });
    });
    else if (slot) p.reading++;
    // The token above was taken before the wait: another account signing in meanwhile must not have this read sent with the old one.
    if (slot && signedInAt !== undefined && o.auth.signInCount?.() !== signedInAt) {
      release(p);
      throw new GitHubSignInChanged("the GitHub sign-in changed while a read waited for a slot");
    }
    // A response that came in while this read waited may have used up the reserve or set a hold: the read is admitted again, not sent.
    if (slot && admissionUntil(p, resource, background, tier, read)) {
      release(p);
      return attempt(p, method, path, body, resource, background, accept, deadline, as, retried, etag, caller, since ?? signedInAt, failures);
    }
    // The caller that set a read deadline (withReadDeadline) has stopped waiting: nothing further is read for it.
    if (read && scoped !== undefined && now() >= scoped) {
      if (slot) release(p);
      throw new Error("the caller's deadline passed before this GitHub read was sent");
    }
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        headers: { authorization: `Bearer ${t}`, accept: accept ?? "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq", ...(etag ? { "if-none-match": etag } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      observe(p, res, sentFor);
      count(caller, as, resource, res.status);
      if (createsContent(method, path, body)) {
        // Counted as sent, per identity: how much of the owner's write limit the App takes off it.
        if (now() - p.hour.at >= 3_600_000) p.hour = { at: now(), writes: 0 };
        p.hour.writes++;
        o.log?.("github write", { identity: as ? "app" : "owner", key: as?.key ?? "owner", method, path: path.replace(/[0-9a-f]{40}/g, ":sha").replace(/\/[0-9]+/g, "/:n").split("?")[0], status: res.status, writes_this_hour: p.hour.writes });
      }
      text = await res.text();
    } finally {
      if (slot) release(p);
    }
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore: a non-JSON answer (a diff, a log) stays text */ }
    if (createsContent(method, path, body)) for (const fn of writeListeners) { try { fn(method, path, res.status, parsed); } catch { /* ignore: a listener never breaks the write */ } }
    // A read GitHub's edge refused (a 502/504 with no body to read) is sent again a bounded number of times. A read creates nothing,
    // so a second attempt is safe; a write may already have landed, so it is never retried here. The wait doubles from the base,
    // with jitter, and never passes the cap; when that wait cannot fit the caller's soft deadline but no rate-limit wait stands in
    // front of it, the retry is sent at once instead. The caller's hard deadline (withReadDeadline) still refuses it in `attempt`.
    if (read && REQUEST_FAILURE.has(res.status) && failures < READ_ATTEMPTS - 1) {
      const backoff = Math.min(READ_BACKOFF_CAP_MS, READ_BACKOFF_BASE_MS * 2 ** failures);
      const wait = Math.round(backoff / 2 + (Math.random() * backoff) / 2);
      // The next attempt sleeps this backoff and then, inside `attempt`, may still have to wait out a rate limit before it can be sent
      // (a 5xx can carry depleted rate-limit headers): both waits count against the caller's deadline.
      const sendAt = Math.max(now() + wait, admissionUntil(p, resource, background, tier, read));
      // A different account signing in during the wait is a new identity: resending would answer the caller who asked under the old
      // one with the new account's private data (as the 401 path refuses), so the failure is refused as that identity change instead.
      const sameSignIn = signedInAt === undefined || o.auth.signInCount?.() === signedInAt;
      if (!sameSignIn) {
        o.log?.("github read answered a request-level failure during another sign-in; not retried", { method, path: path.split("?")[0], status: res.status, attempt: failures + 1, attempts: READ_ATTEMPTS });
        throw new GitHubSignInChanged(`the GitHub sign-in changed before retrying GitHub GraphQL answered ${res.status}`);
      } else if (deadline === undefined || sendAt + ATTEMPT_TIMEOUT_MS <= deadline) {
        o.log?.("github read answered a request-level failure; trying again", { method, path: path.split("?")[0], status: res.status, attempt: failures + 2, attempts: READ_ATTEMPTS, wait_ms: wait });
        await sleep(wait);
        // Checked again after the wait: a new sign-in during it is the same identity change as above.
        if (signedInAt !== undefined && o.auth.signInCount?.() !== signedInAt) {
          o.log?.("github read answered a request-level failure during another sign-in; not retried", { method, path: path.split("?")[0], status: res.status, attempt: failures + 1, attempts: READ_ATTEMPTS });
          throw new GitHubSignInChanged(`the GitHub sign-in changed before retrying GitHub GraphQL answered ${res.status}`);
        }
        return attempt(p, method, path, body, resource, background, accept, deadline, as, retried, etag, caller, signedInAt, failures + 1);
      } else if (admissionUntil(p, resource, background, tier, read) <= now()) {
        // The backoff cannot fit, but nothing needs to be waited out first: one more attempt now still counts against the
        // attempt budget, and `attempt` refuses it if the caller's hard deadline (withReadDeadline) has passed.
        o.log?.("github read answered a request-level failure; trying again without backoff", { method, path: path.split("?")[0], status: res.status, attempt: failures + 2, attempts: READ_ATTEMPTS });
        return attempt(p, method, path, body, resource, background, accept, deadline, as, retried, etag, caller, signedInAt, failures + 1);
      } else {
        o.log?.("github read answered a request-level failure; no retry fits the deadline", { method, path: path.split("?")[0], status: res.status, attempt: failures + 1, attempts: READ_ATTEMPTS });
      }
    } else if (read && REQUEST_FAILURE.has(res.status)) {
      o.log?.("github read answered a request-level failure; retries exhausted", { method, path: path.split("?")[0], status: res.status, attempts: READ_ATTEMPTS });
    }
    // Another identity's token GitHub refused (revoked, or the installation changed): once more with a new token.
    if (as && res.status === 401 && !retried) return attempt(p, method, path, body, resource, background, accept, deadline, as, true, etag, caller);
    // The owner's 401 is a refusal only when GitHub refuses the token itself: a stray 401 (another resource, a blip) is an answer.
    let stray = false;
    if (!as && res.status === 401) {
      // Another call or a refresh replaced the token this was sent with: its 401 is the old token's, so send again with the new one, only within the same sign-in: a different account's sign-in is a new identity, and resending would return its private data to the caller who asked under the old one, so the request fails.
      const replaced = async () => {
        if (signedInAt !== undefined && o.auth.signInCount?.() !== signedInAt) return false;
        const now = String((await o.auth.headers().catch(() => ({}) as Record<string, string>)).authorization ?? "").replace(/^Bearer\s+/i, "");
        return now !== "" && now !== t;
      };
      const again = () => attempt(p, method, path, body, resource, background, accept, deadline, as, true, etag, caller, signedInAt);
      // Replaced while the probe was out: its verdict is on the old token, so the saved one is left alone.
      const replacedNow = async () => {
        if (!(await replaced())) return false;
        if (!retried) return true;
        stray = true;
        o.log?.("github 401 on a token another call replaced; sign-in kept", { method, path: path.replace(/\/[0-9]+/g, "/:n").split("?")[0] });
        return false;
      };
      if (await replacedNow()) return again();
      const refusedNow = o.auth.refused ? await o.auth.refused() : true;
      if (await replacedNow()) return again();
      if (!refusedNow) {
        stray = true;
        o.log?.("github 401 on a token GitHub still accepts; sign-in kept", { method, path: path.replace(/\/[0-9]+/g, "/:n").split("?")[0] });
      } else if (!retried) {
        // A different account signed in while this ran: its answer belongs to the owner who asked, so it isn't refreshed or resent under the new account; the 401 is the old sign-in's and nothing about the saved one is decided.
        if (signedInAt !== undefined && o.auth.signInCount?.() !== signedInAt) {
          stray = true;
          o.log?.("github 401 on a token a different sign-in replaced; not retried", { method, path: path.replace(/\/[0-9]+/g, "/:n").split("?")[0] });
        } else {
          // A token that ran out: refresh once and resend. A refusal marks the sign-in expired inside the refresh; any other failure (the token endpoint's 5xx) passes through so the next call retries and nothing is marked.
          try { await o.auth.refresh(); } catch (err) {
            if (o.auth.status().state !== "expired") throw err;
          }
          // A different account signed in while the refresh ran: the retry would go out under it and its answer (private data included) would reach the caller who asked under the old one, so the 401 stays the answer.
          if (signedInAt !== undefined && o.auth.signInCount?.() !== signedInAt) {
            stray = true;
            o.log?.("github 401 on a sign-in a refresh replaced; not retried", { method, path: path.replace(/\/[0-9]+/g, "/:n").split("?")[0] });
          } else return again();
        }
      }
    }
    const need = classify(p, path, res, parsed, Boolean(as) || stray, resource, !read);
    if (need?.cause === "rate_limited") need.by = "github";
    if (need?.cause === "expired") o.auth.mark("expired", "GitHub refused the token (401)");
    // A search-derived SSO warning expires like the GraphQL ones: a search answers even when the org is partly filtered
    // (an `x-github-sso: partial-results` 200, or public-only results), so its success never proves access. Each failing pass refreshes it.
    if (need) fail(need, need.cause === "sso" && res.status === 422 ? now() : undefined, need.cause === "sso" && res.status === 422);
    if (as) {
      // Its writes' answers are its health (a permission the installation hasn't granted is a 403 here, not at the token).
      if (createsContent(method, path, body) && (res.ok || res.status === 401 || res.status === 403)) as.wrote?.(res.ok ? undefined : `GitHub refused ${method} ${path.split("?")[0]!.replace(/[0-9a-f]{40}/g, ":sha")}: ${res.status} ${String(parsed?.message ?? "").slice(0, 120)}`);
      // A permission its installation's answer said it holds, refused: the installation is read again next time, and this attempt
      // fails as itself (never sent again as the owner).
      if (res.status === 403 && NOT_ACCESSIBLE.test(String(parsed?.message ?? ""))) refusedApp(as, String(parsed?.message ?? ""));
      const forbidden = path === "/graphql" && Array.isArray(parsed?.errors) ? parsed.errors.find((e: { type?: unknown; message?: unknown }) => e?.type === "FORBIDDEN" && NOT_ACCESSIBLE.test(String(e.message ?? ""))) : undefined;
      if (forbidden) refusedApp(as, String(forbidden.message));
      return { status: res.status, body: parsed, headers: res.headers };
    }
    if (res.ok) o.auth.mark("ok"); // the sign-in's state starts "unknown" after every restart; a call that worked settles it
    const inv = invocation.getStore();
    if (inv && (res.ok || res.status === 304)) inv.owner = true;
    return { status: res.status, body: parsed, headers: res.headers };
  }

  function refusedApp(as: Identity, message: string): never {
    if (as.target) o.app?.evict(as.target);
    o.log?.("github refused the App", { key: as.key, target: as.target, said: message.slice(0, 200) });
    // GitHub's own refusal, so a caller that reads a status (the merge queue) takes it as definitive, never as unanswered.
    throw Object.assign(new GitHubNeed({ cause: "app_refused", target: as.target || as.key, message: message.slice(0, 200) }), { status: 403 });
  }

  function restAs(as: Identity | undefined, method: string, path: string, body: unknown, opts: Omit<CallOpts, "actor">) {
    const m = method.toUpperCase();
    if (path === "/graphql") registered(body);
    return send(m, path, body, path === "/graphql" ? "graphql" : path.startsWith("/search/") ? "search" : "core", Boolean(opts.background), opts.accept, as, opts.etag, opts.deadline, opts.caller, opts.owner === true);
  }
  function registered(body: unknown) {
    const q = String((body as { query?: unknown } | undefined)?.query ?? "");
    if (/^\s*mutation\b/.test(q) && !REGISTERED.has(q)) throw new Error("refused a GraphQL mutation that isn't one of the registered ones (client.ts MUTATIONS)");
  }
  async function graphqlAs(as: Identity | undefined, query: string, variables: Record<string, unknown>, opts: { background?: boolean; deadline?: number }) {
    registered({ query });
    const res = await send("POST", "/graphql", { query, variables }, "graphql", Boolean(opts.background), undefined, as, undefined, opts.deadline);
    const body = res.body;
    // A failed answer (a 502 with no `errors`) is not an empty result: a caller would read it as "no items" and drop what it holds.
    if (res.status >= 300) throw Object.assign(new Error(`GitHub GraphQL answered ${res.status}`), { status: res.status });
    // The App's refusals (attempt: a FORBIDDEN "not accessible by integration" is the REST 403's) are thrown already.
    if (as) return body;
    const org = typeof variables.org === "string" ? variables.org : "";
    // GraphQL answers 200 with the refusal inside `errors`: the same need REST's 403 is. A refusal inside one item's content (an
    // issue of another org) is recorded but leaves the rest of the board readable. The warning stays while refusals keep coming.
    for (const { need, fatal } of graphqlNeeds(body?.errors, org, o.clientId)) {
      if (fatal) fail(need, now());
      problems.set(need.org.toLowerCase(), { org: need.org, cause: need.cause, url: need.url, ...(need.message ? { message: need.message } : {}), at: now() });
    }
    // The org query is what an org's restriction blocks (a search or a public read answers anyway), so its answer with no
    // errors is the one that says the org is reachable again. `partial-results` still means the org's SSO filtered it.
    if (org && !(Array.isArray(body?.errors) && body.errors.length) && !/^partial-results/i.test(res.headers.get("x-github-sso") ?? "")) orgOk(org);
    return body;
  }
  async function identity(): Promise<{ login: string; name: string; email: string }> {
    const t = await token();
    if (me?.for === t) return { login: me.login, name: me.name, email: me.email };
    const r = await send("GET", "/user", undefined, "core", false);
    if (r.status !== 200) throw new Error(`couldn't read the signed-in GitHub account (GitHub said ${r.status})`);
    const login = String(r.body.login);
    me = { login, name: String(r.body.name || login), email: `${r.body.id}+${login}@users.noreply.github.com`, for: t };
    return { login: me.login, name: me.name, email: me.email };
  }

  function signInScopes(): string {
    return split((o.auth.status().scope ?? "").replace(/\s+/g, ",")).sort().join(",");
  }

  function scopes(): string[] {
    // GitHub fixes a grant at sign-in: after a reconnect with different scopes the cached header still names the old grant and would keep a fixed gap (the `workflow` row) on the board, so the sign-in's current scopes win once they differ from those the header was read under; an unreadable sign-in keeps the header.
    if (granted && signInScopes() === grantedFor) return granted;
    return split((o.auth.status().scope ?? "").replace(/\s+/g, ","));
  }

  return {
    connected,
    onWrite: (fn) => void writeListeners.push(fn),
    withCaller: (caller, fn) => callers.run(caller, fn),
    withReadDeadline: (deadline, fn) => readDeadlines.run(deadline, fn),
    token: () => token(),
    scopes,
    actorFor,
    actorByKey,
    rest: async (method, path, body, opts = {}) => {
      const { actor, ...rest } = opts;
      if (actor) return actor.rest(method, path, body, rest);
      // A write names its actor (actorFor): never a silent owner write.
      if (createsContent(method.toUpperCase(), path, body)) throw new Error(`a GitHub write names no actor: ${method.toUpperCase()} ${path.split("?")[0]}`);
      return restAs(undefined, method, path, body, rest);
    },
    graphql: async (query, variables, opts = {}) => {
      if (opts.actor) return opts.actor.graphql(query, variables, { background: opts.background, ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}) });
      if (/^\s*mutation\b/.test(query)) throw new Error("a GitHub mutation names no actor");
      return graphqlAs(undefined, query, variables, opts);
    },
    identity,
    status() {
      const core = owner.rates.get("core");
      const have = scopes();
      const rate = core ? { remaining: core.remaining, limit: core.limit, reset: new Date(core.reset).toISOString() } : undefined;
      for (const [k, p] of problems) if (p.at !== undefined && now() - p.at > PROBLEM_TTL_MS) problems.delete(k);
      const list = [...problems.values()].map(({ at: _at, search: _search, ...p }) => p);
      const env = o.env ?? process.env;
      return {
        ...(me ? { login: me.login } : {}),
        scopes: have,
        problems: list,
        ...(rate ? { rate } : {}),
        lines: connected() ? statusLines(have, list, rate, (env.GITHUB_FLEET_ORG ?? "").trim(), env.GITHUB_CI === "1") : [],
      };
    },
  };
}

/** The need a GraphQL `FORBIDDEN` means: single sign-on (GitHub flags it) or an org restricting OAuth apps (message opens "Although you appear to have the correct authorization credentials"; an IP allow list sets its own flag and isn't a sign-in problem). The org is the one the message names (as REST's classifier reads it), else the one asked about; any other error is just an error. `fatal`: the refusal hit the read itself, not one item's `content`. */
function graphqlNeeds(errors: unknown, org: string, clientId?: string): { need: Extract<Need, { cause: "sso" | "restricted" }>; fatal: boolean }[] {
  const out: { need: Extract<Need, { cause: "sso" | "restricted" }>; fatal: boolean }[] = [];
  for (const e of Array.isArray(errors) ? errors : []) {
    if (e?.type !== "FORBIDDEN") continue;
    const message = String(e.message ?? "").slice(0, 1000);
    const named = /the [`'"]?([A-Za-z0-9-]+)[`'"]? organization/i.exec(message)?.[1];
    const fatal = !(Array.isArray(e.path) && e.path.includes("content"));
    const who = named ?? (fatal ? org : ""); // an item's own refusal that names no org can't be pinned to the board's
    if (!who) continue;
    if (e.extensions?.saml_failure === true) out.push({ need: { cause: "sso", org: who, url: `https://github.com/orgs/${who}/sso`, message }, fatal });
    else if (e.extensions?.ip_allow_list_failure !== true && /OAuth App|authorization credentials/i.test(message)) out.push({ need: { cause: "restricted", org: who, url: `https://github.com/settings/connections/applications/${clientId ?? ""}`, message }, fatal });
  }
  return out;
}

/** A GraphQL refusal's warning goes when its org has had none for this long: two board reads (a board's items are read hourly). */
const PROBLEM_TTL_MS = 2 * 60 * 60_000;

const RECONNECT = { label: "Reconnect", reconnect: true } as const;

function statusLines(have: string[], problems: GitHubStatus["problems"], rate: GitHubStatus["rate"], fleetOrg: string, ci: boolean): StatusLine[] {
  const needs = (label: string, scope: string): StatusLine => (covers(have, scope) ? { label, value: "working", state: "ok" } : { label, value: "needs permission", state: "warn", action: RECONNECT });
  const lines: StatusLine[] = [
    needs("Reads, issues, comments", "repo"),
    needs("Pull requests and merges", "repo"),
    // A push touching `.github/workflows/` is refused without the workflow grant, and a grant made before the sign-in asked for it keeps its old scopes: this row shows the gap before a push.
    needs("Workflow files", "workflow"),
    { label: "Fleet repos", value: fleetOrg ? `in ${fleetOrg}` : "on this server", state: "ok", action: { label: "Change", href: "#/team/modules/github/settings" } },
    ...(ci ? [needs("CI runners", "admin:org")] : []),
    needs("Projects boards", "project"),
    ...problems.map((p): StatusLine => (p.cause === "sso" ? { label: p.org, value: p.message ? `GitHub needs you to authorize single sign-on: ${p.message.slice(0, 300)}` : "GitHub needs you to authorize single sign-on", state: "warn", action: { label: "Authorize", href: p.url } } : { label: p.org, value: p.message ? `the org restricts OAuth apps: ${p.message.slice(0, 300)}` : "the org restricts OAuth apps", state: "warn", action: { label: "Grant access", href: p.url } })),
  ];
  if (rate) {
    lines.push({ label: "Rate limit", value: `${rate.remaining.toLocaleString("en-US")} of ${rate.limit.toLocaleString("en-US")} left, resets`, time: new Date(rate.reset).toISOString(), state: rate.remaining < rate.limit * 0.2 ? "warn" : "ok" });
  }
  return lines;
}

/**
 * A REST list read page by page (100 a page) until a short page or `max` pages. `complete` is false when `max` pages were all full: the
 * caller decides whether a part read is an answer or a refusal. A non-200 page throws `couldn't ${what} (GitHub said N)` (what: "read x's comments"); `items`
 * picks a page's rows from its body (and may throw on a shape GitHub doesn't send).
 */
export async function pagedList<T = any>(gh: Pick<GitHubAccess, "rest">, path: string, o: { max: number; what: string; items?: (body: any) => T[] }): Promise<{ items: T[]; complete: boolean }> {
  const out: T[] = [];
  for (let page = 1; page <= o.max; page++) {
    const res = await gh.rest("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (res.status !== 200) throw new Error(`couldn't ${o.what} (GitHub said ${res.status})`);
    const rows = o.items ? o.items(res.body) : ((Array.isArray(res.body) ? res.body : []) as T[]);
    out.push(...rows);
    if (rows.length < 100) return { items: out, complete: true };
  }
  return { items: out, complete: false };
}
