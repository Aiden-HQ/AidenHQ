// Every scripts and kernel test file is listed in exactly one suite of its package in .github/ci/areas.json, and changing it
// selects that suite.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { shard, suitesFor } from "../../.github/ci/select.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const map = JSON.parse(readFileSync(`${root}.github/ci/areas.json`, "utf8"));

for (const dir of ["scripts", "kernel"]) {
  test(`every ${dir}/test file Bun discovers runs in exactly one suite`, () => {
    const suites = map.suites.filter((s: { dir?: string }) => s.dir === dir);
    // Recursive, as `bun test ./test/` finds them: a file in a subfolder is listed by its path under test/.
    for (const f of readdirSync(`${root}${dir}/test`, { recursive: true, encoding: "utf8" }).filter((f) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f))) {
      const in_ = suites.filter((s: { run: string }) => s.run.split(/\s+/).includes(`./test/${f}`)).map((s: { name: string }) => s.name);
      // A file split over several runners (TEST_SHARD=k/n in the run) is listed once per shard, k = 1..n.
      const shards = suites.filter((s: { name: string }) => in_.includes(s.name)).map((s: { run: string }) => /TEST_SHARD=(\d+)\/(\d+)/.exec(s.run));
      if (in_.length > 1 || shards[0]) {
        assert.ok(shards.every((m: RegExpExecArray | null) => m && Number(m[2]) === in_.length), `${f} is in ${in_.length} suites (${in_.join(", ")}): list it in exactly one, or give each TEST_SHARD=k/${in_.length}`);
        assert.deepEqual(shards.map((m: RegExpExecArray | null) => Number(m![1])).sort(), in_.map((_: string, i: number) => i + 1), `${f}: the shards must be 1..${in_.length}`);
      }
      assert.ok(in_.length >= 1, `${f} is in no suite: list it in a ${dir} suite's run`);
      const picked = suitesFor(map, [`${dir}/test/${f}`]).names;
      for (const n of in_) assert.ok(picked.includes(n), `changing ${f} does not select ${n}: add it to that suite's paths`);
    }
    // A new file is in no suite until this check runs, so adding one selects it.
    assert.ok(suitesFor(map, [`${dir}/test/new.test.ts`]).names.includes("scripts/ci"), `a new ${dir} test file does not select this check`);
  });
}

test("a kernel test helper runs every kernel suite; an SDK change runs the engines that load it", () => {
  const kernel = map.suites.filter((s: { dir?: string }) => s.dir === "kernel").map((s: { name: string }) => s.name);
  for (const f of ["kernel/test/helpers.ts", "kernel/test/jobs-rig.ts", "kernel/test/updates-world.ts"]) assert.deepEqual(suitesFor(map, [f]).names.filter((n) => kernel.includes(n)), kernel, f);
  const sdk = suitesFor(map, ["kernel/sdk/src/engine-kit.ts"]).names;
  for (const n of ["kernel/sdk", "modules/engine-codex", "modules/engine-opencode"]) assert.ok(sdk.includes(n), n);
});

test("a test job gets the fewest shards whose heaviest fits the target: one when the suites fit, never more than its cap", () => {
  const t = (...secs: number[]) => secs.map((n, i) => ({ name: `s${i}`, dir: `s${i}`, secs: n }));
  assert.equal(shard(t(10, 6, 0), 7).length, 1, "16 s: one job");
  assert.equal(shard(t(10, 6, 1), 7).length, 2, "17 s: two");
  assert.equal(shard(t(60, 5), 7).length, 1, "a suite longer than the target sets the goal: a split would save little");
  assert.equal(shard(t(...Array(20).fill(30)), 7).length, 7);
  assert.equal(shard(t(...Array(20).fill(30)), 5).length, 5);
  assert.deepEqual(shard([], 7), []);
});

test("a suite with noClaim runs for its paths but does not make a stray file known", () => {
  const map = { markdown: [], everything: [], suites: [
    { name: "a", paths: ["a"] },
    { name: "lint", paths: ["a", "b"], noClaim: true },
  ] };
  assert.deepEqual(suitesFor(map, ["b/x.ts"]), { all: true, why: "b/x.ts is under no suite", names: ["a", "lint"] });
  assert.deepEqual(suitesFor(map, ["a/x.ts"]).names, ["a", "lint"]);
});

test("a docs-only or contributor-markdown change selects the lint suite, which runs the rule-ids check", () => {
  for (const f of ["docs/design/access.md", "CLAUDE.md", "GLOSSARY.md", "README.md"]) assert.deepEqual(suitesFor(map, [f]), { all: false, names: ["lint"] }, f);
  // Handbook sections are runtime text the compiler suites assert, so they run those too.
  assert.ok(suitesFor(map, ["scripts/prompts/untrusted.md"]).names.includes("lint"));
});
