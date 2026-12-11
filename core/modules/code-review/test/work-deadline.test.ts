// The work pass's delivery budget: a phase that runs into the kernel's 30 s deadline stops at the reserve, leaves the rest
// owed and asks for a continuation pass, instead of running the delivery into the deadline.
import { expect, test } from "bun:test";
import { reviewWorld, setLive, setSlow, tick } from "./world.ts";

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

const isEmit = (v: unknown, event: string) =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "emit" && "event" in v && v.event === event;

test("a pass out of its call's room stops before its next host read, leaves the PR due and asks for a continuation", async () => {
  const h = await reviewWorld({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  // A drifted PR whose row agrees with GitHub's live facts: its item reads `pr_facts`, then the head's files (a second read).
  await h.db.owner.pool.query(
    `insert into ${T}.prs (repo, number, head, base_ref, author, association, intent, author_pos) values ($1, 7, $2, 'main', 'dev', 'MEMBER', 'Add the widget', 0)`,
    [REPO, A],
  );
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number, drift) values ($1, 7, true)`, [REPO]);
  await setLive(h, { 7: { head: A, base_ref: "main", draft: false, fork: false, author: "dev" } });
  // Each read takes 9 s: the first fits the deadline, the second no longer fits the reserve.
  await setSlow(h, 9_000);
  const started = Date.now();
  const out: unknown = await tick(h, 16_000);
  expect(Date.now() - started).toBeLessThan(16_000);
  expect(Array.isArray(out) && out.some((e) => isEmit(e, "code-review.due"))).toBe(true);
  // The first read's item rolled back whole, and the second read never ran.
  expect((await h.db.owner.pool.query(`select 1 from ${T}.due where repo = $1 and number = 7`, [REPO])).rowCount).toBe(1);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: null }]);
  expect((await h.db.owner.pool.query("select 1 from mod_github.reads where tool = 'github_pr_files'")).rowCount).toBe(0);
}, 25_000);
