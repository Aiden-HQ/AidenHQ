import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { githubWorld, type GithubWorld } from "../../../test/github-world.ts";
import { PR_TASKS } from "../src/legacy-import.ts";

let h: GithubWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const TASK = "6f1d2c3a-0000-4000-8000-000000000007";

test("which task opened each PR carries as pr_tasks, by the task's legacy identifier", async () => {
  h = await githubWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-gh-"));
  mkdirSync(dirname(join(root, PR_TASKS)), { recursive: true });
  writeFileSync(join(root, PR_TASKS), JSON.stringify({
    "https://github.com/Acme/App/pull/12": { task: "WOR-42", branch: "agent/WOR-42/fix", held: true },
    "https://github.com/acme/app/pull/13": { task: "WOR-99", branch: "agent/WOR-99/x" },
  }));
  const run = () => legacyInvoke(h!.h, "github", root, [PR_TASKS], { identifiers: { "WOR-42": TASK } });
  const first = await run();
  expect(first).toMatchObject({ ok: true, value: { counts: { pr_tasks: { carried: 1 }, pr_holds: { read: 1, carried: 1 } } } });
  expect((first as { value: { dropped: { why: string }[] } }).value.dropped.map((d) => d.why)).toEqual(expect.arrayContaining([expect.stringContaining("1 PR(s) whose task")]));
  // The publisher's own hold carries, so `pr_hold` with `hold: false` lifts that label.
  expect((await h.h.db.owner.pool.query("select repo, number, task_id from mod_github.pr_holds")).rows).toEqual([{ repo: "acme/app", number: 12, task_id: TASK }]);
  expect((await h.h.db.owner.pool.query("select repo, number, branch, task_id from mod_github.pr_tasks")).rows).toEqual([{ repo: "acme/app", number: 12, branch: "agent/WOR-42/fix", task_id: TASK }]);
  expect(await run()).toMatchObject({ ok: true, value: { counts: { pr_tasks: { carried: 1 }, pr_holds: { read: 1, carried: 1 } } } });
});

