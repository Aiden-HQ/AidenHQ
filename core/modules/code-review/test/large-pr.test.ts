// A PR of any size gets a review, and a pass that cannot read a PR says so on its status instead of retrying for ever.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { deliverPr, setFilesFail, settle, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';
const GATE = { engine: "codex", model: "m/gate", effort: "low", mandatory: true };
const TIER = { push_rounds: 1, on_open: [GATE] };
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: TIER, sensitive: TIER } }] };
let pos = 15_000_000;
const opened = (number: number) => ({ position: String(pos++), kind: "pull_request.opened", body: { resource: REPO, author: "dev", data: { number, head: A, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false } } });
const rows = async (sql: string) => (await h.db.owner.pool.query(sql)).rows as Record<string, unknown>[];
const statuses = (filed: unknown[]) => (filed as { tool?: string; args?: { state?: string; description?: string } }[]).filter((e) => e.tool === "github_commit_status").map((e) => e.args);

test("a PR past GitHub's 3,000 files is reviewed at the too-many-files tier without paging its list", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }], { state: "open", pull_request: { head_sha: A, base: "main", changed_files: 3162 } });
  await deliverPr(h, [opened(11)]);
  expect(await rows(`select tier from ${T}.prs where number = 11`)).toEqual([{ tier: "sensitive" }]);
  expect((await rows(`select status from ${T}.runs where number = 11 and mandatory`)).length).toBe(1);
  expect(await rows("select 1 from mod_github.reads where tool = 'github_pr_files'")).toEqual([]);
});

test("a PR whose files cannot be read is retried a few times, then its status says the review could not run, once", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
  await setFilesFail(h, true);
  const filed: unknown[] = await deliverPr(h, [opened(12)]);
  for (let n = 0; n < 8; n++) {
    await h.db.owner.pool.query(`update ${T}.due set ready_at = now()`);
    filed.push(...(await settle(h)));
  }
  const errors = statuses(filed).filter((s) => s?.state === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.description).toContain("could not run");
  expect(await rows(`select 1 from ${T}.due where number = 12`)).toEqual([]);
  expect(await rows(`select 1 from ${T}.runs where number = 12`)).toEqual([]);
  // A read that works again (a push, or `aiden review`) is reviewed as usual.
  await setFilesFail(h, false);
  await deliverPr(h, [{ ...opened(12), kind: "pull_request.synchronize" }]);
  expect((await rows(`select 1 from ${T}.runs where number = 12`)).length).toBe(1);
});
