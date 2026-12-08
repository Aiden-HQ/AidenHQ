// `.github/workflows/ci.yml`'s aggregate: a cancelled run posts no red `ci-required`: its jobs are `cancelled`, not
// failed), a failed or skipped suite is judged as the gate script says, and the PR title is the `title` workflow's alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
type Workflow = { jobs: Record<string, { if?: string; steps?: { run?: string }[] }> };
const workflow = parse(read(".github/workflows/ci.yml")) as Workflow;

test("ci-required posts nothing for a cancelled run", () => {
  assert.match(workflow.jobs["ci-required"]!.if!, /^\$\{\{\s*!cancelled\(\)\s*\}\}$/);
});

test("ci-required's gate fails a failed suite and passes skipped ones", () => {
  const run = workflow.jobs["ci-required"]!.steps!.find((step) => step.run?.includes(".checks.result"))!.run!;
  const results = (over: Record<string, { result: string }>) => ({
    checks: { result: "success" }, policy: { result: "success" }, suites: { result: "skipped" },
    "core-pg": { result: "skipped" }, "core-sandbox": { result: "skipped" }, "core-image": { result: "skipped" }, "reviewer-eval": { result: "skipped" }, "image-scan": { result: "skipped" }, ...over,
  });
  const gate = (needs: unknown) => {
    try { execFileSync("bash", ["-c", run], { env: { ...process.env, RESULTS: JSON.stringify(needs) }, stdio: "pipe" }); return 0; }
    catch (error) { return (error as { status?: number }).status; }
  };
  assert.equal(gate(results({})), 0, "all passed or skipped");
  for (const job of ["checks", "policy", "core-pg", "core-sandbox", "core-image", "reviewer-eval", "image-scan"]) assert.equal(gate(results({ [job]: { result: "failure" } })), 1, `${job} failed`);
});

test("the PR title is judged by the title workflow alone, in this repo and in the CI template", () => {
  // ci.yml's jobs read no PR title: its `policy` job is the supply-chain vets alone.
  assert.doesNotMatch(JSON.stringify(Object.values(workflow.jobs)), /title/i);
  for (const dir of [".github", "modules/ci/template/.github"]) {
    const title = parse(read(`${dir}/workflows/title.yml`)) as { on: { pull_request: { types: string[] } } };
    assert.deepEqual(title.on.pull_request.types, ["opened", "edited", "synchronize", "reopened"]);
  }
});

test("core's PR fast tier reads its files from package.json's test script, minus the slow ones", () => {
  // The fast tier listed its directories by hand, so test/schedule.test.ts (named by the test script, outside them) ran only on
  // main. It now takes the roots from package.json: one list, so a root the test script adds shows up here too.
  // Only the fast() definition: the step's own case would run a real shard (bun test) for LEG=fast-1/4.
  const step = workflow.jobs["core-pg"]!.steps!.find((s) => s.run?.includes("fast()"))!.run!.split('case "$LEG" in')[0]!;
  const out = execFileSync("bash", ["-c", `${step}\nfast`], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LEG: "none", RUNNER_TEMP: mkdtempSync(join(tmpdir(), "ci-fast-")) },
  });
  const files = out.split("\n").filter(Boolean);
  const roots = (JSON.parse(read("core/package.json")).scripts.test as string).split(/\s+/)
    .filter((t) => t.startsWith("./")).map((t) => t.replace(/^\.\//, "").replace(/\/$/, ""));
  for (const r of roots) assert.ok(files.some((f) => f === `./${r}` || f.startsWith(`./${r}/`)), `no fast-tier file under ${r}`);
  const timings = JSON.parse(read("core/test/timings.json")).files as Record<string, number>;
  const slow = Object.entries(timings).filter(([, ms]) => ms > 3000).map(([f]) => f);
  for (const f of slow) assert.ok(!files.includes(`./${f}`), `${f} is over 3 s`);
  // The slow files the diff can break join the same pool (one `bun test --shard=k/4` argument list), and a plain PR adds none.
  const dir = mkdtempSync(join(tmpdir(), "ci-slow-"));
  writeFileSync(join(dir, "slow-added"), "./test/flows/google.test.ts\n");
  const withAdded = execFileSync("bash", ["-c", `${step}\nfast`], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LEG: "fast-1/4", RUNNER_TEMP: dir },
  }).split("\n").filter(Boolean);
  assert.ok(withAdded.includes("./test/flows/google.test.ts"), "an added slow file is not in the fast pool");
  assert.equal(withAdded.filter((f) => f === "./test/flows/google.test.ts").length, 1, "an added slow file is listed twice");
});
