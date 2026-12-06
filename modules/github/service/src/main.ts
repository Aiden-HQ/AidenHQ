// The GitHub process (module.yaml services.github): github-mcp's two connections and sign-in (8086, 8087) and the code host
// (8100) in one Node process, sharing the owner's one sign-in. Reads its files and
// settings, then serves service.ts.
//   CODEHOST_KEY_FILE       the module's own token: the kernel calls the executor with it, and it reports outcomes with it
//   TASKS_DIR               the job workspaces (work/tasks, read-only: their boxes' bundles); absent: push and pr fail, saying so
//   CACHE_DIR               the bare cache clones and the held writes (its data dir)
//   GITHUB_FLEET_ORG        github_fleet_org: where the fleet's repos live on GitHub ("" while unset)
//   INSTANCE_REPO, PRODUCT_REPO
//   GITHUB_LISTED_REPOS     the listed repos (compile's listed_repos: the Maintainer's and Ship's lists, comma-separated):
//                           the fleet merges and closes there as in the fleet org
//   GITHUB_CODE_REVIEW_REPOS the repos code review watches by an entry of its own (compile's code_review_repos): the change feed
//                           watches them too, so an outside-org repo listed only there still gets its PR snapshots and events
//   GITHUB_REVIEW_GATED     the repos code review gates (comma-separated; compile derives it): their merges need its
//                           `aidenhq/review` status green on the head; its API (the module's own token) gives findings and tier
// Its loops start here: the change feed (feed.ts: the one timer-driven reader of GitHub, which also schedules the src_github sync
// and Flow's churn and backfill, and feeds Flow and the release train in-process), the merge queue, the held
// writes, the release train's kernel-only minute and the reviewed refs' tidying. The PR watch is the
// ship module's (modules/ship): it reaches GitHub, code review's verdict and pr-tasks.json through /internal/ship/* here
// (ship-routes.ts), with its own module token.
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mergeable } from "./git-auth.ts";
// github-mcp's built entry (the image builds it beside this tree): it starts both connections and hands back the owner's access.
import { startGithubMcp } from "../../connections/github-mcp/dist/src/main.js";
import { createService, shipAdoptions } from "./service.ts";
import { createReviewGate } from "./review-gate.ts";
import { serveOps } from "./ops.ts";
import { shipRoutes } from "./ship-routes.ts";
import { isModuleToken } from "../../connections/github-mcp/dist/src/module-caller.js";
import { startTidy } from "./tidy.ts";
import { createFeed } from "./feed.ts";
import { kernelClient } from "@aidenhq/sdk/kernel-client";
import { kernelEvents } from "@aidenhq/sdk/event-send";

const env = process.env;
const read = (f?: string) => (f && existsSync(f) ? readFileSync(f, "utf8").trim() : "");
const log = (msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ svc: "github", msg, ...f }));
const key = read(env.CODEHOST_KEY_FILE);
if (!key) throw new Error("github: CODEHOST_KEY_FILE is empty");
const { access, app: githubApp, reportNeed, sync, sources, useFeed } = await startGithubMcp();
const fleetOrg = env.GITHUB_FLEET_ORG ?? "";

const listed = (env.GITHUB_LISTED_REPOS ?? "").split(",").map((r) => r.trim()).filter(Boolean);
const reviewRepos = (env.GITHUB_CODE_REVIEW_REPOS ?? "").split(",").map((r) => r.trim()).filter(Boolean);
// Whether code review gates a repo, and its findings and pass for the merge queue and ship's decision (the status is the gate).
const reviewGate = createReviewGate({ gated: (env.GITHUB_REVIEW_GATED ?? "").split(",").filter(Boolean), url: "http://code-review:8098", key: () => key });
const handle = createService({
  key, kernelUrl: env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130", cacheDir: env.CACHE_DIR ?? "/cache", tasksDir: env.TASKS_DIR || undefined, tasksUrl: env.TASKS_URL || undefined,
  access, reportNeed, ops: serveOps, fleetOrg, allowedOrgs: (env.ALLOWED_ORGS ?? "").split(",").filter(Boolean), instanceRepo: env.INSTANCE_REPO || undefined,
  productRepo: env.PRODUCT_REPO || undefined, listed, ci: env.GITHUB_CI === "1",
  reviewGate,
  // The ship module's adoptions, only while it is on (compiled): absent, every write naming an adoption is refused.
  ...(env.GITHUB_SHIP === "1" ? { ship: shipAdoptions({ url: "http://ship:8101", key: () => key }) } : {}),
  // The instance's GitHub App: its identity, and a session box's narrowed token (every write's actor comes from access.actorFor).
  app: githubApp,
  log,
});
log("starting", { connected: access.connected(), tasks: Boolean(env.TASKS_DIR), fleetOrg });
const cacheDir = env.CACHE_DIR ?? "/cache";
// Each loop's GitHub calls are counted under its name in the hourly count (client.ts withCaller).
access.withCaller("merges", () => handle.startMerges());
access.withCaller("held", () => handle.startHeld());
access.withCaller("train", () => handle.startReleases());
const kernelUrl = env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130";
const feed = createFeed({
  gh: access.rest, cacheDir, kernel: kernelClient(kernelUrl, key), events: kernelEvents(kernelUrl, key, "github"), log,
  // The repos the code host manages, the listed ones and code review's own entries included: always watched.
  // Signed out, the set can't be read: the feed keeps what it watched (and its state) until GitHub is back.
  managed: async () => {
    if (!access.connected()) throw new Error("GitHub isn't connected");
    return [...new Set([...(await handle.managedRepos()), ...listed.map((r) => r.toLowerCase()), ...reviewRepos.map((r) => r.toLowerCase())])];
  },
  kindOf: (who, association, repo, seen) => handle.flow.kindOf(who, association, repo, seen),
  member: (who, association, repo) => handle.flow.isMember(who, association, repo),
  started: (repo, prs, head, at) => { for (const n of prs) handle.flow.checksStarted(repo, n, head, at); },
  hooks: [
    handle.flow.observe({ runs: (repo, sha) => feed.runs(repo, sha), rollup: (repo, sha) => feed.rollup(repo, sha) }),
    // The train reads instance.yaml again when the instance repo's default branch moves.
    (e) => { if (e.kind === "push" && env.INSTANCE_REPO && e.resource === env.INSTANCE_REPO.toLowerCase()) void handle.train?.refresh(String(e.data?.after ?? "") || undefined).catch((err: Error) => log("instance.yaml read failed", { err: err.message.slice(0, 200) })); },
  ],
  ...(sources ? { record: (scope: string, fn: () => Promise<number>) => sources.run("github_feed", scope, fn) } : {}),
  background: [
    ...(sync ? [{ name: "src_github sync", first: 30_000, run: () => access.withCaller("sync", sync) }] : []),
    { name: "churn", first: 60_000, run: () => access.withCaller("churn", () => handle.flow.churnPass()) },
  ],
});
handle.useFeed(feed);
// Code review's open list comes from the feed's snapshot while it is fresh (code-review-read.ts open).
useFeed((repo) => feed.openPrs(repo));
// A write this process makes is read again soon, and what it made is announced at once (feed.ts wrote).
access.onWrite((method, path, status, body) => void feed.wrote(method, path, status, body).catch((e: Error) => log("feed: an own write wasn't announced", { path: path.split("?")[0], err: String(e.message).slice(0, 200) })));
access.withCaller("feed", () => feed.start());
startTidy({ cacheDir, log });
const ship = shipRoutes({
  gh: access.rest, decision: handle.shipDecision, cacheDir, log,
  // A head's check runs from the feed's snapshot while it is fresh, instead of a second read of the same list.
  checkRuns: (repo, sha) => feed.checkRuns(repo, sha),
  allowed: (repo) => mergeable(repo, fleetOrg, env.PRODUCT_REPO || undefined, listed),
  actorFor: (repo, op) => access.actorFor({ repo }, op),
  isShip: (auth) => isModuleToken(kernelUrl, auth, "ship"),
  withReadDeadline: (deadline, fn) => access.withReadDeadline(deadline, fn),
});
/** Who a request's GitHub calls are for, in the hourly count: ship, an op (`ops:<op>`), an apply step, or the code host's writes. */
const routeCaller = (url = "") => {
  const op = /^\/ops\/(\w+)/.exec(url)?.[1];
  return url.startsWith("/internal/ship/") ? "ship" : op ? `ops:${op}` : url.startsWith("/aidenhq/v1/apply/") ? "apply" : "codehost";
};
// The fleet's repos (the agents org, the product and instance repos) for the modules that watch them by default (ship, code review): read at their
// start and after a gap in the feed, never on a timer. A repo created later reaches them as a feed event.
async function fleet(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.method !== "GET" || new URL(req.url ?? "/", "http://x").pathname !== "/internal/fleet") return false;
  const auth = String(req.headers.authorization ?? "");
  const ok = (await isModuleToken(kernelUrl, auth, "ship")) || (await isModuleToken(kernelUrl, auth, "code-review"));
  if (!ok) return void res.writeHead(401).end(), true;
  try {
    const repos = await handle.managedRepos();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ repos }));
  } catch { res.writeHead(502).end(); }
  return true;
}
const server = createServer((req, res) => void access.withCaller(routeCaller(req.url), async () => (await fleet(req, res)) || (await ship(req, res)) || handle(req, res)));
server.listen(Number(env.PORT ?? 8100), "0.0.0.0");
// Queued Flow facts go to the kernel before exit (a hung kernel never blocks the shutdown past 5 s).
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
  setTimeout(() => process.exit(0), 10_000).unref(); // a hung kernel or keep-alive never blocks the shutdown past 10 s
  // ignore: best effort at shutdown
  server.close(() => void handle.flushFacts().catch(() => {}).finally(() => process.exit(0))); // in-flight requests finish first
});
