// The work pass's delivery budget: a read that would cross the call's reserve stops the item, and the pages it already read
// stay for the continuation instead of being read again.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, dueNow, reads, resetReviewWorld, setLive, setPages, setSlow, tick } from "./world.ts";

// One world for the file: a world's module worker is the expensive part of every journey.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

const isEmit = (v: unknown, event: string) =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "emit" && "event" in v && v.event === event;

test("a pass stops inside an item at the reserve, keeps the pages read and resumes without reading them again", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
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
  // Each diff read takes 4 s: two fit a 15 s call's 10 s of room, a third does not.
  await setSlow(h, 4_000);
  // The live read is the drift item: it settles the row and asks for the next item, which reads its first two pages.
  const first: unknown = await tick(h, 15_000);
  expect(Array.isArray(first) && first.some((e) => isEmit(e, "code-review.due"))).toBe(true);
  expect(await dueNow(h, REPO, 7)).toBe(true);
  expect((await h.db.owner.pool.query(`select state_pos is not null as read, tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ read: true, tier_head: null }]);
  expect((await h.db.owner.pool.query(`select key from ${T}.pass_cache where starts_with(key, $1) order by key`, [`diff:${REPO}#7:`])).rows.map((r) => String(r.key).split(":").slice(-2).join(":"))).toEqual(["files:0", "files:1"]);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([1, 3]);
  // The continuation reads the last page and the patch, and finishes the head without reading its first pages again.
  await tick(h, 15_000);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: A }]);
  expect(await dueNow(h, REPO, 7)).toBe(false);
  expect([await reads(h, "pr_facts"), await reads(h, "github_pr_files")]).toEqual([2, 5]);
}, 60_000);
