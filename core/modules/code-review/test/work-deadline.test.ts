// The work pass's delivery budget: each host read inside an item is bounded by the call's deadline, a stop leaves the work
// owed with the pages already read kept, and the continuation resumes instead of repeating them.
import { expect, test } from "bun:test";
import { reviewWorld, setLive, setPages, setSlow, tick } from "./world.ts";

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

const isEmit = (v: unknown, event: string) =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "emit" && "event" in v && v.event === event;
const reads = async (h: Awaited<ReturnType<typeof reviewWorld>>, tool: string) =>
  Number((await h.db.owner.pool.query("select count(*)::int as n from mod_github.reads where tool = $1", [tool])).rows[0]?.n ?? 0);
const dueNow = async (h: Awaited<ReturnType<typeof reviewWorld>>) =>
  (await h.db.owner.pool.query(`select 1 from ${T}.due where repo = $1 and number = 7 and ready_at <= now()`, [REPO])).rowCount;

test("a pass stops inside an item at the reserve, keeps the pages read and resumes without reading them again", async () => {
  const h = await reviewWorld({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
  // A drifted PR whose row agrees with GitHub's live facts; its head's diff is three pages.
  await h.db.owner.pool.query(
    `insert into ${T}.prs (repo, number, head, base_ref, author, association, intent, author_pos) values ($1, 7, $2, 'main', 'dev', 'MEMBER', 'Add the widget', 0)`,
    [REPO, A],
  );
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number, drift) values ($1, 7, true)`, [REPO]);
  await setLive(h, { 7: { head: A, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await setPages(h, [
    { files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/b.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/c.ts", additions: 1, deletions: 0 }] },
  ]);
  // Each host read takes 7 s: one fits a 20 s call with room to spare, two do not fit its 15 s reserve.
  await setSlow(h, 7_000);
  // The live read is the drift item: it settles the row and asks for the next item, which the reserve already rules out.
  const first: unknown = await tick(h, 20_000);
  expect(Array.isArray(first) && first.some((e) => isEmit(e, "code-review.due"))).toBe(true);
  expect(await dueNow(h)).toBe(1);
  expect((await h.db.owner.pool.query(`select state_pos is not null as read, tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ read: true, tier_head: null }]);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([1, 0]);
  // The classification item reads the first page, then stops before the second at the reserve, keeping the page.
  await tick(h, 20_000);
  expect(await dueNow(h)).toBe(1);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: null }]);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([1, 1]);
  // A continuation with normal latency finishes from the cached page: each page and the patch are read once, the facts never again.
  await setSlow(h, 0);
  await tick(h);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: A }]);
  expect(await dueNow(h)).toBe(0);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([1, 4]);
}, 45_000);
