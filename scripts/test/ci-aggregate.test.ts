// `.github/workflows/ci.yml`'s aggregate: a cancelled run posts no red `ci-required` (its jobs are `cancelled`, not failed), and a
// failed or skipped suite is judged as the gate script says.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

declare const Bun: { YAML: { parse(text: string): unknown } }; // the tests run under Bun; the typecheck sees Node types only
const parse = (text: string) => Bun.YAML.parse(text);
const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
type Workflow = { jobs: Record<string, { if?: string; steps?: { run?: string }[] }> };
const workflow = parse(read(".github/workflows/ci.yml")) as Workflow; // as: the workflow file is the shape asserted below

test("ci-required posts nothing for a cancelled run", () => {
  assert.match(workflow.jobs["ci-required"]!.if!, /^\$\{\{\s*!cancelled\(\)\s*\}\}$/);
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

test("ci-required fails a test file that no core-pg leg ran", () => {
  const run = workflow.jobs["ci-required"]!.steps!.find((step) => step.run?.includes(".policy.result"))!.run!;
  const ok = { result: "success" };
  const gate = (outputs: Record<string, string>) => {
    const needs = { images: ok, policy: ok, suites: ok, "core-pg": { result: "success", outputs }, tiers: ok, "core-tier": ok, "image-scan": ok, "helm-core": ok };
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs) }, stdio: "pipe" }); return { status: 0, out: "" }; }
    catch (error) { const e = error as { status?: number; stdout?: Buffer }; return { status: e.status, out: String(e.stdout) }; } // as: a failed child process carries its status and output
  };
  const legs = { all: "./test/a.test.ts ./test/b.test.ts ./test/c.test.ts ", ran_1: "test/a.test.ts", ran_2: "test/b.test.ts test/c.test.ts", plan_1: "x", plan_2: "x" };
  assert.equal(gate(legs).status, 0, "every file ran in some leg");
  assert.equal(gate({}).status, 0, "no flow tests selected");
  const missing = gate({ ...legs, ran_2: "test/b.test.ts" });
  assert.equal(missing.status, 1, "c.test.ts ran nowhere");
  assert.match(missing.out, /no leg ran test\/c\.test\.ts/);
  assert.equal(gate({ ...legs, plan_2: "y" }).status, 1, "legs dealt from different lists");
  assert.equal(gate({ ran_1: "test/a.test.ts", plan_1: "x" }).status, 1, "no planned list reported");
  assert.equal(gate({ plan_2: "x" }).status, 1, "a leg dealt a list but nothing ran and no list arrived");
});
