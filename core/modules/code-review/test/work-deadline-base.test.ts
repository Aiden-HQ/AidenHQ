// A resumed classification reads cached diff pages only for the base GitHub is diffing now: a base branch that moved between
// passes is never mixed with the pages read against the old one.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, dueNow, resetReviewWorld, setLive, setPages, setSlow, tick } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);

const A = "a".repeat(40);
const E = "e".repeat(40);
const F = "f".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

const cachedBases = async (h: Awaited<ReturnType<typeof fresh>>) =>
  [...new Set((await h.db.owner.pool.query(`select key from ${T}.pass_cache where starts_with(key, $1)`, [`diff:${REPO}#7:`])).rows.map((r) => String(r.key).split(":")[3]))].sort();

test("a base branch that moved after a pass cached its pages is read again from the new base", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]);
  await h.db.owner.pool.query(
    `insert into ${T}.prs (repo, number, head, base_ref, author, association, intent, author_pos) values ($1, 7, $2, 'main', 'dev', 'MEMBER', 'Add the widget', 0)`,
    [REPO, A],
  );
  await h.db.owner.pool.query(`insert into ${T}.due (repo, number, drift) values ($1, 7, true)`, [REPO]);
  await setLive(h, { 7: { head: A, base: E, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await setPages(h, [
    { files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/b.ts", additions: 1, deletions: 0 }], more: "1" },
    { files: [{ filename: "src/c.ts", additions: 1, deletions: 0 }] },
  ]);
  // Each diff read takes 4 s: two fit a 15 s call's 10 s of room, a third does not.
  await setSlow(h, 4_000);
  await tick(h, 15_000);
  expect(await cachedBases(h)).toEqual([E]);
  // The base advances (its tip moves) while the cached pages stay: the continuation must not mix them with the new diff.
  await setLive(h, { 7: { head: A, base: F, base_ref: "main", draft: false, fork: false, author: "dev" } });
  await tick(h, 15_000);
  expect(await cachedBases(h)).toEqual([E, F]);
  // With its pages read against the live base, the head finishes from the cache.
  await setSlow(h, 0);
  await tick(h);
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: A }]);
  expect(await dueNow(h, REPO, 7)).toBe(false);
}, 60_000);
