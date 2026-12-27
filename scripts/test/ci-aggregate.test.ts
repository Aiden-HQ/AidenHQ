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
    plan: { result: "success" }, "core-pg": { result: "success" }, tiers: { result: "success" }, "core-tier": { result: "success" }, "image-scan": { result: "skipped" }, "helm-core": { result: "success" }, "core-caddy": { result: "success" }, ...over,
  });
  const gate = (needs: unknown) => {
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs), PLAN: '{"include":[]}', COVERAGE_DIR: join(tmpdir(), "none") }, stdio: "pipe" }); return 0; }
    catch (error) { return (error as { status?: number }).status; } // as: a failed child process carries its exit status
  };
  assert.equal(gate(results({})), 0, "all passed or skipped");
  for (const job of ["images", "policy", "suites", "plan", "core-pg", "tiers", "core-tier", "image-scan", "helm-core", "core-caddy"]) assert.equal(gate(results({ [job]: { result: "failure" } })), 1, `${job} failed`);
});

test("ci-required fails a planned file that no core-pg leg ran, and a missing plan", () => {
  const run = workflow.jobs["ci-required"]!.steps!.find((step) => step.run?.includes(".policy.result"))!.run!;
  const ok = { result: "success" };
  const needs = { images: ok, policy: ok, suites: ok, plan: ok, "core-pg": ok, tiers: ok, "core-tier": ok, "image-scan": ok, "helm-core": ok, "core-caddy": ok };
  const plan = (...legs: string[]) => JSON.stringify({ include: legs.map((files, i) => ({ leg: i + 1, files, timeout: 30000, pw: false, web: false })) });
  // legs: leg number -> the files in its core-ran artifact's ran.txt.
  const gate = (planJson: string | undefined, legs: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "cov-"));
    for (const [leg, ran] of Object.entries(legs)) { mkdirSync(join(dir, `core-ran-${leg}`)); writeFileSync(join(dir, `core-ran-${leg}`, "ran.txt"), ran); }
    const env: Record<string, string> = { ...process.env, RESULTS: JSON.stringify(needs), COVERAGE_DIR: dir } as Record<string, string>; // as: process.env holds strings
    if (planJson !== undefined) env.PLAN = planJson;
    try { execFileSync("bash", ["-c", run], { env, stdio: "pipe" }); return { status: 0, out: "" }; }
    catch (error) { const e = error as { status?: number; stdout?: Buffer }; return { status: e.status, out: String(e.stdout) }; } // as: a failed child process carries its status and output
  };
  const p = plan("./test/a.test.ts", "./test/b.test.ts ./test/c.test.ts");
  assert.equal(gate(p, { 1: "test/a.test.ts\n", 2: "test/b.test.ts\ntest/c.test.ts\n" }).status, 0, "every file ran in some leg");
  assert.equal(gate(plan(), {}).status, 0, "no flow tests planned");
  const missing = gate(p, { 1: "test/a.test.ts\n", 2: "test/b.test.ts\n" });
  assert.equal(missing.status, 1, "c.test.ts ran nowhere");
  assert.match(missing.out, /no leg ran test\/c\.test\.ts/);
  assert.equal(gate(p, {}).status, 1, "core-pg passed but no leg's list arrived");
  assert.equal(gate(undefined, {}).status, 1, "the plan never arrived");
  assert.equal(gate("", {}).status, 1, "the plan output is empty");
});

test("the plan waits for Postgres before Bun's graph lists the files", () => {
  const run = workflow.jobs.plan!.steps!.find((step) => step.run?.includes(".github/ci/select.ts plan"))?.run;
  assert.ok(run, "the plan job runs select.ts plan");
  const wait = run.indexOf('until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done');
  assert.ok(wait >= 0, "it waits for pg.done");
  assert.ok(run.indexOf('cat "$RUNNER_TEMP/pg.done"') > wait, "it fails when Postgres did not start");
  assert.ok(wait < run.indexOf("node .github/ci/select.ts plan"), "the wait comes before select.ts lists the files");
});
