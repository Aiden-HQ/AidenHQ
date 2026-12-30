import { isoZ, NeedsAuthorization, z, type FetchFrom, type FetchResult, type Json, type PreserveScope, type ScopeDecl, type StartResult } from "@aidenhq/core-sdk";
import { client, CursorRejected, OVERLAP_MS, RateLimited, sec, Yield, type Config, type Deps, type Gh, type Read, type Tuning } from "./api.ts";
import { DECL } from "./decl.ts";
import { emailsFetch } from "./emails.ts";
import { eventOf, feedPass, parseState, storable, tokenOf } from "./feed.ts";
import { dig, isRec, list, str } from "./json.ts";
import { orgFetch } from "./org.ts";
import { Rates } from "./rate.ts";
import { velocityFetch } from "./velocity.ts";

// The GitHub source (docs/design/sources.md): three kinds of scope on one connection.
//   feed:<repo>      the change feed's events: a token cursor of ETags, the page cache and prior state in module state
//   org:<org>        issues, pull requests and Projects boards: a time cursor
//   velocity:<repo>  pull requests with reviews, timeline, size, checks, comments, threads and files: 365 days of history
//   emails:<org>     people's emails (their profile's, else their commits'): a token cursor (emails.ts)
//   branch:<repo>@<branch>  an auto-deploying app's branch (the kernel's `codehost.deploy_branches`): its moves, as `push`
// Mapping only: the host owns the store, cursors, backoff and history. `config` says what to cover; `http` is the host's.

// The feed runs for the loaded modules that declare `feeds: [github.feed]`, over the repos their settings list (`feed_repos`); everything
// else ingests only with the connection's bulk toggle on.
const FEED_EVERY_MS = 30_000;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
// `local` is the install's own code host (core/src/code): its repos have no GitHub API path, so no feed or branch scope names them.
const onGitHub = (repo: string) => REPO.test(repo) && !repo.toLowerCase().startsWith("local/");
// A branch name git allows (no space, control character or ~^:?*[\\); the URL path encodes it.
const BRANCH = /^[^\s\x00-\x1f\x7f~^:?*[\\]{1,200}$/;
const VELOCITY_DAYS = 365;

// How often a repo's warehouse walk runs follows how recently the repo changed: an eighth of the time since its last activity, from
// the source's 15 minutes (a repo that changed in the last two hours) to a day (quiet for eight days or more), so a quiet repo's first
// change is read at most an eighth of its silence late, and a day at worst. A live walk that reads anything marks the repo active, and
// the next hourly listing declares it fast again. A repo whose first baseline isn't in, or one the warehouse read doesn't know, keeps
// the source's cadence; so does every repo when that read fails.
const QUIET_FRACTION = 8;
const QUIET_MAX_MS = 24 * 3_600_000;
export function cadenceOf(a: { baselined: boolean; last_at: string | null } | undefined, everyMs: number, now: number): number | undefined {
  if (!a?.baselined) return undefined;
  const age = a.last_at === null ? Infinity : Math.max(0, now - Date.parse(a.last_at));
  return Math.min(QUIET_MAX_MS, Math.max(everyMs, Math.floor(age / QUIET_FRACTION)));
}

export function githubSource(deps: Deps, tuning: Tuning = {}) {
  const now = () => deps.now();
  const rates = deps.rates ?? new Rates();
  return {
    decl: DECL,

    async scopes(_account: string, preserve?: PreserveScope): Promise<ScopeDecl[]> {
      // A few listing pages per account, read like a tool's: holding them off would drop the account's scopes for the pass.
      const gh = client(deps, rates, "call");
      const out: ScopeDecl[] = [];
      for (const repo of await watchedRepos(gh, deps.config, deps.warn, undefined, preserve)) out.push({ scope: `feed:${repo.toLowerCase()}`, retire: "keep", historyDays: 0, everyMs: FEED_EVERY_MS, requiredBy: ["@feeds"] });
      // An app's own branch is read whatever else is watched (a repo the feed also reads announces a default-branch move twice;
      // the apps platform takes a commit once). A lookup that fails leaves existing branch scopes and their tips as they are.
      try {
        for (const b of (await deps.config.deployBranches?.()) ?? []) if (onGitHub(b.repo) && BRANCH.test(b.branch)) out.push({ scope: `branch:${b.repo.toLowerCase()}@${b.branch}`, retire: "keep", historyDays: 0, everyMs: FEED_EVERY_MS, requiredBy: ["@feeds"] });
      } catch (err) {
        // The whole branch list failed, so no narrower prefix can say which branch scopes are unsettled.
        preserve?.("branch:", ["@feeds"]);
        deps.warn?.(`github: no app branch scopes this time: ${err instanceof Error ? err.message : String(err)}`);
      }
      const orgs = (await deps.config.orgs()).filter((o) => NAME.test(o));
      for (const org of orgs) out.push({ scope: `org:${org.toLowerCase()}`, retire: "keep" });
      // People's emails, read through the first org's commits, for the apps platform's people matching.
      if (orgs[0] && deps.config.noEmail) out.push({ scope: `emails:${orgs[0].toLowerCase()}`, retire: "keep", historyDays: 0, requiredBy: ["@feeds"] });
      // A failed read costs only the cadence this time: every repo keeps the source's.
      const active = new Map<string, { baselined: boolean; last_at: string | null }>();
      try {
        for (const r of (await deps.config.activity?.()) ?? []) active.set(r.repo.toLowerCase(), r);
      } catch (err) {
        deps.warn?.(`github: no repo activity this time, so every repo keeps the default cadence: ${err instanceof Error ? err.message : String(err)}`);
      }
      const coverage = await deps.config.coverage();
      const owners = [...new Set([...orgs, ...coverage.map((e) => e.split("/")[0] ?? "")].filter((o) => NAME.test(o)))];
      for (const owner of owners) {
        // An owner whose repos can't be listed keeps its existing warehouse scopes until the next listing: the scopes already
        // found, the feeds above all, still reach the host.
        const listed = await coveredRepos(gh, owner, coverage);
        for (const repo of listed.repos) {
          const everyMs = cadenceOf(active.get(repo.toLowerCase()), DECL.everyMs, now());
          out.push({ scope: `velocity:${repo.toLowerCase()}`, retire: "keep", historyDays: VELOCITY_DAYS, ...(everyMs === undefined ? {} : { everyMs }) });
        }
        if (listed.failed !== undefined) {
          preserve?.(`velocity:${owner.toLowerCase()}/`, []);
          deps.warn?.(`github: no warehouse scopes for ${owner} this time: ${listed.failed}`);
        }
        // A named coverage repo whose own lookup failed is the only velocity scope unsettled: explicitly removed repos still retire.
        for (const repo of listed.unresolved) {
          preserve?.(`velocity:${repo}`, []);
          deps.warn?.(`github: no warehouse scope for ${repo} this time`);
        }
      }
      return out;
    },

    // A feed takes its first read as its baseline whatever the start; org and velocity scopes start a time cursor.
    async start(scope: string, since: Date | "now"): Promise<StartResult> {
      if (scope.startsWith("feed:") || scope.startsWith("branch:") || scope.startsWith("emails:")) return { kind: "token", token: "" };
      return { kind: "time", high: isoZ(since === "now" ? now() : since.getTime()) };
    },

    // The kernel hands module state back as it stored it: JSON.
    async fetch(scope: string, from: FetchFrom, mode: "live" | "history", stored: Record<string, unknown>): Promise<FetchResult> {
      // The feed is what Ship and code review act on: it reads like a tool. The warehouse walks are bulk.
      const gh = client(deps, rates, scope.startsWith("feed:") || scope.startsWith("branch:") ? "call" : "bulk", scope);
      const state: Record<string, Json> = JSON.parse(JSON.stringify(stored));
      try {
        return await read(scope, { gh, from, mode, state, now: now() });
      } catch (err) {
        // Nothing was read: an empty page at the same place with the wait, so the scope sleeps to the reset and no pass fails.
        // `unread`: it says nothing of GitHub, so a scope waiting on an authorization keeps waiting.
        if (err instanceof Yield && "since" in from) {
          const high = mode === "live" ? isoZ(Date.parse(from.since) + OVERLAP_MS) : "until" in from ? sec(from.until) : sec(from.since);
          return { page: { items: [], next: { kind: "time", high, ...(from.page ? { page: from.page } : {}) }, done: false, yieldMs: Math.max(1, err.resetAt - now()), unread: true } };
        }
        // A token cursor (the feed, emails): an empty page at the same token.
        if (err instanceof Yield) return { page: { items: [], next: { kind: "token", token: "token" in from ? from.token : "" }, done: false, yieldMs: Math.max(1, err.resetAt - now()), unread: true } };
        if (err instanceof RateLimited) return { rateLimited: { ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }), why: err.message.slice(0, 500) } };
        if (err instanceof CursorRejected) return { cursorInvalid: true };
        // Authorization only (the owner must reconnect, authorize SSO or grant the app): the kernel backs the scope off instead
        // of retrying every pass, and shows one state with GitHub's own words and the page that fixes it.
        if (err instanceof NeedsAuthorization) return { needsAuthorization: err.need };
        throw err;
      }
    },
  };

  async function read(scope: string, r: Read): Promise<FetchResult> {
    const t = r.now;
    const [kind = "", ...rest] = scope.split(":");
    const name = rest.join(":");
    if (kind === "org") return orgFetch(name, r, tuning);
    if (kind === "velocity") return velocityFetch(name, r, tuning, deps.config.jobsRead);
    if (kind === "branch") return branchFetch(name, r);
    if (kind === "emails" && r.mode === "history") return unserved(r.from);
    if (kind === "emails") return deps.config.noEmail ? emailsFetch(name, r, deps.config.noEmail) : { page: { items: [], done: true } };
    if (kind !== "feed") throw new Error(`unknown scope ${scope}`);
    // A feed has no history to read: a history walk names the range it could not serve.
    if (r.mode === "history") return unserved(r.from);
    const queue = (await deps.config.queued?.())?.[name.toLowerCase()] ?? null;
    const pass = await feedPass(r.gh, name, parseState(r.state["feed"]), t, queue, deps.appLogin, await deps.config.signature?.(), deps.echo);
    // The host drops an item it refuses whole and still commits the state: an event it would refuse fails the pass instead (eventOf).
    const events = pass.events.map(eventOf);
    // The time of the read, with its milliseconds: an event is news only when it is not before the scope started.
    const at = new Date(t).toISOString();
    const lost = pass.loss ? { lost: [{ from: isoZ(pass.state.base), to: isoZ(t) }] } : {};
    // The feed's position (its ETags), as the token cursor carries it.
    const position = tokenOf(pass.state);
    return {
      page: {
        // One item for the whole pass: the host commits items in chunks and the feed's state only with the last one, so the
        // pass's edges, its `github.pr_state` (last) and the state that produced them must share one item to commit together.
        items: events.length ? [{ at, events }] : [],
        next: { kind: "token", token: position },
        done: true,
        // Stored as jsonb too: the PR texts it caches are made storable like the events.
        state: { set: { feed: storable(json(pass.state)) } },
        ...lost,
      },
    };
  }
}

// A history walk over a source that cannot read a past range answers the range it was asked for as lost, never an empty read.
function unserved(from: FetchFrom): FetchResult {
  if (!("until" in from)) throw new Error("a history read names a window");
  return { page: { items: [], done: true, lost: [{ from: from.since, to: from.until }] } };
}

// One branch's moves (an auto-deploying app's): a conditional read of its head, the first read a baseline. A move is a `push`
// event like the feed's, for the apps platform's reconcile pass; a branch that is gone says nothing.
// `n`: the moves seen, so a branch that returns to a commit announces that move again (ids stay stable across a retried read).
const BranchState = z.object({ tip: z.string().optional(), etag: z.string().optional(), n: z.number().int().default(0) });
async function branchFetch(name: string, r: Read): Promise<FetchResult> {
  if (r.mode === "history") return unserved(r.from);
  const at = name.indexOf("@");
  const repo = name.slice(0, at), branch = name.slice(at + 1);
  const was = BranchState.catch({ n: 0 }).parse(r.state["branch"] ?? {});
  const got = await r.gh.read(`/repos/${repo}/branches/${encodeURIComponent(branch)}`, was.etag);
  if (got.status === 404 || got.status === 304) return { page: { items: [], next: { kind: "token", token: was.tip ?? "" }, done: true } };
  if (got.status >= 300) throw new Error(`GitHub answered ${got.status} reading ${repo}'s branch ${branch}`);
  const sha = str(dig(got.body, "commit", "sha"));
  const moved = Boolean(sha && was.tip && sha !== was.tip);
  const n = was.n + (moved ? 1 : 0);
  const items = moved && was.tip ? [{ at: new Date(r.now).toISOString(), events: [eventOf({ resource: repo, id: `${repo}@${branch}:push:${n}`, kind: "push", data: { ref: `refs/heads/${branch}`, before: was.tip, after: sha } })] }] : [];
  return { page: { items, next: { kind: "token", token: sha || (was.tip ?? "") }, done: true, state: { set: { branch: json({ tip: sha || was.tip, etag: got.etag, n }) } } } };
}

// What a scope's module state holds is JSON by construction.
const json = (v: unknown): Json => JSON.parse(JSON.stringify(v));

// Whether one repository read (a listing row, or one repo's own `/repos/owner/name`) is a repo a scope covers: never disabled;
// a listing row never a fork or archived one, while `named` (an entry in `github_warehouse_coverage`) covers the exact repo it
// names. The feed's fleet-org scopes list with no named coverage, so they cover only live, non-fork repos.
function repoCovered(r: unknown, named = false): boolean {
  return dig(r, "disabled") !== true && (named || (dig(r, "fork") !== true && dig(r, "archived") !== true));
}

// What a repository listing established, and what it could not settle: the whole owner's repos when `failed`, and each
// named coverage entry whose own lookup failed.
type RepoListing = { repos: string[]; failed: string | undefined; unresolved: string[] };

// The repos of `owner` the velocity data covers: no entry for it (or an empty setting) means all of its repos (forks and
// archived ones apart); named `owner/repo` entries only those.
async function coveredRepos(gh: Gh, owner: string, coverage: string[]): Promise<RepoListing> {
  const mine = coverage.map((e) => e.toLowerCase()).filter((e) => e === owner.toLowerCase() || e.startsWith(`${owner.toLowerCase()}/`));
  const whole = !coverage.length || mine.includes(owner.toLowerCase());
  const repos = new Map<string, string>();
  const add = (r: unknown, named = false) => {
    const full = str(dig(r, "full_name"));
    if (!full || !repoCovered(r, named)) return;
    const [o, n] = full.split("/");
    if (o && n && NAME.test(o) && NAME.test(n)) repos.set(full.toLowerCase(), full);
  };
  async function listing(path: string, only?: (r: unknown) => boolean): Promise<number> {
    let found = 0;
    for (let page = 1; page <= 30; page++) {
      const r = await gh.get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const rows = isRec(r.body) ? [] : list(r.body);
      for (const row of rows) if (dig(row, "fork") !== true && (!only || only(row))) {
        add(row);
        found++;
      }
      if (rows.length < 100) break;
    }
    return found;
  }
  let failed: string | undefined;
  if (whole) {
    try {
      const acct = await gh.read(`/users/${owner}`);
      // A 404 is GitHub's confirmed answer that the account does not exist (renamed or deleted): it has no repos, so its
      // derived scopes may retire. Every other non-200 is an incomplete listing.
      const gone = acct.status === 404;
      if (!gone && acct.status !== 200) throw new Error(`couldn't read the GitHub account ${owner} (GitHub said ${acct.status})`);
      if (!gone) {
        if (dig(acct.body, "type") !== "User") await listing(`/orgs/${owner}/repos?type=all`);
        // /users/<login>/repos shows a user's public repos only, even to that user: the signed-in user's own account lists through /user/repos.
        else if (!(await listing(`/user/repos?affiliation=owner`, (r) => str(dig(r, "owner", "login")).toLowerCase() === owner.toLowerCase()))) await listing(`/users/${owner}/repos?type=owner`);
      }
    } catch (err) {
      failed = err instanceof Error ? err.message : String(err);
    }
  }
  const unresolved: string[] = [];
  for (const e of mine) {
    if (e === owner.toLowerCase() || repos.has(e)) continue;
    // A named repo that is gone (renamed, deleted, no longer visible) is skipped, not a failure of every other scope.
    try {
      const r = await gh.read(`/repos/${e}`);
      if (r.status === 404) continue;
      if (r.status >= 300) throw new Error(`GitHub GET /repos/${e}: ${r.status}`);
      add(r.body, true);
    } catch {
      unresolved.push(e);
    }
  }
  return { repos: [...repos.values()], failed, unresolved };
}

/**
 * The repos the change feed watches: the one definition `scopes()` declares feeds from and `feedWatches` answers with. The
 * repos the settings name, and every live, non-fork repo of each watched org (listed as the owner's sign-in, so an
 * App-covered repository read is no evidence the feed watches it). An org that can't be listed costs only its own repos this
 * time: `preserve` gets its `feed:<org>/` prefix so existing scopes stay, and it warns. `only`: the one repo asked about,
 * so an org is listed only when it owns it.
 */
export async function watchedRepos(gh: Gh, config: Config, warn: ((m: string) => void) | undefined, only?: string, preserve?: PreserveScope): Promise<string[]> {
  const out = new Map<string, string>();
  for (const repo of await config.repos()) if (onGitHub(repo)) out.set(repo.toLowerCase(), repo);
  const owner = only?.split("/")[0]?.toLowerCase();
  for (const org of (await config.watchedOrgs?.()) ?? []) {
    if (!NAME.test(org) || (owner !== undefined && org.toLowerCase() !== owner) || (only !== undefined && out.has(only.toLowerCase()))) continue;
    const listed = await coveredRepos(gh, org, []);
    if (listed.failed !== undefined) {
      // One repo asked about gets the failure (a wait must not read "not watched" from an outage); the scopes pass carries on.
      if (only !== undefined) throw new Error(listed.failed);
      preserve?.(`feed:${org.toLowerCase()}/`, ["@feeds"]);
      warn?.(`github: no feeds for the org ${org} this time: ${listed.failed}`);
    }
    for (const repo of listed.repos) if (!out.has(repo.toLowerCase())) out.set(repo.toLowerCase(), repo);
  }
  return [...out.values()];
}
