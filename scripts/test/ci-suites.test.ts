// .github/ci/select.ts over the real .github/ci/areas.json and core's real test files: what a change runs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { coreExtra, coreScope, coreTests, legsFor, packLegs, restartTests, suitesFor, tierFor } from "../../.github/ci/select.ts";
import { narrowCoreFlows, select } from "../ci-local.ts";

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
  assert.ok(!all.some((f) => f.startsWith("test/sandbox/") || f.startsWith("test/browser/") || f.startsWith("test/restart/") || f.startsWith("modules/apps-platform/starter/") || f.startsWith("modules/ci/template/test/")));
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

test("the slow tiers run only for their own paths; the restart tests also for the kernel code their worker boots", () => {
  assert.equal(tierFor(map, "sandbox", ["core/src/store/index.ts"]), false);
  assert.equal(tierFor(map, "sandbox", ["core/launcher/main.ts"]), true);
  assert.equal(tierFor(map, "image", ["core/Dockerfile"]), true);
  assert.equal(tierFor(map, "restart", ["core/test/restart/kill.ts"]), true);
  for (const f of ["core/src/lifecycle/index.ts", "core/src/runtime/index.ts", "core/migrations/202612090000_x.sql", "core/bin/aidenhq.ts"]) assert.equal(tierFor(map, "restart", [f]), true, f);
  assert.equal(tierFor(map, "restart", ["core/web/src/App.tsx", "docs/design/access.md"]), false);
  assert.equal(tierFor(map, "bench", null), true);
  assert.equal(tierFor(map, "helm", ["deploy/helm/core/values.yaml"]), true);
  assert.equal(tierFor(map, "helm", ["core/src/store/index.ts"]), false);
  assert.equal(tierFor(map, "caddy", ["core/caddy/go.mod"]), true);
  assert.equal(tierFor(map, "caddy", ["core/src/store/index.ts"]), false);
  assert.equal(coreScope(map, ["core/test/sandbox/gate.test.ts", "core/Dockerfile"]), "none");
});

/** The `.ts` files under a test folder and everything under `within` they import, core-relative. */
function imported(folder: string, within = "") {
  const core = `${root}core`, seen = new Set<string>(), queue = readdirSync(join(core, folder)).map((f) => `${folder}/${f}`);
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f) || !/\.ts$/.test(f)) continue;
    seen.add(f);
    for (const m of readFileSync(join(core, f), "utf8").matchAll(/(?:from|import\()\s*"(\.[^"]+)"/g)) {
      const p = normalize(join(dirname(f), m[1]!));
      if (p.startsWith(within)) queue.push(p);
    }
  }
  return seen;
}

test("every test helper the restart tests import is under the restart tier's paths", () => {
  for (const f of imported("test/restart", "test/")) assert.equal(tierFor(map, "restart", [`core/${f}`]), true, f);
});

test("the browser tier covers what its tests import and what their image copies, and not the module's kernel side", () => {
  for (const f of imported("test/browser")) assert.equal(tierFor(map, "browser", [`core/${f}`]), true, f);
  const ignore = readFileSync(`${root}core/modules/browser/service/Dockerfile.dockerignore`, "utf8");
  const copied = [...ignore.matchAll(/^!(\S+)$/gm)].map((m) => `core/modules/${m[1]}`);
  assert.ok(copied.length > 0);
  for (const f of copied) assert.equal(tierFor(map, "browser", [f]), true, f);
  assert.equal(tierFor(map, "sandbox", copied), false);
  for (const f of ["core/modules/calls/src/worker.ts", "core/modules/browser/src/bridge.ts", "core/src/sandbox/index.ts"]) assert.equal(tierFor(map, "browser", [f]), false, f);
});

test("the plan packs files into legs sized to their timings, longest first", () => {
  assert.deepEqual(packLegs([], {}), []);
  // 2 files of 100 s and 8 of 10 s: 280 s over four slots a leg is two legs, each with one long file.
  const ms = Object.fromEntries([["a", 100_000], ["b", 100_000], ...[..."cdefghij"].map((c) => [c, 10_000])]);
  const legs = packLegs(Object.keys(ms), ms);
  assert.equal(legs.length, 2);
  assert.deepEqual(legs.map((l) => l.filter((f) => f === "a" || f === "b").length), [1, 1]);
  assert.equal(legs.flat().length, 10);
  // A narrow change is one leg; a full selection stays under the cap.
  assert.equal(packLegs(["x", "y"], {}).length, 1);
  assert.equal(packLegs(all, {}).length <= 24, true);
  // The restart tests get their own longer timeout; a page test gets Chromium.
  // The restart tests get legs of their own with a longer timeout; the flow tests keep 30 s.
  const mixed = legsFor(`${root}core`, ["test/schedule.test.ts", ...restartTests(`${root}core`)], {});
  assert.ok(mixed.length >= 2);
  for (const l of mixed) assert.equal(l.timeout, l.files.includes("./test/restart/") ? 120_000 : 30_000, l.files);
  assert.ok(mixed.every((l) => !(l.files.includes("./test/restart/") && l.files.includes("./test/schedule.test.ts"))));
});

test("agent box and ship fix rounds narrow shared-root changes locally; CI keeps every flow", () => {
  const prompt = ["core/prompts/reviewer.md"];
  const incident = ["core/prompts/reviewer.md", "core/modules/ai-reviewer/cases/clean-summoned-reply-provenance-header.json"];
  for (const files of [prompt, incident]) assert.equal(coreScope(map, files), "all");
  // A prompt-only change selects nothing rather than falling back to the full sweep.
  assert.deepEqual(narrowCoreFlows(prompt, all, "all"), []);
  // The incident's two-file diff runs the touched module's own test and the upgrade guards, not all flows.
  assert.deepEqual(narrowCoreFlows(incident, all, "all"), [
    "modules/ai-reviewer/test/eval.test.ts",
    "test/flows/module-world.test.ts",
    "test/flows/real-modules-load.test.ts",
    "test/flows/upgrade-problems.test.ts",
  ]);
  assert.ok(all.length > 4);
  assert.deepEqual(narrowCoreFlows(incident, all, "none"), []);
});

test("an explicit FULL=1 run selects every suite, not only the diff's", () => {
  const docs = ["docs/design/access.md"];
  assert.deepEqual(select(docs, false).suites.map((s) => s.name), ["lint"]);
  const every = select(docs, true);
  assert.equal(every.all, true);
  assert.equal(every.suites.length, map.suites.length);
});
