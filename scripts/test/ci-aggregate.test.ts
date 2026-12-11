// `.github/workflows/ci.yml`'s aggregate: a cancelled run posts no red `ci-required` (its jobs are `cancelled`, not failed), and a
// failed or skipped suite is judged as the gate script says.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs), COVERAGE_DIR: join(tmpdir(), "none") }, stdio: "pipe" }); return 0; }
    catch (error) { return (error as { status?: number }).status; } // as: a failed child process carries its exit status
  };
  assert.equal(gate(results({})), 0, "all passed or skipped");
  for (const job of ["images", "policy", "suites", "core-pg", "tiers", "core-tier", "image-scan", "helm-core"]) assert.equal(gate(results({ [job]: { result: "failure" } })), 1, `${job} failed`);
});

test("ci-required fails a test file that no core-pg leg ran", () => {
  const run = workflow.jobs["ci-required"]!.steps!.find((step) => step.run?.includes(".policy.result"))!.run!;
  const ok = { result: "success" };
  const needs = { images: ok, policy: ok, suites: ok, "core-pg": ok, tiers: ok, "core-tier": ok, "image-scan": ok, "helm-core": ok };
  // legs: leg number -> the files in its core-ran artifact (ran.txt, plan.txt, and all.txt from leg 1).
  const gate = (legs: Record<string, Record<string, string>>) => {
    const dir = mkdtempSync(join(tmpdir(), "cov-"));
    for (const [leg, files] of Object.entries(legs)) {
      mkdirSync(join(dir, `core-ran-${leg}`));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `core-ran-${leg}`, name), text);
    }
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs), COVERAGE_DIR: dir }, stdio: "pipe" }); return { status: 0, out: "" }; }
    catch (error) { const e = error as { status?: number; stdout?: Buffer }; return { status: e.status, out: String(e.stdout) }; } // as: a failed child process carries its status and output
  };
  const all = "./test/a.test.ts\n./test/b.test.ts\n./test/c.test.ts\n";
  const legs = { 1: { "all.txt": all, "plan.txt": "x\n", "ran.txt": "test/a.test.ts\n" }, 2: { "plan.txt": "x\n", "ran.txt": "test/b.test.ts\ntest/c.test.ts\n" } };
  assert.equal(gate(legs).status, 0, "every file ran in some leg");
  assert.equal(gate({}).status, 0, "no flow tests selected");
  const missing = gate({ ...legs, 2: { "plan.txt": "x\n", "ran.txt": "test/b.test.ts\n" } });
  assert.equal(missing.status, 1, "c.test.ts ran nowhere");
  assert.match(missing.out, /no leg ran test\/c\.test\.ts/);
  assert.equal(gate({ ...legs, 2: { "plan.txt": "y\n", "ran.txt": "test/b.test.ts\ntest/c.test.ts\n" } }).status, 1, "legs dealt from different lists");
  assert.equal(gate({ 2: { "plan.txt": "x\n", "ran.txt": "" } }).status, 1, "a leg dealt a list but none arrived");
});

test("the core-pg files step waits for Postgres before selecting files", () => {
  const run = workflow.jobs["core-pg"]!.steps!.find((step) => step.run?.includes(".github/ci/select.ts core >"))?.run;
  assert.ok(run, "a core-pg step runs select.ts core");
  const wait = run.indexOf('until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done');
  assert.ok(wait >= 0, "the files step waits for pg.done");
  assert.ok(run.indexOf('cat "$RUNNER_TEMP/pg.done"') > wait, "it fails when Postgres did not start");
  assert.ok(wait < run.indexOf("node .github/ci/select.ts core >"), "the wait comes before select.ts core lists the files");
});
