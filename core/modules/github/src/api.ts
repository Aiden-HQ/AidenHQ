import { HOUR_MS, NeedsAuthorization, type AuthNeed, type FetchFrom, type HttpRequest, type HttpResponse, type Json } from "@aidenhq/core-sdk";
import { dig, isRec, str } from "./json.ts";
import { Rates, type Tier } from "./rate.ts";

// What the module reaches GitHub through: the host's `http.fetch` (credential injected by the kernel for the bound account),
// injected so a test serves recorded or synthetic answers.
export type Http = (req: HttpRequest) => Promise<HttpResponse>;
// `rates`: the worker's shared record of GitHub's budgets (rate.ts `rates`); a test leaves it out for one of its own.
export type Deps = { http: Http; now(): number; config: Config; /** The bot login of the App the install writes as (the host's `app.identity`); undefined when no App is set up. */ appLogin?(): Promise<string | undefined>; warn?: (message: string) => void; rates?: Rates };
// What to cover. Read from the module's settings by the worker (settings.read); a test passes lists.
export type Config = { orgs(): Promise<string[]>; coverage(): Promise<string[]>; repos(): Promise<string[]>; /** The orgs whose every live, non-fork repo gets a feed: the fleet's (`github_fleet_org`, code review's and Ship's default repos) and Ship's fleet `org/*` entries. */ watchedOrgs?(): Promise<string[]>; /** The workspace's agent signature template (`agent_signature`), which the feed reads as AidenHQ's text besides the default and legacy's footer. */ signature?(): Promise<string | undefined>; /** The repos whose merge queue the feed reads (the ones approval-carry is on for). */ queued?(): Promise<Record<string, string>>; /** The branches auto-deploying apps build from (the kernel's `codehost.deploy_branches`): the feed announces their moves too. */ deployBranches?(): Promise<{ repo: string; branch: string }[]>; /** The source's people still without an email, after a user id (the declared read `no_email`), for the `emails` scope. */ noEmail?(after: string): Promise<{ user_id: string; handle: string }[]>; /** The attempt whose jobs the warehouse holds, of each of a repo's runs that has one (the declared read `jobs_read`). */ jobsRead?(repo: string, runIds: string[]): Promise<{ run_id: string; jobs_attempt: number }[]> };

export class RateLimited extends Error {
  retryAfterMs: number | undefined;
  constructor(retryAfterMs: number | undefined, why: string) {
    super(why);
    this.retryAfterMs = retryAfterMs;
  }
}
// A bulk walk that has not sent a request yet finds its budget at the bulk floor: it yields its scope to `resetAt` (the
// source answers an empty page at the same place, so the wait is no failed pass).
export class Yield extends Error {
  readonly resetAt: number;
  constructor(resetAt: number) {
    super("the warehouse walk yields to GitHub's rate floor");
    this.resetAt = resetAt;
  }
}
// A GraphQL or REST cursor GitHub no longer accepts (the item it pointed at moved, or the page is gone).
export class CursorRejected extends Error {}

// A read whose path names a repository (`/repos/owner/name/...`): a 403 on one is a grant to that one repo, not the
// credential's, so it stays an ordinary failed pass (the App loses access to one repo; the owner grants it back and the next
// pass reads it). Every other read is credential-level (a user/org/account, a search, a listing): a 403 there is the sign-in's.
const REPO_PATH = /^\/repos\/[^/]+\/[^/]+(?:[/?#]|$)/;

// GitHub's words for a refusal: a 422 says only "Validation Failed" at the top; its cause (an org blocked by SAML SSO) is in `errors[].message`.
function said(body: unknown): string {
  const top = str(dig(body, "message"));
  const errors = dig(body, "errors");
  const each = Array.isArray(errors) ? errors.map((e) => (typeof e === "string" ? e : str(dig(e, "message")))).filter(Boolean) : [];
  return each.length ? each.join("; ") : top;
}

// The need a REST refusal means, or undefined when it is an ordinary error. A 401 is a sign-in the owner reconnects; an org's
// SAML SSO (the 422 search refusal, or the `x-github-sso: required` header on a 403) and an OAuth app it restricts are their
// own pages; a GitHub App not installed is a 404 on an org read. A generic 403 only counts on a credential-level read (any
// path that is not one repository's): on one repository it is that repo's grant, which a backoff would not fix. GitHub's own
// words travel in `message`.
export function authNeed(status: number, headers: Record<string, string>, body: unknown, path: string): AuthNeed | undefined {
  const message = said(body);
  const sso = headers["x-github-sso"] ?? "";
  const ssoUrl = /\burl=(\S+)/.exec(sso)?.[1];
  const org = /\/orgs\/([^/]+)\/sso/.exec(ssoUrl ?? "")?.[1];
  if (status === 403 && /^required/i.test(sso) && ssoUrl) return { cause: "sso", message: message || `the ${org ?? "organization"} organization needs single sign-on authorized`, url: ssoUrl };
  const saml = /Access to the requested organization \(([A-Za-z0-9][A-Za-z0-9-]*)\) is blocked by SAML/i.exec(message);
  if (status === 422 && saml) return { cause: "sso", message, url: `https://github.com/orgs/${saml[1]}/sso` };
  if (status === 403 && /OAuth App access restrictions/i.test(message)) {
    const who = /the [`'"]?([A-Za-z0-9-]+)[`'"]? organization/i.exec(message)?.[1];
    return { cause: "restricted", message, ...(who ? { url: `https://github.com/orgs/${who}/settings/oauth_application_policy` } : {}) };
  }
  if (status === 401) return { cause: "expired", message: message || "GitHub refused the sign-in (401)" };
  // A read of an org GitHub answers 404 for is the App not installed on it (the read that made the detector open the agglayer
  // source): the owner installs the App there, which a retry cannot do. A 404 on one repo, or on any other path, is a gone
  // object and stays an ordinary failure.
  const missingOrg = /^\/orgs\/([A-Za-z0-9-]+)(?:[/?#]|$)/.exec(path)?.[1];
  if (status === 404 && missingOrg) return { cause: "app_not_installed", message: message || `the App may not be installed on ${missingOrg}`, url: `https://github.com/organizations/${missingOrg}/settings/installations` };
  if (status === 403 && !REPO_PATH.test(path)) return { cause: "forbidden", message: message || "GitHub refused the read (403)" };
  return undefined;
}

// A GraphQL answer with no data at all: every top-level field is null (or `data` is null), so a denial in `errors` refused the
// whole query rather than one item in it.
const deniedWhole = (body: unknown): boolean => {
  const data = dig(body, "data");
  if (data === null || data === undefined) return true;
  return isRec(data) && Object.values(data).every((v) => v === null);
};

// The need a GraphQL `FORBIDDEN` means: an org's SSO, its IP allow-list or OAuth-app policy, or a plain refusal. `org` is
// the organization the query named (its `org` variable), used only when the message does not name one itself: a bare word
// in a sentence ("organization SAML enforcement") is never read as a login. A plain refusal carries no page: the policy page
// only fits a refusal GitHub names as an OAuth-policy restriction, so anything else keeps the provider's words and lets the
// kernel fall back to the connection's Connect dialog (a board the account lost access to cannot be fixed on a policy page).
export function forbiddenNeed(error: unknown, text: string, org?: unknown): AuthNeed {
  const message = str(dig(error, "message")) || text;
  const extensions = dig(error, "extensions");
  const ext = isRec(extensions) ? extensions : {};
  const named = /organization\s*\(([A-Za-z0-9][A-Za-z0-9-]*)\)/i.exec(message)?.[1];
  const who = named ?? (typeof org === "string" && org ? org : undefined);
  const sso = ext["saml_failure"] === true || /single sign-on|SAML/i.test(message);
  if (ext["ip_allow_list_failure"] === true) return { cause: "restricted", message, ...(who ? { url: `https://github.com/orgs/${who}/settings/security` } : {}) };
  if (sso) return { cause: "sso", message, ...(who ? { url: `https://github.com/orgs/${who}/sso` } : {}) };
  if (/OAuth App access restrictions|OAuth application policy/i.test(message))
    return { cause: "restricted", message, ...(who ? { url: `https://github.com/orgs/${who}/settings/oauth_application_policy` } : {}) };
  return { cause: "forbidden", message };
}

// Whether a GraphQL `FORBIDDEN` is the credential's (an org's SSO, IP allow-list or OAuth policy, or a board it cannot read),
// not one repository's grant. A bare refusal on a per-repo query (no `org` variable, no org-level extension) is that repo's,
// so it stays an ordinary failed pass: the owner grants the App that repo and the next pass reads it, rather than backing the
// whole scope off for a day. Org-level signals (the extensions, an OAuth-policy message, or a query that named an org) are
// the credential's.
export function orgLevelForbidden(error: unknown, variables: Record<string, unknown>): boolean {
  const extensions = dig(error, "extensions");
  const ext = isRec(extensions) ? extensions : {};
  if (ext["saml_failure"] === true || ext["ip_allow_list_failure"] === true) return true;
  const message = str(dig(error, "message"));
  if (/OAuth App access restrictions|OAuth application policy/i.test(message)) return true;
  return typeof variables["org"] === "string" && variables["org"] !== "";
}

const API = "https://api.github.com";
const REST_HEADERS = { accept: "application/vnd.github+json", "user-agent": "aidenhq", "x-github-api-version": "2022-11-28" };
const EDGE_FAILURE = new Set([408, 500, 502, 503, 504]);
export const READ_ATTEMPTS = 3;
const REST_REJECTED = /INVALID_CURSOR_ARGUMENTS|does not appear to be a valid cursor/i;

const EDGE_BACKOFF_MS = 200;

/** The pause before a read GitHub's edge failed is sent again: 200ms after the first attempt, 400ms after the second. */
export const edgeWait = (attempt: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, EDGE_BACKOFF_MS * 2 ** (attempt - 1)));

/** A read GitHub's edge failed as a whole (a 502 or 504 on a heavy page, a request-level GraphQL 5xx) sent again, a bounded
 *  number of times, a short backoff between: a read creates nothing, and one blink must not cut a whole pass. Never for a write. */
export async function readAgain(send: () => Promise<HttpResponse>): Promise<HttpResponse> {
  for (let attempt = 1; ; attempt++) {
    const r = await send();
    if (!EDGE_FAILURE.has(r.status) || attempt >= READ_ATTEMPTS) return r;
    await edgeWait(attempt);
  }
}

type Answer = { status: number; body: unknown; headers: Record<string, string>; etag: string };

// `tier` (rate.ts): a warehouse walk is `bulk` and holds off at half of a limit; the change feed reads to the last request.
// The host's http call can't wait, so a bulk walk checks before its first request (Yield) and pauses its scope after its
// page while a budget it read from is at the floor (`pause`).
export function client(deps: Pick<Deps, "http" | "now">, rates: Rates, tier: Tier, who = "tool", rest = API) {
  const touched = new Set<string>();
  let sent = false;
  const refused = (status: number, h: Record<string, string>, body: unknown, budget?: string): RateLimited | undefined => {
    const message = str(dig(body, "message"));
    const retry = Number(h["retry-after"]);
    const reset = Number(h["x-ratelimit-reset"]);
    const limited = status === 429 || (status === 403 && (h["x-ratelimit-remaining"] === "0" || Number.isFinite(retry) || /rate limit|abuse/i.test(message)));
    if (!limited) return undefined;
    const ms = Number.isFinite(retry) ? retry * 1000 : Number.isFinite(reset) ? Math.max(0, reset * 1000 - deps.now()) : undefined;
    return new RateLimited(ms, `GitHub rate limit: ${status} ${message.slice(0, 120)}${spenders(budget)}`.trim());
  };
  // What this worker saw spent the budgets this walk read from: the scope that meets a limit is often not the one that spent it.
  const spenders = (budget?: string): string => {
    const named = rates.spenders(budget ? [budget] : touched);
    return named ? ` (requests this window: ${named})` : "";
  };
  const parse = (r: HttpResponse): unknown => {
    if (!r.body) return null;
    try {
      return JSON.parse(r.body);
    } catch {
      return { message: r.body.slice(0, 200) };
    }
  };
  const done = (r: HttpResponse, path: string, graphql: boolean): Answer => {
    const body = parse(r);
    const key = rates.note(path, graphql, r);
    // A 304 spends nothing (GitHub doesn't count it), so a walk whose reads were all 304s has no budget to pause for.
    if (key && r.status !== 304) {
      touched.add(key);
      rates.spend(key, who);
    }
    // A rate limit is transient (the walk pauses its scope), never an authorization refusal the owner must clear.
    const limited = refused(r.status, r.headers, body, key);
    if (limited) throw limited;
    return { status: r.status, body, headers: r.headers, etag: r.headers["etag"] ?? "" };
  };
  const send = (req: HttpRequest, path: string, graphql: boolean): Promise<HttpResponse> => {
    const key = rates.keyOf(path, graphql);
    if (key) touched.add(key);
    // Once a page has begun it is read to its end (a page thrown away would be read again); it pauses after.
    const resetAt = sent || !key ? undefined : rates.heldTo(key, tier, deps.now());
    if (resetAt !== undefined) throw new Yield(resetAt);
    sent = true;
    return readAgain(() => deps.http(req));
  };
  // A REST or GraphQL read GitHub answered with an authorization refusal only is a typed need, so the kernel backs its scope
  // off instead of retrying every pass; every other failure stays the ordinary error the walk already raises.
  const authorized = (r: Answer, path: string): Answer => {
    if (r.status < 300) return r;
    const need = authNeed(r.status, r.headers, r.body, path);
    if (need) throw new NeedsAuthorization(need);
    return r;
  };
  const read = async (path: string, etag?: string): Promise<Answer> => done(await send({ url: `${rest}${path}`, credential: true, headers: { ...REST_HEADERS, ...(etag ? { "if-none-match": etag } : {}) } }, path, false), path, false);
  return {
    // A read of the REST API whatever GitHub answers (a rate limit apart): for a caller that decides what a 403 or 404 means.
    read,
    // A conditional read of the REST API: 304 and 410 are answers, any other failure throws.
    async get(path: string, etag?: string): Promise<Answer> {
      const r = authorized(await read(path, etag), path);
      if (r.status >= 300 && r.status !== 304 && r.status !== 410) throw new Error(`GitHub GET ${path.split("?")[0]}: ${r.status} ${str(dig(r.body, "message")).slice(0, 120)}`.trim());
      return r;
    },
    // A named query document (graphql/<name>.graphql) with its variables. A cursor GitHub rejects is CursorRejected; any
    // other error GitHub answers with fails the read, except errors that name single nodes (`partial`), which the caller reads.
    async graphql(document: string, variables: Record<string, unknown>, o: { partial?: boolean } = {}): Promise<{ data: unknown; errors: unknown[] }> {
      const r = authorized(done(await send({ url: `${rest}/graphql`, credential: true, graphql: { document, variables }, headers: { "user-agent": "aidenhq" } }, "/graphql", true), "/graphql", true), "/graphql");
      if (r.status >= 300) throw new Error(`GitHub GraphQL ${document}: ${r.status} ${str(dig(r.body, "message")).slice(0, 120)}`.trim());
      const errors = isRec(r.body) && Array.isArray(r.body["errors"]) ? r.body["errors"] : [];
      const text = JSON.stringify(errors).slice(0, 400);
      if (errors.some((e) => str(dig(e, "type")) === "RATE_LIMITED")) {
        // GitHub names the wait on this answer too: Retry-After for a secondary limit, else the window's reset once the budget is spent; never the scheduler's minimum.
        const retry = Number(r.headers["retry-after"]);
        const reset = Number(r.headers["x-ratelimit-reset"]);
        const wait = Number.isFinite(retry) ? retry * 1000 : r.headers["x-ratelimit-remaining"] === "0" && Number.isFinite(reset) ? Math.max(0, reset * 1000 - deps.now()) : undefined;
        throw new RateLimited(wait, `GitHub rate limit: ${text.slice(0, 120)}${spenders("owner/graphql")}`);
      }
      if (REST_REJECTED.test(text)) throw new CursorRejected(text);
      // A GraphQL 200 carries its refusal inside `errors`: a FORBIDDEN the org's SSO or OAuth-app policy causes is the same
      // authorization refusal a REST 403 is, so the scope backs off rather than retrying every pass. An item's own refusal
      // (`partial`) leaves the rest of the read readable; a denial of the whole query (every `data` field null, no path) is
      // never one of those, so it still backs off.
      const forbidden = errors.find((e) => str(dig(e, "type")) === "FORBIDDEN");
      if (forbidden && (!o.partial || deniedWhole(r.body)) && orgLevelForbidden(forbidden, variables)) throw new NeedsAuthorization(forbiddenNeed(forbidden, text, variables["org"]));
      if (errors.length && !o.partial) throw new Error(`GitHub answered with errors: ${text.slice(0, 300)}`);
      return { data: isRec(r.body) ? r.body["data"] : null, errors };
    },
    // How long a bulk read of `path` would wait for the floor of the budget it spends, when that budget is known before sending (none otherwise).
    held: (path: string, graphql = false): number | undefined => {
      const key = rates.keyOf(path, graphql);
      const resetAt = key ? rates.heldTo(key, tier, deps.now()) : undefined;
      return resetAt === undefined ? undefined : Math.max(1, resetAt - deps.now());
    },
    // How long a bulk scope waits before its next page while a budget it read from is at its floor (none otherwise).
    pause: (): number | undefined => {
      const now = deps.now();
      const resetAt = Math.max(0, ...[...touched].map((k) => rates.heldTo(k, tier, now) ?? 0));
      return resetAt > now ? resetAt - now : undefined;
    },
  };
}
export type Gh = ReturnType<typeof client>;

// What one fetch reads: where the host says to read from, the walk, the scope's module state and the time.
export type Read = { gh: Gh; from: FetchFrom; mode: "live" | "history"; state: Record<string, Json>; now: number };

// Sizes a test may shrink so a walk covers its page and window limits with a few items.
export type Tuning = { page?: number; window?: number; searchPage?: number; searchPages?: number };
// A time as GitHub's search qualifiers and ours spell it: whole seconds.
export const sec = (t: string): string => t.replace(/\.\d+Z$/, "Z");
// How far a live walk reads back past its cursor (the source decl's `overlapMs`): a change GitHub lists late is still seen.
export const OVERLAP_MS = 2 * HOUR_MS;
