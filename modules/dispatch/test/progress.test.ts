import { test } from "node:test";
import assert from "node:assert/strict";
import { progressTracker } from "../service/src/progress.ts";

const T0 = Date.parse("2026-12-03T10:00:00Z");
const feed = (texts: string[]) => texts.map((text, i) => ({ at: new Date(T0 + i * 1000).toISOString(), text }));

test("the same read repeated with no edit stops the run", () => {
  const p = progressTracker({ start: T0 });
  p.add(feed(Array(20).fill("Running sed -n '1,40p' kernel/src/apply-tier.ts")));
  assert.match(p.check(T0 + 60_000) ?? "", /same read repeated 20 times/);
});

test("reads of other ranges and searches, with an eval run between, never stop a run", () => {
  const p = progressTracker({ start: T0 });
  const steps: string[] = [];
  for (let i = 0; i < 60; i++) {
    steps.push(`Running sed -n '${i * 40},${i * 40 + 40}p' kernel/src/apply-tier.ts`, `Running rg 'tier${i}' kernel/src/apply-tier.ts`);
    if (i % 10 === 9) steps.push("Running node scripts/reviewer-eval.mjs");
  }
  p.add(feed(steps));
  assert.equal(p.check(T0 + 5 * 60_000), undefined);
});

test("a code run resets repeated reads", () => {
  const p = progressTracker({ start: T0 });
  p.add(feed([...Array(19).fill("Read kernel/src/a.ts"), "Running bun test kernel/test/a.test.ts", ...Array(19).fill("Read kernel/src/a.ts")]));
  assert.equal(p.check(T0 + 60_000), undefined);
});

test("a bare test command and a script run reset; reading a script does not", () => {
  const reset = (cmd: string) => {
    const p = progressTracker({ start: T0 - 34 * 60_000 });
    p.add(feed([cmd]));
    return p.check(T0 + 34 * 60_000) === undefined;
  };
  assert.ok(reset("Running tsc"));
  assert.ok(reset("Running bash ops/check.sh"));
  assert.ok(!reset("Running cat ops/setup.sh"));
});

test("only an executed command resets; searches without a filename repeat toward a stop", () => {
  const p = progressTracker({ start: T0 - 34 * 60_000 });
  p.add(feed(["Running rg node apply-tier", "Running cat run.js", "Running echo bun test"]));
  assert.ok(p.check(T0 + 2 * 60_000));
  for (const c of ["Running timeout 120 bun test", "Running cd repo && ops/check.sh"]) {
    const w = progressTracker({ start: T0 - 34 * 60_000 });
    w.add(feed([c]));
    assert.equal(w.check(T0 + 34 * 60_000), undefined);
  }
  const q = progressTracker({ start: T0 });
  q.add(feed(Array(20).fill("Running rg -n tier")));
  assert.match(q.check(T0 + 60_000) ?? "", /same read repeated/);
  const r = progressTracker({ start: T0 - 34 * 60_000 });
  r.add(feed(["Running cd x && node y.mjs"]));
  assert.equal(r.check(T0 + 34 * 60_000), undefined);
});

test("a runner behind a wrapper still resets the idle window", () => {
  const reset = (cmd: string) => {
    const p = progressTracker({ start: T0 - 34 * 60_000 });
    p.add(feed([cmd]));
    return p.check(T0 + 34 * 60_000) === undefined;
  };
  for (const cmd of [
    "Running uv run pytest tests/",
    "Running poetry run pytest",
    "Running pipenv run vitest",
    "Running nohup npm test",
    "Running nice make",
    "Running nice -n 5 pytest",
    "Running xargs pytest",
    "Running xargs -I{} pytest {}",
    "Running exec bun test",
    "Running stdbuf -oL cargo test",
    "Running bash -c \"npm test\"",
    "Running sh -c 'go test ./...'",
    "Running timeout 60 bash -c 'npm test'",
    "Running bash -c 'npm test && rg x'",
    "Running sudo -u a bun test",
    "Running FOO=1 BAR=2 uv run node x.mjs",
  ]) assert.ok(reset(cmd), cmd);
  // A script run through bash/sh resets, with or without a directory.
  for (const cmd of ["Running bash setup.sh", "Running sh build.sh", "Running bash ops/check.sh", "Running sh ./x.sh"]) assert.ok(reset(cmd), cmd);
  // A wrapper does not make a read a run, and a quoted operator is not a segment boundary.
  for (const cmd of ["Running cat ops/setup.sh", "Running cat setup.sh", "Running head build.sh", "Running uv run cat ops/setup.sh", "Running xargs rg -n tier src/", "Running sudo -u a cat setup.sh", "Running bash -c 'echo bun test'"]) assert.ok(!reset(cmd), cmd);
});

test("polling CI beside sleep never stops the job", () => {
  for (const poll of ["Running gh run view 123", "Running gh pr checks 12", "Running gh pr view 2587 --comments", "Running gh -R o/r pr checks 12", "Running aidenhq ship status"]) {
    const p = progressTracker({ start: T0 });
    const steps: string[] = [];
    for (let i = 0; i < 25; i++) steps.push("Running sleep 60", poll);
    p.add(feed(steps));
    assert.equal(p.check(T0 + 5 * 60_000), undefined, poll);
  }
  // A repeated search beside sleep is still a stall: the sleep's wait is subtracted, the read still counts.
  const q = progressTracker({ start: T0 });
  const steps: string[] = [];
  for (let i = 0; i < 20; i++) steps.push("Running sleep 60", "Running rg -n TODO");
  q.add(feed(steps));
  assert.match(q.check(T0 + 5 * 60_000) ?? "", /same read repeated 20 times/);
});

test("distinct calls of one MCP tool, each with other arguments, are distinct steps and do not stop the run", () => {
  const p = progressTracker({ start: T0 });
  const steps: string[] = [];
  for (let i = 0; i < 25; i++) steps.push(`apps · person_identity_decide: ${(0x3f9a1c22 + i * 7919).toString(16).slice(0, 8)}`);
  p.add(feed(steps));
  assert.equal(p.check(T0 + 5 * 60_000), undefined);
});

test("the same MCP call repeated 20 times with identical arguments still stops the run", () => {
  const p = progressTracker({ start: T0 });
  p.add(feed(Array(20).fill("apps · person_identity_decide: 3f9a1c22")));
  assert.match(p.check(T0 + 60_000) ?? "", /same read repeated 20 times/);
});
