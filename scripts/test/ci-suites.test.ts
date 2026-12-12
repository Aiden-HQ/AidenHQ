// .github/ci/select.ts over the real .github/ci/areas.json and core's real test files: what a change runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { coreExtra, coreScope, coreTests, suitesFor, tierFor } from "../../.github/ci/select.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const map = JSON.parse(readFileSync(`${root}.github/ci/areas.json`, "utf8"));
const all = coreTests(`${root}core`);

test("a path with a job of its own runs no suite; a path nothing claims runs every suite", () => {
  assert.deepEqual(suitesFor(map, ["deploy/helm/core/values.yaml"]), { all: false, names: [] });
  assert.deepEqual(suitesFor(map, ["ops/operator/verdict.sh"]), { all: false, names: ["lint"] });
  assert.equal(coreScope(map, ["deploy/helm/core/values.yaml"]), "none");
  assert.equal(suitesFor(map, ["somewhere/new.ts"]).all, true);
});

test("a docs-only change runs lint alone and no core flow test; CI itself runs everything", () => {
  for (const f of ["docs/design/access.md", "CLAUDE.md"]) assert.deepEqual(suitesFor(map, [f]), { all: false, names: ["lint"] }, f);
  for (const f of ["docs/design/access.md", "core/AGENTS.md"]) assert.equal(coreScope(map, [f]), "none", f);
  assert.equal(suitesFor(map, [".github/ci/select.ts"]).all, true);
  assert.equal(coreScope(map, [".github/workflows/ci.yml"]), "all");
});

test("shared roots run every core flow test; a diff that can't be computed does too", () => {
  for (const f of ["core/src/store/index.ts", "core/src/kinds/index.ts", "core/src/updater/profiles/kernel.seccomp", "core/sdk/src/adapter.ts", "core/migrations/202612090000_x.sql", "core/bun.lock", "core/modules/defaults.json", "core/test/fixtures/a.json"]) assert.equal(coreScope(map, [f]), "all", f);
  // Any other kernel source runs what imports it.
  assert.equal(coreScope(map, ["core/src/work/loop.ts"]), "some");
  assert.equal(coreScope(map, null), "all");
  assert.ok(all.includes("test/schedule.test.ts") && all.includes("test/flows/phase5-gate.test.ts"));
  assert.ok(!all.some((f) => f.startsWith("test/sandbox/") || f.startsWith("test/restart/") || f.startsWith("modules/apps-platform/starter/") || f.startsWith("modules/ci/template/test/")));
});

test("a module change runs its own tests, the flows that load it and the upgrade guards, not another module's", () => {
  const files = ["core/modules/design/manifest.yaml", "core/modules/apps-platform/src/render.ts"];
  assert.equal(coreScope(map, files), "some");
  const extra = coreExtra(files, all);
  for (const f of ["modules/design/test/design.test.ts", "test/flows/apps-render.test.ts", "test/flows/upgrade-problems.test.ts"]) assert.ok(extra.includes(f), f);
  assert.ok(!extra.some((f) => f.startsWith("modules/google/") || f === "test/flows/google.test.ts"));
  // A module's handbook is runtime content, not docs.
  assert.equal(coreScope(map, ["core/modules/design/agents/ui-reviewer/AGENTS.md"]), "some");
  // A changed test file runs itself, and a plain one adds no module's tests.
  assert.deepEqual(coreExtra(["core/test/flows/migrations.test.ts"], all), ["test/flows/migrations.test.ts"]);
});

test("the slow tiers run only for their own paths: core/src runs none of them", () => {
  assert.equal(tierFor(map, "sandbox", ["core/src/store/index.ts"]), false);
  assert.equal(tierFor(map, "sandbox", ["core/launcher/main.ts"]), true);
  assert.equal(tierFor(map, "image", ["core/Dockerfile"]), true);
  assert.equal(tierFor(map, "restart", ["core/test/restart/kill.ts"]), true);
  assert.equal(tierFor(map, "bench", null), true);
  assert.equal(tierFor(map, "helm", ["deploy/helm/core/values.yaml"]), true);
  assert.equal(tierFor(map, "helm", ["core/src/store/index.ts"]), false);
  assert.equal(coreScope(map, ["core/test/sandbox/gate.test.ts", "core/Dockerfile"]), "none");
});
