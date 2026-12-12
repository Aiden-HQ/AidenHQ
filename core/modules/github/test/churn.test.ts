import { expect, test } from "bun:test";
import { churn, diffOf } from "../src/churn.ts";
import { flowChurnPort } from "../../../src/board/contributions.ts";
import { churnStats } from "../src/churn-pass.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// Churn: how much of a merged PR's code a later PR rewrites within 30 days (pure), and the module's pass over merge events,
// which reads the PR's files from GitHub once and appends `code.added` / `code.rewritten` carrying the merge time. Synthetic data.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const patch = (start: number, removed: string[], added: string[]) => `@@ -${start},${removed.length} +${start},${added.length} @@\n${[...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n")}`;
const file = (filename: string, p: string, status = "modified") => ({ filename, status, patch: p });
const DAYS = (n: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + n * 86_400_000).toISOString();

test("a later PR that removes an earlier PR's lines inside the window rewrites them; an old line and an excluded path do not count", () => {
  const first = diffOf([file("a.ts", `@@ -0,0 +1,3 @@\n+const one = compute(1);\n+const two = compute(2);\n+const three = compute(3);`, "added")]);
  const second = diffOf([file("a.ts", patch(2, ["const two = compute(2);"], ["const two = compute(20);"]))]);
  const old = diffOf([file("a.ts", patch(1, ["const one = compute(1);"], ["const one = compute(10);"]))]);
  const near = churn([{ pr: "a/b#1", mergedAt: DAYS(0), diff: first }, { pr: "a/b#2", mergedAt: DAYS(4), diff: second }], { windowDays: 30, exclude: [] });
  expect(near.added).toEqual({ "a/b#1": 3, "a/b#2": 1 });
  expect(near.rewritten).toEqual([{ pr: "a/b#1", by_pr: "a/b#2", lines: 1, days: 4 }]);
  const late = churn([{ pr: "a/b#1", mergedAt: DAYS(0), diff: first }, { pr: "a/b#3", mergedAt: DAYS(40), diff: old }], { windowDays: 30, exclude: [] });
  expect(late.rewritten).toEqual([]);
  const lock = diffOf([file("package-lock.json", "@@ -0,0 +1,1 @@\n+{}", "added")]);
  expect(churn([{ pr: "a/b#4", mergedAt: DAYS(0), diff: lock }], { windowDays: 30, exclude: ["**/package-lock.json"] }).added).toEqual({ "a/b#4": 0 });
});

test("a pure rename moves a line's owner with the file", () => {
  const added = diffOf([file("a.ts", `@@ -0,0 +1,1 @@\n+const alpha = compute(1);`, "added")]);
  const renamed = diffOf([{ filename: "b.ts", previous_filename: "a.ts", status: "renamed" }]);
  const edited = diffOf([file("b.ts", patch(1, ["const alpha = compute(1);"], ["const alpha = compute(2);"]))]);
  const out = churn([{ pr: "a/b#1", mergedAt: DAYS(0), diff: added }, { pr: "a/b#2", mergedAt: DAYS(1), diff: renamed }, { pr: "a/b#3", mergedAt: DAYS(2), diff: edited }], { windowDays: 30, exclude: [] });
  expect(out.rewritten).toEqual([{ pr: "a/b#1", by_pr: "a/b#3", lines: 1, days: 2 }]);
});

test("a removal that is not the text the patch tracked there is no one's rewrite", () => {
  const added = diffOf([file("a.ts", `@@ -0,0 +1,1 @@\n+const xValue = compute(1);`, "added")]);
  // A direct push (not replayed) put a line above it, and a PR edits that line: its hunk names line 1.
  const edit = diffOf([file("a.ts", patch(1, ["const yValue = compute(0);"], ["const yValue = compute(5);"]))]);
  const out = churn([{ pr: "a/b#1", mergedAt: DAYS(0), diff: added }, { pr: "a/b#2", mergedAt: DAYS(1), diff: edit }], { windowDays: 30, exclude: [] });
  expect(out.rewritten).toEqual([]);
});

test("a merge event only queues the PR; the tick counts it from the merge commit's files and recounts the window, whatever order the merges came in", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const prs: Record<string, { merged_at: string; sha: string; files: unknown[] }> = {
    "1": { merged_at: new Date(now - 5 * 86_400_000).toISOString(), sha: "a".repeat(40), files: [file("a.ts", `@@ -0,0 +1,2 @@\n+const alpha = compute(1);\n+const beta = compute(2);`, "added")] },
    "2": { merged_at: new Date(now - 86_400_000).toISOString(), sha: "b".repeat(40), files: [file("a.ts", patch(2, ["const beta = compute(2);"], ["const beta = compute(20);"]))] },
  };
  let reads = 0;
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    const pull = /^\/repos\/acme\/api\/pulls\/(\d+)$/.exec(p)?.[1];
    if (pull && prs[pull]) return { status: 200, body: { merged_at: prs[pull].merged_at, merge_commit_sha: prs[pull].sha, base: { ref: "main", repo: { default_branch: "main" } } } };
    const commit = Object.values(prs).find((x) => p === `/repos/acme/api/commits/${x.sha}`);
    if (commit) {
      reads++;
      return { status: 200, body: { files: commit.files } };
    }
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, event: { kind: string; body: unknown }) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, ...event }] }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  const merged = (number: number) => ({ kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number, merged: true } } });
  const tick = (position: string) => deliver(position, { kind: "github.tick", body: { name: "churn", slot: position } });
  const rows = async () => (await w.h.db.owner.pool.query('select kind, pr, by_pr, lines, days from "mod_github".churn_counts order by kind, pr, by_pr')).rows.map((r) => [r.kind, r.pr, r.by_pr, r.lines, r.days]);
  // The later merge arrives first, and is delivered twice: queued once, nothing is counted before the tick.
  await deliver("1", merged(2));
  await deliver("2", merged(2));
  expect(await rows()).toEqual([]);
  await tick("3");
  expect(await rows()).toEqual([["added", "acme/api#2", null, 1, null]]);
  await deliver("4", merged(1));
  await tick("5");
  // Each merge's files were read once, and the recount put the earlier PR's lines and the rewrite in.
  expect(reads).toBe(2);
  expect(await rows()).toEqual([["added", "acme/api#1", null, 2, null], ["added", "acme/api#2", null, 1, null], ["rewritten", "acme/api#1", "acme/api#2", 1, 4]]);
  // Nothing is queued any more: a tick counts nothing and reads nothing.
  await tick("6");
  expect(reads).toBe(2);
}, 120_000);

test("a recount of the same merge leaves the same rows", async () => {
  g = await pool("bare");
  const w = g;
  const merged_at = new Date(Date.now() - 86_400_000).toISOString();
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/1") return { status: 200, body: { merged_at, merge_commit_sha: "c".repeat(40), base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${"c".repeat(40)}`) return { status: 200, body: { files: [file("a.ts", "@@ -0,0 +1,1 @@\n+const alpha = compute(1);", "added")] } };
    return { status: 404, body: {} };
  };
  const deliver = async (events: { kind: string; body: unknown }[]) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: events.map((e, i) => ({ position: `x.${i}`, ...e })) }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  const merge = { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 1, merged: true } } };
  const tick = { kind: "github.tick", body: { name: "churn", slot: "x" } };
  await deliver([merge, tick]);
  const keys = async () => (await w.h.db.owner.pool.query('select key, lines from "mod_github".churn_counts order by key')).rows.map((r) => [r.key, r.lines]);
  const first = await keys();
  expect(first.length).toBe(1);
  await deliver([merge, tick]);
  expect(await keys()).toEqual(first);
}, 120_000);

test("a recount drops a stale rewrite row of the window; a failing read waits longer each time; a tick in a busy batch still counts", async () => {
  g = await pool("bare");
  const w = g;
  const merged_at = new Date(Date.now() - 86_400_000).toISOString();
  let fail = true;
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (fail) return { status: 500, body: {} };
    if (p === "/repos/acme/api/pulls/1") return { status: 200, body: { merged_at, merge_commit_sha: "c".repeat(40), base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${"c".repeat(40)}`) return { status: 200, body: { files: [file("a.ts", "@@ -0,0 +1,1 @@\n+const alpha = compute(1);", "added")] } };
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, events: { kind: string; body: unknown }[]) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: events.map((e, i) => ({ position: `${position}.${i}`, ...e })) }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  const merged = { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 1, merged: true } } };
  const tick = { kind: "github.tick", body: { name: "churn", slot: "s" } };
  const queue = async () => (await w.h.db.owner.pool.query('select tries, retry_at > now() as later from "mod_github".churn_queue')).rows;
  await deliver("1", [merged, tick]);
  // The batch held a merge as well as the tick: it is queued and tried at once; GitHub failed, so it waits.
  expect(await queue()).toMatchObject([{ tries: 1, later: true }]);
  await deliver("2", [tick]);
  expect(await queue()).toMatchObject([{ tries: 1, later: true }]);
  // Not due yet: another tick reads nothing and does not count another try.
  await deliver("3", [tick]);
  expect(await queue()).toMatchObject([{ tries: 1 }]);
  // GitHub is back and the retry is due; a stale rewrite row of the window is replaced by the recount.
  fail = false;
  await w.h.db.owner.pool.query('update "mod_github".churn_queue set retry_at = now()');
  await w.h.db.owner.pool.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ('rewritten:acme/api#1:acme/api#9', 'rewritten', 'acme/api#1', 'acme/api#9', 5, 1, now())`);
  await w.h.db.owner.pool.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ('rewritten:acme/api#0:acme/api#8', 'rewritten', 'acme/api#0', 'acme/api#8', 3, 29, now())`);
  await deliver("4", [tick]);
  expect(await queue()).toEqual([]);
  expect((await w.h.db.owner.pool.query('select kind, pr, by_pr, lines from "mod_github".churn_counts order by key')).rows.map((r) => [r.kind, r.pr, r.by_pr, r.lines])).toEqual([["added", "acme/api#1", null, 1], ["rewritten", "acme/api#0", "acme/api#8", 3]]);
}, 120_000);

test("a rebase merge of several commits reads the PR's files, not just the last commit's", async () => {
  g = await pool("bare");
  const w = g;
  const merged_at = new Date(Date.now() - 86_400_000).toISOString();
  const seen: string[] = [];
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    seen.push(p);
    if (p === "/repos/acme/api/pulls/1") return { status: 200, body: { commits: 2, merged_at, merge_commit_sha: "d".repeat(40), base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${"d".repeat(40)}`) return { status: 200, body: { parents: [{}], commit: { message: "second commit" }, files: [file("b.ts", "@@ -0,0 +1,1 @@\n+const only = last(1);", "added")] } };
    if (p === "/repos/acme/api/pulls/1/files") return { status: 200, body: [file("a.ts", "@@ -0,0 +1,1 @@\n+const first = one(1);", "added"), file("b.ts", "@@ -0,0 +1,1 @@\n+const only = last(1);", "added")] };
    return { status: 404, body: {} };
  };
  const deliver = async (events: { kind: string; body: unknown }[]) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: events.map((e, i) => ({ position: `r.${i}`, ...e })) }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  await deliver([{ kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 1, merged: true } } }]);
  await deliver([{ kind: "github.tick", body: { name: "churn", slot: "r" } }]);
  expect(seen).toContain("/repos/acme/api/pulls/1/files");
  expect((await w.h.db.owner.pool.query(`select lines from "mod_github".churn_counts where key = 'added:acme/api#1'`)).rows.map((r) => r.lines)).toEqual([2]);
}, 120_000);

test("churn stats read the counted rows by the mature cohort: PRs merged over 30 days ago, and lines rewritten by three PRs or more", () => {
  const now = new Date("2026-12-12T00:00:00Z");
  const at = (d: number) => new Date(now.getTime() - d * 86_400_000);
  const row = (kind: string, pr: string, by_pr: string | null, lines: number, days: number | null, merged: number) => ({ kind, pr, by_pr, lines, days, merged_at: at(merged) });
  expect(churnStats([], now)).toBeNull();
  const rows = [row("added", "a#1", null, 100, null, 40), row("added", "a#2", null, 50, null, 3), ...["a#2", "a#3", "a#4"].map((by) => row("rewritten", "a#1", by, 20, 10, 3))];
  expect(churnStats(rows, now)).toEqual({ added: 150, rewritten: 60, share30d: 0.6, hotLines: 60 });
});

test("Flow's churn section is what the module's flow_churn_stats read answers, found through its board.reads declaration", async () => {
  g = await pool("board", { modules: ["board"] });
  const w = g;
  const merged_at = new Date(Date.now() - 86_400_000).toISOString();
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/1") return { status: 200, body: { merged_at, merge_commit_sha: "c".repeat(40), base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${"c".repeat(40)}`) return { status: 200, body: { files: [file("a.ts", "@@ -0,0 +1,2 @@\n+const alpha = compute(1);\n+const beta = compute(2);", "added")] } };
    return { status: 404, body: {} };
  };
  const port = flowChurnPort(w.h.core.store, w.h.host);
  expect(await port.churn(w.h.ws)).toBeNull();
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "b.0", kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 1, merged: true } } }, { position: "b.1", kind: "github.tick", body: { name: "churn", slot: "b" } }] }, 30_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  expect(await port.churn(w.h.ws)).toEqual({ added: 2, rewritten: 0, share30d: null, hotLines: 0 });
}, 120_000);
