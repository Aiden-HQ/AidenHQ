import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { finishCheck, newRuns, postOutcome, tick, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// A one-off review of a pull request link (legacy `code_review_run`): posted to the PR, never gating, and one summary to the asker.

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const URL = "https://github.com/acme/app/pull/7";
const T = '"mod_code_review"';
const OPEN = { state: "open", pull_request: { head_sha: A, base: "main", merged: false } };

// The tool is invoked from inside a live attempt, with that attempt's ref, so the module's GitHub read runs under a task that holds.
async function tool(x: HostWorld, name: string, args: unknown): Promise<{ task: string; ok?: unknown; error?: string }> {
  const agent = await x.agent(`asker-${randomUUID().slice(0, 8)}`);
  // The module reads the PR as the agent that asked (the PR reviewer holds github_issue_read).
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection = 'github' on conflict do nothing", [x.ws, agent]);
  let result: { ok?: unknown; error?: string } | undefined;
  x.bodies.set(agent, async (a) => {
    const ref = { ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority };
    const r = await x.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" }, ref: ref as never });
    result = "ok" in r ? { ok: r.value } : { error: r.why };
    return {};
  });
  const task = String(await x.task(agent));
  return { task, ...(await until(`${name} to answer`, async () => result, 20_000)) };
}
/** Tools only queue and ask for the work pass: the live subscription's pass starts the run. Waits until it has its check. */
const started = async (x: HostWorld, run: string) => { return until(`run ${run} to start`, async () => (await x.db.owner.pool.query(`select 1 from ${T}.runs where id = $1 and check_id is not null`, [run])).rowCount === 1 || undefined, 20_000); };
async function op(x: HostWorld, name: string, input: unknown) {
  const r = await x.host.workers.invoke("code-review", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value as { kind: string; position?: string; tool?: string; task?: string; body?: string }[];
}

test("a merged PR whose merge commit can't be read has no base to review against", async () => {
  h = await fresh({ code_review: { repos: [] } }, [], { state: "closed", pull_request: { head_sha: A, base: "main", merged: true } });
  expect(await tool(h, "code_review_run", { pr_url: URL })).toMatchObject({ error: expect.stringContaining("merge commit can't be read") });
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.runs`)).rows).toEqual([{ n: 0 }]);
});

test("a one-off refuses a bad link, a PR closed unmerged, and a model only the owner may pick", async () => {
  h = await fresh({ code_review: { repos: [] } }, [], { state: "closed", pull_request: { head_sha: A, base: "main", merged: false } });
  expect(await tool(h, "code_review_run", { pr_url: "https://gitlab.com/acme/app/pull/7" })).toMatchObject({ error: expect.stringContaining("pull request link") });
  expect(await tool(h, "code_review_run", { pr_url: "https://github.com/acme/app/issues/7" })).toMatchObject({ error: expect.stringContaining("pull request link") });
  // The forms people paste read as the same pull request.
  for (const pr_url of ["acme/app#7", " http://www.github.com/acme/app/pull/7/files?diff=split "]) expect(await tool(h, "code_review_run", { pr_url })).toMatchObject({ error: expect.stringContaining("closed without") });
  expect(await tool(h, "code_review_run", { pr_url: URL })).toMatchObject({ error: expect.stringContaining("closed without merging") });
  expect(await tool(h, "code_review_run", { pr_url: URL, combos: [{ engine: "codex", model: "acme/pricey-model", effort: "high" }] })).toMatchObject({ error: expect.stringContaining("the owner's to choose") });
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.runs`)).rows).toEqual([{ n: 0 }]);
});

test("a one-off's ask alone starts its run on the live subscription", async () => {
  h = await fresh({ code_review: { repos: [] } }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }], OPEN);
  const got = (await tool(h, "code_review_run", { pr_url: URL })) as { ok: { runs: { run: string }[] } };
  await started(h, got.ok.runs[0]!.run);
});

test("a refused one-off post is sent again after its backoff", async () => {
  h = await fresh({ code_review: { repos: [] } }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }], OPEN);
  const got = (await tool(h, "code_review_run", { pr_url: URL })) as { ok: { runs: { run: string }[] } };
  const run = got.ok.runs[0]!.run;
  await started(h, run);
  await finishCheck(h, run, { findings: [] });
  await postOutcome(h, run, "refused", "502 the organization restricts OAuth apps");
  expect(await h.db.owner.pool.query(`select posted from ${T}.runs where id = $1`, [run]).then((r) => r.rows)).toEqual([{ posted: "refused" }]);
  // Past the backoff the pass sends it again, with no coverage decision to speak for a one-off.
  await h.db.owner.pool.query(`update ${T}.runs set post_claimed_at = post_claimed_at - interval '61 minutes', ended_at = ended_at - interval '61 minutes' where id = $1`, [run]);
  await tick(h);
  await until("the one-off post sent again", async () => (await h.db.owner.pool.query(`select 1 from ${T}.runs where id = $1 and post_tries = 2 and post_position is not null`, [run])).rowCount === 1 || undefined, 20_000);
});
