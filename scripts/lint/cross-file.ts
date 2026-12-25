// Files that must agree across the tree: each check reads the files and fails with the difference.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check as test, assert } from "./lib.ts";
import { SHARED, repo } from "../sync-shared.ts";
import { TITLE } from "../community.ts";

// A separate build context, recipe folder or skill holds a byte-identical copy of the shared file.
test("every copy of shared code is the shared one (run node scripts/sync-shared.ts)", () => {
  for (const [canonical, copies] of Object.entries(SHARED)) {
    const want = readFileSync(join(repo, canonical), "utf8");
    for (const c of copies) assert.equal(readFileSync(join(repo, c), "utf8"), want, `${c} differs from ${canonical}: run \`node scripts/sync-shared.ts\` and commit the copies`);
  }
});

// The Conventional Commit title rule is one regex (community.ts); each title workflow carries its grep form of it.
test("both title workflows hold the community check's title regex", () => {
  const want = TITLE.source.replaceAll("\\S", "[^[:space:]]");
  for (const f of [".github/workflows/title.yml", "core/modules/ci/template/.github/workflows/title.yml"]) {
    assert.ok(readFileSync(join(repo, f), "utf8").includes(`grep -Eq '${want}'`), `${f} differs from TITLE in scripts/community.ts`);
  }
});
