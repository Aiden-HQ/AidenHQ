import { expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { fileDeploySettled } from "../../../src/events/index.ts";
import { TaskId } from "../../../src/kinds/index.ts";
import type { HostPorts } from "../../../src/loop/index.ts";
import { createTask, ONE_RUN, Selector, syncModuleSubscriptions } from "../../../src/work/index.ts";
import { until } from "../../../test/until.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// A task waits for a PR or issue to close (`github_wait`): an open one arms the wait, a closed one answers at once, and the
// feed's close ends the wait with a comment effect on that task, once, however often the event is delivered. Synthetic data.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const path = (r: Seen) => r.path.split("?")[0] ?? "";
type Effect = { position: string; kind: string; task: string; body: string; wake?: boolean };
async function deliver(w: GithubWorld, events: { position: string; kind: string; body: unknown }[]): Promise<Effect[]> {
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  return r.value as Effect[];
}
const closed = (position: string, kind: string, data: Record<string, unknown>, resource = "Acme/Api") => ({ position, kind, body: { resource, data } });

// `until: "deployed"`: the live deploy (the kernel's `deploy.settled`, remembered by the subscriber) carrying a commit or a merged PR.
async function settled(w: GithubWorld, position: string, release: string, product: string, repo = "Acme/Api"): Promise<Effect[]> {
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_deploy", { events: [{ position, kind: "deploy.settled", body: { release, product, previous: null, at: "2026-12-07T10:00:00Z", repo } }] }, 20_000, {});
  if (!("ok" in r)) throw new Error(`on_deploy: ${r.why}`);
  return r.value as Effect[];
}

test("an open PR arms the wait, its merge comments on the waiting task once, and a closed one answers at once", async () => {
  // The runtime's ports for the loop, kept while the loop stays the world's scripted bodies.
  const ports: { host?: HostPorts | undefined } = {};
  g = await pool("w4cf349", { loop: (x) => ((ports.host = x.host), { body: (a) => (g?.h.bodies.get(a.agent) ?? (async () => ({})))(a) }) });
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  let state = "open";
  w.vendor.state.answer = (r) => {
    if (path(r) === "/repos/acme/api/issues/7") return { status: 200, body: { state, pull_request: {} } };
    if (path(r) === "/repos/acme/api/pulls/7") return { status: 200, body: { merged: true } };
    return { status: 404, body: {} };
  };
  expect(await w.call("github_wait", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { armed: true } });
  const waits = (await w.h.db.owner.pool.query('select task, repo, number from "mod_github".task_waits')).rows;
  expect(waits).toHaveLength(1);
  const task = String(waits[0]?.task);
  // The kernel's follow-up check asks the module (`hook:waits`), since the wait lives in the module's own tables.
  const holds = async (t: string) => {
    const r = await w.h.host.workers.invoke("github", "hook:waits", { task: t }, 20_000, {});
    if (!("ok" in r)) throw new Error(`hook:waits: ${r.why}`);
    return r.value;
  };
  expect(await holds(task)).toEqual({ armed: true });
  expect(await holds("00000000-0000-0000-0000-000000000000")).toEqual({ armed: false });
  // Another PR, a comment, or a non-close changes nothing.
  expect(await deliver(w, [closed("1", "pull_request.closed", { number: 8, merged: true }), closed("2", "pull_request.synchronize", { number: 7 })])).toEqual([]);
  const first = await deliver(w, [closed("3", "pull_request.closed", { number: 7, merged: true })]);
  expect(first).toEqual([{ position: "3", kind: "comment", task, body: "GitHub: Acme/Api#7 merged.", wake: true }]);
  // A re-delivery returns what the first one owed, and the wait is gone.
  expect(await deliver(w, [closed("3", "pull_request.closed", { number: 7, merged: true })])).toEqual(first);
  expect(await deliver(w, [closed("4", "pull_request.closed", { number: 7, merged: true })])).toEqual([]);
  expect(await holds(task)).toEqual({ armed: false });

  state = "closed";
  expect(await w.call("github_wait", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { armed: false, now: "GitHub: acme/api#7 merged." } });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_waits')).rowCount).toBe(0);
}, 120_000);

test("an unmerged close and the code host's own close end a wait too", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/9" ? { status: 200, body: { state: "open" } } : { status: 404, body: {} });
  await w.call("github_wait", { repo: "acme/api", number: 9 });
  const [e] = await deliver(w, [closed("5", "codehost.pr_changed", { number: 9, change: "closed" })]);
  expect(e?.body).toBe("GitHub: Acme/Api#9 closed without merging.");
}, 120_000);

test("a one-run task that arms a github_wait stays open for the wait", async () => {
  g = await pool("onerun");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/7" ? { status: 200, body: { state: "open", pull_request: {} } } : { status: 404, body: {} });
  let armed: unknown;
  w.h.bodies.set(w.agent, async (a) => {
    armed = await a.tool("github_wait", { connection: "github", tool: "github_wait", args: { repo: "acme/api", number: 7 } });
    return {};
  });
  const task = await w.h.tx((x) => createTask(x, { title: "Watch the PR", assignee: { agent: w.agent }, by: w.h.owner, authority: "owner", labels: [ONE_RUN] }));
  await w.h.settled(task);
  expect(armed).toMatchObject({ kind: "ok", result: { armed: true } });
  // The module's wait is not a kernel row: the finish must leave the task open so the feed's close can wake it.
  expect((await w.h.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("open");
}, 120_000);

test("a fleet-org repo the feed lists arms the wait and its close wakes it, while one the feed skips or cannot list is refused", async () => {
  g = await pool("fleet");
  const w = g;
  await w.setting("github_fleet_org", "acme-agents");
  const liveRepo = { full_name: "acme-agents/app", fork: false, archived: false, disabled: false, owner: { login: "acme-agents" } };
  let repo: Record<string, unknown> = { ...liveRepo };
  let listingRefused = false;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    // The feed's fleet-org discovery: the account is an org, and its listing page carries the repo rows.
    if (p === "/users/acme-agents") return { status: 200, body: { type: "Organization" } };
    if (p === "/orgs/acme-agents/repos") return listingRefused ? { status: 403, body: { message: "Resource not accessible by integration" } } : { status: 200, body: [repo] };
    // The repository read the App answers is no coverage: this listing decides.
    if (p === "/repos/acme-agents/app") return { status: 200, body: repo };
    if (p === "/repos/acme-agents/app/issues/12") return { status: 200, body: { state: "open", pull_request: {} } };
    if (p === "/repos/acme-agents/app/pulls/14") return { status: 200, body: { state: "open", merged: false } };
    return { status: 404, body: {} };
  };
  expect(await w.call("github_wait", { repo: "acme-agents/app", number: 12 })).toMatchObject({ kind: "ok", result: { armed: true } });
  const task = String((await w.h.db.owner.pool.query('select task from "mod_github".task_waits')).rows[0]?.task);
  // The feed's close for that repo ends the wait: no settings list names it.
  expect(await deliver(w, [closed("1", "pull_request.closed", { number: 12, merged: true }, "Acme-Agents/App")])).toEqual([
    { position: "1", kind: "comment", task, body: "GitHub: Acme-Agents/App#12 merged.", wake: true },
  ]);
  // The fleet-org feed lists no fork, archived or disabled repo, so a wait on one is still refused.
  for (const skip of [{ fork: true }, { archived: true }, { disabled: true }]) {
    repo = { ...liveRepo, ...skip };
    expect(await w.call("github_wait", { repo: "acme-agents/app", number: 13 })).toMatchObject({ kind: "failed", error: expect.stringContaining("does not watch acme-agents/app") });
  }
  // Another owner's repo is still refused from the settings alone, with no repo read.
  expect(await w.call("github_wait", { repo: "acme/other", number: 13 })).toMatchObject({ kind: "failed", error: expect.stringContaining("does not watch acme/other") });
  expect(w.vendor.seen.filter((r) => path(r) === "/repos/acme/other")).toEqual([]);
  // The sign-in cannot list the org, so no wait arms, however a repository read would answer.
  repo = { ...liveRepo };
  listingRefused = true;
  expect(await w.call("github_wait", { repo: "acme-agents/app", number: 13 })).toMatchObject({ kind: "failed" });
  expect((await w.h.db.owner.pool.query('select task from "mod_github".task_waits where number = 13')).rows).toHaveLength(0);
  // A deployed wait on a fleet-org pull request becomes ready at its merge, not at the next deploy: the feed it gets is read.
  listingRefused = false;
  expect(await settled(w, "2", "core-2", "2222222222222222222222222222222222222222", "acme-agents/app")).toEqual([]);
  expect(await w.call("github_wait", { repo: "acme-agents/app", number: 14, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const deployTask = String((await w.h.db.owner.pool.query('select task from "mod_github".task_deploy_waits')).rows[0]?.task);
  expect(await settled(w, "3", "core-3", "3333333333333333333333333333333333333333", "acme-agents/app")).toEqual([]);
  expect(await deliver(w, [closed("4", "pull_request.closed", { number: 14, merged: true }, "Acme-Agents/App")])).toEqual([
    { position: "4", kind: "comment", task: deployTask, body: expect.stringContaining("release core-3"), wake: true },
  ]);
}, 120_000);

test("a commit not yet on the default branch arms the wait; the branch move that brings it ends it once, and one already there answers at once", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  const SHA = "abc1234def5678abc1234def5678abc1234def56";
  let onMain = false;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/compare/abc1234...main" || p === "/repos/acme/api/compare/fff0000...main") return { status: 200, body: { status: onMain && p.includes("abc1234") ? "ahead" : "diverged" } };
    return { status: 404, body: {} };
  };
  expect(await w.call("github_wait", { repo: "acme/api", sha: "ABC1234" })).toMatchObject({ kind: "ok", result: { armed: true } });
  expect(await w.call("github_wait", { repo: "acme/api", sha: "fff0000" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const taskOf = async (sha: string) => String((await w.h.db.owner.pool.query('select task from "mod_github".task_sha_waits where sha = $1', [sha])).rows[0]?.task);
  const task = await taskOf("abc1234");
  const other = await taskOf("fff0000");

  const push = (position: string, after: string, commits: string[], o: { resource?: string; at?: string } = {}) => ({ position, kind: "push", ...(o.at ? { at: o.at } : {}), body: { resource: o.resource ?? "acme/api", data: { ref: "refs/heads/main", before: "t0", after, commits } } });
  // A move that does not bring it and another repo's move change nothing.
  expect(await deliver(w, [push("10", "0000000aaaa", ["0000000aaaa"]), push("11", SHA, [SHA], { resource: "acme/other" })])).toEqual([]);
  // An auto-deploying app's staging branch moves to it: that is no landing on the default branch.
  expect(await deliver(w, [{ position: "12", kind: "push", body: { resource: "acme/api", data: { ref: "refs/heads/staging", before: "t0", after: SHA } } }])).toEqual([]);
  // It lands in the middle of a move: the move's commits carry it.
  const first = await deliver(w, [push("13", "9999999eeee", [SHA, "9999999eeee"])]);
  expect(first).toEqual([{ position: "13", kind: "comment", task, body: "GitHub: abc1234 is on acme/api's default branch.", wake: true }]);
  expect(await deliver(w, [push("13", "9999999eeee", [SHA, "9999999eeee"])])).toEqual(first);
  expect(await deliver(w, [push("14", SHA, [SHA])])).toEqual([]);
  // The new tip itself lands its commit too.
  expect(await deliver(w, [push("15", "FFF0000999", [], { resource: "Acme/Api" })])).toEqual([{ position: "15", kind: "comment", task: other, body: "GitHub: fff0000 is on Acme/Api's default branch.", wake: true }]);

  onMain = true;
  expect(await w.call("github_wait", { repo: "acme/api", sha: "abc1234" })).toMatchObject({ kind: "ok", result: { armed: false, now: "GitHub: abc1234 is on acme/api's default branch." } });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_sha_waits')).rowCount).toBe(0);
}, 120_000);

test("a commit the live deploy carries answers at once; one it does not arms the wait, a settled deploy wakes it once with the release, and asking again is exact", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  const SHA = "abc1234def5678abc1234def5678abc1234def56";
  const P1 = "1111111111111111111111111111111111111111";
  const P2 = "2222222222222222222222222222222222222222";
  let onMain = false;
  let carriedBy = "";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === `/repos/acme/api/compare/${SHA}...main`) return { status: 200, body: { status: onMain ? "ahead" : "diverged" } };
    const m = /^\/repos\/acme\/api\/compare\/abc1234def5678abc1234def5678abc1234def56\.\.\.([0-9]{40})$/.exec(p);
    if (m) return { status: 200, body: { status: m[1] === carriedBy ? "ahead" : "diverged" } };
    return { status: 404, body: {} };
  };
  // The first release does not carry it; the commit is not on the default branch yet.
  expect(await settled(w, "1", "core-1", P1)).toEqual([]);
  carriedBy = P2;
  // Arming twice from one task is one wait.
  const answers: unknown[] = [];
  w.h.bodies.set(w.agent, async (a) => {
    for (let i = 0; i < 2; i++) answers.push(await a.tool("github_wait", { connection: "github", tool: "github_wait", args: { repo: "acme/api", sha: SHA, until: "deployed" } }));
    return {};
  });
  await w.h.task(w.agent);
  await until("both arms to answer", async () => (answers.length === 2 ? true : undefined), 20_000);
  expect(answers).toEqual([expect.objectContaining({ kind: "ok", result: expect.objectContaining({ armed: true, now: expect.stringContaining("not in the live deploy") }) }), expect.objectContaining({ kind: "ok", result: expect.objectContaining({ armed: true }) })]);
  const rows = (await w.h.db.owner.pool.query('select task, ready from "mod_github".task_deploy_waits')).rows;
  expect(rows).toHaveLength(1);
  const task = String(rows[0]?.task);
  // Not on main yet: a deploy settling wakes nothing.
  expect(await settled(w, "2", "core-1b", P1)).toEqual([]);
  // The push that brings it comes after a deploy settled (core-1b is live): the wait wakes at once to ask about that deploy.
  const early = await deliver(w, [{ position: "3", kind: "push", body: { resource: "acme/api", data: { ref: "refs/heads/main", before: "t0", after: SHA, commits: [SHA] } } }]);
  expect(early).toEqual([{ position: "3", kind: "comment", task, body: `GitHub: release core-1b (product 1111111) is live on acme/api. Ask github_wait again for ${SHA} with until "deployed" to learn whether it carries it.`, wake: true }]);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_deploy_waits')).rowCount).toBe(0);
  // Asked again, core-1b does not carry it: armed for the next deploy, which wakes it once.
  onMain = true;
  expect(await w.call("github_wait", { repo: "acme/api", sha: SHA, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const woke = await settled(w, "4", "core-2", P2);
  expect(woke).toHaveLength(1);
  expect(woke[0]?.body).toContain("release core-2 (product 2222222) is live on Acme/Api");
  expect(await settled(w, "4", "core-2", P2)).toEqual(woke);
  expect(await settled(w, "5", "core-3", P2)).toEqual([]);
  // Asking again: the live deploy carries it.
  expect(await w.call("github_wait", { repo: "acme/api", sha: SHA, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: false, now: `${SHA} is live: release core-3 (product 2222222) carries it.` } });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_deploy_waits')).rowCount).toBe(0);
}, 120_000);

test("a PR waited on for its deploy wakes after it merges, and a deployed wait on another repo is refused naming the one that deploys", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  const MERGE = "9999999999999999999999999999999999999999";
  const P = "2222222222222222222222222222222222222222";
  let merged = false;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: merged ? { state: "closed", merged: true, merge_commit_sha: MERGE } : { state: "open", merged: false } };
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p.startsWith("/repos/acme/api/compare/")) return { status: 200, body: { status: p.includes(`...${P}`) ? "ahead" : "diverged" } };
    return { status: 404, body: {} };
  };
  await settled(w, "1", "core-1", "1111111111111111111111111111111111111111");
  expect(await w.call("github_wait", { repo: "acme/other", sha: MERGE, until: "deployed" })).toMatchObject({ kind: "failed", error: expect.stringContaining("only acme/api deploys") });
  expect(await w.call("github_wait", { repo: "acme/api", number: 7, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const task = String((await w.h.db.owner.pool.query('select task from "mod_github".task_deploy_waits')).rows[0]?.task);
  // Open: a deploy wakes nothing. Its merge makes the next one count.
  expect(await settled(w, "2", "core-2", "1111111111111111111111111111111111111112")).toEqual([]);
  merged = true;
  // The merge reaches the feed after core-2 settled: the wait wakes at once about that deploy.
  expect(await deliver(w, [closed("3", "pull_request.closed", { number: 7, merged: true })])).toEqual([{ position: "3", kind: "comment", task, body: expect.stringContaining("release core-2"), wake: true }]);
  expect(await settled(w, "4", "core-3", P)).toEqual([]);
  // Asking again resolves the PR to its merge commit: the live deploy carries it.
  expect(await w.call("github_wait", { repo: "acme/api", number: 7, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: false, now: `${MERGE} is live: release core-3 (product 2222222) carries it.` } });
}, 120_000);

test("a PR that merges between the wait's read and its row is ready for the next deploy", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  // The first read finds it open; by the read after the row, it has merged (the feed's close found no row to mark).
  let reads = 0;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/8") return { status: 200, body: ++reads === 1 ? { state: "open", merged: false } : { state: "closed", merged: true, merge_commit_sha: "8888888888888888888888888888888888888888" } };
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p.startsWith("/repos/acme/api/compare/")) return { status: 200, body: { status: "diverged" } };
    return { status: 404, body: {} };
  };
  await settled(w, "1", "core-1", "1111111111111111111111111111111111111111");
  expect(await w.call("github_wait", { repo: "acme/api", number: 8, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const task = String((await w.h.db.owner.pool.query('select task from "mod_github".task_deploy_waits')).rows[0]?.task);
  expect(await settled(w, "2", "core-2", "1111111111111111111111111111111111111112")).toEqual([{ position: "2", kind: "comment", task, body: expect.stringContaining("release core-2"), wake: true }]);
}, 120_000);

test("with no deploy known yet a deployed wait is refused; once one settles, the push that lands the commit wakes the wait; the live deploy is read from the retained event when the module starts late", async () => {
  g = await pool("bare");
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  const SHA = "abc1234def5678abc1234def5678abc1234def56";
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p.startsWith("/repos/acme/api/compare/")) return { status: 200, body: { status: "diverged" } };
    return { status: 404, body: {} };
  };
  // Nothing has reported a deploy (an install with no updater, or before its first): nothing would end the wait.
  expect(await w.call("github_wait", { repo: "acme/api", sha: SHA, until: "deployed" })).toMatchObject({ kind: "failed", error: expect.stringContaining("no deploy is known") });
  expect(await settled(w, "0", "core-0a", "2222222222222222222222222222222222222222")).toEqual([]);
  expect(await w.call("github_wait", { repo: "acme/api", sha: SHA, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const task = String((await w.h.db.owner.pool.query('select task from "mod_github".task_deploy_waits')).rows[0]?.task);
  // The push lands it on the default branch with a deploy already live: it wakes at once to ask that deploy.
  expect(await deliver(w, [{ position: "1", kind: "push", body: { resource: "acme/api", data: { ref: "refs/heads/main", before: "t0", after: SHA, commits: [SHA] } } }])).toEqual([expect.objectContaining({ kind: "comment", task, body: expect.stringContaining("release core-0a") })]);

  // A release that settled before the module existed is read from the log (the subscription starts at the oldest retained event).
  await fileDeploySettled(w.h.core.store, w.h.ws, { release: "core-0", product: "0000000000000000000000000000000000000000", previous: null, at: new Date(), repo: "Acme/Api" });
  const sync = (history: boolean) =>
    w.h.core.store.tx((tx) => syncModuleSubscriptions(tx, w.h.ws, "github", [{ handler: "on_deploy", filter: Selector.parse({ connection: "core", kind: ["deploy.settled"] }), history }]));
  const position = async () => String((await w.h.db.owner.pool.query("select position::text as p from core.subscriptions where module = 'github' and handler = 'on_deploy'")).rows[0]?.p);
  await w.h.db.owner.pool.query("delete from core.subscriptions where module = 'github' and handler = 'on_deploy'");
  await sync(true);
  expect(await position()).toBe("0");
  await w.h.db.owner.pool.query("delete from core.subscriptions where module = 'github' and handler = 'on_deploy'");
  await sync(false);
  expect(Number(await position())).toBeGreaterThan(0);
}, 120_000);

test("a repo the feed does not watch is refused, and a late close from before the wait does not end it", async () => {
  g = await pool("unwatched");
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/5" ? { status: 200, body: { state: "open" } } : { status: 404, body: {} });
  expect(await w.call("github_wait", { repo: "acme/api", number: 5 })).toMatchObject({ kind: "failed", error: expect.stringContaining("does not watch") });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_waits')).rowCount).toBe(0);
  await w.setting("github_repos", ["acme/api"]);
  await w.call("github_wait", { repo: "acme/api", number: 5 });
  expect(await deliver(w, [closed("6", "issues.closed", { number: 5, closed_at: "2020-01-01T00:00:00Z", state_reason: "completed" }, "acme/api")])).toEqual([]);
  const [e] = await deliver(w, [closed("7", "issues.closed", { number: 5, closed_at: "2999-01-01T00:00:00Z", state_reason: "not_planned" }, "acme/api")]);
  expect(e?.body).toBe("GitHub: acme/api#5 closed (not_planned).");
}, 120_000);

test("a commit already on the default branch arms the deployed wait without a feed lookup; one that has not consults it", async () => {
  g = await pool("fleet");
  const w = g;
  await w.setting("github_fleet_org", "acme-agents");
  const LANDED = "abc1234def5678abc1234def5678abc1234def56";
  const AHEAD = "d".repeat(40);
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/users/acme-agents") return { status: 200, body: { type: "Organization" } };
    if (p === "/orgs/acme-agents/repos") return { status: 200, body: [{ full_name: "acme-agents/app", fork: false, archived: false, disabled: false, owner: { login: "acme-agents" } }] };
    if (p === "/repos/acme-agents/app") return { status: 200, body: { default_branch: "main" } };
    if (p.startsWith("/repos/acme-agents/app/compare/")) return { status: 200, body: { status: p.endsWith("...main") && p.includes(LANDED) ? "ahead" : "diverged" } };
    return { status: 404, body: {} };
  };
  await settled(w, "1", "core-1", "1".repeat(40), "acme-agents/app");
  const feedReads = () => w.vendor.seen.filter((r) => path(r) === "/users/acme-agents" || path(r) === "/orgs/acme-agents/repos");
  // Already on the default branch: ready for the next deploy, and the feed was never asked.
  expect(await w.call("github_wait", { repo: "acme-agents/app", sha: LANDED, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  expect((await w.h.db.owner.pool.query('select ready from "mod_github".task_deploy_waits where ref = $1', [LANDED])).rows).toEqual([{ ready: true }]);
  expect(feedReads()).toEqual([]);
  // Not landed: the feed says whether a push or merge wakes the wait, so its answer is read.
  expect(await w.call("github_wait", { repo: "acme-agents/app", sha: AHEAD, until: "deployed" })).toMatchObject({ kind: "ok", result: { armed: true } });
  expect((await w.h.db.owner.pool.query('select ready from "mod_github".task_deploy_waits where ref = $1', [AHEAD])).rows).toEqual([{ ready: false }]);
  expect(feedReads().length).toBeGreaterThan(0);
}, 120_000);

// A problem the kernel's check found after an update (`upgrade.problem`): the event handler only records it (database work
// only, no call effect), and the work pass (`github.due`, or the tick) returns the `github_product_issue` call, once.
test("an upgrade problem is recorded by the event delivery and filed by the work pass, once", async () => {
  g = await sharedGithub()("w4cf350", {});
  const w = g;
  const problem = { position: "9001", kind: "upgrade.problem", at: new Date().toISOString(), body: { fingerprint: "product-bug:upgrade-module-x", module: "x", title: "Upgrade: x", text: "x is refused", reproduction: "r", log: "l", product: "a".repeat(40) } };
  const onDeploy = async (events: unknown[]) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_deploy", { events }, 20_000, { dbOnly: true });
    if (!("ok" in r)) throw new Error(`on_deploy: ${r.why}`);
    return r.value as { kind: string; position: string }[];
  };
  const heard = await onDeploy([problem]);
  expect(heard.map((e) => e.kind)).toEqual(["emit"]);
  expect(await onDeploy([problem])).toEqual([]);
  const pass = async (position: string) => (await deliver(w, [{ position, kind: "github.due", body: {} }])) as unknown as { kind: string; tool?: string; ref?: string; position: string }[];
  const first = await pass("9002");
  expect(first).toEqual([expect.objectContaining({ kind: "call", tool: "github_product_issue", ref: "product-bug:upgrade-module-x", position: "9002" })]);
  // The same batch run again returns the same call (one key); a later pass owes nothing, and the problem delivered again is not owed again.
  expect((await pass("9002")).map((e) => e.kind)).toEqual(["call"]);
  expect(await pass("9003")).toEqual([]);
  expect(await onDeploy([problem])).toEqual([]);
  expect(await pass("9004")).toEqual([]);
}, 60_000);

test("a product-issue call outcome retries only when it ended unknown for this problem and pass", async () => {
  g = await pool("bare");
  const w = g;
  const fingerprint = "product-bug:upgrade-module-x";
  const row = async () => (await w.h.db.owner.pool.query('select sent, tries from "mod_github".upgrade_problems where fingerprint = $1', [fingerprint])).rows[0];
  await w.h.db.owner.pool.query('insert into "mod_github".upgrade_problems (position, fingerprint, args, sent) values ($1, $2, $3, $4)', ["9001", fingerprint, "{}", "9002"]);
  const outcome = (position: string, pass: string, ref: string, body: Record<string, unknown>) =>
    deliver(w, [{ position, kind: "call.outcome", body: { position: pass, ref, connection: "github", tool: "github_product_issue", ...body } }]);
  // Another fingerprint, pass or tool does not clear this row.
  await outcome("9100", "9002", "product-bug:other", { outcome: "unknown" });
  await outcome("9101", "9003", fingerprint, { outcome: "unknown" });
  await outcome("9102", "9002", fingerprint, { outcome: "unknown", tool: "pr_open" });
  expect((await row())?.sent).toBe("9002");
  // Delivered, refused and failed are definitive: the problem stays sent.
  for (const [position, outcomeName] of [["9103", "delivered"], ["9104", "refused"], ["9105", "failed"]] as const) {
    await outcome(position, "9002", fingerprint, { outcome: outcomeName, ...(outcomeName === "delivered" ? {} : { why: "nope" }) });
    expect((await row())?.sent).toBe("9002");
  }
  // Unknown for this problem and the pass that recorded it makes the next tick ask for the work pass again.
  expect(await outcome("9106", "9002", fingerprint, { outcome: "unknown" })).toEqual([]);
  expect((await row())?.sent).toBeNull();
  const tick = (await deliver(w, [{ position: "9107", kind: "github.tick", body: { name: "churn", slot: "s" } }])) as unknown as { position: string; kind: string; event?: string; body?: unknown }[];
  expect(tick).toContainEqual({ position: "9107", kind: "emit", event: "github.due", body: {} });
}, 60_000);

test("a spend-limit refusal retries on the next tick, then backs off until due", async () => {
  g = await pool("bare");
  const w = g;
  const fingerprint = "product-bug:upgrade-spend";
  const rows = async () => (await w.h.db.owner.pool.query('select sent, tries, retry_at <= now() as due from "mod_github".upgrade_problems where fingerprint = $1', [fingerprint])).rows[0];
  const outcome = (position: string, pass: string, ref: string, body: Record<string, unknown>) =>
    deliver(w, [{ position, kind: "call.outcome", body: { position: pass, ref, connection: "github", tool: "github_product_issue", ...body } }]);
  const tick = async (position: string) =>
    deliver(w, [{ position, kind: "github.tick", body: { name: "churn", slot: position } }]) as unknown as { position: string; kind: string; event?: string; body?: unknown }[];
  const pass = async (position: string) =>
    (await deliver(w, [{ position, kind: "github.due", body: {} }])) as unknown as { kind: string; ref?: string; position: string }[];
  await w.h.db.owner.pool.query('insert into "mod_github".upgrade_problems (position, fingerprint, args, sent) values ($1, $2, $3, $4)', ["9001", fingerprint, "{}", "9002"]);
  // A spend-limit refusal for another problem, pass or tool leaves this claim alone.
  await outcome("9100", "9003", "product-bug:other", { outcome: "refused", code: "spend_limit", why: "limit" });
  await outcome("9101", "9003", fingerprint, { outcome: "refused", code: "spend_limit", why: "limit" });
  await outcome("9102", "9002", fingerprint, { outcome: "refused", code: "spend_limit", why: "limit", tool: "pr_open" });
  expect(await rows()).toMatchObject({ sent: "9002", tries: 0 });
  // The matching refusal clears the claim and is due for the next tick.
  await outcome("9103", "9002", fingerprint, { outcome: "refused", code: "spend_limit", why: "the install's spend limit is reached" });
  expect(await rows()).toMatchObject({ sent: null, tries: 1, due: true });
  expect(await tick("9104")).toContainEqual({ position: "9104", kind: "emit", event: "github.due", body: {} });
  // The retry claims the same problem again; a second refusal backs off, so the tick asks for nothing.
  expect((await pass("9105")).map((e) => e.kind)).toEqual(["call"]);
  await outcome("9106", "9105", fingerprint, { outcome: "refused", code: "spend_limit", why: "the install's spend limit is reached" });
  expect(await rows()).toMatchObject({ sent: null, tries: 2, due: false });
  expect(await tick("9107")).toEqual([]);
  // Once the persisted retry time arrives, the next tick owes the work pass again.
  await w.h.db.owner.pool.query('update "mod_github".upgrade_problems set retry_at = now() where fingerprint = $1', [fingerprint]);
  expect(await tick("9108")).toContainEqual({ position: "9108", kind: "emit", event: "github.due", body: {} });
}, 60_000);

test("a legacy spend-limit refusal without a code also clears the claim", async () => {
  g = await pool("bare");
  const w = g;
  const fingerprint = "product-bug:upgrade-spend-legacy";
  const row = async () => (await w.h.db.owner.pool.query('select sent, tries, retry_at <= now() as due from "mod_github".upgrade_problems where fingerprint = $1', [fingerprint])).rows[0];
  const outcome = (position: string, pass: string, body: Record<string, unknown>) =>
    deliver(w, [{ position, kind: "call.outcome", body: { position: pass, ref: fingerprint, connection: "github", tool: "github_product_issue", ...body } }]);
  await w.h.db.owner.pool.query('insert into "mod_github".upgrade_problems (position, fingerprint, args, sent) values ($1, $2, $3, $4)', ["9001", fingerprint, "{}", "9002"]);
  await outcome("9100", "9002", { outcome: "refused", why: "nope" });
  expect(await row()).toMatchObject({ sent: "9002", tries: 0 });
  await outcome("9101", "9002", { outcome: "refused", why: "the install's spend limit is reached" });
  expect(await row()).toMatchObject({ sent: null, tries: 1, due: true });
}, 60_000);

test("two problems with the same fingerprint are claimed one pass at a time", async () => {
  g = await pool("bare");
  const w = g;
  const fingerprint = "product-bug:upgrade-same";
  const args = JSON.stringify({ fingerprint, title: "Same", body: "Same", evidence: { module: "x", version: "1.0.0", reproduction: "r", log: "l" } });
  await w.h.db.owner.pool.query('insert into "mod_github".upgrade_problems (position, fingerprint, args) values ($1, $2, $3), ($4, $2, $3)', ["9001", fingerprint, args, "9002"]);
  const pass = async (position: string) =>
    (await deliver(w, [{ position, kind: "github.due", body: {} }])) as unknown as { kind: string; ref?: string; position: string }[];
  const rows = async () => (await w.h.db.owner.pool.query('select position, sent from "mod_github".upgrade_problems where fingerprint = $1 order by position', [fingerprint])).rows;
  // The first pass claims only one row; running that same pass again returns the same call.
  expect((await pass("9003")).map((e) => [e.kind, e.ref])).toEqual([["call", fingerprint]]);
  expect((await pass("9003")).map((e) => [e.kind, e.ref])).toEqual([["call", fingerprint]]);
  expect(await rows()).toEqual([{ position: "9001", sent: "9003" }, { position: "9002", sent: null }]);
  // The next pass claims the second row.
  expect((await pass("9004")).map((e) => [e.kind, e.ref])).toEqual([["call", fingerprint]]);
  expect(await rows()).toEqual([{ position: "9001", sent: "9003" }, { position: "9002", sent: "9004" }]);
}, 60_000);
