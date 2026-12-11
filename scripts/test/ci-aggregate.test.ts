// `.github/workflows/ci.yml`'s aggregate: a cancelled run posts no red `ci-required`: its jobs are `cancelled`, not
// failed), a failed or skipped suite is judged as the gate script says, and the PR title is the `title` workflow's alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
type Workflow = { jobs: Record<string, { if?: string; steps?: { run?: string }[] }> };
const workflow = parse(read(".github/workflows/ci.yml")) as Workflow; // as: the workflow file is the shape asserted below

test("ci-required posts nothing for a cancelled run", () => {
  assert.match(workflow.jobs["ci-required"]!.if!, /^\$\{\{\s*!cancelled\(\)\s*\}\}$/);
});

test("a PR's title or body edit starts no CI run: an all-skipped newest run would shadow ci-required and leave a green head BLOCKED", () => {
  const { on } = parse(read(".github/workflows/ci.yml")) as { on: { pull_request: { types: string[] } } }; // as: the workflow file is the shape asserted below
  assert.deepEqual(on.pull_request.types, ["opened", "synchronize", "reopened"]);
});

test("ci-required's gate fails a failed suite and passes skipped ones", () => {
  const run = workflow.jobs["ci-required"]!.steps!.find((step) => step.run?.includes(".policy.result"))!.run!;
  const results = (over: Record<string, { result: string }>) => ({
    images: { result: "success" }, policy: { result: "success" }, suites: { result: "success" },
    "core-pg": { result: "success" }, tiers: { result: "success" }, "core-tier": { result: "success" }, "image-scan": { result: "skipped" }, "helm-core": { result: "success" }, ...over,
  });
  const gate = (needs: unknown) => {
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs) }, stdio: "pipe" }); return 0; }
    catch (error) { return (error as { status?: number }).status; } // as: a failed child process carries its exit status
  };
  assert.equal(gate(results({})), 0, "all passed or skipped");
  for (const job of ["images", "policy", "suites", "core-pg", "tiers", "core-tier", "image-scan", "helm-core"]) assert.equal(gate(results({ [job]: { result: "failure" } })), 1, `${job} failed`);
});

test("the PR title is judged by the title workflow alone, in this repo and in the CI template", () => {
  // ci.yml's jobs read no PR title: its `policy` job is the supply-chain vets alone.
  assert.doesNotMatch(JSON.stringify(Object.values(workflow.jobs)), /title/i);
  for (const dir of [".github", "core/modules/ci/template/.github"]) {
    const title = parse(read(`${dir}/workflows/title.yml`)) as { on: { pull_request: { types: string[] } } }; // as: the workflow file is the shape asserted below
    assert.deepEqual(title.on.pull_request.types, ["opened", "edited", "synchronize", "reopened"]);
  }
});
