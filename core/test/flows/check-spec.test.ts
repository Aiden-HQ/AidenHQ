import { expect, test } from "bun:test";
import { CheckSpec } from "../../src/sandbox/index.ts";

const spec = (base: string) => ({
  module: "code-review", repo: "acme/app", sha: "a".repeat(40), run: "code-review", judge: null, policy: null,
  recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "h", kinds: { base: "merge_base" } }, spec: { base },
});

test("a merge_base field takes a commit or any branch git's ref rules accept, and nothing else", () => {
  for (const ok of ["b".repeat(40), "main", "release/v1+hotfix", "feature/ünïcode", "a.b_c-d"]) expect(CheckSpec.safeParse(spec(ok)).success).toBe(true);
  for (const bad of ["", "-rf", "/main", ".hidden", "a..b", "a b", "a~1", "a^", "a:b", "x@{1}", "a//b", "a/", "a.lock", "release.lock/main", "a/.b", "a\\b"]) expect(CheckSpec.safeParse(spec(bad)).success).toBe(false);
});
