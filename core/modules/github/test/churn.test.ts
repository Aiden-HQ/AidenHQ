import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { churn, churnStep, DEFAULT_CHURN_EXCLUDE, diffOf, type ChurnCell, type ChurnFiles } from "../src/churn.ts";
import { flowChurnPort } from "../../../src/board/contributions.ts";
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

test("a large tracked file and diff replay linearly", () => {
  const lines = 40_000;
  const changed = 20_000;
  const old: ChurnCell[] = Array.from({ length: lines }, (_, i) => ({ text: `const v${i} = compute(${i});`, owner: { pr: "a/b#1", at: Date.parse(DAYS(0)) } }));
  const files = new Map<string, ChurnCell[]>([["a.ts", old]]);
  const view: ChurnFiles = { get: (p) => files.get(p), set: (p, v) => void files.set(p, v), delete: (p) => void files.delete(p) };
  const hunk = Array.from({ length: changed }, (_, i) => [`-const v${i} = compute(${i});`, `+const w${i} = compute(${i});`]).flat();
  const diff = diffOf([file("a.ts", `@@ -1,${changed} +1,${changed} @@\n${hunk.join("\n")}`)]);
  const started = performance.now();
  const step = churnStep({ pr: "a/b#2", mergedAt: DAYS(1), diff }, view, { windowDays: 30, exclude: [] });
  const took = performance.now() - started;
  expect(step.added).toBe(changed);
  expect(step.rewritten).toEqual([{ pr: "a/b#1", by_pr: "a/b#2", lines: changed, sum: changed }]);
  expect(files.get("a.ts")).toHaveLength(lines);
  expect(took).toBeLessThan(2_000);
}, 30_000);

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
  // The mature cohort is the PRs merged over 30 days ago; lines rewritten by three PRs or more are hot.
  const put = (kind: string, pr: string, by_pr: string | null, lines: number, days: number | null, ago: number) =>
    w.h.db.owner.pool.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ($1, $2, $3, $4, $5, $6, now() - $7 * interval '1 day')`, [`${kind}:${pr}:${by_pr ?? ""}`, kind, pr, by_pr, lines, days, ago]);
  await put("added", "o/r#7", null, 100, null, 40);
  for (const by of ["o/r#8", "o/r#9", "o/r#10"]) await put("rewritten", "o/r#7", by, 20, 10, 3);
  expect(await port.churn(w.h.ws)).toEqual({ added: 102, rewritten: 60, share30d: 0.6, hotLines: 60 });
}, 120_000);


test("the kernel's churn history moves into the module before core.flow_churn goes, except for a PR the module counted", async () => {
  g = await pool("bare");
  const sql = readFileSync(new URL("../../../migrations/202701020934_drop_old_upgrade_state.sql", import.meta.url), "utf8");
  const q = (text: string) => g!.h.db.owner.pool.query(text);
  await q("create table core.flow_churn (workspace_id uuid, key text, kind text, pr text, by_pr text, lines integer, days integer, merged_at timestamptz)");
  await q(`insert into core.flow_churn (key, kind, pr, lines, merged_at) values ('added:o/r#1', 'added', 'o/r#1', 7, now()), ('added:o/r#2', 'added', 'o/r#2', 9, now()), ('rewritten:o/r#2:o/r#3', 'rewritten', 'o/r#2', 4, now())`);
  await q(`insert into mod_github.churn_counts (key, kind, pr, lines, merged_at) values ('added:o/r#2', 'added', 'o/r#2', 3, now())`);
  await q(sql.slice(sql.indexOf("do $$")));
  expect((await q("select key, lines from mod_github.churn_counts order by key")).rows).toEqual([{ key: "added:o/r#1", lines: 7 }, { key: "added:o/r#2", lines: 3 }]);
  expect((await q("select to_regclass('core.flow_churn') as t")).rows[0].t).toBeNull();
}, 120_000);

test("a short pass cuts the churn recount cleanly, keeps the queue row and continues via github.due with the exact counts", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const DAY = 86_400_000;
  const prs: { number: number; merged_at: string; diff: string; pr: string }[] = [];
  for (let i = 1; i <= 24; i++) {
    const merged_at = new Date(now - (30 - i) * DAY).toISOString();
    const line = `const v${i} = compute(${i});`;
    const prev = `const v${i - 1} = compute(${i - 1});`;
    const diff = diffOf([file("a.ts", i === 1 ? `@@ -0,0 +1,1 @@\n+${line}` : patch(1, [prev], [line]), i === 1 ? "added" : "modified")]);
    prs.push({ number: i, merged_at, diff, pr: `acme/api#${i}` });
  }
  const last_at = new Date(now - DAY).toISOString();
  const lastDiff = diffOf([file("a.ts", patch(1, ["const v24 = compute(24);"], ["const v25 = compute(25);"]))]);
  for (const p of prs) await w.h.db.owner.pool.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, $2, $3, $4)', ["acme/api", p.number, p.merged_at, p.diff]);
  // An old complete row stays untouched while the recount is partial, and is replaced only when the snapshot publishes.
  await w.h.db.owner.pool.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ('added:acme/api#1', 'added', 'acme/api#1', null, 999, null, now())`);
  const sha = "e".repeat(40);
  w.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0] ?? "";
    if (path === "/repos/acme/api/pulls/25") return { status: 200, body: { merged_at: last_at, merge_commit_sha: sha, base: { ref: "main", repo: { default_branch: "main" } } } };
    if (path === `/repos/acme/api/commits/${sha}`) return { status: 200, body: { files: [file("a.ts", patch(1, ["const v24 = compute(24);"], ["const v25 = compute(25);"]))] } };
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, events: { kind: string; body: unknown }[], deadlineMs: number) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: events.map((e, i) => ({ position: `${position}.${i}`, ...e })) }, deadlineMs, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
    return r.value as { position: string; kind: string; event?: string; tool?: string }[];
  };
  const dueCount = (effects: { kind: string; event?: string }[]) => effects.filter((e) => e.kind === "emit" && e.event === "github.due").length;
  const merged = { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 25, merged: true } } };
  const tick = { kind: "github.tick", body: { name: "churn", slot: "c1" } };
  const started = Date.now();
  const first = await deliver("c1", [merged, tick], 8_000);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(dueCount(first)).toBe(1);
  // Some of the snapshot's PRs committed; the queue row, the job cursor and the old published counts stay until the last one.
  const job = (await w.h.db.owner.pool.query('select cursor_seq from "mod_github".churn_recount where repo = $1', ["acme/api"])).rows[0];
  expect(Number(job?.cursor_seq)).toBeGreaterThan(0);
  expect(Number(job?.cursor_seq)).toBeLessThan(25);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_queue where repo = $1 and number = 25', ["acme/api"])).rowCount).toBe(1);
  expect((await w.h.db.owner.pool.query('select lines from "mod_github".churn_counts where key = $1', ["added:acme/api#1"])).rows).toEqual([{ lines: 999 }]);
  expect(Number((await w.h.db.owner.pool.query('select count(*)::int as n from "mod_github".churn_stage')).rows[0]?.n)).toBeGreaterThan(0);
  // The same batch delivered again replays its answer and advances nothing.
  const again = await deliver("c1", [merged, tick], 8_000);
  expect(dueCount(again)).toBe(1);
  expect((await w.h.db.owner.pool.query('select cursor_seq from "mod_github".churn_recount where repo = $1', ["acme/api"])).rows).toEqual([{ cursor_seq: job?.cursor_seq }]);
  // Each continuation finishes what remains; the final pass publishes the counts and deletes the queue row.
  let effects = first;
  for (let pass = 0; dueCount(effects) > 0; pass++) {
    if (pass > 5) throw new Error("the churn recount did not finish");
    effects = await deliver(`c2x${pass}`, [{ kind: "github.due", body: {} }], 30_000);
  }
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_stage')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_files')).rowCount).toBe(0);
  const all = [...prs, { number: 25, merged_at: last_at, diff: lastDiff, pr: "acme/api#25" }];
  const expected = churn(all.map((p) => ({ pr: p.pr, mergedAt: p.merged_at, diff: p.diff })), { windowDays: 30, exclude: DEFAULT_CHURN_EXCLUDE });
  const at = new Map(all.map((p) => [p.pr, new Date(p.merged_at).toISOString()]));
  const want = [
    ...Object.entries(expected.added).flatMap(([pr, lines]) => (lines && at.has(pr) ? [{ key: `added:${pr}`, kind: "added", pr, by_pr: null, lines, days: null, merged_at: at.get(pr) }] : [])),
    ...expected.rewritten.flatMap((r) => (at.has(r.by_pr) ? [{ key: `rewritten:${r.pr}:${r.by_pr}`, kind: "rewritten", pr: r.pr, by_pr: r.by_pr, lines: r.lines, days: r.days, merged_at: at.get(r.by_pr) }] : [])),
  ].sort((a, b) => a.key.localeCompare(b.key));
  const got = (await w.h.db.owner.pool.query('select key, kind, pr, by_pr, lines, days, merged_at from "mod_github".churn_counts order by key')).rows
    .map((r) => ({ ...r, merged_at: (r.merged_at instanceof Date ? r.merged_at : new Date(String(r.merged_at))).toISOString() }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  expect(got).toEqual(want);
}, 120_000);

test("a work pass without room leaves the churn queue untouched and asks for the next pass", async () => {
  g = await pool("bare");
  const w = g;
  await w.h.db.owner.pool.query('insert into "mod_github".churn_queue (repo, number) values ($1, $2)', ["acme/api", 7]);
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "n1", kind: "github.tick", body: { name: "churn", slot: "n1" } }] }, 7_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  const effects = r.value as { kind: string; event?: string }[];
  expect(effects.filter((e) => e.kind === "emit" && e.event === "github.due")).toHaveLength(1);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_queue where repo = $1 and number = 7', ["acme/api"])).rowCount).toBe(1);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect(w.vendor.seen.filter((x) => x.path.includes("/pulls/7"))).toHaveLength(0);
}, 60_000);


test("a slow merge read stops at the pass room, defers the queue row and emits github.due", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  g = await pool("bare");
  const w = g;
  await w.h.db.owner.pool.query('insert into "mod_github".churn_queue (repo, number) values ($1, $2)', ["acme/api", 7]);
  w.vendor.state.answer = (r) => (r.path.split("?")[0] === "/repos/acme/api/pulls/7" ? held.then(() => ({ status: 200, body: {} })) : { status: 404, body: {} });
  const started = Date.now();
  let r: Awaited<ReturnType<typeof w.h.host.workers.invoke>>;
  try {
    r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "slow1", kind: "github.tick", body: {} }] }, 10_000, {});
  } finally {
    release();
  }
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  const effects = r.value as { kind: string; event?: string }[];
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(effects.filter((e) => e.kind === "emit" && e.event === "github.due")).toHaveLength(1);
  expect(effects.filter((e) => e.kind === "call")).toHaveLength(0);
  expect((await w.h.db.owner.pool.query('select tries, retry_at > now() + interval \'30 seconds\' as deferred from "mod_github".churn_queue where repo = $1 and number = 7', ["acme/api"])).rows).toEqual([{ tries: 0, deferred: true }]);
}, 60_000);

test("an over-limit diff is rejected at ingest once and kept out of churn", async () => {
  g = await pool("bare");
  const w = g;
  const merged_at = new Date(Date.now() - 86_400_000).toISOString();
  const count = 100_001;
  const bigPatch = `@@ -0,0 +1,${count} @@\n` + Array.from({ length: count }, (_, i) => `+const l${i} = f(${i});`).join("\n");
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/1") return { status: 200, body: { merged_at, merge_commit_sha: "f".repeat(40), base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${"f".repeat(40)}`) return { status: 200, body: { files: [file("big.ts", bigPatch, "added")] } };
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, event: { kind: string; body: unknown }) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, ...event }] }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  const tick = { kind: "github.tick", body: { name: "churn", slot: "big" } };
  await deliver("g1", { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 1, merged: true } } });
  await deliver("g2", tick);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_prs')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".churn_counts')).rowCount).toBe(0);
  expect((await w.h.db.owner.pool.query('select paths from "mod_github".churn_skipped where repo = $1 and number = 1', ["acme/api"])).rows).toEqual([{ paths: ["big.ts"] }]);
  const seen = w.vendor.seen.length;
  await deliver("g3", tick);
  expect(w.vendor.seen.length).toBe(seen);
  // A later recount replays the skipped PR's marker between its neighbours, forgetting its files' old line owners.
  const now = Date.now();
  const db = w.h.db.owner.pool;
  const add = diffOf([file("big.ts", "@@ -0,0 +1,1 @@\n+const old = value(1);", "added")]);
  const edit = diffOf([file("big.ts", patch(1, ["const old = value(1);"], ["const fresh = value(2);"]))]);
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, 10, $2, $3)', ["acme/api", new Date(now - 5 * 86_400_000).toISOString(), add]);
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, 11, $2, $3)', ["acme/api", new Date(now - 12 * 3_600_000).toISOString(), edit]);
  const sha = "9".repeat(40);
  const lastAt = new Date(now - 3_600_000).toISOString();
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/12") return { status: 200, body: { merged_at: lastAt, merge_commit_sha: sha, base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${sha}`) return { status: 200, body: { files: [file("z.ts", "@@ -0,0 +1,1 @@\n+const z = value(9);", "added")] } };
    return { status: 404, body: {} };
  };
  await deliver("g4", { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 12, merged: true } } });
  await deliver("g5", tick);
  expect((await db.query('select kind, pr, lines from "mod_github".churn_counts order by key')).rows.map((r) => [r.kind, r.pr, r.lines])).toEqual([
    ["added", "acme/api#10", 1],
    ["added", "acme/api#11", 1],
    ["added", "acme/api#12", 1],
  ]);
}, 120_000);

test("recording an oversized merge triggers a recount that clears a later PR's stale rewrite attribution", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const line = "const old = value(1);";
  const add = diffOf([file("big.ts", `@@ -0,0 +1,1 @@\n+${line}`, "added")]);
  const edit = patch(1, [line], ["const fresh = value(2);"]);
  const count = 100_001;
  const overPatch = `@@ -0,0 +1,${count} @@\n` + Array.from({ length: count }, (_, i) => `+const l${i} = f(${i});`).join("\n");
  const merged11 = new Date(now - 2 * 86_400_000).toISOString();
  const sha11 = "d".repeat(40);
  const merged12 = new Date(now - 86_400_000).toISOString();
  const sha12 = "e".repeat(40);
  const db = w.h.db.owner.pool;
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, 10, $2, $3)', ["acme/api", new Date(now - 5 * 86_400_000).toISOString(), add]);
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/11") return { status: 200, body: { merged_at: merged11, merge_commit_sha: sha11, base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${sha11}`) return { status: 200, body: { files: [file("big.ts", overPatch, "added")] } };
    if (p === "/repos/acme/api/pulls/12") return { status: 200, body: { merged_at: merged12, merge_commit_sha: sha12, base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${sha12}`) return { status: 200, body: { files: [file("big.ts", edit)] } };
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, event: { kind: string; body: unknown }) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, ...event }] }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  const merged = (number: number) => ({ kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number, merged: true } } });
  const tick = (position: string) => deliver(position, { kind: "github.tick", body: { name: "churn", slot: position } });
  const counts = async () => (await db.query('select key, lines from "mod_github".churn_counts order by key')).rows.map((r) => [r.key, r.lines]);
  // The later merge is counted first: PR 12's edit attributes a rewrite to PR 10 although the oversized PR 11 sits between them.
  await deliver("r1", merged(12));
  await tick("r2");
  expect(await counts()).toEqual([
    ["added:acme/api#10", 1],
    ["added:acme/api#12", 1],
    ["rewritten:acme/api#10:acme/api#12", 1],
  ]);
  // The oversized merge arrives late; recording its marker recounts and clears the rewrite PR 11 invalidates.
  await deliver("r3", merged(11));
  await tick("r4");
  expect(await counts()).toEqual([
    ["added:acme/api#10", 1],
    ["added:acme/api#12", 1],
  ]);
  expect((await db.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect((await db.query('select paths from "mod_github".churn_skipped where repo = $1 and number = 11', ["acme/api"])).rows).toEqual([{ paths: ["big.ts"] }]);
}, 120_000);

test("an already-stored over-limit diff is skipped and the recount completes with normal counts", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const normal1 = diffOf([file("a.ts", "@@ -0,0 +1,2 @@\n+const alpha = compute(1);\n+const beta = compute(2);", "added")]);
  const count = 100_001;
  const over = `diff --git a/big.ts b/big.ts\n--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1,${count} @@\n` + Array.from({ length: count }, (_, i) => `+const l${i} = f(${i});`).join("\n");
  const db = w.h.db.owner.pool;
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, $2, $3, $4)', ["acme/api", 1, new Date(now - 2 * 86_400_000).toISOString(), normal1]);
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, $2, $3, $4)', ["acme/api", 2, new Date(now - 86_400_000).toISOString(), over]);
  await db.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ('added:acme/api#2', 'added', 'acme/api#2', null, 7, null, now())`);
  await db.query(`insert into "mod_github".churn_counts (key, kind, pr, by_pr, lines, days, merged_at) values ('rewritten:acme/api#0:acme/api#2', 'rewritten', 'acme/api#0', 'acme/api#2', 4, 3, now())`);
  const merged_at = new Date(now - 3_600_000).toISOString();
  const sha = "2".repeat(40);
  const edit = patch(2, ["const beta = compute(2);"], ["const beta = compute(20);"]);
  w.vendor.state.answer = (r) => {
    const p = r.path.split("?")[0] ?? "";
    if (p === "/repos/acme/api/pulls/3") return { status: 200, body: { merged_at, merge_commit_sha: sha, base: { ref: "main", repo: { default_branch: "main" } } } };
    if (p === `/repos/acme/api/commits/${sha}`) return { status: 200, body: { files: [file("a.ts", edit)] } };
    return { status: 404, body: {} };
  };
  const deliver = async (position: string, event: { kind: string; body: unknown }) => {
    const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position, ...event }] }, 30_000, {});
    if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  };
  await deliver("h1", { kind: "pull_request.closed", body: { resource: "Acme/Api", data: { number: 3, merged: true } } });
  await deliver("h2", { kind: "github.tick", body: { name: "churn", slot: "h" } });
  expect((await db.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_recount_prs')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_files')).rowCount).toBe(0);
  expect((await db.query('select number from "mod_github".churn_prs order by number')).rows.map((r) => r.number)).toEqual([1, 3]);
  expect((await db.query('select paths from "mod_github".churn_skipped where repo = $1 and number = 2', ["acme/api"])).rows).toEqual([{ paths: ["big.ts"] }]);
  expect((await db.query('select key, lines from "mod_github".churn_counts order by key')).rows.map((r) => [r.key, r.lines])).toEqual([
    ["added:acme/api#1", 2],
    ["added:acme/api#3", 1],
    ["rewritten:acme/api#1:acme/api#3", 1],
  ]);
}, 120_000);

test("a PR whose touched tracked files exceed the cell cap is skipped and the recount completes", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const diff = diffOf([file("big.ts", patch(1, ["old line here"], ["new line here"]))]);
  const db = w.h.db.owner.pool;
  await db.query('insert into "mod_github".churn_queue (repo, number) values ($1, $2)', ["acme/api", 7]);
  await db.query('insert into "mod_github".churn_recount (repo, queue_number, cursor_seq) values ($1, $2, 0)', ["acme/api", 7]);
  await db.query('insert into "mod_github".churn_recount_prs (repo, seq, pr_number, merged_at) values ($1, 1, 1, $2)', ["acme/api", new Date(now - 86_400_000).toISOString()]);
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, 1, $2, $3)', ["acme/api", new Date(now - 86_400_000).toISOString(), diff]);
  await db.query(`insert into "mod_github".churn_files (repo, path, part, cells) with one as (select (select jsonb_agg(null::jsonb) from generate_series(1, 1024)) as cells) select 'acme/api', 'big.ts', g, one.cells from one, generate_series(0, 500) g`);
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "k1", kind: "github.tick", body: { name: "churn", slot: "k" } }] }, 30_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  expect((await db.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_files')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_counts')).rowCount).toBe(0);
  expect(w.vendor.seen).toEqual([]);
}, 120_000);

test("a skipped PR forgets its touched files' stale state before later PRs replay", async () => {
  g = await pool("bare");
  const w = g;
  const now = Date.now();
  const count = 100_001;
  const path = "dir b/file.ts";
  const over = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,${count} @@\n` + Array.from({ length: count }, (_, i) => `+const l${i} = f(${i});`).join("\n");
  const edit = diffOf([file(path, patch(1, ["old line here"], ["new line here"]))]);
  const db = w.h.db.owner.pool;
  await db.query('insert into "mod_github".churn_queue (repo, number) values ($1, $2)', ["acme/api", 7]);
  await db.query('insert into "mod_github".churn_recount (repo, queue_number, cursor_seq) values ($1, $2, 0)', ["acme/api", 7]);
  await db.query('insert into "mod_github".churn_recount_prs (repo, seq, pr_number, merged_at) values ($1, 1, 1, $2), ($1, 2, 2, $3)', ["acme/api", new Date(now - 2 * 86_400_000).toISOString(), new Date(now - 86_400_000).toISOString()]);
  await db.query('insert into "mod_github".churn_prs (repo, number, merged_at, diff) values ($1, 1, $2, $3), ($1, 2, $4, $5)', ["acme/api", new Date(now - 2 * 86_400_000).toISOString(), over, new Date(now - 86_400_000).toISOString(), edit]);
  await db.query('insert into "mod_github".churn_files (repo, path, part, cells) values ($1, $2, 0, $3::jsonb)', ["acme/api", path, JSON.stringify([["old line here", "acme/api#9", now - 2 * 86_400_000]])]);
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events: [{ position: "m1", kind: "github.tick", body: { name: "churn", slot: "m" } }] }, 30_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  expect((await db.query('select key, lines from "mod_github".churn_counts order by key')).rows.map((x) => [x.key, x.lines])).toEqual([["added:acme/api#2", 1]]);
  expect((await db.query('select 1 from "mod_github".churn_queue')).rowCount).toBe(0);
  expect((await db.query('select 1 from "mod_github".churn_recount')).rowCount).toBe(0);
  expect((await db.query('select paths from "mod_github".churn_skipped where repo = $1 and number = 1', ["acme/api"])).rows).toEqual([{ paths: [path] }]);
}, 120_000);
