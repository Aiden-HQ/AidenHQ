// Every scripts and kernel test file is listed in exactly one suite of its package in .github/ci/areas.json, and changing it
// selects that suite.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { shard, slowFor, suitesFor } from "../../.github/ci/select.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const map = JSON.parse(readFileSync(`${root}.github/ci/areas.json`, "utf8"));
const timings = JSON.parse(readFileSync(`${root}core/test/timings.json`, "utf8")).files as Record<string, number>;
// core/package.json's `test` roots: exactly the roots the fast tier builds its pool from.
const roots = (JSON.parse(readFileSync(`${root}core/package.json`, "utf8")).scripts.test as string)
  .split(/\s+/).filter((t) => t.startsWith("./")).map((t) => t.replace(/^\.\//, "").replace(/\/$/, ""));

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

test("a module's runtime Markdown selects the core suites that run it, so core-pg is not skipped", () => {
  // A handbook or skill under core/modules/ is product behaviour (CLAUDE.md "Runtime content": the module loader reads it, the
  // suites assert it), not docs. Filtered as plain Markdown it selected no suite, so a PR renaming design's reviewer handbook
  // skipped design.test.ts that the slow selection had found.
  for (const f of ["core/modules/design/agents/ui-reviewer/AGENTS.md", "core/modules/design/skills/ui-review/SKILL.md"]) {
    const sel = suitesFor(map, [f]);
    assert.equal(sel.all, false, f);
    assert.ok(sel.names.includes("core"), `${f} does not select core (core-pg): ${sel.names.join(", ")}`);
  }
  // Contributor docs stay docs: they select lint alone, as before.
  assert.deepEqual(suitesFor(map, ["docs/design/access.md"]), { all: false, names: ["lint"] });
});

test("a PR that touches a slow test file adds it to the fast pool", () => {
  // google.test.ts (113 s) is over 3 s, so the fast tier leaves it out; a PR that edits it must still run it. Fixed timings around
  // the cutoff pin the rule, not how fast a particular suite happens to run: only the touched slow file comes back.
  const fixed = { "test/flows/google.test.ts": 4000, "test/flows/plain.test.ts": 2000, "modules/design/test/design.test.ts": 9000 };
  assert.deepEqual(slowFor(fixed, ["core/test/flows/google.test.ts"], roots), ["test/flows/google.test.ts"]);
  // An untouched slow file of the same module stays out: only what the change can break is added.
  assert.deepEqual(slowFor(fixed, ["core/test/flows/plain.test.ts"], roots), []);
  // google.test.ts is over 3 s in the real list too, and a change touching it selects it from there.
  assert.ok(timings["test/flows/google.test.ts"]! > 3000);
  assert.deepEqual(slowFor(timings, ["core/test/flows/google.test.ts"], roots), ["test/flows/google.test.ts"]);
});

test("a PR that touches a module anywhere adds that module's slow test files", () => {
  // A change to core/modules/design/manifest.yaml, not its test dir, must still run the module's slow tests. Fixed timings pin the
  // rule; the real list below only has to contain design.test.ts.
  const fixed = { "modules/design/test/design.test.ts": 9000, "modules/design/test/legacy-import.test.ts": 4000, "modules/google/test/source.test.ts": 5000 };
  assert.deepEqual(slowFor(fixed, ["core/modules/design/manifest.yaml"], roots), ["modules/design/test/design.test.ts", "modules/design/test/legacy-import.test.ts"]);
  assert.ok(slowFor(timings, ["core/modules/design/manifest.yaml"], roots).includes("modules/design/test/design.test.ts"));
  // The module's source, not only its manifest, selects its suite and the flow test named for it: gmail-writes.ts is the restore
  // regression, google.test.ts loads the module end to end.
  assert.ok(slowFor(timings, ["core/modules/google/src/gmail-writes.ts"], roots).includes("test/flows/google.test.ts"));
  // A changed file of an untouched module adds nothing, and neither does the root modules/ tree (not core's modules).
  assert.deepEqual(slowFor(timings, ["core/modules/design/manifest.yaml"], roots).filter((f) => f.startsWith("modules/google/")), []);
  assert.deepEqual(slowFor(timings, ["modules/design/manifest.yaml"], roots), []);
  // apps-platform's flow tests are named apps-*.test.ts, not apps-platform-*.test.ts: a change under the module still adds them,
  // or app_view's page-tool assertions (apps-render.test.ts) never run before merge.
  assert.ok(slowFor(timings, ["core/modules/apps-platform/src/render.ts"], roots).includes("test/flows/apps-render.test.ts"));
  // Only that module's flows: an unrelated module's change adds no apps-* file.
  assert.deepEqual(slowFor(timings, ["core/modules/design/manifest.yaml"], roots).filter((f) => f.startsWith("test/flows/apps")), []);
});

test("a change to the cutover's import or to any module runs the upgrade matrix", () => {
  for (const f of ["core/src/cutover/settings.ts", "core/modules/design/manifest.yaml"]) assert.ok(slowFor(timings, [f], roots).includes("test/flows/upgrade-matrix.test.ts"), f);
});

test("a PR that touches no slow file and no module directory adds nothing, so its fast list is today's", () => {
  assert.deepEqual(slowFor(timings, ["core/src/loop/codex-body.ts", "core/test/flows/migrations.test.ts"], roots), []);
  assert.deepEqual(slowFor(timings, [], roots), []);
});

test("a diff with no base adds every slow file of the fast tier, not the restart or bench tiers", () => {
  const every = slowFor(timings, null, roots);
  const slow = Object.entries(timings)
    .filter(([f, ms]) => ms > 3000 && roots.some((r) => f === r || f.startsWith(`${r}/`))).map(([f]) => f).sort();
  assert.deepEqual(every, slow);
  assert.ok(every.includes("test/flows/google.test.ts"));
  assert.ok(every.includes("modules/design/test/design.test.ts"));
  for (const f of every) assert.ok(!f.startsWith("test/restart/") && !f.startsWith("test/bench/"), `${f} is another tier`);
});
