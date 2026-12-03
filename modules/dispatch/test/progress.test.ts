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
