// Files that must agree across the tree: each check reads the files and fails with the difference.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check as test, assert } from "./lib.ts";
import { SHARED, repo } from "../sync-shared.ts";

// A separate build context, recipe folder or skill holds a byte-identical copy of the shared file.
test("every copy of shared code is the shared one (run node scripts/sync-shared.ts)", () => {
  for (const [canonical, copies] of Object.entries(SHARED)) {
    const want = readFileSync(join(repo, canonical), "utf8");
    for (const c of copies) assert.equal(readFileSync(join(repo, c), "utf8"), want, `${c} differs from ${canonical}: run \`node scripts/sync-shared.ts\` and commit the copies`);
  }
});
