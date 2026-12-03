// Every scripts test file is listed in exactly one scripts suite of .github/ci/areas.json, and changing it selects that suite.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plan, shard, suitesFor } from "../../.github/ci/select.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("every scripts/test/*.test.ts runs in exactly one suite", () => {
  const map = JSON.parse(readFileSync(`${root}.github/ci/areas.json`, "utf8"));
  const suites = map.suites.filter((s: { dir?: string }) => s.dir === "scripts");
  for (const f of readdirSync(`${root}scripts/test`).filter((f) => f.endsWith(".test.ts"))) {
    const in_ = suites.filter((s: { run: string }) => s.run.split(/\s+/).includes(`./test/${f}`)).map((s: { name: string }) => s.name);
    // A file split over several runners (TEST_SHARD=k/n in the run) is listed once per shard, k = 1..n.
    const shards = suites.filter((s: { name: string }) => in_.includes(s.name)).map((s: { run: string }) => /TEST_SHARD=(\d+)\/(\d+)/.exec(s.run));
    if (in_.length > 1 || shards[0]) {
      assert.ok(shards.every((m: RegExpExecArray | null) => m && Number(m[2]) === in_.length), `${f} is in ${in_.length} suites (${in_.join(", ")}): list it in exactly one, or give each TEST_SHARD=k/${in_.length}`);
      assert.deepEqual(shards.map((m: RegExpExecArray | null) => Number(m![1])).sort(), in_.map((_: string, i: number) => i + 1), `${f}: the shards must be 1..${in_.length}`);
    }
    assert.ok(in_.length >= 1, `${f} is in no suite: list it in a scripts suite's run`);
    const picked = suitesFor(map, [`scripts/test/${f}`]).names;
    for (const n of in_) assert.ok(picked.includes(n), `changing ${f} does not select ${n}: add it to that suite's paths`);
  }
});

test("a test job gets the fewest shards whose heaviest fits the target: one when the suites fit, never more than five", () => {
  const t = (...secs: number[]) => secs.map((n, i) => ({ name: `s${i}`, dir: `s${i}`, secs: n }));
  assert.equal(shard(t(20, 10, 0)).length, 1, "30 s: one job");
  assert.equal(shard(t(20, 10, 1)).length, 2, "31 s: two");
  assert.equal(shard(t(60, 5)).length, 1, "a suite longer than the target sets the goal: a split would save little");
  assert.equal(shard(t(...Array(20).fill(30))).length, 5);
  assert.deepEqual(shard([]), []);
});

test("a suite with noClaim runs for its paths but does not make a stray file known", () => {
  const map = { markdown: [], everything: [], suites: [
    { name: "a", paths: ["a"] },
    { name: "lint", paths: ["a", "b"], noClaim: true },
  ] };
  assert.deepEqual(suitesFor(map, ["b/x.ts"]), { all: true, why: "b/x.ts is under no suite", names: ["a", "lint"] });
  assert.deepEqual(suitesFor(map, ["a/x.ts"]).names, ["a", "lint"]);
});

test("a suite's test files are its paths, and a suite that lists test files does not need another's", () => {
  const map = { markdown: [], everything: [], suites: [
    { name: "a", dir: "s", paths: ["s"], run: "bun test ./test/a.test.ts" },
    { name: "b", dir: "s", paths: ["s/lib"], run: "bun test ./test/b.test.ts" },
    { name: "typecheck", paths: ["s"], run: "tsc" },
  ] };
  assert.deepEqual(suitesFor(map, ["s/test/b.test.ts"]).names, ["b", "typecheck"]);
  assert.deepEqual(suitesFor(map, ["s/lib/x.ts"]).names, ["a", "b", "typecheck"]);
});

test("the plan is one matrix: packages and modules shards, board on its own, and the heavy ones counted", () => {
  const t = (name: string, job?: string) => ({ name, dir: name, secs: 5, ...(job ? { job } : {}) });
  const { shards, heavy } = plan([t("kernel"), t("m1", "modules"), t("services/board", "board")]);
  assert.deepEqual(shards.map((s) => [s.label, s.heavy, s.contract]), [["packages (1)", true, true], ["modules (1)", false, false], ["board", true, false]]);
  assert.equal(heavy, 2);
  assert.deepEqual(plan([]), { shards: [], heavy: 0 });
});
