import { afterEach, expect, test } from "bun:test";
import { append } from "../../../src/events/index.ts";
import { comment } from "../../../src/work/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";
import { until } from "../../../test/until.ts";

// Ship on the real github and code-review modules, over a fake GitHub, with its effects applied by the kernel: a member's
// `ship` label adopts a PR, a green verdict merges it through the code host's gated pr_merge (no agent run, no review), and
// a red check is re-run once and then becomes the Engineer's fix task. Synthetic data only.

// One world per lease length, shared by the tests of that key (a booted kernel costs seconds); the lease test is last, in its own.
const pool = sharedGithub();
let g: GithubWorld | undefined;
// The AI reviewer's calls, counted by the hook the world boots with.
const reviews = { n: 0 };
// Lets every Engineer run a test holds end, so the next test's reset finds the engine idle.
let release = () => {};
afterEach(() => {
  release();
  release = () => {};
  cur = HEAD;
}, 30_000);

const HEAD = "a".repeat(40);
// The head the fake GitHub reports: a test moves it with a push.
let cur = HEAD;
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen): Record<string, unknown> => JSON.parse(r.body.toString("utf8") || "null") as Record<string, unknown>;
const STUBS = {
  engineering: { manifest: "agents:\n  engineer: { name: Engineer }", agent: "engineer" },
  board: { manifest: "" },
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
};

// GitHub's merge state for one PR at HEAD on main, its `ci` check as given.
const mergeState = (number: number, ci: string) => ({
  data: {
    repository: {
      defaultBranchRef: { name: "main" }, mergeQueue: null, squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false,
      pullRequest: {
        number, state: "OPEN", title: "feat: a change", author: { login: "zed" }, maintainerCanModify: false, headRepository: { nameWithOwner: "acme/api" },
        isDraft: false, isCrossRepository: false, headRefName: `topic-${number}`, headRefOid: cur, baseRefName: "main", isInMergeQueue: false, mergeStateStatus: ci === "SUCCESS" ? "CLEAN" : "UNSTABLE",
        reviewDecision: null, labels: { nodes: [{ name: "ship" }] }, latestOpinionatedReviews: { nodes: [] }, files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/a.ts", changeType: "MODIFIED" }] },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", databaseId: 10, name: "ci", status: "COMPLETED", conclusion: ci, startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" }] } } } }] },
        baseRef: { target: { statusCheckRollup: { contexts: { nodes: [] } } } },
      },
    },
  },
});
const noComments = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] }, comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } } };

// `comments`: each PR's conversation comments as GitHub lists them; `reviews` counts the AI reviewer's calls.
async function shipWorld(ci: (n: number) => string, o: { ship?: unknown; comments?: Record<number, unknown[]> } = {}) {
  reviews.n = 0;
  // The comments posted through the fake GitHub, read back as the connection's own.
  const posted: Record<number, Record<string, unknown>[]> = {};
  g = await pool("", { moduleTicks: true, publish: {}, modules: ["ship", "code-review", "tasks"], stubs: STUBS, review: async () => void reviews.n++, leaseSeconds: 600 });
  // The reset found the engine idle: a body scripted for the last test, or an agent its default body answered, starts clean.
  g.h.bodies.clear();
  const w = g;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/graphql") {
      const body = json(r);
      const q = String(body.query);
      const n = Number((body.variables as Record<string, unknown> | undefined)?.number);
      // The branch sweep reads whether GitHub deletes merged heads itself, then the branches it may delete: this repo has none.
      if (q.includes("deleteBranchOnMerge")) return { status: 200, body: { data: { repository: { deleteBranchOnMerge: false, defaultBranchRef: { name: "main" }, refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } };
      return { status: 200, body: q.includes("reviewThreads") && !q.includes("defaultBranchRef") ? noComments : mergeState(n, ci(n)) };
    }
    if (p === "/repos/acme/api/collaborators/maya/permission") return { status: 200, body: { permission: "write" } };
    if (p === "/user") return { status: 200, body: { login: "owner" } };
    const issue = /^\/repos\/acme\/api\/issues\/(\d+)\/comments$/.exec(p);
    if (issue) {
      const n = Number(issue[1]);
      if (r.method === "GET") return { status: 200, body: [...(o.comments?.[n] ?? []), ...(posted[n] ?? [])] };
      const at = new Date().toISOString();
      (posted[n] ??= []).push({ id: 100 + n, user: { login: "owner" }, body: json(r).body, created_at: at, updated_at: at });
      return { status: 201, body: { id: 100 + n } };
    }
    if (/^\/repos\/acme\/api\/pulls\/\d+\/comments$/.test(p)) return { status: 200, body: [] };
    // The changed files a merge reads when it is filed; none is a workflow, so the App may ask contents alone.
    if (r.method === "GET" && /^\/repos\/acme\/api\/pulls\/\d+\/files$/.test(p)) return { status: 200, body: [{ filename: "src/a.ts", status: "modified" }] };
    if (/^\/repos\/acme\/api\/pulls\/\d+$/.test(p)) return { status: 200, body: { state: "open", user: { login: "zed" }, head: { sha: HEAD, repo: { full_name: "acme/api" } } } };
    if (p === "/repos/acme/api/actions/runs") return { status: 200, body: { workflow_runs: [{ id: 77, workflow_id: 1, event: "pull_request", status: "completed", conclusion: "failure", created_at: "2026-12-07T10:00:00Z", head_sha: HEAD }] } };
    if (/^\/repos\/acme\/api\/pulls\/\d+\/merge$/.test(p) && r.method === "PUT") return { status: 200, body: { merged: true, sha: "c".repeat(40) } };
    if (p.endsWith("/check-runs")) return { status: 200, body: { check_runs: [] } };
    if (p.endsWith("/rerun-failed-jobs")) return { status: 201, body: {} };
    return { status: 404, body: { message: "Not Found" } };
  };
  await w.setting("ship", o.ship ?? { defaults: "cautious", repos: { "acme/api": "cautious" } });
  return Object.assign(w, { reviews, posted });
}

// One change-feed event, as the github source posts it.
let id = 0;
const feed = (w: GithubWorld, kind: string, data: Record<string, unknown>) =>
  w.h.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: `flow:${++id}`, kind, actor: { kind: "connector", connection: "github", externalId: "github", attestedOwner: false }, body: { resource: "acme/api", id: `flow:${id}`, kind, author: "zed", data } }));
const sent = (w: GithubWorld, p: RegExp) => w.vendor.seen.filter((r) => r.method !== "GET" && p.test(path(r)));

test("a member's ship label adopts a green PR and it merges through the gated pr_merge, with no agent run and no review", async () => {
  const w = await shipWorld(() => "SUCCESS");
  await feed(w, "pull_request.labeled", { number: 7, label: "ship", actor: "maya", head: HEAD });
  const merges = await until("the merge", async () => (sent(w, /\/pulls\/7\/merge$/).length ? sent(w, /\/pulls\/7\/merge$/) : undefined), 60_000);
  expect(merges).toHaveLength(1);
  expect(json(merges[0] as Seen)).toMatchObject({ sha: HEAD, merge_method: "squash" });
  // The hand-off's status note went out signed as Ship's own agent.
  const note = await until("the status note", async () => sent(w, /\/issues\/7\/comments$/)[0], 30_000);
  expect(String(json(note).body)).toMatch(/^<!-- aidenhq-ship -->\n[\s\S]*aidenhq\.ai/);
  // A round whose status is unchanged posts nothing more, and no note is ever edited.
  const delivered = async () => (await w.h.db.owner.pool.query("select 1 from mod_ship.deliveries")).rows.length;
  const before = await delivered();
  await feed(w, "check_run.completed", { head: HEAD, prs: [7] });
  await until("the round", async () => ((await delivered()) > before ? true : undefined), 30_000);
  expect(sent(w, /\/issues\/7\/comments$/)).toHaveLength(1);
  expect(sent(w, /\/issues\/comments\//)).toEqual([]);
  const attempts = await w.h.q("select count(*)::int as n from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where g.key = 'ship'");
  expect(attempts[0]?.n).toBe(0);
  expect(await w.h.q("select tool, state from core.writes where tool = 'pr_merge'")).toEqual([{ tool: "pr_merge", state: "delivered" }]);
}, 180_000);

test("a red check is re-run once at its head, then becomes the Engineer's fix task", async () => {
  const w = await shipWorld(() => "FAILURE");
  await feed(w, "pull_request.labeled", { number: 8, label: "ship", actor: "maya", head: HEAD });
  await until("the re-run", async () => (sent(w, /\/actions\/runs\/77\/rerun-failed-jobs$/).length ? true : undefined), 60_000);
  // Past the re-run's grace, still red: one fix task for the Engineer, keyed to the head.
  await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
  await feed(w, "check_run.completed", { head: HEAD, prs: [8] });
  const task = await until("the fix task", async () => (await w.h.q("select t.title, a.key from core.tasks t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like 'ship:fix:%'"))[0], 60_000);
  expect(task).toMatchObject({ key: "engineer", title: expect.stringContaining("fix ci on acme/api#8") });
  expect(sent(w, /rerun-failed-jobs$/)).toHaveLength(1);
}, 180_000);

test("a green head waits while a fix task works; once it ends, a merge GitHub refuses is said on the PR and wakes nobody", async () => {
  let ci = "FAILURE";
  const w = await shipWorld(() => ci);
  // The Engineer's run stays at work until the test lets it end (a run that ends with nothing armed would end the fix: task.unarmed).
  const working = Promise.withResolvers<void>();
  const engineer = String((await w.h.q("select id from core.agents where key = 'engineer'"))[0]?.id);
  release = () => working.resolve();
  w.h.bodies.set(engineer, async () => (await working.promise, {}));
  await feed(w, "pull_request.labeled", { number: 9, label: "ship", actor: "maya", head: HEAD });
  await until("the re-run", async () => (sent(w, /\/actions\/runs\/77\/rerun-failed-jobs$/).length ? true : undefined), 60_000);
  await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
  await feed(w, "check_run.completed", { head: HEAD, prs: [9] });
  const fix = await until("the fix task", async () => (await w.h.q("select t.id from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like 'ship:fix:acme/api#9:%'"))[0]?.id, 60_000);
  const seen = async () => ({
    attempts: Number((await w.h.q("select count(*)::int as n from core.attempts where task_id = $1", [fix]))[0]?.n),
    inputs: Number((await w.h.q("select count(*)::int as n from core.inputs where task_id = $1", [fix]))[0]?.n),
    comments: Number((await w.h.q("select count(*)::int as n from core.comments where task_id = $1", [fix]))[0]?.n),
  });
  // The fix task's own first run starts on its creation; what follows must add nothing to it.
  await until("the fix task's run", async () => ((await seen()).attempts > 0 ? true : undefined), 60_000);
  const before = await seen();
  // A person fixed it and approved; GitHub refuses the merge Ship asks for.
  const answer = w.vendor.state.answer;
  w.vendor.state.answer = (r, n) => (r.method === "PUT" && /\/pulls\/9\/merge$/.test(path(r)) ? { status: 405, body: { message: "Required status check \"deploy\" is expected." } } : answer(r, n));
  const delivered = async () => Number((await w.h.db.owner.pool.query("select count(*)::int as n from mod_ship.deliveries")).rows[0]?.n);
  // A fix task is still at work: a green head waits for it rather than merging.
  ci = "SUCCESS";
  const rounds = await delivered();
  await feed(w, "check_run.completed", { head: HEAD, prs: [9] });
  await until("the round", async () => ((await delivered()) > rounds ? true : undefined), 60_000);
  expect(sent(w, /\/pulls\/9\/merge$/)).toEqual([]);
  expect(await seen()).toEqual(before);
  // The fix ended (its push landed): the next round asks to merge, and GitHub refuses it.
  await w.h.db.owner.pool.query("update mod_ship.fixes set run = 'ended' where repo = 'acme/api' and number = 9 and marker like 'ship:fix:%'");
  await feed(w, "check_run.completed", { head: HEAD, prs: [9] });
  await until("the refused merge", async () => ((await w.h.q("select 1 from core.writes where tool = 'pr_merge' and state = 'failed'")).length ? true : undefined), 60_000);
  await until("the refusal kept", async () => ((await w.h.db.owner.pool.query("select 1 from mod_ship.adoptions where number = 9 and state = 'active' and refused is not null")).rows.length ? true : undefined), 60_000);
  const note = await until("the refusal note", async () => sent(w, /\/issues\/9\/comments$/).find((r) => String(json(r).body).includes("GitHub refused Ship's merge")), 60_000);
  expect(String(json(note).body)).toContain("Required status check");
  // The write was Ship's own (no task): its outcome reached Ship alone, and the fix task's agent was not woken.
  expect(await w.h.q("select task_id from core.writes where tool = 'pr_merge'")).toEqual([{ task_id: null }]);
  expect(await seen()).toEqual(before);
  expect(sent(w, /\/pulls\/9\/merge$/)).toHaveLength(1);
  working.resolve();
}, 240_000);

test("an open thread a fix answered is resolved through the code host's reversible write once the approval check passes the head", async () => {
  const w = await shipWorld(() => "SUCCESS");
  const answer = w.vendor.state.answer;
  const THREADS = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.ts", line: 1, comments: { nodes: [{ fullDatabaseId: "501", url: "u", body: "please fix", author: { __typename: "User", login: "zed" } }] } }] } } } } };
  w.vendor.state.answer = (r, n) => {
    if (path(r) === "/graphql") {
      const q = String(json(r).query);
      if (q.startsWith("mutation")) return { status: 200, body: { data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } } } };
      if (q.includes("reviewThreads") && !q.includes("defaultBranchRef")) return { status: 200, body: q.includes("viewerCanResolve") ? THREADS : noComments };
      // The merge state: the approval check is green on the head, and the thread is open.
      const base = answer(r, n) as { status: number; body: { data?: { repository?: { pullRequest?: Record<string, unknown> } } } };
      // Another query (a pass of this world still running into the next test) is answered as it was.
      if (!base.body.data?.repository?.pullRequest) return base;
      const pr = base.body.data.repository.pullRequest as { commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }[] } };
      pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes.push({ __typename: "CheckRun", databaseId: 11, name: "aidenhq/approval-holds", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-07T10:00:00Z", completedAt: "2026-12-07T10:05:00Z" });
      Object.assign(base.body.data.repository.pullRequest, { reviewThreads: THREADS.data.repository.pullRequest.reviewThreads });
      return base;
    }
    return answer(r, n);
  };
  // A review fix at an earlier head was asked to answer thread 501 (its push landed: the head moved on).
  await w.h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, threads, run, pushed, kinds) values ('ship:fix:acme/api#14:old:g1:review', 'acme/api', 14, 'old', 1, '[501]', 'ended', 'moved', '{review}')");
  await feed(w, "pull_request.labeled", { number: 14, label: "ship", actor: "maya", head: HEAD });
  const resolved = await until("the thread resolve", async () => sent(w, /\/graphql$/).find((r) => String(json(r).query).includes("resolveReviewThread")), 60_000);
  expect(json(resolved).variables).toEqual({ thread: "T1" });
  await until("the write delivered", async () => ((await w.h.q("select 1 from core.writes where tool = 'pr_resolve_thread' and state = 'delivered'")).length ? true : undefined), 30_000);
  expect(await w.h.q("select tool, task_id from core.writes where tool = 'pr_resolve_thread'")).toEqual([{ tool: "pr_resolve_thread", task_id: null }]);
}, 180_000);

// Ship's tick, made due now (the kernel's own scheduler posts it), with its daily duties due again. The tick's cron moves to
// a yearly one, so the minute tick never takes the slot: a tick is keyed by its slot, and a minute boundary in the second after
// this one made the forged tick the same event as the natural one already handled (no duties due then), so nothing ran for a minute.
const tickNow = async (w: GithubWorld) => {
  await w.h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '2 days'");
  await w.h.q("update core.module_ticks set cron = '0 0 1 1 *', next_at = now() - interval '1 second' where module = 'ship'");
};

// Waits for what a later Ship tick reaches: a daily duty a pass cut short asks for `ship.due` (which runs no daily duty), and the
// next tick continues it as the kernel's minute tick does live. It reads the wait first, so a reached one leaves no tick in flight,
// then arms one fresh tick and waits for its delivery before arming another. Each arm's slot is taken from the world's clock and
// moved a millisecond on, so `tick:<name>:<slot>` is unique without waiting out wall time.
let tickArms = 0;
const tickUntil = <T>(w: GithubWorld, what: string, fn: () => Promise<T | undefined | false>, ms = 60_000) =>
  until(what, async () => {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    await w.h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '2 days'");
    const at = w.h.clock.frozenAt ?? Date.now() + w.h.clock.offsetMs;
    const slot = new Date(at - 60_000 + tickArms++).toISOString();
    await w.h.q("update core.module_ticks set cron = '0 0 1 1 *', next_at = $1 where module = 'ship'", [slot]);
    // Kick the kernel's loops by hand: this scheduler pass posts the tick, then the consumer pass hands it to Ship.
    await w.h.core.pass();
    const tick = (await w.h.q("select position from events.log where kind = 'ship.tick' order by position desc limit 1"))[0]?.position;
    await w.h.core.pass();
    // The subscription's move past the tick proves Ship processed it (its effects commit with that move).
    if (tick !== undefined) await until("Ship to deliver the tick", async () => ((await w.h.q("select 1 from core.subscriptions where filter->>'connection' = 'ship' and position >= $1", [tick])).length ? true : undefined), 30_000);
    return undefined;
  }, ms);

test("the tick nudges a quiet PR, then closes it through the gated pr_close with no agent run and no review; an author reply stops a close", async () => {
  // Both wait on their author (a red check).
  const w = await shipWorld(() => "FAILURE", { ship: { defaults: "cautious", repos: { "acme/api": { quiet_pr_days: 7 } } }, comments: { 13: [{ id: 50, user: { login: "zed" }, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), body: "still on it" }] } });
  for (const n of [12, 13]) await feed(w, "pull_request.opened", { number: n, head: HEAD });
  await until("both PRs watched", async () => ((await w.h.db.owner.pool.query("select 1 from mod_ship.watched")).rows.length === 2 ? true : undefined), 60_000);
  // Eight days and an hour: a handler's `now()` is its transaction's start, which a pass already running when this update lands
  // reads a few seconds earlier, and the nudge counts whole days.
  await w.h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '8 days 1 hour'");
  await tickNow(w);
  const nudge = await tickUntil(w, "the nudge", async () => sent(w, /\/issues\/12\/comments$/)[0], 60_000);
  expect(String(json(nudge).body)).toMatch(/^<!-- aidenhq-ship-quiet -->\nThis pull request has been quiet for 8 days/);
  // Quiet as long again after the nudge: #12 is closed; #13's author wrote since its quiet spell began, so it stays open.
  await tickUntil(w, "both nudges", async () => (w.posted[12]?.length && w.posted[13]?.length ? true : undefined), 60_000);
  await w.h.db.owner.pool.query("update mod_ship.watched set nudged_at = now() - interval '8 days', close_by = now() - interval '1 day'");
  const long = new Date(Date.now() - 8 * 86_400_000).toISOString();
  for (const c of [...(w.posted[12] ?? []), ...(w.posted[13] ?? [])]) Object.assign(c, { created_at: long, updated_at: long });
  await tickNow(w);
  await tickUntil(w, "the close", async () => (sent(w, /\/pulls\/12$/).length ? true : undefined), 60_000);
  expect(json(sent(w, /\/pulls\/12$/)[0] as Seen)).toEqual({ state: "closed" });
  // The confirmed close brings the closing words.
  await until("the closing note", async () => (sent(w, /\/issues\/12\/comments$/).some((r) => String(json(r).body).startsWith("<!-- aidenhq-ship-closed -->")) ? true : undefined), 60_000);
  await until("the refused close", async () => ((await w.h.q("select 1 from core.dispositions where why like '%pr_close%author wrote%'")).length ? true : undefined), 60_000);
  expect(sent(w, /\/pulls\/13$/)).toEqual([]);
  expect(w.reviews.n).toBe(0);
  expect((await w.h.q("select count(*)::int as n from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where g.key = 'ship'"))[0]?.n).toBe(0);
}, 240_000);

// The kernel's `task.unarmed` (core/src/work/unarmed.ts), addressed to Ship as the task's filer: no idle clock in between.
test("a fix task whose run finishes with nothing armed is told to Ship by the kernel: the fix ends at once and the PR backs off to ask again", async () => {
  const w = await shipWorld(() => "FAILURE");
  await feed(w, "pull_request.labeled", { number: 11, label: "ship", actor: "maya", head: HEAD });
  await until("the re-run", async () => (sent(w, /\/actions\/runs\/77\/rerun-failed-jobs$/).length ? true : undefined), 60_000);
  await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
  await feed(w, "check_run.completed", { head: HEAD, prs: [11] });
  const fix = await until("the fix task", async () => (await w.h.q("select t.id from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like 'ship:fix:acme/api#11:%'"))[0]?.id, 60_000);
  // The Engineer's run finishes and pushes nothing, leaving nothing armed: the kernel tells Ship, and Ship closes the task.
  const told = await until("the kernel's word", async () => (await w.h.q("select body from events.log where kind = 'task.unarmed' and task_id = $1", [fix]))[0]?.body, 90_000);
  expect(told).toMatchObject({ module: "ship" });
  await until("the fix ended", async () => {
    const [status, ended] = await Promise.all([
      w.h.q("select status from core.tasks where id = $1", [fix]).then((r) => r[0]?.status),
      w.h.db.owner.pool.query("select run = 'ended' as ended from mod_ship.fixes where task = $1", [fix]).then((r) => r.rows[0]?.ended),
    ]);
    return status === "cancelled" && ended === true ? true : undefined;
  }, 60_000);
  expect((await w.h.db.owner.pool.query("select run = 'ended' as ended from mod_ship.fixes where task = $1", [fix])).rows).toEqual([{ ended: true }]);
  // Re-rounded at once: it waits out the backoff, then the CI fix is asked again (no clock was moved to get here).
  await until("the backoff", async () => ((await w.h.db.owner.pool.query("select wait_code from mod_ship.adoptions where number = 11")).rows[0]?.wait_code === "fix_backoff" ? true : undefined), 60_000);
  // The settler heard nothing: the report went to Ship alone.
  expect(await w.h.q("select 1 from core.tasks where title = 'A delegated task has nothing to move it'")).toEqual([]);
}, 240_000);

test("a fix task left open and idle at an older head no longer holds the PR: it ends and a red newer head gets its own fix", async () => {
  const w = await shipWorld(() => "FAILURE");
  await feed(w, "pull_request.labeled", { number: 10, label: "ship", actor: "maya", head: HEAD });
  await until("the re-run", async () => (sent(w, /\/actions\/runs\/77\/rerun-failed-jobs$/).length ? true : undefined), 60_000);
  await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
  await feed(w, "check_run.completed", { head: HEAD, prs: [10] });
  const old = await until("the first fix", async () => (await w.h.q("select t.id, t.status from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like 'ship:fix:acme/api#10:%'"))[0], 60_000);
  expect(old.status).not.toBe("done");
  // Ship saw a run start and end on it.
  await until("its run seen", async () => ((await w.h.db.owner.pool.query("select 1 from mod_ship.fixes where number = 10 and run in ('idle', 'capped')")).rows.length ? true : undefined), 90_000);
  // Its run is over and nothing wakes the open task (the kernel tells Ship, `task.unarmed`); the branch moved on and is red again.
  cur = "b".repeat(40);
  await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
  // The head's red is announced again until its fix task exists (each announcement is one round of the PR, a second apart at most).
  let announced = 0;
  const fresh = await until("the fix at the new head", async () => {
    const task = (await w.h.q("select t.id from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like $1", [`ship:fix:acme/api#10:${cur}:%`]))[0]?.id;
    if (task !== undefined || Date.now() - announced < 1_000) return task;
    announced = Date.now();
    await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes' where head = $1", [cur]);
    await feed(w, "check_run.completed", { head: cur, prs: [10] });
    return undefined;
  }, 90_000);
  expect(fresh).not.toBe(old.id);
  expect((await w.h.db.owner.pool.query("select run = 'ended' as ended from mod_ship.fixes where number = 10 and head = $1", [HEAD])).rows).toEqual([{ ended: true }]);
  expect((await w.h.q("select status from core.tasks where id = $1", [old.id]))[0]?.status).toBe("cancelled");
}, 240_000);

// The race the guard closes: the owner's words wake the fix after the kernel's report, and Ship's round runs before it has read the new
// run's start. Its close carries the reported episode (`unarmed_item`), so the core keeps the task at work.
test("a fix woken after the kernel's report is not closed by Ship's round on that stale report", async () => {
  // Each Engineer run is held until the test lets it end, under a claim lease longer than the scenario.
  const w = await shipWorld(() => "FAILURE");
  const gates: { resolve: () => void }[] = [];
  let released = false;
  release = () => {
    released = true;
    for (const x of gates) x.resolve();
  };
  const engineer = String((await w.h.q("select id from core.agents where key = 'engineer'"))[0]?.id);
  w.h.bodies.set(engineer, async () => {
    const g = Promise.withResolvers<void>();
    gates.push(g);
    if (!released) await g.promise;
    return {};
  });
  try {
    await feed(w, "pull_request.labeled", { number: 12, label: "ship", actor: "maya", head: HEAD });
    await until("the re-run", async () => (sent(w, /\/actions\/runs\/77\/rerun-failed-jobs$/).length ? true : undefined), 60_000);
    await w.h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes'");
    await feed(w, "check_run.completed", { head: HEAD, prs: [12] });
    const fix = await until("the fix task", async () => (await w.h.q("select t.id from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker like 'ship:fix:acme/api#12:%'"))[0]?.id, 60_000);
    await until("its first run", async () => (gates.length === 1 ? true : undefined), 60_000);
    // Paused, Ship records the kernel's report but runs no round: room for the owner's words to wake the task first.
    await w.setting("ship_paused", true);
    gates[0]?.resolve();
    const reported = String(await until("the kernel's report heard", async () => (await w.h.db.owner.pool.query("select unarmed_item from mod_ship.fixes where task = $1 and unarmed_item is not null", [fix])).rows[0]?.unarmed_item, 60_000));
    await w.h.tx((x) => comment(x, fix, { body: "one more thing on this fix", by: w.h.owner }));
    await until("the new run", async () => (gates.length === 2 ? true : undefined), 60_000);
    // Ship's round runs on the report as if it had not read that run's start yet.
    await until("the start heard", async () => ((await w.h.db.owner.pool.query("select 1 from mod_ship.fixes where task = $1 and run = 'working'", [fix])).rows.length ? true : undefined), 30_000);
    await w.h.db.owner.pool.query("update mod_ship.fixes set unarmed_item = $2, run = 'idle' where task = $1", [fix, reported]);
    await w.setting("ship_paused", false);
    // A pass keeps each PR's effects under `<event position>|<repo>#<n>`.
    const at = String(await until("the guarded close asked", async () => (await w.h.db.owner.pool.query("select position from mod_ship.deliveries where effects @> $1::jsonb", [JSON.stringify([{ kind: "close_marked", unarmed_item: reported }])])).rows[0]?.position, 30_000)).split("|")[0];
    // Its effects are applied with the subscription's move past the pass that asked it, and that pass was not set aside as poison.
    await until("the close applied", async () => ((await w.h.q("select 1 from core.subscriptions where module = 'ship' and filter->>'connection' = 'ship' and position >= $1", [at])).length ? true : undefined), 30_000);
    expect(await w.h.q("select why from core.dispositions where subject_kind = 'subscription' and outcome = 'poison' and position = $1", [at])).toEqual([]);
    // The core skipped the close: the task and its run are still at work.
    expect((await w.h.q("select status from core.tasks where id = $1", [fix]))[0]?.status).toBe("open");
    expect(await w.h.q("select state from core.attempts where task_id = $1 and state = 'running'", [fix])).toEqual([{ state: "running" }]);
  } finally {
    release();
  }
}, 240_000);
