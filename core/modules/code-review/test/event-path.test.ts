import { expect, test } from "bun:test";
import { until } from "../../../test/until.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, resetReviewWorld, workPass, type ReviewWorld } from "./world.ts";

// The event path is database work only: a burst of pull request events records each PR and marks it due, with no GitHub read or
// host call, and the work pass then classifies each PR once at its newest head and queues and starts its reviews.

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;
const T = '"mod_code_review"';
const REPO = "acme/app";
const PRS = 10;
const PUSHES = 4;

test("a burst of events across many PRs costs milliseconds each, and the work pass reviews each PR once at its newest head", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const reads = async () => Number((await h.db.owner.pool.query('select count(*)::int as n from "mod_github".reads')).rows[0]?.n);
  let pos = 9_000_000;
  const head = (n: number, i: number) => `${n.toString(16)}${i}`.padEnd(40, "0");
  const events = Array.from({ length: PRS }, (_, k) => k + 1).flatMap((n) => [0, ...Array.from({ length: PUSHES }, (_, i) => i + 1)].map((i) => ({
    position: String(pos++), kind: i === 0 ? "pull_request.opened" : "pull_request.synchronize",
    body: { resource: REPO, author: "dev", data: { number: n, head: head(n, i), base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false } },
  })));
  const before = await reads();
  const started = performance.now();
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 30_000, {});
  const ms = performance.now() - started;
  if (!("ok" in res)) throw new Error(res.why);
  console.log(`code-review.on_pull_request: ${events.length} events across ${PRS} PRs in ${Math.round(ms)} ms (${(ms / events.length).toFixed(2)} ms/event)`);
  expect(await reads()).toBe(before);
  // One ask for the work pass, and nothing queued or started yet.
  expect((Array.isArray(res.value) ? res.value : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit")).toHaveLength(1);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.due`)).rows[0]?.n).toBe(PRS);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.runs`)).rows[0]?.n).toBe(0);
  await workPass(h);
  // Nothing is due now; each started review's PR is looked at again later (its probe), never at once.
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.due where ready_at <= now()`)).rows[0]?.n).toBe(0);
  // Each PR's events are one: its opening review at its newest head, started as a check.
  const runs = (await h.db.owner.pool.query(`select number, head, moment, check_id is not null as started from ${T}.runs order by number`)).rows;
  expect(runs).toEqual(Array.from({ length: PRS }, (_, k) => ({ number: k + 1, head: head(k + 1, PUSHES), moment: "open", started: true })));
  // The files were read by the pass alone, once a PR for its tier and once for its patch print.
  expect(await reads()).toBe(before + 2 * PRS);
});

test("a retarget at the same head sets the status pending at once, and no review of the PR starts until the pass has its new tier", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  let pos = 9_500_000;
  const A = "a".repeat(40);
  const ev = (kind: string, base_ref: string) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head: A, base: "e".repeat(40), base_ref, author_kind: "owner", draft: false, fork: false } } });
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: [ev("pull_request.opened", "main")] }, 30_000, {});
  if (!("ok" in res)) throw new Error(res.why);
  await workPass(h);
  // A review queued at the old tier, left from before the retarget.
  await h.db.owner.pool.query(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ('cr-old-tier', $1, 7, $2, 'push', 'auto', 'codex', 'm', 'low', true, 'queued')`, [REPO, A]);
  const moved = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: [ev("pull_request.edited", "release")] }, 30_000, {});
  if (!("ok" in moved)) throw new Error(moved.why);
  const statuses = (Array.isArray(moved.value) ? moved.value : []).filter((e) => typeof e === "object" && e !== null && "tool" in e && e.tool === "github_commit_status");
  expect(statuses).toEqual([expect.objectContaining({ args: expect.objectContaining({ sha: A, state: "pending" }) })]);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where number = 7`)).rows[0]?.tier_head).toBeNull();
  // A start that comes before the pass has the PR (another pass holds its row) leaves the PR's reviews queued.
  const held = await h.db.owner.pool.connect();
  try {
    await held.query("begin");
    await held.query(`select 1 from ${T}.prs where number = 7 for update`);
    await workPass(h);
    expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = 'cr-old-tier'`)).rows).toEqual([{ status: "queued", check_id: null }]);
  } finally {
    await held.query("rollback");
    held.release();
  }
  // The pass that has it reads the new tier, which names no such review: it never starts.
  await workPass(h);
  // A live pass may hold the PR when this one looks (it skips what is locked): wait for the state, whichever pass settles it.
  await until("the old-tier review to be skipped", async () => ((await h.db.owner.pool.query(`select 1 from ${T}.runs where id = 'cr-old-tier' and status = 'skipped'`)).rowCount === 1 ? true : undefined), 20_000);
  expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = 'cr-old-tier'`)).rows).toEqual([{ status: "skipped", check_id: null }]);
});

test("a reopen and a push coalesced before the pass still get the push's round when the opening review is had", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  let pos = 9_600_000;
  const [A, B] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
  const ev = (kind: string, head: string, extra: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false, ...extra } } });
  const send = async (...events: unknown[]) => {
    const r = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 30_000, {});
    if (!("ok" in r)) throw new Error(r.why);
    await workPass(h);
  };
  await send(ev("pull_request.opened", A));
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted', ended_at = now() where number = 7`);
  await send(ev("pull_request.closed", A));
  await send(ev("pull_request.synchronize", B), ev("pull_request.reopened", B));
  expect((await h.db.owner.pool.query(`select head, moment from ${T}.runs where number = 7 and head = $1`, [B])).rows).toEqual([{ head: B, moment: "push" }]);
});
