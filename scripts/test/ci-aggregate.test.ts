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
