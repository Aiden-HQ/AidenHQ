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

test("a PR link is reviewed once per ask, posted, never gating, and its asker hears one summary", async () => {
  h = await fresh({ code_review: { repos: [] } }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }], OPEN);
  const got = (await tool(h, "code_review_run", { pr_url: URL, focus: "the retry loop" })) as { task: string; ok: { pr: string; head: string; runs: { run: string; status: string }[] } };
  const task = got.task;
  expect(got.ok).toMatchObject({ pr: "acme/app#7", head: A, runs: [{ status: expect.stringMatching(/^(queued|running)$/) }] });
  const run = got.ok.runs[0]!.run;
  await started(h, run);
  expect(await newRuns(h)).toHaveLength(1);
  expect(await h.db.owner.pool.query(`select kind, mandatory, focus, base_ref from ${T}.runs`).then((r) => r.rows)).toEqual([{ kind: "oneoff", mandatory: false, focus: "the retry loop", base_ref: "main" }]);
  expect((await h.core.store.pool.query("select spec->'spec'->>'focus' as focus from core.sandboxes where kind = 'check'")).rows).toEqual([{ focus: "the retry loop" }]);
  // A review bound to a head the PR has left is refused; one bound to its head runs.
  expect(await tool(h, "code_review_run", { pr_url: URL, head: "f".repeat(40) })).toMatchObject({ error: expect.stringContaining("not ffffffffffff") });
  // The same ask while its run is going is that run.
  const again = (await tool(h, "code_review_run", { pr_url: URL, focus: "the retry loop" })) as { task: string; ok: { runs: { run: string }[] } };
  expect(again.ok.runs.map((r) => r.run)).toEqual([run]);
  // Its finished review is posted, as advice, and the summary waits for the post.
  const filed = (await finishCheck(h, run, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { kind: string; tool?: string; args?: { body: string } }[];
  // Whichever pass sent it (the test's or the live subscription's) stored it with its ref.
  const stored = await until("the post stored", async () => (await h!.db.owner.pool.query(`select effects from ${T}.deliveries where effects @> $1::jsonb`, [JSON.stringify([{ ref: `${run}@1` }])])).rows[0]?.effects as { tool?: string; ref?: string; args?: { body: string } }[] | undefined, 20_000);
  const post = stored.find((e) => e.tool === "github_pr_review" && e.ref === `${run}@1`);
  expect(post?.args?.body).toBeString();
  expect(post?.args?.body).not.toContain("blocks the merge");
  expect(filed.filter((e) => e.kind === "comment")).toEqual([]);
  const settled = await op(h, "subscriber:code-review.on_post_outcome", { events: [{ position: "500", kind: "call.outcome", body: { ref: `${run}@1`, connection: "github", tool: "github_pr_review", outcome: "delivered" } }] });
  // Each ask hears it once: the first asker's task, and the second's that shared the run.
  const told = settled.filter((e) => e.kind === "comment");
  expect(told.map((e) => e.task).sort()).toEqual([task, again.task].sort());
  expect(told[0]).toEqual({ position: "500", kind: "comment", task: told[0]!.task!, body: `**One-off review settled:** acme/app#7 at ${A.slice(0, 7)}: 1 run, 1 posted.` });
  // A replay of the same event says it again (the kernel keeps one); a later event says nothing.
  expect((await op(h, "subscriber:code-review.on_post_outcome", { events: [{ position: "500", kind: "call.outcome", body: { ref: `${run}@1`, connection: "github", tool: "github_pr_review", outcome: "delivered" } }] })).filter((e) => e.kind === "comment")).toEqual(told);
  expect((await op(h, "subscriber:code-review.on_post_outcome", { events: [{ position: "501", kind: "call.outcome", body: { ref: `${run}@1`, connection: "github", tool: "github_pr_review", outcome: "delivered" } }] })).filter((e) => e.kind === "comment")).toEqual([]);
  const runs = (await tool(h, "code_review_runs", { repo: "acme/app", number: 7 })) as { ok: { runs: { id: string; kind: string; posted: string; important: number }[] } };
  expect(runs.ok.runs).toMatchObject([{ id: run, kind: "oneoff", posted: "posted", important: 1 }]);
});

test("a merged PR is reviewed against the base it merged onto, posted like any review (a backtest)", async () => {
  const PARENT = "b".repeat(40);
  h = await fresh({ code_review: { repos: [] } }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }], { state: "closed", pull_request: { head_sha: A, base: "main", merged: true, merge_commit_sha: "c".repeat(40), merge_parent: PARENT } });
  const got = (await tool(h, "code_review_run", { pr_url: URL })) as { ok: { runs: { run: string; status: string }[] } };
  expect(got.ok.runs).toMatchObject([{ status: expect.stringMatching(/^(queued|running)$/) }]);
  const run = got.ok.runs[0]!.run;
  await started(h, run);
  // The check diffs the head against the merge commit's first parent (its merge base with the head), never the branch's tip now.
  expect((await h.core.store.pool.query("select spec->'spec'->>'base' as base, spec->>'sha' as sha from core.sandboxes where kind = 'check'")).rows).toEqual([{ base: PARENT, sha: A }]);
  const filed = (await finishCheck(h, run, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(filed.some((e) => e.tool === "github_pr_review")).toBe(true);
  expect(await h.db.owner.pool.query(`select kind, status, base_ref from ${T}.runs`).then((r) => r.rows)).toEqual([{ kind: "oneoff", status: "done", base_ref: PARENT }]);
});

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
