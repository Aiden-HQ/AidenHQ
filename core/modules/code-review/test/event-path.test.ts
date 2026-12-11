import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, resetReviewWorld, settle, type ReviewWorld } from "./world.ts";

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
  const reads = async (tool?: string) => Number((await h.db.owner.pool.query('select count(*)::int as n from "mod_github".reads where $1::text is null or tool = $1', [tool ?? null])).rows[0]?.n);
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
  // The pass, and the next ones it asks for while its budget runs out (a slow machine), until nothing is owed now.
  await settle(h);
  // Nothing is due now; each started review's PR is looked at again later (its probe), never at once.
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.due where ready_at <= now()`)).rows[0]?.n).toBe(0);
  // Each PR's events are one: its opening review at its newest head, started as a check.
  const runs = (await h.db.owner.pool.query(`select number, head, moment, check_id is not null as started from ${T}.runs order by number`)).rows;
  expect(runs).toEqual(Array.from({ length: PRS }, (_, k) => ({ number: k + 1, head: head(k + 1, PUSHES), moment: "open", started: true })));
  // The files were read by the pass alone, per PR: its size, its list for the tier and its patches for the print; each PR's facts are read once
  // so its diff pages are bound to the base GitHub is diffing now.
  expect(await reads("github_pr_files")).toBe(before + 2 * PRS);
  expect(await reads("pr_facts")).toBe(PRS);
  expect(await reads()).toBe(before + 3 * PRS);
});

test("a reopen and a push coalesced before the pass still get the push's round when the opening review is had", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  let pos = 9_600_000;
  const [A, B] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
  const ev = (kind: string, head: string, extra: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false, ...extra } } });
  const send = async (...events: unknown[]) => {
    const r = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 30_000, {});
    if (!("ok" in r)) throw new Error(r.why);
    await settle(h);
  };
  await send(ev("pull_request.opened", A));
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted', ended_at = now() where number = 7`);
  await send(ev("pull_request.closed", A));
  await send(ev("pull_request.synchronize", B), ev("pull_request.reopened", B));
  expect((await h.db.owner.pool.query(`select head, moment from ${T}.runs where number = 7 and head = $1`, [B])).rows).toEqual([{ head: B, moment: "push" }]);
});
